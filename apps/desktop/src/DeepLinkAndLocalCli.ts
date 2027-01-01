import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { normalizePathForCompare } from "@veloom/shared/WinFsHelpers.js";

export const MAX_DEEP_LINK_URL_BYTES = 8 * 1024;
export const MAX_DEEP_LINK_PROMPT_CHARS = 4_000;
export const MAX_LOCAL_CLI_FRAME_BYTES = 16 * 1024;

export type VeloomDeepLinkAction =
  | { type: "open"; project: string }
  | { type: "chat"; prompt: string; project?: string }
  | { type: "file"; path: string }
  | { type: "loomi"; popup?: boolean };

const SENSITIVE_PATH_SEGMENT_RE =
  /(?:^|[\\/])(?:\.env(?:\..+)?|\.ssh|\.aws|\.gnupg|id_rsa|id_ed25519|credentials\.json|\.npmrc|\.pypirc)(?:$|[\\/])/i;

export function parseVeloomDeepLink(rawUrl: string): VeloomDeepLinkAction | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || Buffer.byteLength(trimmed, "utf8") > MAX_DEEP_LINK_URL_BYTES) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "veloom:") return null;
  const host = (parsed.hostname || "").toLowerCase();
  if (parsed.pathname && parsed.pathname !== "/") return null;

  if (host === "loomi") {
    const mode = (parsed.searchParams.get("mode") ?? "").trim().toLowerCase();
    if (mode === "popup") return { type: "loomi", popup: true };
    if (mode) return null;
    return { type: "loomi" };
  }
  if (host === "open") {
    const project = (parsed.searchParams.get("project") ?? "").trim();
    if (!project || project.length > 256 || project.includes("\0")) return null;
    return { type: "open", project };
  }
  if (host === "chat") {
    const prompt = (parsed.searchParams.get("prompt") ?? "").trim();
    if (!prompt || prompt.length > MAX_DEEP_LINK_PROMPT_CHARS || prompt.includes("\0")) return null;
    const project = (parsed.searchParams.get("project") ?? "").trim();
    if (project && (project.length > 256 || project.includes("\0"))) return null;
    return project ? { type: "chat", prompt, project } : { type: "chat", prompt };
  }
  if (host === "file") {
    const rawPath = (parsed.searchParams.get("path") ?? "").trim();
    if (!rawPath || rawPath.length > 4096 || rawPath.includes("\0")) return null;
    const normalized = normalize(rawPath).replaceAll("\\", "/");
    if (normalized.split("/").includes("..") || rawPath.split(/[\\/]/).includes("..")) return null;
    if (SENSITIVE_PATH_SEGMENT_RE.test(rawPath) || SENSITIVE_PATH_SEGMENT_RE.test(normalized)) return null;
    return { type: "file", path: rawPath };
  }
  return null;
}

export function resolveLocalCliEndpoint(dataDir: string, platform = process.platform): string {
  if (platform === "win32") {
    const normalized = normalizePathForCompare(dataDir, "win32");
    const hash = createHash("sha256").update(normalized).digest("hex").slice(0, 16);
    return `\\\\.\\pipe\\veloom-cli-${hash}`;
  }
  const normalized = normalizePathForCompare(dataDir, platform);
  const hash8 = createHash("sha256").update(normalized).digest("hex").slice(0, 8);
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  return join(tmpdir(), `veloom-${uid}-${hash8}`, "cli.sock");
}

export function resolveLocalCliTokenPath(dataDir: string): string {
  return join(dataDir, "veloom-cli.token");
}

function verifyBearerToken(expected: string, actual: unknown): boolean {
  if (typeof actual !== "string") return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

export interface LocalCliCommandRequest {
  token: string;
  command: "ping" | "status" | "deep-link";
  url?: string;
}

export interface LocalCliCommandResponse {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: string;
}

export class LocalCliSocketServer {
  private readonly dataDir: string;
  private readonly endpoint: string;
  private readonly tokenPath: string;
  private readonly onDeepLink: (action: VeloomDeepLinkAction) => void;
  private readonly getStatus: () => Record<string, unknown>;
  private server: Server | null = null;
  private token: string | null = null;
  private readonly activeSockets = new Set<Socket>();

  constructor(params: {
    dataDir: string;
    onDeepLink: (action: VeloomDeepLinkAction) => void;
    getStatus: () => Record<string, unknown>;
  }) {
    this.dataDir = params.dataDir;
    this.endpoint = resolveLocalCliEndpoint(params.dataDir);
    this.tokenPath = resolveLocalCliTokenPath(params.dataDir);
    this.onDeepLink = params.onDeepLink;
    this.getStatus = params.getStatus;
  }

  getEndpoint(): string {
    return this.endpoint;
  }

  private async probeSocketActive(socketPath: string): Promise<"active" | "stale" | "missing"> {
    return await new Promise((resolve) => {
      const probe = connect(socketPath);
      const timer = setTimeout(() => {
        probe.destroy();
        resolve("stale");
      }, 300);
      timer.unref?.();
      probe.once("connect", () => {
        clearTimeout(timer);
        probe.destroy();
        resolve("active");
      });
      probe.once("error", (err: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        probe.destroy();
        resolve(err.code === "ENOENT" ? "missing" : "stale");
      });
    });
  }

  private async quarantineStaleSocket(socketPath: string): Promise<void> {
    const stalePath = join(dirname(socketPath), "cli.stale.sock");
    await rename(socketPath, stalePath).catch(() => {});
  }

  async start(): Promise<{ endpoint: string; tokenPath: string }> {
    if (this.server) return { endpoint: this.endpoint, tokenPath: this.tokenPath };
    await mkdir(this.dataDir, { recursive: true });
    const existingToken = await readFile(this.tokenPath, "utf8").catch(() => "");
    const token = /^[a-f0-9]{64}$/i.test(existingToken.trim())
      ? existingToken.trim()
      : randomBytes(32).toString("hex");
    await writeFile(this.tokenPath, `${token}\n`, { mode: 0o600 });
    await chmod(this.tokenPath, 0o600).catch(() => {});
    this.token = token;

    if (process.platform !== "win32") {
      const socketDir = dirname(this.endpoint);
      await mkdir(socketDir, { recursive: true, mode: 0o700 });
      await chmod(socketDir, 0o700).catch(() => {});
      const state = await this.probeSocketActive(this.endpoint);
      if (state === "active") {
        const err = new Error(`Local CLI socket already active at ${this.endpoint}`) as NodeJS.ErrnoException;
        err.code = "EADDRINUSE";
        throw err;
      }
      if (state === "stale") {
        await this.quarantineStaleSocket(this.endpoint);
      }
    }

    const server = createServer((socket) => this.handleSocket(socket));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.endpoint, () => {
        server.off("error", reject);
        resolve();
      });
    });
    if (process.platform !== "win32") {
      await chmod(this.endpoint, 0o600).catch(() => {});
    }
    this.server = server;
    return { endpoint: this.endpoint, tokenPath: this.tokenPath };
  }

  private handleSocket(socket: Socket): void {
    this.activeSockets.add(socket);
    socket.once("close", () => this.activeSockets.delete(socket));
    socket.on("error", () => socket.destroy());
    let buffer = "";
    let settled = false;
    const reply = (payload: LocalCliCommandResponse, destroyAfter = false) => {
      if (settled || socket.destroyed) return;
      settled = true;
      socket.end(`${JSON.stringify(payload)}\n`);
      if (destroyAfter) socket.destroy();
    };
    socket.setTimeout(3000, () => {
      reply({ ok: false, error: "timeout" }, true);
    });
    socket.on("data", (chunk) => {
      if (settled) return;
      buffer += chunk.toString("utf8");
      if (Buffer.byteLength(buffer, "utf8") > MAX_LOCAL_CLI_FRAME_BYTES) {
        reply({ ok: false, error: "frame_too_large" }, true);
        return;
      }
      const newlineIdx = buffer.indexOf("\n");
      if (newlineIdx < 0) return;
      const line = buffer.slice(0, newlineIdx).trim();
      let req: LocalCliCommandRequest;
      try {
        req = JSON.parse(line) as LocalCliCommandRequest;
      } catch {
        reply({ ok: false, error: "invalid_json" });
        return;
      }
      if (!this.token || !verifyBearerToken(this.token, req?.token)) {
        reply({ ok: false, error: "unauthorized" });
        return;
      }
      if (req.command === "ping") {
        reply({ ok: true, data: { pong: true } });
        return;
      }
      if (req.command === "status") {
        reply({ ok: true, data: this.getStatus() });
        return;
      }
      if (req.command === "deep-link") {
        const action = typeof req.url === "string" ? parseVeloomDeepLink(req.url) : null;
        if (!action) {
          reply({ ok: false, error: "invalid_deep_link" });
          return;
        }
        try {
          this.onDeepLink(action);
          reply({ ok: true, data: { accepted: true, type: action.type } });
        } catch (err) {
          reply({ ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
      reply({ ok: false, error: "unknown_command" });
    });
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    for (const socket of Array.from(this.activeSockets)) {
      this.activeSockets.delete(socket);
      socket.destroy();
    }
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    if (process.platform !== "win32") {
      await this.quarantineStaleSocket(this.endpoint);
    }
  }
}
