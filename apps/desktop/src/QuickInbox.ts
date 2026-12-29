import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync } from "node:fs";
import { lstat, open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import { isBlockedSensitiveHostPath } from "@veloom/shared/SecurityRules.js";
import type {
  LoomEvidenceRecord,
  QuickInboxDayDetail,
  QuickInboxDaySummary,
  QuickInboxFileInput,
  QuickInboxImageInput,
  QuickInboxRecordedFile,
  QuickInboxSubmitInput,
  QuickInboxSubmitResult,
} from "@veloom/shared/Types.js";
import { appendRuntimeDiagnostic } from "./BackupDiagnostics.js";
import { type FileChange, readOptional, resolveUnder } from "./BackupFiles.js";
import { inferImageMimeType, MAX_CHAT_IMAGE_BYTES } from "./ChatAttachments.js";
import { exportOrigin } from "./CoreExportOrigins.js";
import { maxOfficeBytes, officeTypes } from "./CoreOffice.js";
import { type InboxTarget, inboxEntries, inboxExternalPaths, inboxRevision } from "./QuickInboxPromotion.js";
import {
  type CaptureRole,
  commitInboxFiles,
  dayEntries,
  documentSnapshotLabel,
  escapeCaptureHeadings,
  fileSnapshotLabel,
  formatCaptureHeading,
  inboxAsset,
  inboxDate,
  inboxScope,
  managedAsset,
  mapDayAssets,
  matchesInboxAsset,
  plannedFile,
  portableInboxPath,
  uniqueProjectName,
  withInboxLock,
} from "./QuickInboxStorage.js";

const MAX_INBOX_IMAGES = 6;
const MAX_INBOX_FILES = 8;
const MAX_COPY_TO_PROJECT_BYTES = 50 * 1024 * 1024;

function localDateStamp(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function clipboardAsset(image: QuickInboxImageInput, date: string) {
  const bytes = Buffer.from(image.dataBase64.replace(/^data:[^,]*;base64,/i, "").trim(), "base64");
  if (!bytes.length || bytes.length > MAX_CHAT_IMAGE_BYTES) throw new Error("截图体积无效或超过 15 MB");
  const mimeExt = (
    {
      "image/jpeg": ".jpg",
      "image/jpg": ".jpg",
      "image/webp": ".webp",
      "image/gif": ".gif",
      "image/png": ".png",
    } as Record<string, string>
  )[image.mimeType?.toLowerCase()];
  const ext = mimeExt || (inferImageMimeType(image.fileName || "") ? extname(image.fileName) : ".png");
  return { rel: managedAsset(date, bytes, ext), bytes, name: image.fileName?.trim() || "截图" };
}

export function resolveQuickInboxDir(dataDir: string, projectId: string): string {
  return resolveUnder(resolve(dataDir), `inbox/${inboxScope(projectId)}`, true);
}

function dayName(date: string): string {
  if (!inboxDate.test(date)) throw new Error("无效的日期格式");
  return date + ".md";
}

async function prepareFile(
  input: QuickInboxFileInput,
  root: string | null,
  workspaceId: string | null,
  security: { dataDir: string; allowedDataSubdirs?: string[]; protectedFilePatterns?: string[] }
) {
  const raw = input.path?.trim();
  if (!raw) throw new Error("文件路径不能为空");
  const rawStat = await lstat(raw);
  if (rawStat.isSymbolicLink()) {
    throw new Error(`暂不支持直接收集符号链接文件：${basename(raw)}`);
  }
  const path = await realpath(raw);
  const info = await stat(path);
  const name = basename(path);
  if (!info.isFile()) throw new Error(`仅支持收集文件，暂不支持目录：${name}`);
  const blocked = isBlockedSensitiveHostPath({
    realTargetPath: path,
    dataDir: security.dataDir,
    allowedDataSubdirs: security.allowedDataSubdirs,
    protectedFilePatterns: security.protectedFilePatterns,
  });
  if (blocked.blocked) {
    throw new Error(`已阻止收集受保护路径「${name}」（${blocked.reason}）`);
  }
  const rel = root ? relative(root, path) : "";
  const inside = !!root && !!rel && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
  const copied = !inside && !!input.copyToProject;
  if (copied && !root) throw new Error("工作区尚未就绪，无法将文件复制入工作区");
  if (copied && info.size > MAX_COPY_TO_PROJECT_BYTES)
    throw new Error(`文件「${name}」超过 50 MB，无法自动复制到项目目录`);
  const mime = inferImageMimeType(name);
  // A dropped document is an inbox original, not a general-purpose read grant for the given path.
  const ext = /\.(?:md|markdown|txt|csv|tsv)$/i.test(name)
    ? ".txt"
    : officeTypes.test(name)
      ? extname(name)
      : "";
  const freeze = !!ext && info.nlink === 1 && info.size <= maxOfficeBytes;
  // Hash, copy and snapshot all use the same read.
  const bytes =
    info.size <= MAX_COPY_TO_PROJECT_BYTES && (copied || !inside || mime || freeze)
      ? await readFile(path)
      : null;
  if (copied && (!bytes || bytes.length > MAX_COPY_TO_PROJECT_BYTES))
    throw new Error(`文件「${name}」超过 50 MB，无法复制`);
  const digest = bytes ? createHash("sha256").update(bytes).digest("hex").slice(0, 16) : undefined;
  const record: QuickInboxRecordedFile = {
    name,
    sourcePath: path,
    disposition: inside ? "project_in_place" : copied ? "copied_to_project" : "external_in_place",
    sizeBytes: bytes?.length ?? info.size,
    sha256: digest,
    ...(inside || copied
      ? {
          workspaceId: workspaceId ?? undefined,
          workspaceRoot: root!,
          projectRelativePath: inside ? rel.split(sep).join("/") : undefined,
        }
      : {}),
  };
  const document =
    freeze && bytes?.length && bytes.length <= maxOfficeBytes
      ? { bytes, ext, origin: exportOrigin(info) }
      : null;
  return {
    record,
    document,
    copy: copied ? bytes : null,
    image: mime && bytes?.length && bytes.length <= MAX_CHAT_IMAGE_BYTES ? bytes : null,
  };
}

function fileDescription(file: QuickInboxRecordedFile): string {
  const tick = "`";
  const quote = (s: string) => tick + s.replace(/[\r\n]/g, " ") + tick;
  const project = file.workspaceRoot
    ? ` · 工作区：${quote(file.workspaceRoot)}${file.workspaceId ? `（${file.workspaceId}）` : ""}`
    : "";
  if (file.disposition === "project_in_place") {
    return `- 项目内文件：${quote(file.projectRelativePath!)}（原地引用）${project} · 原路径：${quote(file.sourcePath)}`;
  }
  if (file.disposition === "copied_to_project") {
    return `- 已复制到项目目录：${quote(file.projectRelativePath!)}（原路径：${quote(file.sourcePath)}）${project}`;
  }
  return `- 本地文件（留在原地）：${quote(file.name)} · 路径：${quote(file.sourcePath)}${file.sha256 ? ` · sha256:${quote(file.sha256)}` : ""}`;
}

export async function saveQuickInboxCapture(params: {
  dataDir: string;
  projectId: string;
  projectRoot?: string | null;
  workspaceId?: string | null;
  input: QuickInboxSubmitInput;
  ownerPrincipal?: string | null;
  allowedDataSubdirs?: string[];
  protectedFilePatterns?: string[];
  captureRole?: CaptureRole;
  now?: Date;
}): Promise<{
  result: QuickInboxSubmitResult;
  receipt: {
    entryId: string;
    date: string;
    domainScope: "work" | "personal";
    rawFilePath: string;
    imagePaths: string[];
  };
}> {
  const { input, projectRoot } = params;
  const data = resolve(params.dataDir);
  const scope = inboxScope(params.projectId);
  const prefix = `inbox/${scope}/`;
  const text = input.text?.trim();
  const images = input.images ?? [];
  const fileInputs = input.files ?? [];
  if (!text && !images.length && !fileInputs.length) throw new Error("请输入想法、粘贴截图或拖入本地文件");
  if (images.length > MAX_INBOX_IMAGES || fileInputs.length > MAX_INBOX_FILES)
    throw new Error("每次最多收集 6 张截图和 8 个文件");
  const now = params.now ?? new Date();
  const date = localDateStamp(now);
  // Store the offset with the original wall time so a replay in another timezone keeps the same instant.
  const offset = -now.getTimezoneOffset();
  const pad = (n: number) => String(n).padStart(2, "0");
  const hm = pad(now.getHours()) + ":" + pad(now.getMinutes());
  const zone =
    (offset < 0 ? "-" : "+") + pad(Math.floor(Math.abs(offset) / 60)) + ":" + pad(Math.abs(offset) % 60);
  const at = date + "T" + hm + now.toISOString().slice(16, -1) + zone;
  const entryId = `cap_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const raw = prefix + dayName(date);
  const domainScope = input.domainScope === "personal" ? "personal" : "work";
  const label = domainScope === "personal" ? "个人" : "工作";
  let root: string | null = null;
  if (fileInputs.length && projectRoot) {
    try {
      root = await resolveProjectPath(projectRoot, projectRoot);
    } catch (error) {
      if (fileInputs.some((file) => file.copyToProject)) throw error;
    }
  }
  const screenshots = images.map((image) => clipboardAsset(image, date));
  const files: Awaited<ReturnType<typeof prepareFile>>[] = [];
  const allowedDataSubdirs = params.allowedDataSubdirs ?? (root ? [root] : []);
  for (const inputFile of fileInputs)
    files.push(
      await prepareFile(
        inputFile,
        root,
        params.workspaceId ?? (scope !== "default" ? params.projectId : null),
        {
          dataDir: data,
          allowedDataSubdirs,
          protectedFilePatterns: params.protectedFilePatterns,
        }
      )
    );

  return withInboxLock(data, async () => {
    const changes: FileChange[] = [];
    const assets = new Map(screenshots.map((image) => [image.rel, image.bytes]));
    const imagePaths = screenshots.map((image) => prefix + image.rel);
    const reserved = new Set<string>();
    const fileLines: string[] = [];
    for (const file of files) {
      if (file.copy && root) {
        const rel = uniqueProjectName(root, file.record.name, reserved);
        file.record.projectRelativePath = rel;
        changes.push(plannedFile(root, rel, file.copy, true));
      }
      let line = fileDescription(file.record);
      if (file.image) {
        const rel = managedAsset(date, file.image, extname(file.record.name));
        assets.set(rel, file.image);
        imagePaths.push(prefix + rel);
        line += fileSnapshotLabel(rel);
      } else if (file.document) {
        const { bytes, ext, origin } = file.document;
        const rel = managedAsset(date, bytes, ext);
        assets.set(rel, bytes);
        line += documentSnapshotLabel(rel, origin);
      }
      fileLines.push(line);
    }
    for (const [rel, bytes] of assets) changes.push(plannedFile(data, prefix + rel, bytes));
    const records = files.map((file) => file.record);
    const markdown = [formatCaptureHeading({ hm, label, entryId, at, captureRole: params.captureRole }), ""];
    // A pasted Markdown heading must not split a capture or change its work/personal boundary.
    if (text) markdown.push(escapeCaptureHeadings(text), "");
    for (const image of screenshots) {
      const name = image.name.replace(/([\\[\]])/g, "\\$1").replace(/[\r\n]/g, " ");
      markdown.push(`![${name}](${image.rel})`, "");
    }
    if (fileLines.length) markdown.push(...fileLines, "");
    const previousDay = readOptional(resolveUnder(data, raw))?.toString("utf8");
    changes.push(
      plannedFile(
        data,
        raw,
        (previousDay ? previousDay + "\n" : `# ${date} 本地快速收集记录\n\n`) + markdown.join("\n")
      )
    );
    await commitInboxFiles(changes);
    // This receipt stays with the caller. The independent daily note is the only stored original.
    return {
      result: {
        ok: true,
        entryId,
        date,
        rawFilePath: join(data, raw),
        savedImages: screenshots.length,
        recordedFiles: records,
      },
      receipt: { entryId, date, domainScope, rawFilePath: raw, imagePaths },
    };
  });
}

export async function loadQuickInboxEvidenceImages(
  dataDir: string,
  projectId: string,
  evidence: LoomEvidenceRecord
) {
  if (evidence.sourceKind !== "quick_inbox" || !Array.isArray(evidence.metadata?.imagePaths)) return [];
  const result: Array<{ mimeType: string; dataBase64: string }> = [];
  const root = resolve(dataDir);
  const scope = inboxScope(projectId);
  for (const candidate of evidence.metadata.imagePaths) {
    const name = portableInboxPath(candidate, scope);
    if (!name || !inboxAsset(name.split("/").slice(2).join("/"))) {
      appendRuntimeDiagnostic("warn", "quick_inbox", `跳过无效的收集箱图片快照引用：${String(candidate)}`);
      continue;
    }
    const mimeType = inferImageMimeType(name);
    const path = resolveUnder(root, name);
    const info = lstatSync(path, { throwIfNoEntry: false });
    const bytes =
      mimeType && info && info.size > 0 && info.size <= MAX_CHAT_IMAGE_BYTES ? readOptional(path) : undefined;
    if (!mimeType || !bytes?.length || !matchesInboxAsset(path, bytes)) {
      appendRuntimeDiagnostic("warn", "quick_inbox", `跳过缺失或已变更的收集箱图片快照：${name}`);
      continue;
    }
    result.push({ mimeType, dataBase64: bytes.toString("base64") });
  }
  return result;
}

// Search in descending date order, without computing unused summaries or
// following symlinks. Bound outstanding reads, including on a cold mailbox.
export async function* searchInboxDays(dataDir: string, projectId: string, signal: AbortSignal) {
  const dir = resolveQuickInboxDir(dataDir, projectId);
  const rawEntries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const entries = rawEntries
    .filter((e) => e.isFile() && /^\d{4}-\d{2}-\d{2}\.md$/.test(e.name))
    .map((e) => e.name)
    .sort()
    .reverse();
  for (let i = 0; i < entries.length && !signal.aborted; i += 12) {
    const rows = await Promise.all(
      entries.slice(i, i + 12).map(async (name) => {
        const path = resolveUnder(dir, name);
        const fd = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => null);
        if (!fd) return null;
        try {
          if (signal.aborted || !(await fd.stat()).isFile()) return null;
          const markdown = await fd.readFile("utf8");
          return { date: name.slice(0, 10), markdown };
        } catch {
          return null;
        } finally {
          await fd.close().catch(() => {});
        }
      })
    );
    for (const row of rows)
      if (row && !signal.aborted)
        yield {
          ...row,
          get entryCount() {
            return dayEntries(row.markdown).length;
          },
        };
  }
}

export async function listQuickInboxDays(
  dataDir: string,
  projectId: string,
  range?: { from: number; until: number }
): Promise<QuickInboxDaySummary[]> {
  const dir = resolveQuickInboxDir(dataDir, projectId);
  const days: QuickInboxDaySummary[] = [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile() || !/^\d{4}-\d{2}-\d{2}\.md$/.test(entry.name)) continue;
    const stamp = Date.parse(entry.name.slice(0, 10));
    if (range && (stamp < range.from || stamp > range.until)) continue;
    const path = resolveUnder(dir, entry.name);
    const info = await lstat(path).catch(() => null);
    if (!info || !info.isFile()) continue;
    const content = await readFile(path, "utf8").catch(() => null);
    if (content === null) continue;
    days.push({
      date: entry.name.slice(0, 10),
      entryCount: dayEntries(content).length,
      sizeBytes: info.size,
      updatedAt: info.mtime.toISOString(),
      filePath: path,
    });
  }
  return days.sort((a, b) => b.date.localeCompare(a.date));
}

export async function readQuickInboxDay(
  dataDir: string,
  projectId: string,
  date: string
): Promise<QuickInboxDayDetail | null> {
  const dir = resolveQuickInboxDir(dataDir, projectId);
  const filePath = resolveUnder(dir, dayName(date));
  const bytes = readOptional(filePath);
  if (!bytes) return null;
  const markdown = bytes.toString("utf8");
  const externalPaths = inboxExternalPaths(markdown);
  const assets = new Set<string>();
  mapDayAssets(markdown, date, (rel) => {
    const path = resolveUnder(dir, rel);
    if (inferImageMimeType(path) && lstatSync(path, { throwIfNoEntry: false })?.isFile()) assets.add(path);
    return rel;
  });
  return { date, filePath, markdown, externalPaths: [...new Set(externalPaths)], assetPaths: [...assets] };
}

export async function promoteQuickInboxDayToProject(params: {
  dataDir: string;
  projectId: string;
  projectRoot: string;
  date: string;
  selection?: { target: InboxTarget; domain: InboxTarget["domain"]; revision: string };
}): Promise<{ path: string; relativePath: string }> {
  const { dataDir, projectId, date } = params;
  const detail = await readQuickInboxDay(dataDir, projectId, date);
  if (!detail) throw new Error(`未找到 ${date} 的本地收集记录`);
  const { selection } = params;
  if (
    selection &&
    (selection.target.path !== params.projectRoot ||
      inboxRevision(detail.markdown, selection.target) !== selection.revision)
  )
    throw new Error("记录或目标项目已变化，请重新打开当天记录再转存");
  const root = await resolveProjectPath(params.projectRoot, params.projectRoot);
  const dir = resolveQuickInboxDir(dataDir, projectId);
  const output = uniqueProjectName(root, `收集整理-${date}.md`, new Set());
  const assetDir = `收集整理-${date}-附件-${randomUUID().slice(0, 8)}`;
  const assets = new Map<string, FileChange>();
  const entries = inboxEntries(detail, selection?.domain, (rel) => {
    const dest = assetDir + "/" + basename(rel);
    if (!assets.has(dest)) {
      const bytes = readOptional(resolveUnder(dir, rel));
      if (!bytes) throw new Error(`收集箱原图缺失：${rel}`);
      if (!matchesInboxAsset(rel, bytes)) throw new Error(`收集箱原图已改变，未转存：${rel}`);
      assets.set(dest, plannedFile(root, dest, bytes, true));
    }
    return dest;
  });
  if (!entries.length) throw new Error("当前范围没有可转存的记录");
  const markdown =
    [
      "# " + date + " · " + (entries[0].domain === "personal" ? "个人" : "工作") + "记录",
      ...entries.map((entry) => "### " + entry.time + "\n\n" + entry.text),
    ].join("\n\n") + "\n";
  await commitInboxFiles([...assets.values(), plannedFile(root, output, markdown, true)]);
  return { path: join(root, output), relativePath: output };
}
