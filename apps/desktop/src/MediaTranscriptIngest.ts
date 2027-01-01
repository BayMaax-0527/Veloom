import { randomUUID } from "node:crypto";
import { lstat, open, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { buildMediaTranscriptMarkdown, formatDocTimestamp } from "@veloom/shared/DocDictationHelpers.js";
import { t } from "@veloom/shared/I18nRuntime.js";
import { GLOBAL_LOOM_ID } from "@veloom/shared/LoomTypes.js";
import type { QuickInboxSubmitInput } from "@veloom/shared/QuickInboxTypes.js";
import { isBlockedSensitiveHostPath } from "@veloom/shared/SecurityRules.js";
import type {
  IngestMarkdownToLoomiInput,
  IngestMarkdownToLoomiResult,
  SpeechFileTranscribeProgressEvent,
  SpeechLanguage,
  SpeechTranscribeFileResult,
  TranscribeWorkspaceMediaInput,
  TranscribeWorkspaceMediaResult,
} from "@veloom/shared/SpeechTypes.js";
import { saveQuickInboxCapture } from "./QuickInbox.js";
import { TRANSCRIBABLE_AUDIO_EXTS } from "./SpeechAudioFile.js";

const MAX_INGEST_MARKDOWN_BYTES = 2 * 1024 * 1024;
const MAX_COMPANION_CANDIDATES = 99;

export function isTranscribableWorkspaceMediaPath(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase();
  return TRANSCRIBABLE_AUDIO_EXTS.has(ext);
}

/**
 * Atomically allocates a unique companion `.md` file in the same directory as `mediaAbsPath`
 * (e.g. `meeting.m4a` -> `meeting.md`, or `meeting (2).md` if `meeting.md` already exists)
 * and writes `content` using `O_CREAT | O_EXCL` so existing notes are never overwritten.
 */
export async function writeUniqueCompanionMarkdown(
  mediaAbsPath: string,
  content: string,
  assertAllowedTarget?: (candidateAbsPath: string) => void
): Promise<string> {
  const dir = dirname(mediaAbsPath);
  const ext = extname(mediaAbsPath);
  const stem = basename(mediaAbsPath, ext) || "transcript";

  for (let idx = 1; idx <= MAX_COMPANION_CANDIDATES; idx += 1) {
    const fileName = idx === 1 ? `${stem}.md` : `${stem} (${idx}).md`;
    const candidate = join(dir, fileName);
    assertAllowedTarget?.(candidate);
    try {
      const handle = await open(candidate, "wx", 0o600);
      try {
        await handle.writeFile(content, "utf8");
      } finally {
        await handle.close();
      }
      return candidate;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw err;
    }
  }
  throw new Error(t("rt.mediaTranscript.tooManyCompanions"));
}

export interface MediaTranscriptHost {
  dataDir: string;
  resolveProjectFile: (
    projectRoot: string,
    filePath: string,
    allowMissing: boolean
  ) => Promise<{ verifiedRoot: string; safePath: string }>;
  getProtectedFilePatterns: () => Promise<string[] | undefined>;
  listProjects: () => Array<{ id: string; path: string; name: string }>;
  transcribeAudioFile: (
    filePath: string,
    opts?: {
      language?: SpeechLanguage;
      signal?: AbortSignal;
      onProgress?: (update: {
        phase: "decoding" | "transcribing";
        percent: number;
        segmentsDone?: number;
      }) => void;
    }
  ) => Promise<SpeechTranscribeFileResult>;
  getLoomOverview: () => Promise<{
    enabled: boolean;
    options?: {
      selection?: {
        projectIds?: string[];
        personalProjectIds?: string[];
      };
      sources?: Array<{ category?: string; account?: string; localOnly?: boolean }>;
    };
  } | null>;
  isCloudSpeechEngine?: () => boolean;
  isProjectLocalOnly?: (projectId?: string | null, verifiedRoot?: string) => Promise<boolean>;
  notifyWorkspaceChanged: (projectId: string, filePath: string) => Promise<void>;
  notifyCaptureSaved: (domain: "work" | "personal", entryId?: string) => void;
}

function normalizePosixRel(root: string, target: string): string {
  return relative(root, target).split(sep).join("/");
}

async function canonicalNormalizedPath(rawPath: string): Promise<string> {
  const real = await realpath(rawPath).catch(() => resolve(rawPath));
  return real.replaceAll("\\", "/").replace(/\/+$/, "");
}

async function findMatchingProject(
  projects: ReadonlyArray<{ id: string; path: string; name: string }>,
  verifiedRoot: string,
  projectId?: string | null
): Promise<{ id: string; path: string; name: string } | undefined> {
  const normRoot = await canonicalNormalizedPath(verifiedRoot);
  if (projectId) {
    const byId = projects.find((p) => p.id === projectId);
    if (!byId) return undefined;
    const byIdNorm = await canonicalNormalizedPath(byId.path);
    return byIdNorm === normRoot ? byId : undefined;
  }
  for (const p of projects) {
    if ((await canonicalNormalizedPath(p.path)) === normRoot) {
      return p;
    }
  }
  return undefined;
}

/**
 * Explicitly ingests an existing Markdown transcript/document into Loomi:
 * - If the project is already authorized in Loomi scope, nudges immediate workspace indexing.
 * - Otherwise, explicitly records ONLY this single document via QuickInbox capture
 *   (never silently expanding whole-workspace authorization).
 */
export async function ingestMarkdownRecordToLoomi(
  host: MediaTranscriptHost,
  input: IngestMarkdownToLoomiInput
): Promise<IngestMarkdownToLoomiResult> {
  try {
    const { verifiedRoot, safePath } = await host.resolveProjectFile(
      input.projectRoot,
      input.filePath,
      false
    );
    const ext = extname(safePath).toLowerCase();
    if (ext !== ".md" && ext !== ".markdown") {
      return { ok: false, error: "仅支持将 Markdown 文档归入 Loomi。" };
    }
    const protectedFilePatterns = await host.getProtectedFilePatterns();
    const blocked = isBlockedSensitiveHostPath({
      realTargetPath: safePath,
      dataDir: host.dataDir,
      allowedDataSubdirs: [verifiedRoot],
      protectedFilePatterns,
    });
    if (blocked.blocked) {
      return { ok: false, error: `禁止归入受保护路径的文档（${blocked.reason}）。` };
    }
    const info = await stat(safePath);
    if (!info.isFile()) {
      return { ok: false, error: "目标路径不是有效文件。" };
    }
    if (info.size > MAX_INGEST_MARKDOWN_BYTES) {
      return { ok: false, error: "文档体积超过 2 MB 上限，无法直接归入 Loomi。" };
    }

    const overview = await host.getLoomOverview();
    if (!overview?.enabled) {
      return { ok: false, error: "Loomi 脉络尚未启用，请先在脉络设置中开启后再归入。" };
    }

    const projects = host.listProjects();
    const project = await findMatchingProject(projects, verifiedRoot, input.projectId);
    const selection = overview.options?.selection;
    const authorizedWorkIds = new Set(selection?.projectIds ?? []);
    const authorizedPersonalIds = new Set(selection?.personalProjectIds ?? []);
    const isWorkspaceAuthorized = Boolean(
      project && (authorizedWorkIds.has(project.id) || authorizedPersonalIds.has(project.id))
    );

    if (isWorkspaceAuthorized && project) {
      await host.notifyWorkspaceChanged(project.id, safePath);
      return { ok: true, ingestMode: "workspace" };
    }

    if ((selection as { captures?: boolean } | undefined)?.captures === false) {
      return {
        ok: false,
        error:
          "当前项目未加入 Loomi 工作区范围，且「速记与归档收集」已关闭。请在 Loomi 范围设置中启用速记收集或添加该项目。",
      };
    }

    const content = await readFile(safePath, "utf8");
    const relPath = normalizePosixRel(verifiedRoot, safePath);
    const domain: "work" | "personal" =
      input.domain ?? (project && authorizedPersonalIds.has(project.id) ? "personal" : "work");
    const captureText = [
      `【转写文档 · ${basename(safePath)}】`,
      `来源路径：${relPath}`,
      "",
      content.trim(),
    ].join("\n");

    const { result } = await saveQuickInboxCapture({
      dataDir: host.dataDir,
      projectId: GLOBAL_LOOM_ID,
      projectRoot: verifiedRoot,
      workspaceId: project?.id ?? null,
      allowedDataSubdirs: projects.map((p) => p.path),
      protectedFilePatterns,
      input: {
        ...(project?.id ? { projectId: project.id } : {}),
        domainScope: domain,
        text: captureText,
        files: [{ path: safePath, copyToProject: false }],
      },
      ownerPrincipal: null,
    });
    if (!result.ok) {
      return { ok: false, error: result.error ?? "归入 Loomi 失败。" };
    }
    host.notifyCaptureSaved(domain, result.entryId);
    return { ok: true, ingestMode: "capture", entryId: result.entryId };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Transcribes a workspace audio/video file locally (or via configured speech engine)
 * into a companion standard `.md` file in the same folder (`<!-- veloom-audio: ... -->` + `- [MM:SS] ...`),
 * and optionally triggers explicit Loomi ingestion.
 */
export async function transcribeWorkspaceMediaToMarkdown(
  host: MediaTranscriptHost,
  input: TranscribeWorkspaceMediaInput,
  emitProgress?: (event: SpeechFileTranscribeProgressEvent) => void,
  signal?: AbortSignal
): Promise<TranscribeWorkspaceMediaResult> {
  const jobId = input.jobId?.trim() || randomUUID();
  const report = (
    phase: SpeechFileTranscribeProgressEvent["phase"],
    percent: number,
    extra?: { segmentsDone?: number; message?: string }
  ) => {
    emitProgress?.({
      jobId,
      filePath: input.filePath,
      phase,
      percent,
      ...(extra?.segmentsDone !== undefined ? { segmentsDone: extra.segmentsDone } : {}),
      ...(extra?.message ? { message: extra.message } : {}),
    });
  };

  try {
    const { verifiedRoot, safePath } = await host.resolveProjectFile(
      input.projectRoot,
      input.filePath,
      false
    );
    if (!isTranscribableWorkspaceMediaPath(safePath)) {
      return { ok: false, error: `不支持转写该文件类型（${extname(safePath) || "未知"}）。` };
    }
    const protectedFilePatterns = await host.getProtectedFilePatterns();
    const blocked = isBlockedSensitiveHostPath({
      realTargetPath: safePath,
      dataDir: host.dataDir,
      allowedDataSubdirs: [verifiedRoot],
      protectedFilePatterns,
    });
    if (blocked.blocked) {
      return { ok: false, error: `禁止转写受保护路径下的媒体文件（${blocked.reason}）。` };
    }

    const matchedProject = await findMatchingProject(host.listProjects(), verifiedRoot, input.projectId);
    if (host.isCloudSpeechEngine?.()) {
      const localOnly =
        (await host.isProjectLocalOnly?.(matchedProject?.id ?? null, verifiedRoot)) ??
        Boolean(
          matchedProject &&
            (await host.getLoomOverview())?.options?.sources?.some(
              (s) => s.category === "workspace" && s.account === matchedProject.id && s.localOnly
            )
        );
      if (localOnly) {
        return {
          ok: false,
          error: "该项目已标记为「仅本机」，禁止使用云端语音转写；请切换为本机离线语音模型后重试。",
        };
      }
    }

    signal?.throwIfAborted();
    report("decoding", 5);
    const asr = await host.transcribeAudioFile(safePath, {
      language: input.language,
      signal,
      onProgress: (update) => {
        report(update.phase, update.percent, { segmentsDone: update.segmentsDone });
      },
    });
    signal?.throwIfAborted();
    if (!asr.ok) {
      report("error", 0, { message: asr.error });
      return { ok: false, error: asr.error ?? "音视频转写失败。", durationSec: asr.durationSec };
    }
    if (asr.segments.length === 0 && !asr.text.trim()) {
      const msg = "未在音视频中识别到有效语音内容。";
      report("error", 0, { message: msg });
      return { ok: false, error: msg, durationSec: asr.durationSec };
    }

    report("writing", 96, { segmentsDone: asr.segments.length });
    const mediaBase = basename(safePath);
    const mediaStem = basename(safePath, extname(safePath)) || "音频转写";
    const markdown = buildMediaTranscriptMarkdown({
      title: mediaStem,
      relMediaPath: mediaBase,
      segments: asr.segments,
      fallbackText: asr.text,
    });

    const markdownPath = await writeUniqueCompanionMarkdown(safePath, markdown, (candidate) => {
      const targetBlocked = isBlockedSensitiveHostPath({
        realTargetPath: candidate,
        dataDir: host.dataDir,
        allowedDataSubdirs: [verifiedRoot],
        protectedFilePatterns,
      });
      if (targetBlocked.blocked) {
        throw new Error(`禁止向受保护路径写入转写文档（${targetBlocked.reason}）。`);
      }
    });
    const relativeMarkdownPath = normalizePosixRel(verifiedRoot, markdownPath);

    let ingestedToLoomi = false;
    let ingestMode: "workspace" | "capture" | undefined;
    if (input.ingestToLoomi) {
      report("ingesting", 98, { segmentsDone: asr.segments.length });
      const ingestRes = await ingestMarkdownRecordToLoomi(host, {
        projectRoot: verifiedRoot,
        filePath: markdownPath,
        projectId: input.projectId,
        domain: input.domain,
      });
      if (ingestRes.ok) {
        ingestedToLoomi = true;
        ingestMode = ingestRes.ingestMode;
      } else {
        report("done", 100, { segmentsDone: asr.segments.length, message: ingestRes.error });
        return {
          ok: true,
          markdownPath,
          relativeMarkdownPath,
          durationSec: asr.durationSec,
          segmentCount: asr.segments.length,
          ingestedToLoomi: false,
          error: ingestRes.error,
        };
      }
    } else if (matchedProject) {
      const overview = await host.getLoomOverview();
      const sources = (overview?.options?.sources ?? []) as Array<{
        category?: string;
        account?: string;
        enabled?: boolean;
      }>;
      const isWorkspaceAuthorized = Boolean(
        overview?.enabled &&
          sources.some(
            (s) => s.category === "workspace" && s.account === matchedProject.id && s.enabled !== false
          )
      );
      if (isWorkspaceAuthorized) {
        await host.notifyWorkspaceChanged(matchedProject.id, markdownPath);
      }
    }

    report("done", 100, { segmentsDone: asr.segments.length });
    return {
      ok: true,
      markdownPath,
      relativeMarkdownPath,
      durationSec: asr.durationSec,
      segmentCount: asr.segments.length,
      ingestedToLoomi,
      ingestMode,
    };
  } catch (err) {
    if (signal?.aborted) {
      report("cancelled", 0);
      return { ok: false, cancelled: true };
    }
    const message = err instanceof Error ? err.message : String(err);
    report("error", 0, { message });
    return { ok: false, error: message };
  }
}

/**
 * QuickInbox media drop exception:
 * When temporary audio/video files are dropped into QuickInbox, transcribe them directly
 * into the day's inbox record text (with original path reference) without polluting any
 * project directory with extra `.md` files.
 */
export async function enrichQuickInboxInputWithMediaTranscripts(params: {
  input: QuickInboxSubmitInput;
  dataDir: string;
  allowedDataSubdirs?: string[];
  protectedFilePatterns?: string[];
  isFileAuthorized?: (realPath: string, rawPath: string) => Promise<boolean> | boolean;
  isCloudTranscriptionBlocked?: (realPath: string) => Promise<boolean> | boolean;
  transcribeAudioFile: (filePath: string) => Promise<SpeechTranscribeFileResult>;
}): Promise<QuickInboxSubmitInput> {
  const files = params.input.files;
  if (!files || files.length === 0) return params.input;

  const transcriptBlocks: string[] = [];
  for (const file of files) {
    const rawPath = file.path?.trim();
    if (!rawPath || !isTranscribableWorkspaceMediaPath(rawPath)) continue;
    try {
      const rawStat = await lstat(rawPath);
      if (rawStat.isSymbolicLink() || !rawStat.isFile()) continue;
      const real = await realpath(rawPath);
      if (params.isFileAuthorized && !(await params.isFileAuthorized(real, rawPath))) {
        continue;
      }
      const blocked = isBlockedSensitiveHostPath({
        realTargetPath: real,
        dataDir: params.dataDir,
        allowedDataSubdirs: params.allowedDataSubdirs,
        protectedFilePatterns: params.protectedFilePatterns,
      });
      if (blocked.blocked) continue;
      if (params.isCloudTranscriptionBlocked && (await params.isCloudTranscriptionBlocked(real))) {
        continue;
      }
      const res = await params.transcribeAudioFile(real);
      if (!res.ok) continue;
      const cleanSegments = res.segments
        .map((s) => ({ startSec: s.startSec, text: s.text.replace(/\s+/g, " ").trim() }))
        .filter((s) => s.text.length > 0);
      if (cleanSegments.length === 0 && !res.text.trim()) continue;
      const lines = [
        `### 音频转写 · ${basename(real)}`,
        `原媒体路径：\`${real}\``,
        "",
        ...(cleanSegments.length > 0
          ? cleanSegments.map((s) => `- [${formatDocTimestamp(s.startSec)}] ${s.text}`)
          : [`- [00:00] ${res.text.trim()}`]),
      ];
      transcriptBlocks.push(lines.join("\n"));
    } catch {
      // Never block inbox submission if a single audio attachment cannot be transcribed.
    }
  }

  if (transcriptBlocks.length === 0) return params.input;
  const existing = params.input.text?.trim() ?? "";
  const merged = existing ? `${existing}\n\n${transcriptBlocks.join("\n\n")}` : transcriptBlocks.join("\n\n");
  return {
    ...params.input,
    text: merged,
  };
}
