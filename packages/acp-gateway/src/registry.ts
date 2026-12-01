import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ProviderId, ProviderInfo } from "../../shared/src/types.js";

const execFileAsync = promisify(execFile);

interface ProviderDef {
  id: ProviderId;
  label: string;
  vendor: string;
  protocol: "acp-native" | "acp-adapter";
  command: string;
  fallbackCommand?: string;
  args: string[];
  probeCommand: string;
  versionArgs: string[];
}

async function resolveExecutable(command: string): Promise<string | null> {
  if (command.includes("/")) {
    try {
      await access(command, constants.X_OK);
      return command;
    } catch {
      return null;
    }
  }
  try {
    const { stdout } = await execFileAsync("which", [command], { timeout: 3000 });
    const found = stdout.trim().split("\n")[0];
    return found || null;
  } catch {
    return null;
  }
}

async function readVersion(executable: string, versionArgs: string[] = ["--version"]): Promise<string> {
  try {
    const { stdout, stderr } = await execFileAsync(executable, versionArgs, { timeout: 5000 });
    return (stdout || stderr).trim().split("\n")[0] || "unknown";
  } catch {
    return "unknown";
  }
}

export function getProviderDefinitions(appRoot?: string): ProviderDef[] {
  const root = appRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const localCodexAcp = join(root, "node_modules", ".bin", "codex-acp");
  const localClaudeAcp = join(root, "node_modules", ".bin", "claude-agent-acp");

  return [
    {
      id: "antigravity",
      label: "Antigravity",
      vendor: "Google",
      protocol: "acp-native",
      command: "agy",
      args: ["acp"],
      probeCommand: "agy",
      versionArgs: ["--version"],
    },
    {
      id: "codex",
      label: "Codex",
      vendor: "OpenAI",
      protocol: "acp-adapter",
      command: localCodexAcp,
      fallbackCommand: "codex-acp",
      args: [],
      probeCommand: "codex",
      versionArgs: ["--version"],
    },
    {
      id: "gemini",
      label: "Gemini CLI",
      vendor: "Google",
      protocol: "acp-native",
      command: "gemini",
      args: ["--acp"],
      probeCommand: "gemini",
      versionArgs: ["--version"],
    },
    {
      id: "claude",
      label: "Claude Code",
      vendor: "Anthropic",
      protocol: "acp-adapter",
      command: localClaudeAcp,
      fallbackCommand: "claude-agent-acp",
      args: [],
      probeCommand: "claude",
      versionArgs: ["--version"],
    },
  ];
}

export async function detectProviders(appRoot?: string): Promise<ProviderInfo[]> {
  const defs = getProviderDefinitions(appRoot);
  return Promise.all(
    defs.map(async (def): Promise<ProviderInfo> => {
      const cliPath = await resolveExecutable(def.probeCommand);
      const launchPath =
        (await resolveExecutable(def.command)) ||
        (def.fallbackCommand ? await resolveExecutable(def.fallbackCommand) : null);
      const cliVersion = cliPath ? await readVersion(cliPath, def.versionArgs) : null;
      return {
        id: def.id,
        label: def.label,
        vendor: def.vendor,
        protocol: def.protocol,
        cliInstalled: Boolean(cliPath),
        cliPath,
        cliVersion,
        adapterAvailable: Boolean(launchPath),
        launchCommand: launchPath,
        launchArgs: def.args,
        ready: Boolean(cliPath && launchPath),
      };
    })
  );
}
