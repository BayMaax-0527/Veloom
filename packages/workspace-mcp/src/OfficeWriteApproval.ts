import type { LoomToolCall } from "@veloom/shared/LoomTools";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const OFFICE_TOOL_NAMES = [
  "veloom_generate_docx",
  "veloom_generate_xlsx",
  "veloom_generate_pptx",
  "veloom_generate_mindmap",
  "veloom_edit_xlsx",
  "veloom_edit_docx",
  "veloom_edit_pptx",
];

/** Interactive workspace subprocesses ask the owning desktop session about the resolved output. */
export async function openOfficeWriteApproval(
  approve: (path: string, signal: AbortSignal, summary?: string) => Promise<boolean>,
  onWritten?: (path: string) => void,
  loom?: LoomToolCall
) {
  const privateDir = process.platform === "win32" ? null : await mkdtemp(join(tmpdir(), "vl-office-"));
  const endpoint = privateDir
    ? join(privateDir, "approve.sock")
    : "\\\\.\\pipe\\veloom-office-" + randomUUID();
  const lifecycle = new AbortController();
  const server = createServer(async (req, res) => {
    if (req.url === "/loom" && req.method === "POST" && loom) {
      try {
        const input = JSON.parse(decodeURIComponent(String(req.headers["x-veloom-query"])));
        if (
          lifecycle.signal.aborted ||
          typeof input.name !== "string" ||
          typeof input.query !== "string" ||
          input.query.length > 500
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
      server.listen(endpoint, () => {
        server.off("error", reject);
        resolve();
      });
    });
    return { endpoint, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export function queryDesktopLoom(endpoint: string, name: string, query: string) {
  return new Promise<string>((resolve, reject) => {
    const denied = () => reject(new Error("当前会话未获准使用这些脉络材料"));
    const req = request(
      {
        socketPath: endpoint,
        path: "/loom",
        method: "POST",
        agent: false,
        headers: { "x-veloom-query": encodeURIComponent(JSON.stringify({ name, query })) },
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
export function requestOfficeWriteApproval(endpoint: string, path: string, summary = ""): Promise<boolean> {
  return new Promise((resolve) => {
    const req = request(
      {
        socketPath: endpoint,
        method: "POST",
        agent: false,
        headers: {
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

export function notifyOfficeFileWritten(endpoint: string, path: string): Promise<void> {
  return new Promise((resolve) => {
    const req = request(
      {
        socketPath: endpoint,
        method: "POST",
        agent: false,
        headers: { "x-veloom-written": encodeURIComponent(path) },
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
