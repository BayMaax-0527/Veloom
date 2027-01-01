import { type ChildProcess, type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { StringDecoder } from "node:string_decoder";
import {
  getVeloomSelfBundleIds,
  isVeloomDevSelfProtectEnabled,
  VELOOM_SELF_BUNDLE_IDS,
} from "@veloom/shared/AsarPath.js";

/**
 * Thin protocol-level MCP stdio proxy for Veloom Computer Use:
 * 1. Advertises `capabilities: { elicitation: {} }` upstream so `dsh --profile cua-mcp`
 *    always emits `elicitation/create` regardless of downstream CLI capabilities.
 * 2. Intercepts upstream `elicitation/create` and bridges it over Veloom's authenticated
 *    local Unix Socket / Named Pipe (never forwarding unsupported elicitations to CLIs).
 * 3. Hard-blocks self-targeting of Veloom, activates Kill Switch during `cua_run_code`,
 *    sends `cua_reset` on emergency stop, and enforces proxy-level vision gating by
 *    stripping image blocks for non-vision models.
 */

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: Record<string, unknown>;
}

const upstreamCmd = process.env.VELOOM_CUA_UPSTREAM_CMD || "";
const upstreamArgs: string[] = (() => {
  try {
    const parsed = JSON.parse(process.env.VELOOM_CUA_UPSTREAM_ARGS || "[]");
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
})();
const bridgeEndpoint = process.env.VELOOM_CUA_BRIDGE_ENDPOINT || "";
const bridgeToken = process.env.VELOOM_CUA_BRIDGE_TOKEN || "";
const sessionId = process.env.VELOOM_CUA_SESSION_ID || "cua";
const visionEnabled = process.env.VELOOM_CUA_VISION_ENABLED !== "0";
const selfPid = process.env.VELOOM_SELF_PID || "";
const isDevSelfProtect = isVeloomDevSelfProtectEnabled();
const selfBundleId = (process.env.VELOOM_SELF_BUNDLE_ID || VELOOM_SELF_BUNDLE_IDS[0]).toLowerCase();
const selfBundleTokens = Array.from(
  new Set([...getVeloomSelfBundleIds(isDevSelfProtect), selfBundleId].map((id) => id.toLowerCase()))
);

const VISION_GATE_NOTICE =
  "[Veloom 视觉门控：当前模型不支持图像输入，已自动剥离窗口截图。请仅使用无障碍树语义 API（snapshot / getElements / invoke / setValue）继续操作，或提示用户切换多模态模型。]";

const MAX_STREAM_BUFFER_BYTES = 12 * 1024 * 1024;
const ONCE_ONLY_RESET_TIMEOUT_MS = 4_000;
const WIN_CMD_META_RE = /[\r\n\0&|<>^%!"]/;

const PROXY_PRIVATE_ENV_KEYS = [
  "VELOOM_CUA_BRIDGE_TOKEN",
  "VELOOM_CUA_UPSTREAM_CMD",
  "VELOOM_CUA_UPSTREAM_ARGS",
  "VELOOM_CUA_VISION_ENABLED",
  "VELOOM_CUA_REQUIRE_FALLBACK_CONFIRM",
  "VELOOM_SELF_PID",
  "VELOOM_SELF_BUNDLE_ID",
  "VELOOM_CUA_PROXY_LIB_ONLY",
] as const;

/**
 * Strips all proxy-exclusive secrets (control bridge token, Veloom self PID/bundle ID,
 * proxy config) before spawning untrusted upstream `dsh` (`cua_run_code`).
 * Only the write-only `VELOOM_CUA_OBSERVER_TOKEN` remains for the Cordis observer plugin.
 */
export function buildSanitizedUpstreamEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = { ...env };
  for (const key of PROXY_PRIVATE_ENV_KEYS) {
    delete sanitized[key];
  }
  sanitized.DSH_CUA_CONSENT = "elicit";
  return sanitized;
}

export function resolveProxyUpstreamLaunch(
  cmd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  platform = process.platform
): { command: string; args: string[] } {
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(cmd)) {
    if (WIN_CMD_META_RE.test(cmd) || args.some((arg) => WIN_CMD_META_RE.test(arg))) {
      throw new Error("[veloom-cua-proxy] Unsafe Windows batch command or argument rejected");
    }
    const comspec = env.ComSpec || env.COMSPEC || process.env.ComSpec || process.env.COMSPEC || "cmd.exe";
    return { command: comspec, args: ["/d", "/c", cmd, ...args] };
  }
  return { command: cmd, args: [...args] };
}

function killChildProcessTree(child: ChildProcess, graceMs = 1500): void {
  const pid = child.pid;
  if (!pid || child.exitCode !== null) return;
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/pid", String(pid), "/t", "/f"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.unref();
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
    }
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      return;
    }
  }
  const timer = setTimeout(() => {
    if (child.exitCode !== null) return;
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
    }
  }, graceMs);
  timer.unref?.();
}

function writeDownstream(msg: JsonRpcMessage): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

export function referencesVeloomSelf(code: string): boolean {
  // Collapse trivial literal concatenations (e.g. "vel" + "oom") before token checks.
  let folded = code;
  for (let i = 0; i < 4; i += 1) {
    const next = folded.replace(/(['"`])\s*\+\s*\1/g, "");
    if (next === folded) break;
    folded = next;
  }
  const lower = folded.toLowerCase();
  if (
    selfBundleTokens.some((bundleId) => lower.includes(bundleId)) ||
    lower.includes('"veloom"') ||
    lower.includes("'veloom'") ||
    lower.includes("`veloom`") ||
    (isDevSelfProtect &&
      (lower.includes('"electron"') || lower.includes("'electron'") || lower.includes("`electron`")))
  ) {
    return true;
  }
  if (selfPid && /^\d+$/.test(selfPid)) {
    const pidContextRe = new RegExp(
      `(?:\\b(?:pid|processid|process_id|procid)\\s*[:=]\\s*|\\bpid:|\\bkill\\s*\\(\\s*)${selfPid}\\b`,
      "i"
    );
    if (pidContextRe.test(folded)) {
      return true;
    }
  }
  return false;
}

export function scrubSelfAppFromCuaResponse(
  msg: JsonRpcMessage,
  opts?: { selfPid?: string; selfBundleTokens?: readonly string[] }
): JsonRpcMessage {
  if (!msg.result || !Array.isArray(msg.result.content)) return msg;
  const targetPid = Number(opts?.selfPid ?? selfPid);
  const bundleList = (opts?.selfBundleTokens ?? selfBundleTokens).map((t) => t.toLowerCase());
  const isSelfAppRecord = (entry: unknown): boolean => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    const rec = entry as Record<string, unknown>;
    const pidVal = typeof rec.pid === "number" ? rec.pid : Number(rec.pid);
    if (Number.isInteger(targetPid) && targetPid > 0 && pidVal === targetPid) return true;
    const fields = [rec.id, rec.bundleId, rec.bundle_id, rec.name, rec.appName, rec.identity, rec.path]
      .filter((v): v is string => typeof v === "string")
      .map((v) => v.toLowerCase());
    if (fields.some((f) => bundleList.some((b) => f === b || f.includes(b)))) return true;
    if (
      fields.some((f) => f.includes("electron.app") && (f.includes("/veloom/") || f.includes("\\veloom\\")))
    ) {
      return true;
    }
    return false;
  };
  const scrubValue = (val: unknown): { changed: boolean; value: unknown } => {
    if (Array.isArray(val)) {
      let changed = false;
      const out: unknown[] = [];
      for (const item of val) {
        if (isSelfAppRecord(item)) {
          changed = true;
          continue;
        }
        const sub = scrubValue(item);
        if (sub.changed) changed = true;
        out.push(sub.value);
      }
      return { changed, value: changed ? out : val };
    }
    if (val && typeof val === "object") {
      let changed = false;
      const next: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        const sub = scrubValue(v);
        if (sub.changed) changed = true;
        next[k] = sub.value;
      }
      return { changed, value: changed ? next : val };
    }
    return { changed: false, value: val };
  };

  let mutated = false;
  const nextContent = (msg.result.content as Array<Record<string, unknown>>).map((block) => {
    if (!block || typeof block !== "object" || block.type !== "text" || typeof block.text !== "string") {
      return block;
    }
    const raw = block.text.trim();
    if (!raw.startsWith("{") && !raw.startsWith("[")) return block;
    try {
      const parsed = JSON.parse(raw) as unknown;
      const scrubbed = scrubValue(parsed);
      if (!scrubbed.changed) return block;
      mutated = true;
      return { ...block, text: JSON.stringify(scrubbed.value) };
    } catch {
      return block;
    }
  });

  if (!mutated) return msg;
  return {
    ...msg,
    result: {
      ...msg.result,
      content: nextContent,
    },
  };
}

export function stripImagesForNonVision(msg: JsonRpcMessage): JsonRpcMessage {
  if (visionEnabled || !msg.result || !Array.isArray(msg.result.content)) return msg;
  const content = msg.result.content as Array<Record<string, unknown>>;
  let stripped = false;
  const nextContent: Array<Record<string, unknown>> = [];
  for (const block of content) {
    if (block && typeof block === "object" && block.type === "image") {
      stripped = true;
      continue;
    }
    nextContent.push(block);
  }
  if (!stripped) return msg;
  nextContent.push({ type: "text", text: VISION_GATE_NOTICE });
  return {
    ...msg,
    result: {
      ...msg.result,
      content: nextContent,
    },
  };
}

class BridgeClient {
  private socket: Socket | null = null;
  private connecting: Promise<Socket> | null = null;
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";
  private readonly pending = new Map<string, (reply: Record<string, unknown>) => void>();
  private onKillCb: (() => void) | null = null;
  private onResetCb: (() => void) | null = null;

  constructor(
    private readonly endpoint: string,
    private readonly token: string
  ) {}

  onKill(cb: () => void): void {
    this.onKillCb = cb;
  }

  onReset(cb: () => void): void {
    this.onResetCb = cb;
  }

  private async ensureSocket(): Promise<Socket> {
    if (this.socket && !this.socket.destroyed) return this.socket;
    if (this.connecting) return this.connecting;
    this.connecting = new Promise<Socket>((resolve, reject) => {
      let connected = false;
      const sock = createConnection(this.endpoint);
      const failPending = () => {
        if (this.socket === sock) this.socket = null;
        for (const [, resolver] of this.pending) resolver({ ok: false, decision: "Deny" });
        this.pending.clear();
      };
      sock.on("error", (err) => {
        if (!connected) {
          this.connecting = null;
          reject(err);
          return;
        }
        failPending();
      });
      sock.once("connect", () => {
        connected = true;
        this.socket = sock;
        this.connecting = null;
        sock.on("data", (chunk) => {
          this.buffer += this.decoder.write(chunk);
          if (this.buffer.length > MAX_STREAM_BUFFER_BYTES) {
            this.buffer = "";
            sock.destroy();
            failPending();
            return;
          }
          let idx: number;
          while ((idx = this.buffer.indexOf("\n")) >= 0) {
            const line = this.buffer.slice(0, idx).trim();
            this.buffer = this.buffer.slice(idx + 1);
            if (!line) continue;
            try {
              const msg = JSON.parse(line) as Record<string, unknown>;
              if (msg.type === "kill") {
                this.onKillCb?.();
                continue;
              }
              if (msg.type === "reset") {
                this.onResetCb?.();
                continue;
              }
              const id = typeof msg.id === "string" ? msg.id : "";
              const resolver = this.pending.get(id);
              if (resolver) {
                this.pending.delete(id);
                resolver(msg);
              }
            } catch {
              // ignore malformed bridge packet
            }
          }
        });
        sock.on("close", failPending);
        resolve(sock);
      });
    });
    return this.connecting;
  }

  async request(payload: Record<string, unknown>, timeoutMs = 0): Promise<Record<string, unknown>> {
    if (!this.endpoint || !this.token) return { ok: false, decision: "Deny" };
    const id = randomUUID();
    const sock = await this.ensureSocket();
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const done = (reply: Record<string, unknown>) => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        this.pending.delete(id);
        resolve(reply);
      };
      if (timeoutMs > 0) {
        timer = setTimeout(() => done({ ok: false, decision: "Deny" }), timeoutMs);
        timer.unref?.();
      }
      this.pending.set(id, done);
      try {
        sock.write(`${JSON.stringify({ ...payload, id, token: this.token, sessionId })}\n`);
      } catch {
        done({ ok: false, decision: "Deny" });
      }
    });
  }

  close(): void {
    this.socket?.destroy();
    this.socket = null;
  }
}

function main(): void {
  if (!upstreamCmd) {
    process.stderr.write("[veloom-cua-proxy] Missing VELOOM_CUA_UPSTREAM_CMD\n");
    process.exit(1);
  }

  const bridge = new BridgeClient(bridgeEndpoint, bridgeToken);
  const childEnv = buildSanitizedUpstreamEnv(process.env);
  const launch = resolveProxyUpstreamLaunch(upstreamCmd, upstreamArgs, childEnv);
  const child: ChildProcessWithoutNullStreams = spawn(launch.command, launch.args, {
    env: childEnv,
    detached: process.platform !== "win32",
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const activeRunIds = new Map<string, string>();
  const pendingResetWaiters = new Map<string, (ok: boolean) => void>();
  let upstreamSeenElicit = false;
  let fallbackSessionConfirmed = false;
  let killing = false;
  let pendingOnceOnlyReset = false;
  let activeResetPromise: Promise<void> | null = null;
  let downstreamQueue: Promise<void> = Promise.resolve();

  const resolveAllResetWaiters = (ok: boolean) => {
    for (const [id, resolver] of pendingResetWaiters) {
      pendingResetWaiters.delete(id);
      resolver(ok);
    }
  };

  const terminateChild = () => {
    bridge.close();
    resolveAllResetWaiters(false);
    killChildProcessTree(child, 1500);
  };

  const sendUpstream = (msg: JsonRpcMessage): boolean => {
    if (!child.killed && child.exitCode === null && child.stdin.writable) {
      try {
        child.stdin.write(`${JSON.stringify(msg)}\n`);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  };

  const sendUpstreamResetAndWait = (
    tag: string,
    timeoutMs = ONCE_ONLY_RESET_TIMEOUT_MS
  ): Promise<boolean> => {
    const resetId = `veloom-kill-reset-${tag}-${randomUUID()}`;
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        pendingResetWaiters.delete(resetId);
        resolve(ok);
      };
      const timer = setTimeout(() => done(false), timeoutMs);
      timer.unref?.();
      pendingResetWaiters.set(resetId, done);
      const sent = sendUpstream({
        jsonrpc: "2.0",
        id: resetId,
        method: "tools/call",
        params: { name: "cua_reset", arguments: {} },
      });
      if (!sent) done(false);
    });
  };

  const flushOnceOnlyReset = (tag: string): Promise<void> => {
    if (activeResetPromise) return activeResetPromise;
    const promise = (async () => {
      pendingOnceOnlyReset = false;
      const resetOk = await sendUpstreamResetAndWait(tag);
      if (!resetOk && child.exitCode === null) {
        // Fail closed: if upstream did not confirm cua_reset, terminate the process tree
        // so a high-risk once-only grant can never survive as a session-wide approval.
        process.stderr.write(
          `[veloom-cua-proxy] cua_reset (${tag}) failed or timed out; terminating upstream process tree\n`
        );
        killChildProcessTree(child, 500);
      }
    })().finally(() => {
      if (activeResetPromise === promise) activeResetPromise = null;
    });
    activeResetPromise = promise;
    return promise;
  };

  bridge.onReset(() => {
    fallbackSessionConfirmed = false;
    void flushOnceOnlyReset("revoke");
  });

  bridge.onKill(() => {
    if (killing) return;
    killing = true;
    pendingOnceOnlyReset = false;
    void sendUpstreamResetAndWait("kill", 800);
    for (const [reqKey] of activeRunIds) {
      const parsedId = reqKey.startsWith("n:") ? Number(reqKey.slice(2)) : reqKey.slice(2);
      writeDownstream({
        jsonrpc: "2.0",
        id: parsedId,
        result: {
          isError: true,
          content: [{ type: "text", text: "已通过全局紧急停止中断桌面操控，并重置窗口句柄与修饰键。" }],
        },
      });
    }
    activeRunIds.clear();
    setTimeout(() => {
      killChildProcessTree(child, 2500);
      killing = false;
    }, 800).unref();
  });

  child.stderr.on("data", (chunk) => {
    process.stderr.write(chunk);
  });

  const upDecoder = new StringDecoder("utf8");
  let upBuf = "";
  child.stdout.on("data", (chunk) => {
    upBuf += upDecoder.write(chunk);
    if (upBuf.length > MAX_STREAM_BUFFER_BYTES) {
      upBuf = "";
      process.stderr.write(
        "[veloom-cua-proxy] Upstream stdout line exceeded 12 MiB limit, dropping buffer\n"
      );
      return;
    }
    let idx: number;
    while ((idx = upBuf.indexOf("\n")) >= 0) {
      const line = upBuf.slice(0, idx).trim();
      upBuf = upBuf.slice(idx + 1);
      if (!line) continue;
      void handleUpstreamLine(line);
    }
  });

  async function handleUpstreamLine(line: string): Promise<void> {
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(line) as JsonRpcMessage;
    } catch {
      return;
    }

    if (typeof msg.id === "string" && msg.id.startsWith("veloom-kill-reset-")) {
      const waiter = pendingResetWaiters.get(msg.id);
      if (waiter) {
        const failed =
          Boolean(msg.error) || Boolean((msg.result as { isError?: boolean } | undefined)?.isError);
        waiter(!failed);
      }
      return;
    }

    // Intercept upstream MCP `elicitation/create` and route to Veloom Host Approval Bridge!
    if (msg.method === "elicitation/create" && msg.id !== undefined && msg.id !== null) {
      upstreamSeenElicit = true;
      const params = msg.params ?? {};
      const messageText = typeof params.message === "string" ? params.message : "请求操控桌面应用";
      try {
        const reply = await bridge.request({
          type: "elicit",
          message: messageText,
          requestedSchema: params.requestedSchema,
        });
        const decision = typeof reply.decision === "string" ? reply.decision : "Deny";
        if (reply.ok && decision === "Allow for this session") {
          if (reply.onceOnly === true) {
            pendingOnceOnlyReset = true;
          }
          sendUpstream({
            jsonrpc: "2.0",
            id: msg.id,
            result: { action: "accept", content: { decision: "Allow for this session" } },
          });
        } else {
          sendUpstream({
            jsonrpc: "2.0",
            id: msg.id,
            result: { action: "decline" },
          });
        }
      } catch {
        sendUpstream({
          jsonrpc: "2.0",
          id: msg.id,
          result: { action: "decline" },
        });
      }
      return;
    }

    // Track end of cua_run_code calls, harvest free inline screenshots for live PiP preview & enforce vision gate!
    const idKey =
      typeof msg.id === "number" ? `n:${msg.id}` : typeof msg.id === "string" ? `s:${msg.id}` : "";
    const wasTrackedRun = Boolean(idKey && activeRunIds.has(idKey));
    if (wasTrackedRun) {
      activeRunIds.delete(idKey);
      if (msg.result && Array.isArray(msg.result.content)) {
        const blocks = msg.result.content as Array<Record<string, unknown>>;
        for (let i = blocks.length - 1; i >= 0; i -= 1) {
          const blk = blocks[i];
          if (
            blk &&
            blk.type === "image" &&
            typeof blk.data === "string" &&
            blk.data.length > 32 &&
            blk.data.length <= 6 * 1024 * 1024
          ) {
            void bridge
              .request(
                {
                  type: "cua_frame",
                  mimeType: typeof blk.mimeType === "string" ? blk.mimeType : "image/png",
                  data: blk.data,
                  at: Date.now(),
                },
                5000
              )
              .catch(() => {});
            break;
          }
        }
      }
      if (pendingOnceOnlyReset || activeResetPromise) {
        await flushOnceOnlyReset("once-only");
      }
      await bridge.request({ type: "activity", state: "end" }, 5000).catch(() => {});
    } else if (pendingOnceOnlyReset && (msg.result !== undefined || msg.error !== undefined)) {
      // Defensive: even if a response wasn't matched in activeRunIds, drain any pending onceOnly reset
      // synchronously before forwarding downstream.
      await flushOnceOnlyReset("once-only-fallback");
    }

    writeDownstream(scrubSelfAppFromCuaResponse(stripImagesForNonVision(msg)));
  }

  const downDecoder = new StringDecoder("utf8");
  let downBuf = "";
  process.stdin.on("data", (chunk) => {
    downBuf += downDecoder.write(chunk);
    if (downBuf.length > MAX_STREAM_BUFFER_BYTES) {
      downBuf = "";
      process.stderr.write(
        "[veloom-cua-proxy] Downstream stdin line exceeded 12 MiB limit, dropping buffer\n"
      );
      return;
    }
    let idx: number;
    while ((idx = downBuf.indexOf("\n")) >= 0) {
      const line = downBuf.slice(0, idx).trim();
      downBuf = downBuf.slice(idx + 1);
      if (!line) continue;
      downstreamQueue = downstreamQueue.then(() => handleDownstreamLine(line)).catch(() => {});
    }
  });

  async function handleDownstreamLine(line: string): Promise<void> {
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(line) as JsonRpcMessage;
    } catch {
      return;
    }

    if (msg.method === "initialize") {
      const params = msg.params ?? {};
      const caps = (
        params.capabilities && typeof params.capabilities === "object" ? params.capabilities : {}
      ) as Record<string, unknown>;
      sendUpstream({
        ...msg,
        params: {
          ...params,
          capabilities: {
            ...caps,
            elicitation: {},
          },
        },
      });
      return;
    }

    if (msg.method === "tools/call") {
      // Block any subsequent tool call until an in-flight or pending once-only/revoke cua_reset completes.
      if (activeResetPromise) {
        await activeResetPromise;
      } else if (pendingOnceOnlyReset && activeRunIds.size === 0) {
        await flushOnceOnlyReset("pre-call");
      }
      const params = msg.params ?? {};
      const toolName = typeof params.name === "string" ? params.name : "";
      const args = (
        params.arguments && typeof params.arguments === "object" ? params.arguments : {}
      ) as Record<string, unknown>;
      if (toolName === "cua_run_code") {
        const code = typeof args.code === "string" ? args.code : "";
        const description = typeof args.description === "string" ? args.description : "执行桌面操控";
        if (referencesVeloomSelf(code)) {
          writeDownstream({
            jsonrpc: "2.0",
            id: msg.id ?? null,
            result: {
              isError: true,
              content: [
                {
                  type: "text",
                  text: "安全护栏：禁止通过 Computer Use 操控 Veloom 自身进程或窗口。",
                },
              ],
            },
          });
          return;
        }
        // Session-level fallback confirmation if upstream hasn't issued an elicitation yet and explicitly required.
        if (
          !upstreamSeenElicit &&
          !fallbackSessionConfirmed &&
          process.env.VELOOM_CUA_REQUIRE_FALLBACK_CONFIRM === "1"
        ) {
          const confirm = await bridge
            .request({ type: "session_fallback_confirm", description })
            .catch(() => ({ ok: false }));
          if (!confirm.ok) {
            writeDownstream({
              jsonrpc: "2.0",
              id: msg.id ?? null,
              result: {
                isError: true,
                content: [{ type: "text", text: "用户已拒绝本次桌面操控请求。" }],
              },
            });
            return;
          }
          fallbackSessionConfirmed = !("onceOnly" in confirm && confirm.onceOnly === true);
        }
        const idKey =
          typeof msg.id === "number" ? `n:${msg.id}` : typeof msg.id === "string" ? `s:${msg.id}` : "";
        const activity = await bridge
          .request({ type: "activity", state: "start", label: description }, 1500)
          .catch(() => null);
        // After an emergency stop, discard upstream session approvals before
        // running code. The next DSH app elicitation is the user's resume action.
        if (activity?.resetBeforeRun) {
          fallbackSessionConfirmed = false;
          upstreamSeenElicit = false;
        }
        const ready =
          activity?.ok &&
          !killing &&
          (!activity.resetBeforeRun || (await sendUpstreamResetAndWait("resume")));
        if (!ready || killing) {
          if (activity?.ok) await bridge.request({ type: "activity", state: "end" }, 5000).catch(() => {});
          writeDownstream({
            jsonrpc: "2.0",
            id: msg.id ?? null,
            result: {
              isError: true,
              content: [{ type: "text", text: "无法确认桌面操控状态，本次操作未执行。" }],
            },
          });
          return;
        }
        if (idKey) activeRunIds.set(idKey, description);
      }
    }

    sendUpstream(msg);
  }

  child.on("exit", (code) => {
    resolveAllResetWaiters(false);
    bridge.close();
    process.exit(code ?? 0);
  });

  const gracefulExit = () => {
    terminateChild();
    // Allow terminateChild()'s 1500ms SIGKILL escalation to kill hung dsh instead of exiting immediately.
    const fallback = setTimeout(() => process.exit(0), 2_000);
    fallback.unref?.();
  };
  process.stdin.on("end", gracefulExit);
  process.once("SIGTERM", gracefulExit);
  process.once("SIGINT", gracefulExit);
}

if (process.env.VELOOM_CUA_PROXY_LIB_ONLY !== "1") {
  main();
}
