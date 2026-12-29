import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, isAbsolute, join, resolve } from "node:path";
import { isBlockedCliProviderId } from "@veloom/shared/BlockedProviders.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type { ImageStorageScope, ToolCallImagePreview } from "@veloom/shared/Types.js";
import { saveImageAssetToProject } from "./DocumentPromptCompiler.js";
import {
  isContainedInside,
  isRealPathContainedInside,
  isSafeProviderDotDirId,
} from "./StdioMcpPathResolver.js";

export const MAX_TOOL_SCREENSHOTS_PER_TURN = 12;
export const MAX_TOOL_SCREENSHOT_BYTES = 2 * 1024 * 1024;
export const MAX_TURN_SCREENSHOT_TOTAL_BYTES = 12 * 1024 * 1024;
const MAX_PREVIEW_READ_BYTES = 15 * 1024 * 1024;
const DEFAULT_PRUNE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const RASTER_EXT_BY_MIME: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

const RASTER_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const DATA_URL_RASTER_RE = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export interface CliScreenshotEnvOptions {
  dataDir: string;
  homeDir?: string;
  codexHome?: string;
}

export interface TurnScreenshotBudget {
  count: number;
  totalBytes: number;
}

export function createTurnScreenshotBudget(): TurnScreenshotBudget {
  return { count: 0, totalBytes: 0 };
}

function sanitizePathToken(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^\.+|\.+$/g, "")
    .slice(0, 64);
  return cleaned || fallback;
}

function resolveCodexHomeForMedia(opts: CliScreenshotEnvOptions): string {
  const home = opts.homeDir ?? homedir();
  return resolve(opts.codexHome || process.env.CODEX_HOME || join(home, ".codex"));
}

/**
 * Resolves the isolated intermediate screenshot root for a CLI provider.
 * Intermediate tool screenshots live in the CLI tool's own default `tmp/veloom-screenshots/`
 * directory (outside the user's project workspace and outside SQLite) so they never pollute
 * project files or bloat the database, while also avoiding vendor config mtime churn.
 */
export function resolveCliScreenshotBaseDir(providerId: string, opts: CliScreenshotEnvOptions): string {
  const home = resolve(opts.homeDir ?? homedir());
  const cleanId = providerId.trim().toLowerCase();
  if (cleanId === "codex") {
    return join(resolveCodexHomeForMedia(opts), "tmp", "veloom-screenshots");
  }
  if (cleanId === "antigravity") {
    return join(home, ".gemini", "antigravity-cli", "tmp", "veloom-screenshots");
  }
  if (!cleanId.startsWith("api:") && !isBlockedCliProviderId(cleanId) && isSafeProviderDotDirId(cleanId)) {
    return join(home, `.${cleanId}`, "tmp", "veloom-screenshots");
  }
  return join(resolve(opts.dataDir), "cli-media", sanitizePathToken(cleanId, "default"));
}

export function resolveFallbackCliMediaBaseDir(providerId: string, opts: CliScreenshotEnvOptions): string {
  return join(resolve(opts.dataDir), "cli-media", sanitizePathToken(providerId.toLowerCase(), "default"));
}

export function resolveCliScreenshotSessionDir(
  providerId: string,
  sessionId: string,
  opts: CliScreenshotEnvOptions
): string {
  return join(resolveCliScreenshotBaseDir(providerId, opts), sanitizePathToken(sessionId, "session"));
}

export async function extractCliScreenshotSessionId(
  targetPath: string,
  opts: CliScreenshotEnvOptions
): Promise<string | null> {
  if (!targetPath || !isAbsolute(targetPath)) return null;
  const realTarget = await realpath(targetPath).catch(() => null);
  if (!realTarget) return null;

  // <dataDir>/cli-media/<provider>/<sessionId>/<file>
  const cliMediaRoot = join(resolve(opts.dataDir), "cli-media");
  if (await isRealPathContainedInside(cliMediaRoot, realTarget)) {
    const realRoot = await realpath(cliMediaRoot).catch(() => cliMediaRoot);
    const parts = realTarget
      .slice(realRoot.length)
      .replace(/^[/\\]+/, "")
      .split(/[/\\]+/);
    return parts.length >= 3 ? (parts[1] ?? null) : null;
  }

  // <codexHome>/tmp/veloom-screenshots/<sessionId>/<file> or ~/.gemini/antigravity-cli/tmp/veloom-screenshots/<sessionId>/<file>
  const screenshotRoots = [
    join(resolveCodexHomeForMedia(opts), "tmp", "veloom-screenshots"),
    join(resolve(opts.homeDir ?? homedir()), ".gemini", "antigravity-cli", "tmp", "veloom-screenshots"),
  ];
  for (const root of screenshotRoots) {
    if (await isRealPathContainedInside(root, realTarget)) {
      const realRoot = await realpath(root).catch(() => root);
      const parts = realTarget
        .slice(realRoot.length)
        .replace(/^[/\\]+/, "")
        .split(/[/\\]+/);
      return parts.length >= 2 ? (parts[0] ?? null) : null;
    }
  }

  // Generic ~/.<safeProvider>/tmp/veloom-screenshots/<sessionId>/<file>
  const realHome = await realpath(opts.homeDir ?? homedir()).catch(() => resolve(opts.homeDir ?? homedir()));
  if (isContainedInside(realHome, realTarget)) {
    const parts = realTarget
      .slice(realHome.length)
      .replace(/^[/\\]+/, "")
      .split(/[/\\]+/);
    if (
      parts.length >= 5 &&
      parts[0]?.startsWith(".") &&
      !isBlockedCliProviderId(parts[0].slice(1)) &&
      isSafeProviderDotDirId(parts[0].slice(1)) &&
      parts[1] === "tmp" &&
      parts[2] === "veloom-screenshots"
    ) {
      return parts[3] ?? null;
    }
  }
  return null;
}

export async function isPathInsideCliScreenshotRoots(
  targetPath: string,
  opts: CliScreenshotEnvOptions
): Promise<boolean> {
  if (!targetPath || !isAbsolute(targetPath)) return false;
  const realTarget = await realpath(targetPath).catch(() => null);
  if (!realTarget) return false;

  const explicitRoots = [
    join(resolve(opts.dataDir), "cli-media"),
    join(resolveCodexHomeForMedia(opts), "tmp", "veloom-screenshots"),
    join(resolve(opts.homeDir ?? homedir()), ".gemini", "antigravity-cli", "tmp", "veloom-screenshots"),
  ];
  for (const root of explicitRoots) {
    if (await isRealPathContainedInside(root, realTarget)) {
      return true;
    }
  }

  // Also allow generic CLI providers `~/.<safeProvider>/tmp/veloom-screenshots/...`
  const realHome = await realpath(opts.homeDir ?? homedir()).catch(() => resolve(opts.homeDir ?? homedir()));
  if (isContainedInside(realHome, realTarget)) {
    const rel = realTarget.slice(realHome.length).replace(/^[/\\]+/, "");
    const parts = rel.split(/[/\\]+/);
    if (
      parts.length >= 4 &&
      parts[0]?.startsWith(".") &&
      !isBlockedCliProviderId(parts[0].slice(1)) &&
      isSafeProviderDotDirId(parts[0].slice(1)) &&
      parts[1] === "tmp" &&
      parts[2] === "veloom-screenshots"
    ) {
      return true;
    }
  }
  return false;
}

function decodeRasterPayload(input: {
  mimeType?: string;
  dataBase64?: string;
  url?: string;
}): { bytes: Buffer; mimeType: string; ext: string } | null {
  let mime = (input.mimeType || "").trim().toLowerCase();
  let b64 = (input.dataBase64 || "").trim();

  if (!b64 && input.url) {
    const match = DATA_URL_RASTER_RE.exec(input.url.trim());
    if (!match) return null;
    mime = match[1]!.toLowerCase();
    b64 = match[2]!.replace(/\s+/g, "");
  } else if (b64.toLowerCase().startsWith("data:")) {
    const match = DATA_URL_RASTER_RE.exec(b64);
    if (!match) return null;
    mime = match[1]!.toLowerCase();
    b64 = match[2]!.replace(/\s+/g, "");
  } else {
    b64 = b64.replace(/\s+/g, "");
  }

  if (!mime) mime = "image/png";
  if (mime === "image/jpg") mime = "image/jpeg";
  const ext = RASTER_EXT_BY_MIME[mime];
  if (!ext || !b64 || b64.length % 4 === 1 || !STRICT_BASE64_RE.test(b64)) {
    return null;
  }

  const estimatedBytes = Math.floor((b64.length * 3) / 4);
  if (estimatedBytes <= 0 || estimatedBytes > MAX_TOOL_SCREENSHOT_BYTES) {
    return null;
  }

  const bytes = Buffer.from(b64, "base64");
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_TOOL_SCREENSHOT_BYTES) {
    return null;
  }
  return { bytes, mimeType: mime, ext };
}

async function writeToDirWithFallback(
  primaryDir: string,
  fallbackDir: string,
  fileName: string,
  bytes: Buffer
): Promise<string> {
  try {
    await mkdir(primaryDir, { recursive: true });
    const target = join(primaryDir, fileName);
    await writeFile(target, bytes);
    return target;
  } catch {
    await mkdir(fallbackDir, { recursive: true });
    const target = join(fallbackDir, fileName);
    await writeFile(target, bytes);
    return target;
  }
}

/**
 * Materializes intermediate tool output screenshots into the CLI tool's default isolated
 * temp directory (never into the project folder, never storing base64 in SQLite).
 */
export async function materializeToolImagesToCliDir(params: {
  providerId: string;
  sessionId: string;
  images: ReadonlyArray<ToolCallImagePreview>;
  budget: TurnScreenshotBudget;
  envOptions: CliScreenshotEnvOptions;
}): Promise<ToolCallImagePreview[]> {
  const out: ToolCallImagePreview[] = [];
  const primaryDir = resolveCliScreenshotSessionDir(params.providerId, params.sessionId, params.envOptions);
  const fallbackDir = join(
    resolveFallbackCliMediaBaseDir(params.providerId, params.envOptions),
    sanitizePathToken(params.sessionId, "session")
  );

  for (const img of params.images) {
    if (params.budget.count >= MAX_TOOL_SCREENSHOTS_PER_TURN) break;
    if (img.localPath && !img.dataBase64) {
      out.push({
        mimeType: img.mimeType,
        localPath: img.localPath,
        relativePath: img.relativePath,
        byteSize: img.byteSize,
        storageScope: img.storageScope ?? "cli_temp",
        ...(img.alt ? { alt: img.alt } : {}),
      });
      continue;
    }

    const decoded = decodeRasterPayload(img);
    if (!decoded) continue;
    if (params.budget.totalBytes + decoded.bytes.byteLength > MAX_TURN_SCREENSHOT_TOTAL_BYTES) {
      continue;
    }

    const hash12 = createHash("sha256").update(decoded.bytes).digest("hex").slice(0, 12);
    const fileName = `shot-${hash12}${decoded.ext}`;
    try {
      const localPath = await writeToDirWithFallback(primaryDir, fallbackDir, fileName, decoded.bytes);
      params.budget.count += 1;
      params.budget.totalBytes += decoded.bytes.byteLength;
      out.push({
        mimeType: decoded.mimeType,
        localPath,
        byteSize: decoded.bytes.byteLength,
        storageScope: "cli_temp",
        ...(img.alt ? { alt: img.alt } : {}),
      });
    } catch {
      // Fail-open: never break the turn if disk write fails
    }
  }
  return out;
}

/**
 * Materializes a conversation-visible image block (explicitly shown to the user in chat)
 * into the project folder (`assets/`), storing only a path reference in SQLite (never base64).
 */
export async function materializeConversationImageToProject(params: {
  providerId: string;
  sessionId: string;
  projectRoot: string | null;
  mimeType?: string;
  dataBase64?: string;
  url?: string;
  alt?: string;
  envOptions: CliScreenshotEnvOptions;
  assertInsideProject?: (targetPath: string, projectRoot: string, allowMissing?: boolean) => Promise<string>;
  onProjectFileWritten?: (absPath: string) => void;
}): Promise<{
  mimeType: string;
  localPath: string;
  relativePath?: string;
  byteSize: number;
  storageScope: ImageStorageScope;
  alt?: string;
} | null> {
  const decoded = decodeRasterPayload(params);
  if (!decoded) return null;

  if (params.projectRoot && params.assertInsideProject) {
    try {
      const saved = await saveImageAssetToProject({
        projectRoot: params.projectRoot,
        fileName: `chat-screenshot${decoded.ext}`,
        mimeType: decoded.mimeType,
        dataBase64: decoded.bytes.toString("base64"),
        assertInsideProject: params.assertInsideProject,
      });
      params.onProjectFileWritten?.(saved.path);
      return {
        mimeType: decoded.mimeType,
        localPath: saved.path,
        relativePath: saved.relativePath,
        byteSize: decoded.bytes.byteLength,
        storageScope: "project",
        ...(params.alt ? { alt: params.alt } : {}),
      };
    } catch {
      // Fall back to isolated CLI temp dir if project folder isn't writable
    }
  }

  const hash12 = createHash("sha256").update(decoded.bytes).digest("hex").slice(0, 12);
  const primaryDir = resolveCliScreenshotSessionDir(params.providerId, params.sessionId, params.envOptions);
  const fallbackDir = join(
    resolveFallbackCliMediaBaseDir(params.providerId, params.envOptions),
    sanitizePathToken(params.sessionId, "session")
  );
  const localPath = await writeToDirWithFallback(
    primaryDir,
    fallbackDir,
    `chat-${hash12}${decoded.ext}`,
    decoded.bytes
  );
  return {
    mimeType: decoded.mimeType,
    localPath,
    byteSize: decoded.bytes.byteLength,
    storageScope: "cli_temp",
    ...(params.alt ? { alt: params.alt } : {}),
  };
}

/**
 * Promotes an intermediate CLI screenshot into the user's project folder upon explicit user action.
 */
export async function promoteCliScreenshotToProject(params: {
  sourcePath: string;
  projectRoot: string;
  fileName?: string;
  envOptions: CliScreenshotEnvOptions;
  assertInsideProject: (targetPath: string, projectRoot: string, allowMissing?: boolean) => Promise<string>;
  onProjectFileWritten?: (absPath: string) => void;
}): Promise<{ path: string; relativePath: string; markdownPath: string }> {
  const inCliTemp = await isPathInsideCliScreenshotRoots(params.sourcePath, params.envOptions);
  let safeSource: string;
  if (inCliTemp) {
    safeSource = await realpath(params.sourcePath);
  } else {
    safeSource = await params.assertInsideProject(params.sourcePath, params.projectRoot);
  }
  const ext = extname(safeSource).toLowerCase();
  const mimeType = RASTER_MIME_BY_EXT[ext];
  if (!mimeType) {
    throw new Error("仅支持将 PNG、JPEG、WebP 或 GIF 截图保存到项目文件夹");
  }
  const info = await stat(safeSource);
  if (!info.isFile() || info.size === 0 || info.size > MAX_PREVIEW_READ_BYTES) {
    throw new Error("截图文件无效或超过大小上限");
  }
  const bytes = await readFile(safeSource);
  const saved = await saveImageAssetToProject({
    projectRoot: params.projectRoot,
    fileName: params.fileName?.trim() || `screenshot-${Date.now()}${ext}`,
    mimeType,
    dataBase64: bytes.toString("base64"),
    assertInsideProject: params.assertInsideProject,
  });
  params.onProjectFileWritten?.(saved.path);
  return saved;
}

export async function readCliScreenshotDataUrl(
  filePath: string,
  envOptions: CliScreenshotEnvOptions
): Promise<{ dataUrl: string; size: number; mimeType: string } | null> {
  if (!(await isPathInsideCliScreenshotRoots(filePath, envOptions))) return null;
  const safePath = await realpath(filePath);
  const ext = extname(safePath).toLowerCase();
  const mimeType = RASTER_MIME_BY_EXT[ext];
  if (!mimeType) {
    throw new Error("仅支持预览 PNG、JPEG、WebP 或 GIF 光栅截图");
  }
  const info = await stat(safePath);
  if (!info.isFile() || info.size > MAX_PREVIEW_READ_BYTES) {
    throw new Error("截图超过 15 MB 预览上限");
  }
  const buf = await readFile(safePath);
  return {
    dataUrl: `data:${mimeType};base64,${buf.toString("base64")}`,
    size: info.size,
    mimeType,
  };
}

export async function cleanupSessionCliScreenshots(
  providerId: string | null | undefined,
  sessionId: string,
  envOptions: CliScreenshotEnvOptions
): Promise<void> {
  const safeSession = sanitizePathToken(sessionId, "session");
  const candidates = new Set<string>();
  const providerIds = providerId ? [providerId] : ["codex", "antigravity"];
  for (const pid of providerIds) {
    if (isBlockedCliProviderId(pid)) continue;
    candidates.add(join(resolveCliScreenshotBaseDir(pid, envOptions), safeSession));
    candidates.add(join(resolveFallbackCliMediaBaseDir(pid, envOptions), safeSession));
  }
  await Promise.all([...candidates].map((dir) => moveToSystemTrash(dir).catch(() => {})));
}

async function getDirLatestActivityMs(dirPath: string): Promise<number> {
  const dirInfo = await stat(dirPath).catch(() => null);
  let latest = dirInfo ? dirInfo.mtimeMs : 0;
  const children = await readdir(dirPath, { withFileTypes: true }).catch(() => []);
  for (const child of children) {
    const info = await stat(join(dirPath, child.name)).catch(() => null);
    if (info && info.mtimeMs > latest) latest = info.mtimeMs;
  }
  return latest;
}

export async function pruneExpiredCliScreenshots(
  envOptions: CliScreenshotEnvOptions,
  maxAgeMs = DEFAULT_PRUNE_MAX_AGE_MS
): Promise<void> {
  const cutoff = Date.now() - maxAgeMs;
  const sessionRoots = [
    join(resolveCodexHomeForMedia(envOptions), "tmp", "veloom-screenshots"),
    join(resolve(envOptions.homeDir ?? homedir()), ".gemini", "antigravity-cli", "tmp", "veloom-screenshots"),
  ];

  // Fallback `<dataDir>/cli-media` is nested two levels deep: `<providerId>/<sessionId>`
  const fallbackBase = join(resolve(envOptions.dataDir), "cli-media");
  const providerDirs = await readdir(fallbackBase, { withFileTypes: true }).catch(() => []);
  for (const pEntry of providerDirs) {
    if (pEntry.isDirectory()) {
      sessionRoots.push(join(fallbackBase, pEntry.name));
    }
  }

  for (const root of sessionRoots) {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = join(root, entry.name);
      const latestMs = await getDirLatestActivityMs(full);
      if (latestMs > 0 && latestMs < cutoff) {
        await moveToSystemTrash(full).catch(() => {});
      }
    }
  }
}
