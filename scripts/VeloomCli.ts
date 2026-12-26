import { readFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  resolveLocalCliEndpoint,
  resolveLocalCliTokenPath,
  type LocalCliCommandRequest,
  type LocalCliCommandResponse,
} from "../apps/desktop/src/DeepLinkAndLocalCli.js";

function defaultDataDir(): string {
  if (process.env.VELOOM_DATA_DIR?.trim()) return process.env.VELOOM_DATA_DIR.trim();
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "Veloom", "veloom-data");
  }
  if (process.platform === "win32") {
    return join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "Veloom", "veloom-data");
  }
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "Veloom", "veloom-data");
}

async function sendCliRequest(
  dataDir: string,
  command: LocalCliCommandRequest["command"],
  url?: string
): Promise<LocalCliCommandResponse> {
  const token = (await readFile(resolveLocalCliTokenPath(dataDir), "utf8")).trim();
  const endpoint = resolveLocalCliEndpoint(dataDir);
  const payload: LocalCliCommandRequest = url ? { token, command, url } : { token, command };
  return await new Promise<LocalCliCommandResponse>((resolve, reject) => {
    const socket = createConnection(endpoint);
    let raw = "";
    socket.setTimeout(3000, () => {
      socket.destroy();
      reject(new Error("CLI socket request timed out"));
    });
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.write(`${JSON.stringify(payload)}\n`);
    });
    socket.on("data", (chunk) => {
      raw += chunk.toString("utf8");
    });
    socket.once("end", () => {
      try {
        resolve(JSON.parse(raw.trim()) as LocalCliCommandResponse);
      } catch {
        reject(new Error("Invalid response from Veloom CLI socket"));
      }
    });
  });
}

async function main(): Promise<void> {
  const [, , cmd = "ping", arg] = process.argv;
  const dataDir = defaultDataDir();
  if (cmd === "ping" || cmd === "status") {
    const res = await sendCliRequest(dataDir, cmd);
    process.stdout.write(`${JSON.stringify(res)}\n`);
    process.exitCode = res.ok ? 0 : 1;
    return;
  }
  if (cmd === "open" && arg) {
    const res = await sendCliRequest(dataDir, "deep-link", arg);
    process.stdout.write(`${JSON.stringify(res)}\n`);
    process.exitCode = res.ok ? 0 : 1;
    return;
  }
  process.stderr.write("Usage: VeloomCli <ping|status|open <veloom://...>>\n");
  process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void main().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
