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
  approve: (path: string, signal: AbortSignal) => Promise<boolean>,
  onWritten?: (path: string) => void
) {
  const privateDir = process.platform === "win32" ? null : await mkdtemp(join(tmpdir(), "vl-office-"));
  const endpoint = privateDir
    ? join(privateDir, "approve.sock")
    : "\\\\.\\pipe\\veloom-office-" + randomUUID();
  const lifecycle = new AbortController();
  const server = createServer(async (req, res) => {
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
    const disconnected = new AbortController();
    res.once("close", () => disconnected.abort());
    try {
      const allowed =
        req.method === "POST" &&
        typeof rawPath === "string" &&
        (await approve(
          decodeURIComponent(rawPath),
          AbortSignal.any([lifecycle.signal, disconnected.signal])
        ));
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

export function requestOfficeWriteApproval(endpoint: string, path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const req = request(
      {
        socketPath: endpoint,
        method: "POST",
        agent: false,
        headers: { "x-veloom-output": encodeURIComponent(path) },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 204);
      }
    );
    req.once("error", () => resolve(false));
    req.end();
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
