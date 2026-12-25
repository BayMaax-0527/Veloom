export type PortableRuntimeSource = "auto" | "official" | "mirror";

export type PortableRuntimeState =
  | "not_installed"
  | "downloading"
  | "installing_python"
  | "installing_packages"
  | "verifying"
  | "ready"
  | "error";

export interface PortableRuntimeProgress {
  state: PortableRuntimeState;
  currentItem: string;
  percent: number;
  downloadedBytes: number;
  totalBytes: number;
  speedBytesPerSec: number;
  sourceLabel?: string;
  error?: string | null;
}

export interface PortableRuntimeStatus {
  state: PortableRuntimeState;
  platformSupported: boolean;
  platformLabel: string;
  uvVersion: string;
  pythonVersion: string;
  installDir: string;
  installedBytes: number;
  expectedTotalBytes: number;
  activeSourceLabel: string | null;
  corePackages: readonly string[];
  installedPackages: string[];
  progress: PortableRuntimeProgress | null;
  error: string | null;
}
