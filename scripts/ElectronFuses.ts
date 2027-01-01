import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ReleaseTarget } from "./VerifyReleaseEnv.js";

/** Electron fuse v1 wire sentinel (32 ASCII bytes). */
export const ELECTRON_FUSE_SENTINEL = Buffer.from("dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX", "ascii");
export const ELECTRON_FUSE_VERSION = 1;
export const ELECTRON_FUSE_V1_MIN_LENGTH = 6;

export const ELECTRON_FUSE_INDICES = {
  RunAsNode: 0,
  EnableCookieEncryption: 1,
  EnableNodeOptionsEnvironmentVariable: 2,
  EnableNodeCliInspectArguments: 3,
  EnableEmbeddedAsarIntegrityValidation: 4,
  OnlyLoadAppFromAsar: 5,
} as const;

export interface ElectronFuseConfig {
  runAsNode: boolean;
  enableCookieEncryption: boolean;
  enableNodeOptionsEnvironmentVariable: boolean;
  enableNodeCliInspectArguments: boolean;
  enableEmbeddedAsarIntegrityValidation: boolean;
  onlyLoadAppFromAsar: boolean;
}

export interface ElectronFuseState {
  offset: number;
  version: number;
  length: number;
  wire: string;
}

export function buildReleaseFuseConfig(target: ReleaseTarget): ElectronFuseConfig {
  return {
    // Preserved for helper/worker compatibility until all internal workers migrate off ELECTRON_RUN_AS_NODE.
    runAsNode: true,
    enableCookieEncryption: true,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: target === "macos",
    onlyLoadAppFromAsar: true,
  };
}

export function readElectronFusesFromBuffer(buf: Buffer): ElectronFuseState {
  const idx = buf.indexOf(ELECTRON_FUSE_SENTINEL);
  if (idx === -1) {
    throw new Error("Electron fuse sentinel not found in binary");
  }
  const secondIdx = buf.indexOf(ELECTRON_FUSE_SENTINEL, idx + 1);
  if (secondIdx !== -1) {
    throw new Error("Multiple Electron fuse sentinels found in binary");
  }
  const versionOffset = idx + ELECTRON_FUSE_SENTINEL.length;
  if (versionOffset + 2 > buf.length) {
    throw new Error("Electron fuse header truncated in binary");
  }
  const version = buf[versionOffset]!;
  const length = buf[versionOffset + 1]!;
  if (version !== ELECTRON_FUSE_VERSION) {
    throw new Error(`Unsupported Electron fuse wire version: ${version} (expected ${ELECTRON_FUSE_VERSION})`);
  }
  if (length < ELECTRON_FUSE_V1_MIN_LENGTH) {
    throw new Error(`Electron fuse wire too short: ${length} (expected >= ${ELECTRON_FUSE_V1_MIN_LENGTH})`);
  }
  const wireStart = versionOffset + 2;
  const wireEnd = wireStart + length;
  if (wireEnd > buf.length) {
    throw new Error("Electron fuse wire payload truncated in binary");
  }
  const wire = buf.subarray(wireStart, wireEnd).toString("ascii");
  return { offset: idx, version, length, wire };
}

export function patchElectronFusesInBuffer(
  source: Buffer,
  config: ElectronFuseConfig
): { patched: Buffer; before: string; after: string; offset: number } {
  const state = readElectronFusesFromBuffer(source);
  const patched = Buffer.from(source);
  const wireStart = state.offset + ELECTRON_FUSE_SENTINEL.length + 2;

  const updates: Array<[number, boolean]> = [
    [ELECTRON_FUSE_INDICES.RunAsNode, config.runAsNode],
    [ELECTRON_FUSE_INDICES.EnableCookieEncryption, config.enableCookieEncryption],
    [ELECTRON_FUSE_INDICES.EnableNodeOptionsEnvironmentVariable, config.enableNodeOptionsEnvironmentVariable],
    [ELECTRON_FUSE_INDICES.EnableNodeCliInspectArguments, config.enableNodeCliInspectArguments],
    [
      ELECTRON_FUSE_INDICES.EnableEmbeddedAsarIntegrityValidation,
      config.enableEmbeddedAsarIntegrityValidation,
    ],
    [ELECTRON_FUSE_INDICES.OnlyLoadAppFromAsar, config.onlyLoadAppFromAsar],
  ];

  for (const [index, enabled] of updates) {
    const pos = wireStart + index;
    const currentByte = patched[pos]!;
    if (currentByte !== 0x30 && currentByte !== 0x31) {
      throw new Error(`Unexpected Electron fuse byte at index ${index}: 0x${currentByte.toString(16)}`);
    }
    patched[pos] = enabled ? 0x31 : 0x30;
  }

  const afterState = readElectronFusesFromBuffer(patched);
  return {
    patched,
    before: state.wire,
    after: afterState.wire,
    offset: state.offset,
  };
}

export function resolveElectronFuseBinaryPath(target: ReleaseTarget, stageOrBundleDir: string): string {
  if (target === "macos") {
    return join(
      stageOrBundleDir,
      "Contents",
      "Frameworks",
      "Electron Framework.framework",
      "Versions",
      "A",
      "Electron Framework"
    );
  }
  if (target === "windows") {
    const renamed = join(stageOrBundleDir, "Veloom.exe");
    return existsSync(renamed) ? renamed : join(stageOrBundleDir, "electron.exe");
  }
  const renamed = join(stageOrBundleDir, "veloom");
  return existsSync(renamed) ? renamed : join(stageOrBundleDir, "electron");
}

export function applyElectronFusesToFile(
  binaryPath: string,
  config: ElectronFuseConfig
): { before: string; after: string; offset: number } {
  const mode = statSync(binaryPath).mode & 0o777;
  const original = readFileSync(binaryPath);
  const result = patchElectronFusesInBuffer(original, config);
  writeFileSync(binaryPath, result.patched);
  if (process.platform !== "win32") {
    chmodSync(binaryPath, mode);
  }
  const verified = readElectronFusesFromBuffer(readFileSync(binaryPath));
  if (verified.wire !== result.after) {
    throw new Error(`Electron fuse write verification failed for ${binaryPath}`);
  }
  return { before: result.before, after: result.after, offset: result.offset };
}
