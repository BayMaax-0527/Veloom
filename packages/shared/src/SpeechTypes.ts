export type SpeechEngineMode = "local_sensevoice" | "cloud_api";

export type SpeechModelTier = "paraformer_zh_en" | "sensevoice_small";

export type SpeechDownloadSource = "auto" | "official" | "mirror";

export type SpeechLanguage = "auto" | "zh" | "en" | "yue" | "ja" | "ko";

export interface SpeechPreferences {
  engine: SpeechEngineMode;
  modelTier?: SpeechModelTier;
  downloadSource: SpeechDownloadSource;
  language: SpeechLanguage;
  inputDeviceId: string | null;
  cloudProfileId: string | null;
  cloudModel: string;
  injectLoomGlossary: boolean;
}

export type SpeechInstallState =
  "not_installed" | "downloading" | "extracting" | "verifying" | "ready" | "error";

export interface SpeechInstallProgress {
  state: SpeechInstallState;
  currentItem: string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  speedBytesPerSec: number;
  sourceLabel?: string;
  error?: string | null;
}

export interface SpeechOfficialSourceInfo {
  id: string;
  label: string;
  version: string;
  approxBytes: number;
  officialUrl: string;
  integrityType: "SHA-512" | "SHA-256";
  installed: boolean;
}

export interface SpeechRuntimeStatus {
  state: SpeechInstallState;
  platformSupported: boolean;
  platformLabel: string;
  runtimeVersion: string;
  modelVersion: string;
  modelTier?: SpeechModelTier;
  installedTiers?: SpeechModelTier[];
  installedBytes: number;
  expectedTotalBytes: number;
  installDir: string;
  activeSourceLabel: string | null;
  sources: SpeechOfficialSourceInfo[];
  progress: SpeechInstallProgress | null;
  error: string | null;
  cloudProfiles: Array<{
    id: string;
    name: string;
    protocol: "openai" | "gemini";
    defaultModel: string;
  }>;
  preferences: SpeechPreferences;
}

export type SpeechMicrophonePermission = "granted" | "denied" | "restricted" | "not-determined" | "unknown";

export interface SpeechStartSessionInput {
  engine?: SpeechEngineMode;
  language?: SpeechLanguage;
  projectId?: string | null;
  projectRoot?: string | null;
  privacyProtected?: boolean;
  domain?: "work" | "personal";
  recordAudioPath?: string | null;
}

export interface SpeechStartSessionResult {
  ok: boolean;
  sessionId?: string;
  engine?: SpeechEngineMode;
  recordedAudioPath?: string;
  recordedRelativePath?: string;
  error?: string;
  needsInstall?: boolean;
}

export interface SpeechStopSessionResult {
  ok: boolean;
  text: string;
  rawText?: string;
  durationMs?: number;
  recordedAudioPath?: string;
  recordedRelativePath?: string;
  error?: string;
}

export interface SpeechTranscriptSegment {
  startSec: number;
  endSec: number;
  text: string;
}

export interface SpeechTranscribeFileResult {
  ok: boolean;
  text: string;
  segments: SpeechTranscriptSegment[];
  durationSec?: number;
  engine?: string;
  error?: string;
}

export interface SpeechFileTranscribeProgressEvent {
  jobId: string;
  filePath: string;
  phase: "decoding" | "transcribing" | "writing" | "ingesting" | "done" | "error" | "cancelled";
  percent: number;
  segmentsDone?: number;
  message?: string;
}

export interface TranscribeWorkspaceMediaInput {
  projectRoot: string;
  filePath: string;
  projectId?: string | null;
  ingestToLoomi?: boolean;
  domain?: "work" | "personal";
  language?: SpeechLanguage;
  jobId?: string;
}

export interface TranscribeWorkspaceMediaResult {
  ok: boolean;
  cancelled?: boolean;
  markdownPath?: string;
  relativeMarkdownPath?: string;
  durationSec?: number;
  segmentCount?: number;
  ingestedToLoomi?: boolean;
  ingestMode?: "workspace" | "capture";
  error?: string;
}

export interface IngestMarkdownToLoomiInput {
  projectRoot: string;
  filePath: string;
  projectId?: string | null;
  domain?: "work" | "personal";
}

export interface IngestMarkdownToLoomiResult {
  ok: boolean;
  ingestMode?: "workspace" | "capture";
  entryId?: string;
  error?: string;
}

export type SpeechSessionEvent =
  | {
      type: "partial";
      sessionId: string;
      text: string;
    }
  | {
      type: "segment";
      sessionId: string;
      text: string;
      offsetSec?: number;
    }
  | {
      type: "final";
      sessionId: string;
      text: string;
    }
  | {
      type: "status";
      sessionId: string;
      message: string;
    }
  | {
      type: "error";
      sessionId: string;
      error: string;
    };
