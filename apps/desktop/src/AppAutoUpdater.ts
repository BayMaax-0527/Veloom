import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { createWriteStream, existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { basename, join } from "node:path";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type { AppUpdaterStatus } from "@veloom/shared/Types.js";
import { classifyBrowserHostScope } from "./BrowserBridgePolicy.js";
import { isPrivateOrReservedIp } from "./PublicWebDns.js";
import { atomicReplaceFile } from "./SafeArchiveExtract.js";

export interface UpdatePlatformAsset {
  url: string;
  sha256: string;
  size: number;
}

export interface UpdateFeedManifest {
  version: string;
  releaseDate: string;
  notes?: string;
  platforms: Record<string, UpdatePlatformAsset>;
}

export interface AppAutoUpdaterOptions {
  currentVersion: string;
  dataDir: string;
  feedUrl?: string | null;
  publicKey?: string | null;
  platformKey?: string;
  fetchImpl?: typeof fetch;
  lookupImpl?: (hostname: string) => Promise<Array<{ address: string }>>;
  allowLoopbackHttp?: boolean;
}

export interface PackagedUpdateConfig {
  feedUrl: string | null;
  publicKey: string | null;
}

/** Reads `veloomUpdateFeedUrl` and `veloomUpdatePublicKey` baked into the packaged `package.json`. */
export function readPackagedUpdateConfig(appPath: string): PackagedUpdateConfig {
  try {
    const pkgPath = join(appPath, "package.json");
    if (!existsSync(pkgPath)) return { feedUrl: null, publicKey: null };
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
    const feedUrl =
      typeof parsed.veloomUpdateFeedUrl === "string" && parsed.veloomUpdateFeedUrl.trim()
        ? parsed.veloomUpdateFeedUrl.trim()
        : null;
    const publicKey =
      typeof parsed.veloomUpdatePublicKey === "string" && parsed.veloomUpdatePublicKey.trim()
        ? parsed.veloomUpdatePublicKey.trim()
        : null;
    return { feedUrl, publicKey };
  } catch {
    return { feedUrl: null, publicKey: null };
  }
}

/** Verifies a detached base64 Ed25519 signature over the exact manifest bytes. Fails closed. */
export function verifyManifestSignature(
  rawManifestBytes: Buffer | string,
  signatureBase64: string,
  rawPublicKey: string
): boolean {
  const sigText = signatureBase64.trim();
  const keyText = rawPublicKey.trim();
  if (!sigText || !keyText) return false;
  try {
    const unescaped =
      keyText.includes("\\n") && !keyText.includes("\n") ? keyText.replace(/\\n/g, "\n") : keyText;
    const keyObj = unescaped.includes("-----BEGIN ")
      ? createPublicKey(unescaped)
      : createPublicKey({
          key: Buffer.from(unescaped.replace(/\s+/g, ""), "base64"),
          format: "der",
          type: "spki",
        });
    if (keyObj.asymmetricKeyType !== "ed25519") return false;
    const sigBuf = Buffer.from(sigText.replace(/\s+/g, ""), "base64");
    if (sigBuf.length !== 64) return false;
    const payload =
      typeof rawManifestBytes === "string" ? Buffer.from(rawManifestBytes, "utf8") : rawManifestBytes;
    return cryptoVerify(null, payload, keyObj, sigBuf);
  } catch {
    return false;
  }
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA256_RE = /^[a-f0-9]{64}$/i;
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_SIGNATURE_BYTES = 4096;

async function readResponseTextCapped(res: Response, maxBytes: number): Promise<string> {
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error("Update manifest size out of bounds");
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new Error("Update manifest size out of bounds");
    return buf.toString("utf8");
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("Update manifest size out of bounds");
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function parseSemver(raw: string): ParsedSemver | null {
  const match = SEMVER_RE.exec(raw.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".").filter(Boolean) : [],
  };
}

/**
 * Compares two semver strings (including prerelease tags like `-alpha.1`, `-beta.2`).
 * Returns 1 if a > b, -1 if a < b, 0 if equal.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return a.localeCompare(b);
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const maxLen = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < maxLen; i += 1) {
    const ai = pa.prerelease[i];
    const bi = pb.prerelease[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const diff = Number(ai) - Number(bi);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (ai !== bi) {
      return ai.localeCompare(bi) > 0 ? 1 : -1;
    }
  }
  return 0;
}

export function validateUpdateFeedUrl(rawUrl: string, allowLoopbackHttp = false): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid update feed URL");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Update feed URL must not contain embedded credentials");
  }
  const hostScope = classifyBrowserHostScope(parsed.href);
  if (
    allowLoopbackHttp &&
    hostScope.scope === "loopback" &&
    (parsed.protocol === "http:" || parsed.protocol === "https:")
  ) {
    return parsed.href;
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Update feed URL must use HTTPS");
  }
  if (hostScope.scope !== "public") {
    throw new Error("Update feed URL must not target private, loopback, or metadata hosts");
  }
  return parsed.href;
}

export function parseUpdateManifest(raw: unknown): UpdateFeedManifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid update manifest payload");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.version !== "string" || !parseSemver(obj.version)) {
    throw new Error("Invalid update manifest version");
  }
  if (typeof obj.releaseDate !== "string" || !obj.releaseDate.trim()) {
    throw new Error("Invalid update manifest releaseDate");
  }
  if (!obj.platforms || typeof obj.platforms !== "object" || Array.isArray(obj.platforms)) {
    throw new Error("Invalid update manifest platforms");
  }
  const platforms: Record<string, UpdatePlatformAsset> = {};
  for (const [key, val] of Object.entries(obj.platforms as Record<string, unknown>)) {
    if (!val || typeof val !== "object" || Array.isArray(val)) continue;
    const item = val as Record<string, unknown>;
    if (typeof item.url !== "string" || typeof item.sha256 !== "string" || !SHA256_RE.test(item.sha256)) {
      continue;
    }
    const size =
      typeof item.size === "number" && Number.isFinite(item.size) && item.size >= 0 ? item.size : 0;
    platforms[key] = {
      url: item.url,
      sha256: item.sha256.toLowerCase(),
      size,
    };
  }
  return {
    version: obj.version.trim(),
    releaseDate: obj.releaseDate.trim(),
    ...(typeof obj.notes === "string" ? { notes: obj.notes.slice(0, 8000) } : {}),
    platforms,
  };
}

export class AppAutoUpdater {
  private readonly currentVersion: string;
  private readonly dataDir: string;
  private readonly feedUrl: string | null;
  private readonly publicKey: string | null;
  private readonly platformKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly lookupImpl?: (hostname: string) => Promise<Array<{ address: string }>>;
  private readonly allowLoopbackHttp: boolean;
  private status: AppUpdaterStatus;
  private latestAsset: UpdatePlatformAsset | null = null;
  private inFlightCheck: Promise<AppUpdaterStatus> | null = null;
  private activeAbortController: AbortController | null = null;

  constructor(options: AppAutoUpdaterOptions) {
    this.currentVersion = options.currentVersion;
    this.dataDir = options.dataDir;
    this.feedUrl = options.feedUrl?.trim() || null;
    this.publicKey = options.publicKey?.trim() || null;
    this.platformKey = options.platformKey ?? `${process.platform}-${process.arch}`;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.lookupImpl = options.lookupImpl;
    this.allowLoopbackHttp = Boolean(options.allowLoopbackHttp);
    this.status = {
      state: "idle",
      currentVersion: this.currentVersion,
    };
  }

  private async assertPublicUpdateHost(urlStr: string): Promise<void> {
    const parsed = new URL(urlStr);
    const scope = classifyBrowserHostScope(parsed.href).scope;
    if (this.allowLoopbackHttp && scope === "loopback") return;
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (isIP(host) !== 0) {
      if (isPrivateOrReservedIp(host)) {
        throw new Error("Update feed URL resolved to a non-public IP address");
      }
      return;
    }
    const lookup =
      this.lookupImpl ??
      (this.fetchImpl === globalThis.fetch
        ? (h: string) => dnsLookup(h, { all: true, verbatim: true })
        : null);
    if (!lookup) return;
    const addrs = await lookup(host);
    if (!addrs.length || addrs.some((a) => isPrivateOrReservedIp(a.address))) {
      throw new Error("Update feed URL resolved to a non-public IP address");
    }
  }

  getStatus(): AppUpdaterStatus {
    return { ...this.status };
  }

  abort(): void {
    this.activeAbortController?.abort(new Error("Updater aborted"));
    this.activeAbortController = null;
  }

  private createManagedSignal(callerSignal?: AbortSignal): {
    signal: AbortSignal;
    cleanup: () => void;
  } {
    const controller = new AbortController();
    this.activeAbortController = controller;
    const onCallerAbort = () => controller.abort(callerSignal?.reason);
    if (callerSignal) {
      if (callerSignal.aborted) controller.abort(callerSignal.reason);
      else callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
    return {
      signal: controller.signal,
      cleanup: () => {
        callerSignal?.removeEventListener("abort", onCallerAbort);
        if (this.activeAbortController === controller) {
          this.activeAbortController = null;
        }
      },
    };
  }

  async checkForUpdates(signal?: AbortSignal): Promise<AppUpdaterStatus> {
    if (this.status.state === "downloading") {
      return this.getStatus();
    }
    if (this.inFlightCheck) {
      return this.inFlightCheck;
    }
    if (!this.feedUrl) {
      this.status = {
        state: "idle",
        currentVersion: this.currentVersion,
      };
      return this.getStatus();
    }
    if (!this.publicKey && !this.allowLoopbackHttp) {
      this.latestAsset = null;
      this.status = {
        state: "error",
        currentVersion: this.currentVersion,
        checkedAt: new Date().toISOString(),
        error: "Update feed Ed25519 public key is not configured",
      };
      return this.getStatus();
    }
    this.status = {
      state: "checking",
      currentVersion: this.currentVersion,
    };
    const managed = this.createManagedSignal(signal);
    const work = (async () => {
      try {
        const safeUrl = validateUpdateFeedUrl(this.feedUrl!, this.allowLoopbackHttp);
        await this.assertPublicUpdateHost(safeUrl);
        const res = await this.fetchImpl(safeUrl, { signal: managed.signal, redirect: "error" });
        if (!res.ok) {
          throw new Error(`Update check failed with HTTP ${res.status}`);
        }
        const rawText = await readResponseTextCapped(res, MAX_MANIFEST_BYTES);
        if (this.publicKey) {
          let sigB64 = res.headers.get("x-veloom-signature")?.trim() ?? "";
          if (!sigB64) {
            const sigUrlObj = new URL(safeUrl);
            sigUrlObj.pathname = `${sigUrlObj.pathname}.sig`;
            const sigUrl = validateUpdateFeedUrl(sigUrlObj.toString(), this.allowLoopbackHttp);
            await this.assertPublicUpdateHost(sigUrl);
            const sigRes = await this.fetchImpl(sigUrl, { signal: managed.signal, redirect: "error" });
            if (!sigRes.ok) {
              throw new Error(`Update manifest signature missing or unreachable (HTTP ${sigRes.status})`);
            }
            sigB64 = (await readResponseTextCapped(sigRes, MAX_SIGNATURE_BYTES)).trim();
          }
          if (!sigB64 || !verifyManifestSignature(rawText, sigB64, this.publicKey)) {
            throw new Error("Update manifest Ed25519 signature verification failed");
          }
        }
        const json = JSON.parse(rawText) as unknown;
        const manifest = parseUpdateManifest(json);
        const checkedAt = new Date().toISOString();
        const asset = manifest.platforms[this.platformKey] ?? null;
        if (compareSemver(manifest.version, this.currentVersion) > 0) {
          if (!asset) {
            this.latestAsset = null;
            this.status = {
              state: "error",
              currentVersion: this.currentVersion,
              availableVersion: manifest.version,
              releaseDate: manifest.releaseDate,
              checkedAt,
              error: `No update package available for platform ${this.platformKey}`,
            };
            return this.getStatus();
          }
          const safeAsset = validateUpdateFeedUrl(asset.url, this.allowLoopbackHttp);
          await this.assertPublicUpdateHost(safeAsset);
          this.latestAsset = asset;
          this.status = {
            state: "available",
            currentVersion: this.currentVersion,
            availableVersion: manifest.version,
            releaseDate: manifest.releaseDate,
            notes: manifest.notes,
            checkedAt,
          };
        } else {
          this.latestAsset = null;
          this.status = {
            state: "up_to_date",
            currentVersion: this.currentVersion,
            checkedAt,
          };
        }
        return this.getStatus();
      } catch (err) {
        this.latestAsset = null;
        this.status = {
          state: "error",
          currentVersion: this.currentVersion,
          checkedAt: new Date().toISOString(),
          error: err instanceof Error ? err.message : String(err),
        };
        return this.getStatus();
      } finally {
        managed.cleanup();
        this.inFlightCheck = null;
      }
    })();
    this.inFlightCheck = work;
    return work;
  }

  async downloadAvailableUpdate(signal?: AbortSignal): Promise<AppUpdaterStatus> {
    const canDownload =
      (this.status.state === "available" || this.status.state === "error") &&
      Boolean(this.latestAsset) &&
      Boolean(this.status.availableVersion);
    if (!canDownload || !this.latestAsset || !this.status.availableVersion) {
      return this.getStatus();
    }
    const version = this.status.availableVersion;
    const asset = this.latestAsset;
    const safeAssetUrl = validateUpdateFeedUrl(asset.url, this.allowLoopbackHttp);
    this.status = {
      ...this.status,
      state: "downloading",
      error: undefined,
    };
    const safeVersion = version.replace(/[^0-9A-Za-z._-]/g, "_");
    const updateDir = join(this.dataDir, "updates", safeVersion);
    await mkdir(updateDir, { recursive: true });
    const parsed = new URL(safeAssetUrl);
    const rawBase = basename(parsed.pathname || "").replace(/[^0-9A-Za-z._-]/g, "_");
    const safeName = !rawBase || /^\.+$/.test(rawBase) ? `veloom-${safeVersion}.bin` : rawBase;
    const tempPath = join(updateDir, `${safeName}.tmp`);
    const finalPath = join(updateDir, safeName);
    const managed = this.createManagedSignal(signal);
    try {
      await this.assertPublicUpdateHost(safeAssetUrl);
      const res = await this.fetchImpl(safeAssetUrl, { signal: managed.signal, redirect: "error" });
      if (!res.ok) throw new Error(`Update download failed with HTTP ${res.status}`);
      const declaredLen = Number(res.headers.get("content-length") ?? "0");
      if (Number.isFinite(declaredLen) && declaredLen > MAX_DOWNLOAD_BYTES) {
        await res.body?.cancel().catch(() => {});
        throw new Error("Update payload size out of bounds");
      }
      if (asset.size > 0 && declaredLen > asset.size) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`Update payload size mismatch (expected ${asset.size}, got ${declaredLen})`);
      }
      const hash = createHash("sha256");
      let totalBytes = 0;
      if (res.body) {
        const out = createWriteStream(tempPath, { mode: 0o600 });
        let streamErr: Error | null = null;
        const onStreamErr = (err: Error) => {
          streamErr = err;
        };
        out.on("error", onStreamErr);
        const reader = res.body.getReader();
        try {
          while (true) {
            if (streamErr) throw streamErr;
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            totalBytes += value.byteLength;
            if (totalBytes > MAX_DOWNLOAD_BYTES) {
              throw new Error("Update payload size out of bounds");
            }
            const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
            hash.update(buf);
            if (!out.write(buf)) {
              await new Promise<void>((resDrain, rejDrain) => {
                const cleanup = () => {
                  out.off("drain", onDrain);
                  out.off("error", onDrainErr);
                };
                const onDrain = () => {
                  cleanup();
                  resDrain();
                };
                const onDrainErr = (err: Error) => {
                  cleanup();
                  rejDrain(err);
                };
                out.once("drain", onDrain);
                out.once("error", onDrainErr);
              });
            }
          }
          if (streamErr) throw streamErr;
          await new Promise<void>((resEnd, rejEnd) => {
            const cleanup = () => {
              out.off("finish", onFinish);
              out.off("error", onEndErr);
            };
            const onFinish = () => {
              cleanup();
              resEnd();
            };
            const onEndErr = (err: Error) => {
              cleanup();
              rejEnd(err);
            };
            out.once("finish", onFinish);
            out.once("error", onEndErr);
            out.end();
          });
          out.off("error", onStreamErr);
        } catch (err) {
          await reader.cancel().catch(() => {});
          out.on("error", () => {});
          out.off("error", onStreamErr);
          await new Promise<void>((resClose) => {
            if (out.closed || out.destroyed) {
              resClose();
              return;
            }
            out.once("close", resClose);
            out.destroy();
          });
          throw err;
        } finally {
          try {
            reader.releaseLock();
          } catch {
            // ignore
          }
        }
      } else {
        const buf = Buffer.from(await res.arrayBuffer());
        totalBytes = buf.byteLength;
        if (totalBytes === 0 || totalBytes > MAX_DOWNLOAD_BYTES) {
          throw new Error("Update payload size out of bounds");
        }
        hash.update(buf);
        await writeFile(tempPath, buf, { mode: 0o600 });
      }
      if (totalBytes === 0 || totalBytes > MAX_DOWNLOAD_BYTES) {
        throw new Error("Update payload size out of bounds");
      }
      const actualHash = hash.digest("hex").toLowerCase();
      if (actualHash !== asset.sha256.toLowerCase()) {
        await moveToSystemTrash(tempPath).catch(() => {});
        throw new Error("Update SHA-256 verification failed");
      }
      if (asset.size > 0 && totalBytes !== asset.size) {
        await moveToSystemTrash(tempPath).catch(() => {});
        throw new Error(`Update payload size mismatch (expected ${asset.size}, got ${totalBytes})`);
      }
      await atomicReplaceFile(tempPath, finalPath);
      this.status = {
        ...this.status,
        state: "downloaded",
        downloadedPath: finalPath,
      };
      return this.getStatus();
    } catch (err) {
      await moveToSystemTrash(tempPath).catch(() => {});
      this.status = {
        ...this.status,
        state: "error",
        error: err instanceof Error ? err.message : String(err),
      };
      return this.getStatus();
    } finally {
      managed.cleanup();
    }
  }
}
