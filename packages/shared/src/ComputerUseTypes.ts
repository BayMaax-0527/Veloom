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
  officialDownloadUrl: string;
}
