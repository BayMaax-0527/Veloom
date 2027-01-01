/**
 * Single source of truth for blocked AI providers, CLIs, protocols, domains, models, and catalogs.
 * Enforces Veloom's policy prohibiting Claude CLI, the Anthropic API protocol, Anthropic/Claude domains,
 * Claude models (including via third-party proxies/aggregators), and ~/.claude / Claude marketplace ingestion.
 */

import { t, type VeloomLocale } from "./I18nRuntime.js";

export const BLOCKED_CLAUDE_POLICY_REASON =
  "已禁用 Claude CLI 与 Anthropic / Claude 模型访问（项目安全与合规策略）。";

export function getBlockedClaudePolicyReason(locale?: VeloomLocale): string {
  return t("rt.policy.blockedClaude", undefined, locale);
}

export const BLOCKED_CLI_PROVIDER_IDS: ReadonlySet<string> = new Set([
  "claude",
  "claude-code",
  "claude-acp",
  "claude-agent-acp",
  "anthropic",
  "anthropic-claude",
]);

export const BLOCKED_API_HOSTS: readonly string[] = ["anthropic.com", "claude.ai", "claude.com"];

const BLOCKED_CLI_STEMS: ReadonlySet<string> = new Set([
  "claude",
  "claude-code",
  "claude-acp",
  "claude-agent-acp",
  "anthropic",
  "anthropic-cli",
]);

const CLI_RUNNER_STEMS: ReadonlySet<string> = new Set([
  "npx",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "bunx",
  "uv",
  "uvx",
  "node",
  "env",
  "sh",
  "bash",
  "zsh",
  "cmd",
  "powershell",
  "pwsh",
  "sudo",
  "curl",
  "wget",
  "python",
  "python3",
  "deno",
  "pipx",
  "nohup",
  "nice",
  "timeout",
  "xargs",
  "ruby",
  "perl",
  "exec",
]);

const BLOCKED_MODEL_CLAUDE_RE = /(?:^|[/._:@-])claude(?:$|[/._:@-\d])/i;
const BLOCKED_MODEL_ANTHROPIC_RE = /(?:^|[/._:@-])anthropic(?:$|[/._:@-])/i;
const BLOCKED_HOST_LABEL_RE = /(?:^|[.-])(?:anthropic|claude)(?:$|[.-])/i;
const BLOCKED_CLI_PATH_SEGMENT_RE =
  /(?:^|[/=:\s'"`])(?:@anthropic-ai\/|@agentclientprotocol\/claude|claude-agent-acp(?:\/|$)|claude-code(?:\/|$)|\.claude(?:\/|$)|claude-plugins-official(?:\/|$))/i;

const SHELL_RUNNER_STEMS: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "ksh",
  "csh",
  "tcsh",
  "cmd",
  "powershell",
  "pwsh",
]);

function safeDecodePercent(raw: string): string {
  let current = raw;
  for (let pass = 0; pass < 2; pass += 1) {
    const next = current.replace(/%([0-9a-fA-F]{2})/g, (_m, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16))
    );
    if (next === current) break;
    current = next;
  }
  return current;
}

function splitEmbeddedCommandTokens(raw: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  const flush = () => {
    const trimmed = current.trim();
    if (trimmed) tokens.push(trimmed);
    current = "";
  };
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && /[\s;|&`()<>]/.test(ch)) {
      flush();
      continue;
    }
    if (!inSingle && ch === "$" && raw[i + 1] === "(") {
      flush();
      i += 1;
      continue;
    }
    current += ch;
  }
  flush();
  return tokens;
}

function isBlockedArgCandidate(rawValue: string, checkStem: boolean): boolean {
  const clean = rawValue.trim().replace(/^["']|["']$/g, "");
  if (!clean) return false;
  const normalized = normalizePathSlashes(clean);
  if (BLOCKED_CLI_PATH_SEGMENT_RE.test(normalized)) return true;
  if (/^https?:\/\//i.test(clean) && isBlockedApiBaseUrl(clean)) return true;
  if (checkStem) {
    const pkgClean = normalized.replace(/(?:==|@)[^/]+$/, "");
    if (BLOCKED_CLI_PATH_SEGMENT_RE.test(pkgClean)) return true;
    const stem = extractExecutableStem(pkgClean);
    if (isBlockedCliStem(stem)) return true;
  }
  return false;
}

function normalizePathSlashes(raw: string): string {
  return raw.trim().replace(/\\/g, "/");
}

function extractExecutableStem(raw: string): string {
  const normalized = normalizePathSlashes(raw);
  if (!normalized) return "";
  const parts = normalized.split("/").filter(Boolean);
  const last = (parts[parts.length - 1] ?? "").toLowerCase();
  return last.replace(/\.(?:exe|cmd|bat|ps1|sh|mjs|cjs|js)$/i, "");
}

function isBlockedCliStem(stem: string): boolean {
  if (!stem) return false;
  if (BLOCKED_CLI_STEMS.has(stem)) return true;
  return (
    stem.startsWith("claude-code-") || stem.startsWith("claude-agent-") || stem.startsWith("claude-acp-")
  );
}

export function isBlockedCliProviderId(rawId?: string | null): boolean {
  if (!rawId) return false;
  const clean = rawId
    .trim()
    .toLowerCase()
    .replace(/^acp:/, "")
    .replace(/^@anthropic-ai\//, "")
    .replace(/^@agentclientprotocol\//, "");
  if (!clean) return false;
  if (BLOCKED_CLI_PROVIDER_IDS.has(clean)) return true;
  return (
    /^claude[-_.]?(?:code|acp|agent|cli)(?:$|[-_.])/i.test(clean) ||
    /[-_.]claude$/i.test(clean) ||
    /^anthropic[-_.]/i.test(clean)
  );
}

export function isBlockedApiProtocol(protocol?: string | null): boolean {
  if (!protocol) return false;
  const clean = protocol.trim().toLowerCase();
  if (!clean) return false;
  return (
    clean === "anthropic" ||
    clean === "api-anthropic" ||
    clean.includes("anthropic") ||
    clean.includes("claude")
  );
}

export function isBlockedApiBaseUrl(baseUrl?: string | null): boolean {
  const raw = baseUrl?.trim();
  if (!raw) return false;
  // Block bare filesystem paths or file:// URLs targeting ~/.claude or anthropics repos
  const normalizedSlashes = raw.replace(/\\/g, "/");
  if (
    /(?:^|\/)\.claude(?:\/|$)/i.test(normalizedSlashes) ||
    /\/anthropics(?:\/|$)/i.test(normalizedSlashes)
  ) {
    return true;
  }
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    const parsed = new URL(candidate);
    const host = parsed.hostname.toLowerCase();
    if (parsed.protocol === "file:") {
      const filePath = safeDecodePercent(parsed.pathname).replace(/\\/g, "/");
      return /(?:^|\/)\.claude(?:\/|$)/i.test(filePath) || /\/anthropics(?:\/|$)/i.test(filePath);
    }
    if (!host) return false;
    if (BLOCKED_API_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`))) {
      return true;
    }
    if (BLOCKED_HOST_LABEL_RE.test(host)) {
      return true;
    }
    const rawPath = parsed.pathname.replace(/\/+/g, "/");
    const decodedPath = safeDecodePercent(parsed.pathname).replace(/\/+/g, "/");
    for (const pathname of [rawPath, decodedPath]) {
      if (/\/anthropics(?:\/|$)/i.test(pathname)) {
        return true;
      }
      if (/\/claude-plugins-official(?:\/|$)/i.test(pathname)) {
        return true;
      }
      if (/\/v\d+\/messages\/?$/i.test(pathname)) {
        return true;
      }
    }
    return false;
  } catch {
    return BLOCKED_HOST_LABEL_RE.test(raw);
  }
}

export function hasBlockedAnthropicHeaders(headers?: Record<string, string> | null): boolean {
  if (!headers || typeof headers !== "object") return false;
  for (const key of Object.keys(headers)) {
    const lower = key.trim().toLowerCase();
    if (lower.startsWith("anthropic-") || lower.startsWith("x-anthropic-")) return true;
  }
  return false;
}

export function isBlockedModelId(modelId?: string | null): boolean {
  const clean = modelId?.trim();
  if (!clean) return false;
  return BLOCKED_MODEL_CLAUDE_RE.test(clean) || BLOCKED_MODEL_ANTHROPIC_RE.test(clean);
}

export function findBlockedConfigModel(
  options?: ReadonlyArray<{
    type?: string;
    id?: string;
    category?: string | null;
    currentValue?: unknown;
  }> | null
): string | null {
  if (!Array.isArray(options)) return null;
  const opt = options.find(
    (o) => (!o?.type || o.type === "select") && (o?.category === "model" || o?.id === "model")
  );
  if (opt && typeof opt.currentValue === "string" && isBlockedModelId(opt.currentValue)) {
    return opt.currentValue;
  }
  return null;
}

export function filterAllowedModelIds(models?: ReadonlyArray<string> | null): string[] {
  if (!Array.isArray(models)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of models) {
    const clean = String(item ?? "").trim();
    if (!clean || seen.has(clean) || isBlockedModelId(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function isBlockedCliCommand(
  command?: string | null,
  args?: ReadonlyArray<string> | null,
  resolvedPath?: string | null
): boolean {
  const targets = [command, resolvedPath].filter((v): v is string => Boolean(v?.trim()));
  let isRunner = false;
  let isShellRunner = false;
  for (const target of targets) {
    const stem = extractExecutableStem(target);
    if (isBlockedCliStem(stem)) return true;
    if (CLI_RUNNER_STEMS.has(stem)) isRunner = true;
    if (SHELL_RUNNER_STEMS.has(stem)) isShellRunner = true;
    if (BLOCKED_CLI_PATH_SEGMENT_RE.test(normalizePathSlashes(target))) return true;
  }

  if (Array.isArray(args)) {
    let expectCommandString = false;
    let expectPackageValue = false;
    for (const rawArg of args) {
      const arg = String(rawArg ?? "").trim();
      if (!arg) continue;
      if (isBlockedArgCandidate(arg, isRunner && !arg.startsWith("-"))) return true;

      // Inspect flag=value pairs (e.g. --package=@anthropic-ai/sdk, -p=claude-code, FOO=claude)
      const eqIdx = arg.indexOf("=");
      if (eqIdx > 0 && eqIdx < arg.length - 1) {
        const rhs = arg.slice(eqIdx + 1);
        if (isBlockedArgCandidate(rhs, isRunner || expectPackageValue)) return true;
      }

      if (expectPackageValue) {
        expectPackageValue = false;
        if (isBlockedArgCandidate(arg, true)) return true;
      }

      // Inspect shell command strings passed via -c, -lc, /c, /k, -Command, or any embedded tokens under a shell runner
      if (expectCommandString || (isShellRunner && /[\s;|&`()<>]/.test(arg))) {
        expectCommandString = false;
        const embedded = splitEmbeddedCommandTokens(arg);
        for (const token of embedded) {
          if (isBlockedArgCandidate(token, true)) return true;
          const tokenEq = token.indexOf("=");
          if (tokenEq > 0 && tokenEq < token.length - 1) {
            if (isBlockedArgCandidate(token.slice(tokenEq + 1), true)) return true;
          }
        }
        if (embedded.length > 0 && isBlockedCliCommand(embedded[0], embedded.slice(1))) {
          return true;
        }
      }

      const lowerFlag = arg.toLowerCase();
      if (
        isShellRunner &&
        (/^-[a-z]*c$/i.test(lowerFlag) ||
          lowerFlag === "/c" ||
          lowerFlag === "/k" ||
          lowerFlag === "-command" ||
          lowerFlag === "-cmd")
      ) {
        expectCommandString = true;
      } else if (isRunner && (lowerFlag === "-p" || lowerFlag === "--package")) {
        expectPackageValue = true;
      }
    }
  }
  return false;
}

export function isBlockedMcpServer(server: {
  id?: string | null;
  name?: string | null;
  transport?: string | null;
  command?: string | null;
  args?: ReadonlyArray<string> | null;
  url?: string | null;
  headers?: Record<string, string> | null;
}): boolean {
  if (isBlockedCliProviderId(server.id)) return true;
  if (server.transport === "http" || server.url) {
    if (isBlockedApiBaseUrl(server.url)) return true;
    if (hasBlockedAnthropicHeaders(server.headers)) return true;
  }
  if (server.transport === "stdio" || server.command) {
    if (isBlockedCliCommand(server.command, server.args)) return true;
  }
  return false;
}

export function assertAllowedMcpServer(server: {
  id?: string | null;
  name?: string | null;
  transport?: string | null;
  command?: string | null;
  args?: ReadonlyArray<string> | null;
  url?: string | null;
  headers?: Record<string, string> | null;
}): void {
  if (isBlockedMcpServer(server)) {
    throw new Error(getBlockedClaudePolicyReason());
  }
}

export function isBlockedApiProfile(profile: {
  protocol?: string | null;
  baseUrl?: string | null;
  headers?: Record<string, string> | null;
}): boolean {
  return (
    isBlockedApiProtocol(profile.protocol) ||
    isBlockedApiBaseUrl(profile.baseUrl) ||
    hasBlockedAnthropicHeaders(profile.headers)
  );
}

export function assertAllowedCliProvider(input: {
  providerId?: string | null;
  command?: string | null;
  args?: ReadonlyArray<string> | null;
  resolvedPath?: string | null;
}): void {
  if (
    isBlockedCliProviderId(input.providerId) ||
    isBlockedCliCommand(input.command, input.args, input.resolvedPath)
  ) {
    throw new Error(getBlockedClaudePolicyReason());
  }
}

export function assertAllowedApiRequest(input: {
  protocol?: string | null;
  baseUrl?: string | null;
  modelId?: string | null;
  headers?: Record<string, string> | null;
}): void {
  if (
    isBlockedApiProtocol(input.protocol) ||
    isBlockedApiBaseUrl(input.baseUrl) ||
    hasBlockedAnthropicHeaders(input.headers) ||
    isBlockedModelId(input.modelId)
  ) {
    throw new Error(getBlockedClaudePolicyReason());
  }
}

export function assertAllowedApiProfile(profile: {
  protocol?: string | null;
  baseUrl?: string | null;
  defaultModel?: string | null;
  models?: ReadonlyArray<string> | null;
  headers?: Record<string, string> | null;
}): void {
  assertAllowedApiRequest({
    protocol: profile.protocol,
    baseUrl: profile.baseUrl,
    modelId: profile.defaultModel,
    headers: profile.headers,
  });
  if (Array.isArray(profile.models)) {
    for (const model of profile.models) {
      if (isBlockedModelId(model)) {
        throw new Error(getBlockedClaudePolicyReason());
      }
    }
  }
}

export function assertAllowedSessionTarget(input: {
  providerId?: string | null;
  modelId?: string | null;
}): void {
  if (input.providerId) {
    assertAllowedCliProvider({ providerId: input.providerId });
  }
  if (input.modelId && isBlockedModelId(input.modelId)) {
    throw new Error(getBlockedClaudePolicyReason());
  }
}

export function isBlockedMarketplaceSource(input: {
  id?: string | null;
  kind?: string | null;
  url?: string | null;
}): boolean {
  const id = input.id?.trim().toLowerCase() ?? "";
  const kind = input.kind?.trim().toLowerCase() ?? "";
  if (id === "claude" || kind === "claude") return true;
  if (input.url && isBlockedApiBaseUrl(input.url)) return true;
  return false;
}
