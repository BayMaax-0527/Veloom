export const COMPUTER_USE_PLUGIN_ID = "veloom.tool.computer-use" as const;

export type ComputerUseRoutePolicy = "auto" | "direct_only" | "force_inject";

export type ComputerUsePermissionLight = "granted" | "denied" | "unknown" | "unsupported";

export type ComputerUseAppDecision = "always_allow" | "always_deny";

export interface ComputerUseAppRule {
  appKey: string;
  appName: string;
  decision: ComputerUseAppDecision;
  updatedAt: string;
}

export interface ComputerUsePolicyFile {
  routePolicy: ComputerUseRoutePolicy;
  appRules: ComputerUseAppRule[];
}

export interface ComputerUseStatusSnapshot {
  pluginId: typeof COMPUTER_USE_PLUGIN_ID;
  installed: boolean;
  enabled: boolean;
  backendId: string;
  backendLabel: string;
  minVersion: string;
  cliPath: string | null;
  cliVersion: string | null;
  versionOk: boolean;
  helperAppPath: string | null;
  dataDirRoot: string;
  platform: string;
  accessibility: ComputerUsePermissionLight;
  screenRecording: ComputerUsePermissionLight;
  routePolicy: ComputerUseRoutePolicy;
  appRules: ComputerUseAppRule[];
  activeKillSwitch: boolean;
  killShortcut?: string;
  killShortcutRegistered?: boolean;
  officialDownloadUrl: string;
}

export type ComputerUseActionCategory = "pointer" | "keyboard" | "screenshot" | "window" | "auth";

export interface ComputerUseWindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type ComputerUsePointerGesture =
  | { kind: "move" }
  | { kind: "click"; count: number; holdMs: number }
  | { kind: "drag"; toX: number; toY: number; durationMs: number };

export interface ComputerUsePointerCue {
  id: string;
  windowId: string;
  normX: number;
  normY: number;
  normToX?: number;
  normToY?: number;
  pointX: number;
  pointY: number;
  pointToX?: number;
  pointToY?: number;
  gesture: ComputerUsePointerGesture;
  at: number;
}

export interface ComputerUseKeyCue {
  id: string;
  windowId?: string;
  label: string;
  badge: string;
  at: number;
}

export interface ComputerUseMonitorStep {
  id: string;
  sessionId: string;
  at: number;
  category: ComputerUseActionCategory;
  method: string;
  appName: string;
  windowId?: string;
  label: string;
  status: "running" | "done" | "error" | "pending_auth";
}

export interface ComputerUseMonitorWindow {
  windowId: string;
  appId: string;
  appName: string;
  title: string;
  bounds: ComputerUseWindowBounds | null;
  frameDataUrl: string | null;
  frameWidth: number;
  frameHeight: number;
  frameUpdatedAt: number;
  lastActiveAt: number;
  isTarget: boolean;
}

export interface ComputerUseSessionGrant {
  appKey: string;
  appName: string;
  scope: "once" | "session" | "always";
  grantedAt: number;
}

export interface ComputerUsePendingAuthSummary {
  sessionId: string;
  appName: string;
  appKey: string;
  summary: string;
  highRiskOnceOnly: boolean;
  requestedAt: number;
}

export type ComputerUseMonitorPhase = "idle" | "running" | "pending_auth" | "done" | "stopped";

export interface ComputerUseMonitorSnapshot {
  runId?: number;
  sessionId: string | null;
  phase: ComputerUseMonitorPhase;
  activeWindowId: string | null;
  activeAppName: string | null;
  activeLabel: string;
  windows: ComputerUseMonitorWindow[];
  steps: ComputerUseMonitorStep[];
  pointerCue: ComputerUsePointerCue | null;
  keyCue: ComputerUseKeyCue | null;
  sessionGrants: ComputerUseSessionGrant[];
  pendingAuth: ComputerUsePendingAuthSummary | null;
  foregroundWindowId: string | null;
  updatedAt: number;
}

export const EMPTY_COMPUTER_USE_MONITOR_SNAPSHOT: ComputerUseMonitorSnapshot = {
  runId: 0,
  sessionId: null,
  phase: "idle",
  activeWindowId: null,
  activeAppName: null,
  activeLabel: "",
  windows: [],
  steps: [],
  pointerCue: null,
  keyCue: null,
  sessionGrants: [],
  pendingAuth: null,
  foregroundWindowId: null,
  updatedAt: 0,
};
