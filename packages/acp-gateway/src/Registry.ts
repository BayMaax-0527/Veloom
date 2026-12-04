import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type {
  AcpProviderId,
  CliOverrideConfig,
  CliTestResult,
  OfficialCliMetricItem,
  OfficialCliUsageProbe,
  ProviderInfo,
} from "../../shared/src/Types.js";

const execFileAsync = promisify(execFile);

interface ProviderDef {
  id: AcpProviderId;
  label: string;
  vendor: string;
  protocol: "acp-native" | "acp-adapter";
  command: string;
  fallbackCommand?: string;
  args: string[];
  probeCommand: string;
  versionArgs: string[];
}

function buildCliEnv(
  extraPathDir?: string | null,
  extraEnv?: Record<string, string | undefined>
): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = { ...process.env };
  const pathParts = [
    ...(extraPathDir ? [extraPathDir] : []),
    ...(base.PATH ? base.PATH.split(":") : []),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(homedir(), ".local", "bin"),
  ].filter(Boolean);
  base.PATH = Array.from(new Set(pathParts)).join(":");
  if (!base.TERM || base.TERM === "dumb") {
    base.TERM = "xterm-256color";
  }
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined) delete base[k];
      else base[k] = v;
    }
  }
  return base;
}

function stripAnsiAndSpinner(raw: string): string {
  // Remove ANSI escape sequences and spinner carriage-return frames
  const noAnsi = raw.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
  return noAnsi
    .split("\n")
    .map((line) => {
      const parts = line.split("\r");
      return parts[parts.length - 1] ?? "";
    })
    .join("\n");
}

async function runCliSafe(
  executable: string,
  args: string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv
): Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(executable, args, {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env,
    });
    return { ok: true, exitCode: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
  } catch (err) {
    const e = err as {
      code?: number | string;
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      message?: string;
    };
    return {
      ok: false,
      exitCode: typeof e.code === "number" ? e.code : null,
      stdout: String(e.stdout ?? ""),
      stderr: String(e.stderr ?? ""),
      error: e.message ? String(e.message) : String(err),
    };
  }
}

async function resolveExecutable(command: string, env?: NodeJS.ProcessEnv): Promise<string | null> {
  const clean = command.trim();
  if (!clean) return null;
  if (clean.includes("/")) {
    try {
      await access(clean, constants.X_OK);
      return clean;
    } catch {
      return null;
    }
  }
  const probeEnv = env ?? buildCliEnv();
  try {
    const { stdout } = await execFileAsync("which", [clean], { timeout: 3000, env: probeEnv });
    const found = stdout.trim().split("\n")[0];
    if (found) return found;
  } catch {
    // fallback to common bin directories
  }
  for (const dir of ["/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local", "bin")]) {
    const candidate = join(dir, clean);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

async function readVersion(
  executable: string,
  versionArgs: string[] = ["--version"],
  env?: NodeJS.ProcessEnv
): Promise<string> {
  const res = await runCliSafe(executable, versionArgs, 5000, env ?? buildCliEnv());
  const cleaned = stripAnsiAndSpinner(res.stdout || res.stderr).trim();
  const firstLine = cleaned.split(/\r?\n/).find((l) => l.trim().length > 0);
  return firstLine?.trim().slice(0, 80) || "unknown";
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

export async function detectProviders(
  appRoot?: string,
  cliOverrides?: Record<string, CliOverrideConfig>
): Promise<ProviderInfo[]> {
  const defs = getProviderDefinitions(appRoot);
  const env = buildCliEnv();
  return Promise.all(
    defs.map(async (def): Promise<ProviderInfo> => {
      const overridePath = cliOverrides?.[def.id]?.cliPath?.trim() || null;
      const cliPath = overridePath
        ? await resolveExecutable(overridePath, env)
        : await resolveExecutable(def.probeCommand, env);
      const launchPath =
        def.protocol === "acp-native" && overridePath
          ? cliPath
          : (await resolveExecutable(def.command, env)) ||
            (def.fallbackCommand ? await resolveExecutable(def.fallbackCommand, env) : null);
      const cliVersion = cliPath ? await readVersion(cliPath, def.versionArgs, env) : null;
      return {
        id: def.id,
        label: def.label,
        vendor: def.vendor,
        protocol: def.protocol,
        kind: "acp",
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

export async function testSingleCliProvider(
  providerId: AcpProviderId,
  appRoot?: string,
  customPath?: string | null,
  extraEnv?: Record<string, string | undefined>
): Promise<CliTestResult> {
  const started = Date.now();
  const def = getProviderDefinitions(appRoot).find((d) => d.id === providerId);
  if (!def) {
    return {
      ok: false,
      providerId,
      cliPath: null,
      launchCommand: null,
      version: null,
      latencyMs: Date.now() - started,
      error: `未知的 CLI 引擎：${providerId}`,
    };
  }
  const trimmedCustom = customPath?.trim() || null;
  const env = buildCliEnv(trimmedCustom?.includes("/") ? dirname(trimmedCustom) : null, extraEnv);
  const cliPath = trimmedCustom
    ? await resolveExecutable(trimmedCustom, env)
    : await resolveExecutable(def.probeCommand, env);
  if (!cliPath) {
    return {
      ok: false,
      providerId,
      cliPath: null,
      launchCommand: null,
      version: null,
      latencyMs: Date.now() - started,
      error: trimmedCustom
        ? `指定路径不存在或不可执行：${trimmedCustom}`
        : `未在系统 PATH 中检测到 ${def.probeCommand}`,
    };
  }
  const launchCommand =
    def.protocol === "acp-native" && trimmedCustom
      ? cliPath
      : (await resolveExecutable(def.command, env)) ||
        (def.fallbackCommand ? await resolveExecutable(def.fallbackCommand, env) : null);

  const verRes = await runCliSafe(cliPath, def.versionArgs, 6000, env);
  const cleaned = stripAnsiAndSpinner(verRes.stdout || verRes.stderr).trim();
  const version = cleaned.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim().slice(0, 80) || null;

  if (!verRes.ok && !version) {
    return {
      ok: false,
      providerId,
      cliPath,
      launchCommand,
      version: null,
      latencyMs: Date.now() - started,
      error: verRes.error || `执行 ${cliPath} ${def.versionArgs.join(" ")} 失败`,
    };
  }
  if (!launchCommand) {
    return {
      ok: false,
      providerId,
      cliPath,
      launchCommand: null,
      version,
      latencyMs: Date.now() - started,
      error: `已检测到 CLI (${version ?? cliPath})，但缺少 ACP 适配启动器 (${def.command})`,
    };
  }
  return {
    ok: true,
    providerId,
    cliPath,
    launchCommand,
    version,
    latencyMs: Date.now() - started,
  };
}

/**
 * Strictly compliant CLI usage & status probe.
 * Executes ONLY documented official CLI subcommands (`--version`, `agy models`,
 * `agy conversations list --limit 0`, `codex login status`, `codex doctor --json --summary`).
 * Never inspects auth tokens, never proxies traffic, and never calls private endpoints.
 */
export async function probeOfficialCliUsage(
  appRoot?: string,
  cliOverrides?: Record<string, CliOverrideConfig>,
  extraEnv?: Record<string, string | undefined>
): Promise<OfficialCliUsageProbe[]> {
  const providers = await detectProviders(appRoot, cliOverrides);

  return Promise.all(
    providers.map(async (provider): Promise<OfficialCliUsageProbe> => {
      const started = Date.now();
      const probedAt = new Date().toISOString();
      const providerId = provider.id as AcpProviderId;
      const base: OfficialCliUsageProbe = {
        providerId,
        label: provider.label,
        vendor: provider.vendor,
        installed: provider.cliInstalled,
        ready: provider.ready,
        cliPath: provider.cliPath,
        version: provider.cliVersion,
        latencyMs: 0,
        authStatus: null,
        modelsCount: null,
        availableModels: [],
        savedConversations: null,
        diskUsage: null,
        healthStatus: "unknown",
        healthSummary: null,
        metrics: [],
        commandsExecuted: [],
        probedAt,
      };

      if (!provider.cliInstalled || !provider.cliPath) {
        base.latencyMs = Date.now() - started;
        base.healthSummary = "本机未安装该官方 CLI";
        return base;
      }

      const cliPath = provider.cliPath;
      const env = buildCliEnv(dirname(cliPath), extraEnv);

      if (providerId === "antigravity") {
        base.commandsExecuted = ["agy --version", "agy conversations list --limit 0", "agy models"];
        const [convRes, modelsRes] = await Promise.all([
          runCliSafe(cliPath, ["conversations", "list", "--limit", "0"], 8000, env),
          runCliSafe(cliPath, ["models"], 10000, env),
        ]);

        const convText = stripAnsiAndSpinner(convRes.stdout || convRes.stderr);
        const convMatch = /Saved conversations:\s*(\d+)\s*\(total\s*([^)]+)\)/i.exec(convText);
        if (convMatch) {
          base.savedConversations = Number(convMatch[1]);
          base.diskUsage = convMatch[2].trim();
        }

        const modelsText = stripAnsiAndSpinner(modelsRes.stdout || "");
        const modelLines = modelsText
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => /^[a-z0-9][a-z0-9._-]{2,}\s+\S/i.test(l) && !/^Fetching/i.test(l));
        const modelIds = modelLines.map((l) => l.split(/\s+/)[0]).filter(Boolean);
        if (modelIds.length > 0) {
          base.availableModels = modelIds;
          base.modelsCount = modelIds.length;
          base.authStatus = `已就绪 · 可用 ${modelIds.length} 个官方模型`;
          base.healthStatus = "ok";
          base.healthSummary = "官方 CLI 正常响应";
        } else if (convRes.ok) {
          base.authStatus = "CLI 已就绪（模型列表未返回）";
          base.healthStatus = "warn";
          base.healthSummary = "本地会话查询正常，模型列表拉取超时或未登录";
        } else {
          base.healthStatus = "warn";
          base.healthSummary = convRes.error || modelsRes.error || "部分官方 CLI 命令未返回数据";
        }

        const metrics: OfficialCliMetricItem[] = [];
        if (base.version) metrics.push({ label: "CLI 版本", value: base.version });
        if (base.savedConversations !== null) {
          metrics.push({ label: "CLI 本地会话", value: `${base.savedConversations} 个` });
        }
        if (base.diskUsage) {
          metrics.push({ label: "本地会话存储", value: base.diskUsage });
        }
        if (base.modelsCount !== null) {
          metrics.push({ label: "官方可用模型", value: `${base.modelsCount} 个` });
        }
        base.metrics = metrics;
        base.latencyMs = Date.now() - started;
        return base;
      }

      if (providerId === "codex") {
        base.commandsExecuted = ["codex --version", "codex login status", "codex doctor --json --summary"];
        const [loginRes, doctorRes] = await Promise.all([
          runCliSafe(cliPath, ["login", "status"], 6000, env),
          runCliSafe(cliPath, ["doctor", "--json", "--summary"], 12000, env),
        ]);

        const loginLine = stripAnsiAndSpinner(loginRes.stdout || loginRes.stderr)
          .trim()
          .split(/\r?\n/)
          .find((l) => l.trim().length > 0);
        if (loginLine) {
          base.authStatus = loginLine.trim();
        }

        const metrics: OfficialCliMetricItem[] = [];
        if (base.version) metrics.push({ label: "CLI 版本", value: base.version });
        if (base.authStatus) metrics.push({ label: "登录状态", value: base.authStatus });

        const rawJson = (doctorRes.stdout || "").trim();
        const jsonStart = rawJson.indexOf("{");
        if (jsonStart >= 0) {
          try {
            const parsed = JSON.parse(rawJson.slice(jsonStart)) as {
              overallStatus?: string;
              checks?: Record<
                string,
                {
                  status?: string;
                  summary?: string;
                  details?: Record<string, string>;
                }
              >;
            };
            const checks = parsed.checks ?? {};
            const checkList = Object.values(checks);
            const okCount = checkList.filter((c) => c.status === "ok").length;
            const warnCount = checkList.filter((c) => c.status === "warning" || c.status === "warn").length;
            const failCount = checkList.filter((c) => c.status === "fail" || c.status === "error").length;

            if (failCount > 0) {
              base.healthStatus = "warn";
            } else if (warnCount > 0) {
              base.healthStatus = "warn";
            } else if (okCount > 0) {
              base.healthStatus = "ok";
            }
            const parts: string[] = [`${okCount} 项通过`];
            if (warnCount > 0) parts.push(`${warnCount} 项提示`);
            if (failCount > 0) parts.push(`${failCount} 项异常`);
            base.healthSummary = `doctor 体检：${parts.join(" · ")}`;

            const parity = checks["state.rollout_db_parity"]?.details;
            if (parity) {
              const totalRows = Number(parity["rollout DB rows"]);
              const activeRows = parity["rollout DB active rows"];
              const archivedRows = parity["rollout DB archived rows"];
              const sources = parity["rollout DB sources"];
              if (Number.isFinite(totalRows)) {
                base.savedConversations = totalRows;
                metrics.push({
                  label: "CLI 线程归档",
                  value:
                    activeRows !== undefined && archivedRows !== undefined
                      ? `${totalRows} 条（活跃 ${activeRows} / 归档 ${archivedRows}）`
                      : `${totalRows} 条`,
                });
              }
              if (sources) {
                metrics.push({ label: "来源分布", value: sources });
              }
            }
            const diskAvail = checks["system.disk"]?.details?.["CODEX_HOME available"];
            if (diskAvail) {
              metrics.push({ label: "可用磁盘空间", value: diskAvail });
            }
          } catch {
            base.healthStatus = loginRes.ok ? "ok" : "warn";
            base.healthSummary = "已获取登录状态（doctor 输出非 JSON）";
          }
        } else {
          base.healthStatus = loginRes.ok ? "ok" : "warn";
          base.healthSummary = loginRes.ok ? "登录状态正常" : "无法获取 doctor 报告";
        }

        base.metrics = metrics;
        base.latencyMs = Date.now() - started;
        return base;
      }

      // Claude Code / Gemini CLI: official --version check (and ready status)
      const binName = providerId === "claude" ? "claude" : "gemini";
      base.commandsExecuted = [`${binName} --version`];
      base.healthStatus = provider.ready ? "ok" : "warn";
      base.healthSummary = provider.ready ? "官方 CLI 与 ACP 引擎均已就绪" : "已检测到 CLI，缺少 ACP 启动器";
      base.metrics = [
        ...(base.version ? [{ label: "CLI 版本", value: base.version }] : []),
        { label: "ACP 就绪状态", value: provider.ready ? "已就绪" : "缺少适配器" },
      ];
      base.latencyMs = Date.now() - started;
      return base;
    })
  );
}
