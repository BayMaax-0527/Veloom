import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, request, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { LoomToolCall } from "@veloom/shared/LoomTools";

const AUTH_ENDPOINT_RE = /^vla1:([0-9a-f]{64}):([\s\S]+)$/;

function formatAuthenticatedEndpoint(socketPath: string, token: string): string {
  return `vla1:${token}:${socketPath}`;
}

export function parseAuthenticatedOfficeEndpoint(
  rawEndpoint: string,
  explicitToken?: string
): { socketPath: string; token: string | null } {
  const match = AUTH_ENDPOINT_RE.exec(rawEndpoint);
  if (match) {
    return { socketPath: match[2]!, token: explicitToken?.trim() || match[1]! };
  }
  return { socketPath: rawEndpoint, token: explicitToken?.trim() || null };
}

function tokenMatches(expected: string, candidate: string | undefined): boolean {
  if (!candidate) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(candidate, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function extractBearerToken(header: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== "string") return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(raw.trim());
  return match?.[1];
}

export const OFFICE_TOOL_NAMES = [
  "veloom_generate_docx",
  "veloom_generate_xlsx",
  "veloom_generate_pptx",
  "veloom_generate_mindmap",
  "veloom_edit_xlsx",
  "veloom_edit_docx",
  "veloom_edit_pptx",
];

export const HOST_WORKSPACE_READ_TOOL_NAMES = [
  "glob_project_files",
  "veloom_read_skill",
  "veloom_read_pdf",
  "veloom_document_render",
  "veloom_git_inspect",
  "veloom_transcribe_audio",
  "veloom_open_workbench_view",
  "veloom_mail_list_accounts",
  "veloom_mail_search",
  "veloom_mail_read",
  "veloom_calendar_list_sources",
  "veloom_calendar_list_events",
  "veloom_todo_write",
  "veloom_ask_user",
  "veloom_exit_plan_mode",
  "veloom_get_goal",
  "veloom_job_list",
  "veloom_job_output",
  "veloom_browser_snapshot",
  "veloom_browser_extract",
  "veloom_browser_screenshot",
] as const;
export const HOST_WORKSPACE_WRITE_TOOL_NAMES = [
  "veloom_edit_pdf",
  "veloom_document_convert",
  "veloom_document_recalculate",
  "veloom_present_files",
  "veloom_create_goal",
  "veloom_update_goal",
  "veloom_run_python",
  "veloom_job_kill",
  "veloom_save_personal_skill",
  "veloom_browser_navigate",
  "veloom_browser_act",
  "veloom_browser_scroll_wait",
  "veloom_browser_request_human",
] as const;
export const HOST_WORKSPACE_LOOMI_TOOL_NAMES = ["veloom_present", "veloom_loomi_settings"] as const;
export const HOST_WORKSPACE_TOOL_NAMES = [
  ...HOST_WORKSPACE_READ_TOOL_NAMES,
  ...HOST_WORKSPACE_WRITE_TOOL_NAMES,
  ...HOST_WORKSPACE_LOOMI_TOOL_NAMES,
] as const;

const HOST_WORKSPACE_TOOL_SET = new Set<string>(HOST_WORKSPACE_TOOL_NAMES);
const MAX_HOST_TOOL_REQUEST_BYTES = 512 * 1024;
const MAX_HOST_TOOL_RESPONSE_BYTES = 4 * 1024 * 1024;

export interface HostWorkspaceToolResult {
  outputText: string;
  isError?: boolean;
  images?: { mimeType: string; dataBase64: string; label?: string; sourceId?: string; page?: number }[];
}

export type HostWorkspaceToolHandler = (
  name: string,
  args: Record<string, unknown>,
  signal: AbortSignal
) => Promise<HostWorkspaceToolResult>;

export interface OfficeDraftStageRequest {
  tool: "veloom_edit_xlsx" | "veloom_edit_docx" | "veloom_edit_pptx";
  path: string;
  ops: unknown[];
  rationale?: string;
}

export type OfficeDraftStageHandler = (
  input: OfficeDraftStageRequest,
  signal: AbortSignal
) => Promise<HostWorkspaceToolResult>;

export type PrivacyShieldBridgeRequest =
  { op: "mask_output"; text: string } | { op: "unmask_args"; tool?: string; args: unknown };

export interface PrivacyShieldBridgeResponse {
  text?: string;
  args?: unknown;
  shieldActive?: boolean;
  blockRawCloudImages?: boolean;
}

export type PrivacyShieldBridgeHandler = (
  input: PrivacyShieldBridgeRequest,
  signal: AbortSignal
) => Promise<PrivacyShieldBridgeResponse>;

// Keep the authenticated request and the text envelope. Each page travels in order,
// split at base64 boundaries when even one PNG would exceed the 4 MiB frame limit.
const HOST_IMAGE_STREAM = "application/x-ndjson";
async function writeHostImages(res: ServerResponse, result: HostWorkspaceToolResult, signal: AbortSignal) {
  const images = result.images!;
  const header = JSON.stringify({
    outputText: result.outputText,
    isError: Boolean(result.isError),
    images: images.map((image) => ({ ...image, dataBase64: "" })),
  });
  if (Buffer.byteLength(header) + 1 > MAX_HOST_TOOL_RESPONSE_BYTES)
    throw new Error("工具返回结果体积超出限制");
  res.writeHead(200, { "content-type": HOST_IMAGE_STREAM });
  const send = async (line: string) => {
    signal.throwIfAborted();
    if (!res.write(line + "\n")) await once(res, "drain", { signal });
  };
  await send(header);
  const size = MAX_HOST_TOOL_RESPONSE_BYTES / 2;
  for (const [index, image] of images.entries()) {
    for (let offset = 0; offset < image.dataBase64.length; offset += size) {
      await send(JSON.stringify({ index, data: image.dataBase64.slice(offset, offset + size) }));
    }
  }
  res.end();
}

async function readHostImages(res: IncomingMessage): Promise<HostWorkspaceToolResult> {
  let result: HostWorkspaceToolResult | undefined;
  for await (const line of createInterface({ input: res })) {
    if (Buffer.byteLength(line) + 1 > MAX_HOST_TOOL_RESPONSE_BYTES)
      throw new Error("工具返回结果体积超出限制");
    if (!result) {
      result = JSON.parse(line) as HostWorkspaceToolResult;
      continue;
    }
    const { index, data } = JSON.parse(line);
    const image = result.images?.[index];
    if (!image || typeof data !== "string") throw new Error("图像数据错误");
    image.dataBase64 += data;
  }
  if (!res.complete || !result?.images?.length || result.images.some((image) => !image.dataBase64)) {
    throw new Error("图像未完整传输");
  }
  return result;
}

/** Interactive workspace subprocesses ask the owning desktop session about the resolved output. */
export async function openOfficeWriteApproval(
  approve: (path: string, signal: AbortSignal, summary?: string) => Promise<boolean>,
  onWritten?: (path: string) => void,
  loom?: LoomToolCall,
  hostTool?: HostWorkspaceToolHandler,
  stageOfficeDraft?: OfficeDraftStageHandler,
  privacyShield?: PrivacyShieldBridgeHandler
) {
  const token = randomBytes(32).toString("hex");
  const privateDir = process.platform === "win32" ? null : await mkdtemp(join(tmpdir(), "vl-office-"));
  if (privateDir) await chmod(privateDir, 0o700);
  const socketPath = privateDir
    ? join(privateDir, "approve.sock")
    : "\\\\.\\pipe\\veloom-office-" + randomUUID();
  const lifecycle = new AbortController();
  const server = createServer(async (req, res) => {
    if (!tokenMatches(token, extractBearerToken(req.headers.authorization))) {
      res.writeHead(401).end();
      return;
    }
    if (req.url === "/privacy-shield" && req.method === "POST") {
      if (!privacyShield) {
        res.writeHead(501).end();
        return;
      }
      const disconnected = new AbortController();
      res.once("close", () => {
        if (!res.writableEnded) disconnected.abort();
      });
      const signal = AbortSignal.any([lifecycle.signal, disconnected.signal]);
      try {
        const parts: Buffer[] = [];
        let totalBytes = 0;
        for await (const chunk of req) {
          if (signal.aborted) {
            res.writeHead(403).end();
            return;
          }
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.byteLength;
          if (totalBytes > MAX_HOST_TOOL_RESPONSE_BYTES) {
            res.writeHead(413).end();
            return;
          }
          parts.push(buf);
        }
        const parsed = JSON.parse(
          Buffer.concat(parts).toString("utf8")
        ) as Partial<PrivacyShieldBridgeRequest>;
        if (
          signal.aborted ||
          (parsed.op !== "mask_output" && parsed.op !== "unmask_args") ||
          (parsed.op === "mask_output" && typeof parsed.text !== "string")
        ) {
          res.writeHead(400).end();
          return;
        }
        const result = await privacyShield(parsed as PrivacyShieldBridgeRequest, signal);
        if (signal.aborted) {
          res.writeHead(403).end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json;charset=utf-8" }).end(JSON.stringify(result));
      } catch {
        if (!res.headersSent) res.writeHead(403).end();
      }
      return;
    }
    if (req.url === "/office-draft" && req.method === "POST") {
      if (!stageOfficeDraft) {
        res.writeHead(501).end();
        return;
      }
      const disconnected = new AbortController();
      res.once("close", () => {
        if (!res.writableEnded) disconnected.abort();
      });
      const signal = AbortSignal.any([lifecycle.signal, disconnected.signal]);
      try {
        const parts: Buffer[] = [];
        let totalBytes = 0;
        for await (const chunk of req) {
          if (signal.aborted) {
            res.writeHead(403).end();
            return;
          }
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.byteLength;
          if (totalBytes > MAX_HOST_TOOL_REQUEST_BYTES) {
            res.writeHead(413).end();
            return;
          }
          parts.push(buf);
        }
        const parsed = JSON.parse(Buffer.concat(parts).toString("utf8")) as Partial<OfficeDraftStageRequest>;
        if (
          signal.aborted ||
          (parsed.tool !== "veloom_edit_xlsx" &&
            parsed.tool !== "veloom_edit_docx" &&
            parsed.tool !== "veloom_edit_pptx") ||
          typeof parsed.path !== "string" ||
          !Array.isArray(parsed.ops)
        ) {
          res.writeHead(400).end();
          return;
        }
        const result = await stageOfficeDraft(
          {
            tool: parsed.tool,
            path: parsed.path,
            ops: parsed.ops,
            ...(typeof parsed.rationale === "string" ? { rationale: parsed.rationale } : {}),
          },
          signal
        );
        if (signal.aborted) {
          res.writeHead(403).end();
          return;
        }
        res
          .writeHead(200, { "content-type": "application/json;charset=utf-8" })
          .end(JSON.stringify({ outputText: result.outputText, isError: Boolean(result.isError) }));
      } catch (err) {
        if (signal.aborted) {
          if (!res.headersSent) res.writeHead(403).end();
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        if (!res.headersSent) {
          res
            .writeHead(200, { "content-type": "application/json;charset=utf-8" })
            .end(JSON.stringify({ outputText: message || "生成 Office 草稿失败", isError: true }));
        }
      }
      return;
    }
    if (req.url === "/host-tool" && req.method === "POST" && hostTool) {
      const disconnected = new AbortController();
      res.once("close", () => {
        if (!res.writableEnded) disconnected.abort();
      });
      const signal = AbortSignal.any([lifecycle.signal, disconnected.signal]);
      try {
        const parts: Buffer[] = [];
        let totalBytes = 0;
        for await (const chunk of req) {
          if (signal.aborted) {
            res.writeHead(403).end();
            return;
          }
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.byteLength;
          if (totalBytes > MAX_HOST_TOOL_REQUEST_BYTES) {
            res.writeHead(413).end();
            return;
          }
          parts.push(buf);
        }
        const parsed = JSON.parse(Buffer.concat(parts).toString("utf8")) as {
          name?: unknown;
          args?: unknown;
        };
        if (
          signal.aborted ||
          typeof parsed.name !== "string" ||
          !HOST_WORKSPACE_TOOL_SET.has(parsed.name) ||
          !parsed.args ||
          typeof parsed.args !== "object" ||
          Array.isArray(parsed.args)
        ) {
          res.writeHead(403).end();
          return;
        }
        const result = await hostTool(parsed.name, parsed.args as Record<string, unknown>, signal);
        if (signal.aborted) {
          res.writeHead(403).end();
          return;
        }
        if (result.images?.length) {
          await writeHostImages(res, result, signal);
          return;
        }
        res
          .writeHead(200, { "content-type": "application/json;charset=utf-8" })
          .end(JSON.stringify({ outputText: result.outputText, isError: Boolean(result.isError) }));
      } catch (err) {
        if (signal.aborted) {
          if (!res.headersSent) res.writeHead(403).end();
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        if (!res.headersSent) {
          res
            .writeHead(200, { "content-type": "application/json;charset=utf-8" })
            .end(JSON.stringify({ outputText: message || "宿主工具执行失败", isError: true }));
        }
      }
      return;
    }
    if (req.url === "/loom" && req.method === "POST" && loom) {
      try {
        const input = JSON.parse(decodeURIComponent(String(req.headers["x-veloom-query"])));
        if (
          lifecycle.signal.aborted ||
          typeof input.name !== "string" ||
          typeof input.query !== "string" ||
          input.query.length > 4096
        )
          throw new Error();
        const answer = await loom(input.name, input.query);
        if (lifecycle.signal.aborted) throw new Error();
        res.writeHead(200, { "content-type": "application/json;charset=utf-8" }).end(JSON.stringify(answer));
      } catch {
        res.writeHead(403).end();
      }
      return;
    }
    const writtenHeader = req.headers["x-veloom-written"];
    if (req.method === "POST" && typeof writtenHeader === "string") {
      try {
        onWritten?.(decodeURIComponent(writtenHeader));
      } catch {
        // ignore listener error
      }
      res.writeHead(204).end();
      return;
    }
    const rawPath = req.headers["x-veloom-output"];
    if (req.method !== "POST" || typeof rawPath !== "string") {
      res.writeHead(403).end();
      return;
    }
    const disconnected = new AbortController();
    res.once("close", () => disconnected.abort());
    const signal = AbortSignal.any([lifecycle.signal, disconnected.signal]);
    const MAX_APPROVAL_BODY_BYTES = 64 * 1024;
    try {
      const parts: Buffer[] = [];
      let totalBytes = 0;
      for await (const chunk of req) {
        if (signal.aborted) {
          res.writeHead(403).end();
          return;
        }
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.byteLength;
        if (totalBytes > MAX_APPROVAL_BODY_BYTES) {
          res.writeHead(413).end();
          return;
        }
        parts.push(buf);
      }
      const allowed = await approve(
        decodeURIComponent(rawPath),
        signal,
        Buffer.concat(parts).toString("utf8")
      );
      res.writeHead(allowed ? 204 : 403).end();
    } catch {
      res.writeHead(403).end();
    }
  });
  const close = async () => {
    lifecycle.abort();
    if (server.listening) {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    }
    if (privateDir) await rm(privateDir, { recursive: true, force: true }); // iron-rule-3-allow: atomic-temp
  };
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
    if (process.platform !== "win32") {
      await chmod(socketPath, 0o600).catch(() => {});
    }
    return {
      endpoint: formatAuthenticatedEndpoint(socketPath, token),
      socketPath,
      token,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export function queryDesktopLoom(endpoint: string, name: string, query: string, explicitToken?: string) {
  return new Promise<string>((resolve, reject) => {
    const denied = () => reject(new Error("当前会话未获准使用这些脉络材料"));
    const { socketPath, token } = parseAuthenticatedOfficeEndpoint(endpoint, explicitToken);
    if (!socketPath || !token) {
      denied();
      return;
    }
    const req = request(
      {
        socketPath,
        path: "/loom",
        method: "POST",
        agent: false,
        headers: {
          authorization: `Bearer ${token}`,
          "x-veloom-query": encodeURIComponent(JSON.stringify({ name, query })),
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          denied();
          return;
        }
        let value = "";
        res.setEncoding("utf8");
        res.on("data", (part) => {
          value += part;
          if (value.length > 96000) res.destroy();
        });
        res.once("error", denied);
        res.once("aborted", denied);
        res.once("end", () => {
          try {
            resolve(JSON.parse(value));
          } catch {
            denied();
          }
        });
      }
    );
    req.once("error", denied);
    req.end();
  });
}
export function requestOfficeWriteApproval(
  endpoint: string,
  path: string,
  summary = "",
  explicitToken?: string
): Promise<boolean> {
  return new Promise((resolve) => {
    const { socketPath, token } = parseAuthenticatedOfficeEndpoint(endpoint, explicitToken);
    if (!socketPath || !token) {
      resolve(false);
      return;
    }
    const req = request(
      {
        socketPath,
        method: "POST",
        agent: false,
        headers: {
          authorization: `Bearer ${token}`,
          "x-veloom-output": encodeURIComponent(path),
          "Content-Type": "text/plain;charset=utf-8",
        },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 204);
      }
    );
    req.once("error", () => resolve(false));
    req.end(summary);
  });
}

export function notifyOfficeFileWritten(
  endpoint: string,
  path: string,
  explicitToken?: string
): Promise<void> {
  return new Promise((resolve) => {
    const { socketPath, token } = parseAuthenticatedOfficeEndpoint(endpoint, explicitToken);
    if (!socketPath || !token) {
      resolve();
      return;
    }
    const req = request(
      {
        socketPath,
        method: "POST",
        agent: false,
        headers: {
          authorization: `Bearer ${token}`,
          "x-veloom-written": encodeURIComponent(path),
        },
      },
      (res) => {
        res.resume();
        resolve();
      }
    );
    req.once("error", () => resolve());
    req.end();
  });
}

export function invokeDesktopWorkspaceTool(
  endpoint: string,
  name: string,
  args: Record<string, unknown>,
  options?: { explicitToken?: string; signal?: AbortSignal }
): Promise<HostWorkspaceToolResult> {
  return new Promise((resolve) => {
    const fail = (message: string) => resolve({ outputText: message, isError: true });
    if (options?.signal?.aborted) {
      fail("操作已取消");
      return;
    }
    const { socketPath, token } = parseAuthenticatedOfficeEndpoint(endpoint, options?.explicitToken);
    if (!socketPath || !token || !HOST_WORKSPACE_TOOL_SET.has(name)) {
      fail("当前会话未启用该工作台工具");
      return;
    }
    const body = Buffer.from(JSON.stringify({ name, args }), "utf8");
    if (body.byteLength > MAX_HOST_TOOL_REQUEST_BYTES) {
      fail(
        name === "veloom_save_personal_skill"
          ? "单次请求超过 512 KiB。将分片分批提交，中间各批使用 stageOnly=true，最后一批省略该字段，一次审阅。"
          : "请求参数体积超出限制"
      );
      return;
    }
    let settled = false;
    const finish = (result: HostWorkspaceToolResult) => {
      if (settled) return;
      settled = true;
      options?.signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const req = request(
      {
        socketPath,
        path: "/host-tool",
        method: "POST",
        agent: false,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json;charset=utf-8",
          "content-length": String(body.byteLength),
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          finish({ outputText: "当前会话未获准调用此工作台工具", isError: true });
          return;
        }
        if (res.headers["content-type"] === HOST_IMAGE_STREAM) {
          void readHostImages(res).then(finish, () => {
            res.destroy();
            finish({ outputText: "读取宿主工具图片失败", isError: true });
          });
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (part) => {
          const buf = Buffer.isBuffer(part) ? part : Buffer.from(part);
          total += buf.byteLength;
          if (total > MAX_HOST_TOOL_RESPONSE_BYTES) {
            res.destroy();
            finish({ outputText: "工具返回结果体积超出限制", isError: true });
            return;
          }
          chunks.push(buf);
        });
        res.once("error", () => finish({ outputText: "读取宿主工具响应失败", isError: true }));
        res.once("aborted", () => finish({ outputText: "宿主工具调用已中断", isError: true }));
        res.once("end", () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              outputText?: unknown;
              isError?: unknown;
            };
            finish({
              outputText: typeof parsed.outputText === "string" ? parsed.outputText : "",
              isError: Boolean(parsed.isError),
            });
          } catch {
            finish({ outputText: "解析宿主工具响应失败", isError: true });
          }
        });
      }
    );
    const onAbort = () => {
      req.destroy();
      finish({ outputText: "操作已取消", isError: true });
    };
    options?.signal?.addEventListener("abort", onAbort, { once: true });
    req.once("error", () => finish({ outputText: "无法连接 Veloom 工作台宿主", isError: true }));
    req.end(body);
  });
}

export function requestOfficeDraftStaging(
  endpoint: string,
  payload: OfficeDraftStageRequest,
  options?: { explicitToken?: string; signal?: AbortSignal }
): Promise<{ unsupported: true } | ({ unsupported?: false } & HostWorkspaceToolResult)> {
  return new Promise((resolve) => {
    if (options?.signal?.aborted) {
      resolve({ outputText: "操作已取消", isError: true });
      return;
    }
    const { socketPath, token } = parseAuthenticatedOfficeEndpoint(endpoint, options?.explicitToken);
    if (!socketPath || !token) {
      resolve({ unsupported: true });
      return;
    }
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    if (body.byteLength > MAX_HOST_TOOL_REQUEST_BYTES) {
      resolve({ outputText: "Office 编辑请求参数体积超出限制", isError: true });
      return;
    }
    let settled = false;
    const finish = (value: { unsupported: true } | ({ unsupported?: false } & HostWorkspaceToolResult)) => {
      if (settled) return;
      settled = true;
      options?.signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const req = request(
      {
        socketPath,
        path: "/office-draft",
        method: "POST",
        agent: false,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json;charset=utf-8",
          "content-length": String(body.byteLength),
        },
      },
      (res) => {
        if (res.statusCode === 501) {
          res.resume();
          finish({ unsupported: true });
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          finish({ outputText: "当前会话未获准生成 Office 草稿", isError: true });
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (part) => {
          const buf = Buffer.isBuffer(part) ? part : Buffer.from(part);
          total += buf.byteLength;
          if (total > MAX_HOST_TOOL_RESPONSE_BYTES) {
            res.destroy();
            finish({ outputText: "草稿结果体积超出限制", isError: true });
            return;
          }
          chunks.push(buf);
        });
        res.once("error", () => finish({ outputText: "读取 Office 草稿响应失败", isError: true }));
        res.once("aborted", () => finish({ outputText: "Office 草稿请求已中断", isError: true }));
        res.once("end", () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              outputText?: unknown;
              isError?: unknown;
            };
            finish({
              outputText: typeof parsed.outputText === "string" ? parsed.outputText : "",
              isError: Boolean(parsed.isError),
            });
          } catch {
            finish({ outputText: "解析 Office 草稿响应失败", isError: true });
          }
        });
      }
    );
    const onAbort = () => {
      req.destroy();
      finish({ outputText: "操作已取消", isError: true });
    };
    options?.signal?.addEventListener("abort", onAbort, { once: true });
    req.once("error", () => finish({ unsupported: true }));
    req.end(body);
  });
}
