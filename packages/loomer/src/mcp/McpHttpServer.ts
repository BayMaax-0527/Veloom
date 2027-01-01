import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { LoomError } from "../ldce/Index.js";
import { JSON_RPC_ERROR_CODES, type JsonRpcResponse, jsonRpcError } from "./McpProtocol.js";
import type { LoomerMcpServer, McpToolExecutionOutcome } from "./McpTools.js";

export const DEFAULT_MCP_HTTP_HOST = "127.0.0.1";
export const DEFAULT_MCP_HTTP_PORT = 4318;
export const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_JSON_RPC_BATCH_SIZE = 32;

const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

function isAllowedLoopbackHostHeader(hostHeader: string | string[] | undefined): boolean {
  const raw = (Array.isArray(hostHeader) ? hostHeader[0] : hostHeader)?.trim().toLowerCase() ?? "";
  if (!raw) return false;
  const hostOnly = raw.startsWith("[")
    ? raw.slice(1, raw.indexOf("]") > 1 ? raw.indexOf("]") : undefined)
    : raw.includes(":")
      ? raw.slice(0, raw.lastIndexOf(":"))
      : raw;
  return ALLOWED_LOOPBACK_HOSTS.has(hostOnly);
}

export interface McpHttpServerOptions {
  /** Loopback bind address (`127.0.0.1`, `::1`, or `localhost` ONLY). Defaults to `127.0.0.1`. */
  readonly host?: string;
  /** Port to listen on (`0` for ephemeral test port). Defaults to `4318`. */
  readonly port?: number;
  /** Required non-empty Bearer token checked via constant-time `timingSafeEqual`. */
  readonly token: string;
  /** Maximum accepted request payload bytes (default: 2 MiB). */
  readonly maxBodyBytes?: number;
}

export interface McpHttpServerHandle {
  readonly server: Server;
  readonly url: string;
  readonly host: string;
  readonly port: number;
  close(): Promise<void>;
}

/**
 * Enforces the loopback-only bind security invariant.
 * Refuses `0.0.0.0`, `::`, LAN IPs, and external hostnames with `LoomError("INVALID_INPUT", ...)`.
 */
export function assertLoopbackHost(host: string): string {
  const trimmed = host.trim();
  const unwrapped = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1).trim() : trimmed;
  const normalized = unwrapped.toLowerCase();
  if (!ALLOWED_LOOPBACK_HOSTS.has(normalized)) {
    throw new LoomError(
      "INVALID_INPUT",
      `Refusing to bind Loomer MCP HTTP server to non-loopback host "${host}". Only 127.0.0.1, ::1, or localhost is permitted.`,
      { details: { host } }
    );
  }
  return normalized;
}

/**
 * Constant-time Bearer token check using SHA-256 fixed-length digests + `crypto.timingSafeEqual`
 * to prevent both timing attacks and token-length oracle leaks.
 */
export function verifyBearerToken(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader || !expectedToken) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match || !match[1]) return false;
  const provided = match[1].trim();
  if (!provided) return false;

  const expectedDigest = createHash("sha256").update(expectedToken, "utf8").digest();
  const providedDigest = createHash("sha256").update(provided, "utf8").digest();
  return timingSafeEqual(expectedDigest, providedDigest);
}

function writeJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>
): void {
  const encoded = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(encoded.byteLength),
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(encoded);
}

function isJsonContentType(contentTypeHeader: string | undefined): boolean {
  if (!contentTypeHeader) return false;
  const mediaType = contentTypeHeader.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json" || mediaType.endsWith("+json");
}

type ReadBodyResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly statusCode: 413 | 400; readonly error: string };

function readRequestBody(req: IncomingMessage, maxBodyBytes: number): Promise<ReadBodyResult> {
  return new Promise<ReadBodyResult>((resolve) => {
    const contentLengthHeader = req.headers["content-length"];
    if (contentLengthHeader !== undefined) {
      const declared = Number(
        Array.isArray(contentLengthHeader) ? contentLengthHeader[0] : contentLengthHeader
      );
      if (Number.isFinite(declared) && declared > maxBodyBytes) {
        req.resume();
        resolve({
          ok: false,
          statusCode: 413,
          error: `Request payload exceeds maxBodyBytes (${maxBodyBytes})`,
        });
        return;
      }
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (result: ReadBodyResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > maxBodyBytes) {
        req.resume();
        finish({
          ok: false,
          statusCode: 413,
          error: `Request payload exceeds maxBodyBytes (${maxBodyBytes})`,
        });
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      finish({ ok: true, text: Buffer.concat(chunks, totalBytes).toString("utf8") });
    });

    req.on("error", (err) => {
      finish({ ok: false, statusCode: 400, error: `Request stream error: ${err.message}` });
    });
  });
}

function normalizePathname(rawUrl: string | undefined): string {
  try {
    const parsed = new URL(rawUrl ?? "/", "http://127.0.0.1");
    return parsed.pathname.length > 1 && parsed.pathname.endsWith("/")
      ? parsed.pathname.slice(0, -1)
      : parsed.pathname;
  } catch {
    return "/";
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Start a zero-dependency loopback-only Streamable HTTP (`POST /mcp`) + REST (`/v1/*`)
 * server backed by `LoomerMcpServer` over Node's built-in `node:http`.
 */
export async function startMcpHttpServer(
  mcpServer: LoomerMcpServer,
  options: McpHttpServerOptions
): Promise<McpHttpServerHandle> {
  const host = assertLoopbackHost(options.host ?? DEFAULT_MCP_HTTP_HOST);
  const port = options.port ?? DEFAULT_MCP_HTTP_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new LoomError("INVALID_INPUT", `Invalid HTTP port: ${String(port)}`);
  }

  const token = options.token?.trim() ?? "";
  if (!token) {
    throw new LoomError(
      "INVALID_INPUT",
      "Loomer MCP HTTP server requires a non-empty Bearer authentication token (--token or LOOMER_HTTP_TOKEN)."
    );
  }

  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new LoomError(
      "INVALID_INPUT",
      `maxBodyBytes must be a positive integer (got ${String(maxBodyBytes)})`
    );
  }

  const restRoutes = new Map<
    string,
    (args: Record<string, unknown>) => Promise<McpToolExecutionOutcome> | McpToolExecutionOutcome
  >([
    ["/v1/compile-context", (args) => mcpServer.compileContext(args)],
    ["/v1/memory/compile-context", (args) => mcpServer.compileContext(args)],
    ["/v1/search", (args) => mcpServer.search(args)],
    ["/v1/memory/search", (args) => mcpServer.search(args)],
    ["/v1/ingest", (args) => mcpServer.ingest(args)],
    ["/v1/memory/ingest", (args) => mcpServer.ingest(args)],
    ["/v1/commit-verified-facts", (args) => mcpServer.commitVerifiedFacts(args)],
    ["/v1/memory/commit-verified-facts", (args) => mcpServer.commitVerifiedFacts(args)],
    ["/v1/correct-fact", (args) => mcpServer.correctFact(args)],
    ["/v1/memory/correct-fact", (args) => mcpServer.correctFact(args)],
    ["/v1/read-original", (args) => mcpServer.readOriginal(args)],
    ["/v1/memory/read-original", (args) => mcpServer.readOriginal(args)],
    ["/v1/delivery-status", (args) => mcpServer.deliveryStatus(args)],
  ]);

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();
    const pathname = normalizePathname(req.url);

    // Minimal unauthenticated liveness probe without leaking memory, DB paths, or config.
    if (pathname === "/health") {
      if (!isAllowedLoopbackHostHeader(req.headers.host)) {
        writeJson(res, 403, { ok: false, error: "Forbidden host" });
        return;
      }
      if (method !== "GET") {
        writeJson(res, 405, { ok: false, error: "Method not allowed" }, { allow: "GET" });
        return;
      }
      writeJson(res, 200, { ok: true, service: "loomer-mcp" });
      return;
    }

    const authHeader = Array.isArray(req.headers.authorization)
      ? req.headers.authorization[0]
      : req.headers.authorization;
    if (!verifyBearerToken(authHeader, token)) {
      writeJson(
        res,
        401,
        { ok: false, error: "Unauthorized" },
        { "www-authenticate": 'Bearer realm="loomer-mcp"' }
      );
      return;
    }

    const isMcpEndpoint = pathname === "/mcp";
    const restHandler = restRoutes.get(pathname);
    if (!isMcpEndpoint && !restHandler) {
      writeJson(res, 404, { ok: false, error: "Not found" });
      return;
    }

    if (method !== "POST") {
      writeJson(res, 405, { ok: false, error: "Method not allowed" }, { allow: "POST" });
      return;
    }

    const contentType = Array.isArray(req.headers["content-type"])
      ? req.headers["content-type"][0]
      : req.headers["content-type"];
    if (!isJsonContentType(contentType)) {
      writeJson(res, 415, { ok: false, error: "Content-Type must be application/json" });
      return;
    }

    const rawBody = await readRequestBody(req, maxBodyBytes);
    if (!rawBody.ok) {
      writeJson(
        res,
        rawBody.statusCode,
        { ok: false, error: rawBody.error },
        rawBody.statusCode === 413 ? { connection: "close" } : undefined
      );
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody.text);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      if (isMcpEndpoint) {
        writeJson(
          res,
          400,
          jsonRpcError(null, JSON_RPC_ERROR_CODES.PARSE_ERROR, `Malformed JSON: ${detail}`)
        );
      } else {
        writeJson(res, 400, { ok: false, error: `Invalid JSON body: ${detail}` });
      }
      return;
    }

    if (isMcpEndpoint) {
      if (Array.isArray(parsedJson)) {
        if (parsedJson.length === 0) {
          writeJson(
            res,
            400,
            jsonRpcError(null, JSON_RPC_ERROR_CODES.INVALID_REQUEST, "Empty JSON-RPC batch is not allowed")
          );
          return;
        }
        if (parsedJson.length > MAX_JSON_RPC_BATCH_SIZE) {
          writeJson(
            res,
            400,
            jsonRpcError(
              null,
              JSON_RPC_ERROR_CODES.INVALID_REQUEST,
              `JSON-RPC batch size exceeds maximum of ${MAX_JSON_RPC_BATCH_SIZE}`
            )
          );
          return;
        }
        const responses: JsonRpcResponse[] = [];
        for (const entry of parsedJson) {
          const reply = await mcpServer.handleJsonRpc(entry);
          if (reply !== null) responses.push(reply);
        }
        if (responses.length === 0) {
          res.writeHead(202, { "cache-control": "no-store" });
          res.end();
          return;
        }
        writeJson(res, 200, responses);
        return;
      }

      const reply = await mcpServer.handleJsonRpc(parsedJson);
      if (reply === null) {
        res.writeHead(202, { "cache-control": "no-store" });
        res.end();
        return;
      }
      writeJson(res, 200, reply);
      return;
    }

    if (!isPlainRecord(parsedJson)) {
      writeJson(res, 400, { ok: false, error: "Request body must be a JSON object" });
      return;
    }

    const outcome = await restHandler!(parsedJson);
    writeJson(res, outcome.statusCode, outcome.payload);
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        writeJson(res, 500, {
          ok: false,
          error: err instanceof Error ? err.message : "Internal server error",
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });

  const addr = server.address() as AddressInfo | null;
  const boundPort = addr?.port ?? port;
  const formattedHost = host.includes(":") ? `[${host}]` : host;
  const url = `http://${formattedHost}:${boundPort}`;

  let closed = false;
  const close = (): Promise<void> => {
    if (closed) return Promise.resolve();
    closed = true;
    return new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
      server.closeIdleConnections?.();
    });
  };

  return {
    server,
    url,
    host,
    port: boundPort,
    close,
  };
}
