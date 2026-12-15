import type { ProviderInfo } from "./CoreTypes.js";

export type CliInstallMethodKind =
  "npm_global" | "npm_dir" | "brew" | "script" | "binary_archive" | "uvx" | "manual";

export interface CliInstallOption {
  id: string;
  label: string;
  kind: CliInstallMethodKind;
  commandPreview: string;
  supportsCustomDir: boolean;
  defaultSelected?: boolean;
  packageName?: string;
  adapterPackage?: string;
  binaryArchiveUrl?: string;
  binarySha256?: string;
  binaryCmd?: string;
  binaryArgs?: string[];
  scriptUrl?: string;
  manualUrl?: string;
}

export interface CliCatalogItem {
  id: string;
  label: string;
  vendor: string;
  description: string;
  source: "curated" | "acp_registry";
  protocol: "acp-native" | "acp-adapter";
  version?: string | null;
  website?: string | null;
  iconUrl?: string | null;
  repository?: string | null;
  installed: boolean;
  ready: boolean;
  hidden: boolean;
  cliPath: string | null;
  adapterAvailable: boolean;
  adapterPackage?: string | null;
  authStatus?: "authenticated" | "needs_login" | "unknown";
  authDetail?: string | null;
  installDir?: string | null;
  installOptions: CliInstallOption[];
  loginHint?: string | null;
  loginSupported?: boolean;
  interactiveLogin?: boolean;
  launchArgs?: string[];
}

export interface CliCatalogResponse {
  items: CliCatalogItem[];
  registryStatus: "live" | "cache" | "offline";
  registryUpdatedAt: string | null;
  registryAgentCount: number;
  defaultCustomInstallDir: string;
  currentInstallDir: string | null;
  error?: string;
}

export interface CliInstallRequest {
  providerId: string;
  installOptionId?: string;
  scope: "global" | "custom";
  customDir?: string | null;
}

export interface CliInstallEvent {
  providerId: string;
  phase: "starting" | "installing" | "adapter" | "verifying" | "done" | "error" | "canceled";
  message?: string;
  logChunk?: string;
  progress?: number;
  provider?: ProviderInfo;
  error?: string;
}

export interface CliAuthStartResult {
  ok: boolean;
  sessionId?: string;
  providerId: string;
  authUrl?: string | null;
  deviceCode?: string | null;
  loginCommandPreview?: string | null;
  supportsInput?: boolean;
  ptyMode?: boolean;
  status?: "started" | "already_authenticated" | "manual_required";
  message?: string;
  error?: string;
}

export interface CliAuthEvent {
  sessionId: string;
  providerId: string;
  phase:
    | "starting"
    | "waiting_browser"
    | "device_code"
    | "output"
    | "authenticated"
    | "completed"
    | "error"
    | "canceled";
  authUrl?: string | null;
  deviceCode?: string | null;
  logChunk?: string;
  terminalChunk?: string;
  ptyMode?: boolean;
  message?: string;
  error?: string;
}

export interface CliAuthStatusResult {
  providerId: string;
  authStatus: "authenticated" | "needs_login" | "unknown";
  detail: string | null;
  checkedAt: string;
}
