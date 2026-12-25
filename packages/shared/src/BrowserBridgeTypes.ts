export type BrowserBridgePhase = "idle" | "controlling" | "paused_by_user" | "awaiting_human";

export interface BrowserBridgeControlState {
  phase: BrowserBridgePhase;
  sessionId: string | null;
  tabWebContentsId: number | null;
  url: string;
  title: string;
  activeAction: string | null;
  reason: string | null;
  lastDownloadRelativePath: string | null;
  updatedAt: number;
}

export interface BrowserSnapshotElement {
  ref: string;
  role: string;
  name: string;
  value?: string;
  inputType?: string;
  focused?: boolean;
  disabled?: boolean;
  checked?: boolean;
  backendDOMNodeId: number;
}

export interface BrowserSnapshotResult {
  ok: boolean;
  tabId?: number;
  url?: string;
  title?: string;
  scrollY?: number;
  scrollHeight?: number;
  viewportHeight?: number;
  elements?: BrowserSnapshotElement[];
  summaryText?: string;
  recentDownloads?: string[];
  error?: string;
}

export interface BrowserBridgeActionResult {
  ok: boolean;
  tabId?: number;
  url?: string;
  title?: string;
  paused?: boolean;
  recentDownloads?: string[];
  detail?: string;
  error?: string;
}
