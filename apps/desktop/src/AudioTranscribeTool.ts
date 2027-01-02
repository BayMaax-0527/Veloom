import { extname } from "node:path";
import type { ApiToolDefinition, ApiToolExecResult } from "@veloom/acp-gateway";
import { formatDocTimestamp } from "@veloom/shared/DocDictationHelpers.js";
import type { PermissionPolicy, SpeechLanguage, SpeechTranscribeFileResult } from "@veloom/shared/Types.js";
import { resolveAuthorizedOfficePath } from "./OfficeDocumentPaths.js";
import { TRANSCRIBABLE_AUDIO_EXTS } from "./SpeechAudioFile.js";

export const AUDIO_TRANSCRIBE_TOOL_NAME = "veloom_transcribe_audio";

export const AUDIO_TRANSCRIBE_TOOL_DEFINITION: ApiToolDefinition = {
  name: AUDIO_TRANSCRIBE_TOOL_NAME,
  kind: "read",
  concurrencySafe: false,
  timeoutMs: 180_000,
  description:
    "Transcribe a local audio recording (.wav, .m4a, .mp3, .ogg, .aac, .flac) inside the authorized project workspace into timestamped text using Veloom's offline ASR engine (or configured cloud speech engine).",
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Relative project path or authorized absolute path to the audio file",
      },
      language: {
        type: "string",
        enum: ["auto", "zh", "en", "yue", "ja", "ko"],
        description: "Optional language hint (defaults to user preference)",
      },
    },
    required: ["path"],
  },
};

export interface AudioTranscribeToolContext {
  offlineOnly?: boolean;
  projectRoot: string;
  dataDir?: string | null;
  authorizedLocalPaths?: ReadonlySet<string>;
  readOnlyMountDirs?: readonly string[];
  permissionPolicy?: PermissionPolicy;
  signal?: AbortSignal;
  transcribeAudioFile?: (
    filePath: string,
    opts?: { language?: SpeechLanguage; signal?: AbortSignal; offlineOnly?: boolean }
  ) => Promise<SpeechTranscribeFileResult>;
}

export async function executeAudioTranscribeTool(
  args: Record<string, unknown>,
  ctx: AudioTranscribeToolContext
): Promise<ApiToolExecResult> {
  if (ctx.signal?.aborted) {
    return { isError: true, outputText: "Audio transcription aborted." };
  }
  if (!ctx.transcribeAudioFile) {
    return {
      isError: true,
      outputText: "Audio transcription service is not available in this execution context.",
    };
  }
  const rawPath = typeof args.path === "string" ? args.path : "";
  let resolved: { path: string; relativePath: string; insideProject: boolean };
  try {
    resolved = await resolveAuthorizedOfficePath({
      projectRoot: ctx.projectRoot,
      rawPath,
      mode: "read",
      authorizedLocalPaths: ctx.authorizedLocalPaths,
      readOnlyMountDirs: ctx.readOnlyMountDirs,
      protectedFilePatterns: ctx.permissionPolicy?.protectedFilePatterns,
      dataDir: ctx.dataDir,
    });
  } catch (err) {
    return { isError: true, outputText: err instanceof Error ? err.message : String(err) };
  }

  const ext = extname(resolved.path).toLowerCase();
  if (!TRANSCRIBABLE_AUDIO_EXTS.has(ext)) {
    return {
      isError: true,
      outputText: `Unsupported audio extension "${ext}". Supported: ${[...TRANSCRIBABLE_AUDIO_EXTS].join(", ")}`,
    };
  }

  const lang =
    args.language === "auto" ||
    args.language === "zh" ||
    args.language === "en" ||
    args.language === "yue" ||
    args.language === "ja" ||
    args.language === "ko"
      ? args.language
      : undefined;

  if (ctx.signal?.aborted) {
    return { isError: true, outputText: "Audio transcription aborted." };
  }

  const result = await ctx.transcribeAudioFile(resolved.path, {
    language: lang,
    offlineOnly: ctx.offlineOnly,
    signal: ctx.signal,
  });
  if (!result.ok) {
    return { isError: true, outputText: result.error || "Audio transcription failed." };
  }

  return {
    outputText: JSON.stringify(
      {
        path: resolved.relativePath,
        engine: result.engine,
        durationSec: result.durationSec,
        text: result.text,
        segments: result.segments.map((seg) => ({
          timestamp: `[${formatDocTimestamp(seg.startSec)}]`,
          startSec: seg.startSec,
          endSec: seg.endSec,
          text: seg.text,
        })),
      },
      null,
      2
    ),
  };
}
