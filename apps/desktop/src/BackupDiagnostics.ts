import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, normalize, relative, resolve, sep } from "node:path";
import JSZip from "jszip";
import type { QuietHoursConfig } from "../../../packages/shared/src/CoreTypes.js";

export interface RuntimeDiagnosticEntry {
  at: string;
  level: "info" | "warn" | "error";
  area: string;
  message: string;
}

const MAX_DIAGNOSTIC_ENTRIES = 250;
const runtimeDiagnostics: RuntimeDiagnosticEntry[] = [];

export function redactSensitiveText(input: string): string {
  return input
    .replace(/(Bearer\s+)[A-Za-z0-9._\-~+/=]{8,}/gi, "$1[REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_\-]{10,}|AIza[0-9A-Za-z\-_]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/g, "[REDACTED_KEY]")
    .replace(/enc:v1:[A-Za-z0-9+/=]{8,}/g, "[REDACTED_ENCRYPTED]")
    .replace(/("(?:apiKey|password|encryptedPassword|accessToken|refreshToken|token|secret|authorization|cookie)"\s*:\s*)"[^"]*"/gi, '$1"[REDACTED]"');
}

export function appendRuntimeDiagnostic(
  level: RuntimeDiagnosticEntry["level"],
  area: string,
  message: string
): void {
  runtimeDiagnostics.push({
    at: new Date().toISOString(),
    level,
    area,
    message: redactSensitiveText(message).slice(0, 1200),
  });
  if (runtimeDiagnostics.length > MAX_DIAGNOSTIC_ENTRIES) {
    runtimeDiagnostics.splice(0, runtimeDiagnostics.length - MAX_DIAGNOSTIC_ENTRIES);
  }
}

export function getRuntimeDiagnostics(): RuntimeDiagnosticEntry[] {
  return runtimeDiagnostics.slice();
}

function parseHhMm(value: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

export function isWithinQuietHours(
  config: QuietHoursConfig | null | undefined,
  now: Date = new Date()
): boolean {
  if (!config || !config.enabled) return false;
  const startMin = parseHhMm(config.start);
  const endMin = parseHhMm(config.end);
  if (startMin === null || endMin === null || startMin === endMin) return false;
  const curMin = now.getHours() * 60 + now.getMinutes();
  if (startMin < endMin) {
    return curMin >= startMin && curMin < endMin;
  }
  // Overnight wrap (e.g. 22:00 -> 08:30)
  return curMin >= startMin || curMin < endMin;
}

function stripSecretsDeep(value: unknown, keyHint = ""): unknown {
  if (Array.isArray(value)) return value.map((item) => stripSecretsDeep(item));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const lk = k.toLowerCase();
      if (
        lk === "apikey" ||
        lk === "password" ||
        lk === "encryptedpassword" ||
        lk === "accesstoken" ||
        lk === "refreshtoken" ||
        lk === "token" ||
        lk === "secret" ||
        lk === "authorization" ||
        lk === "clientsecret"
      ) {
        out[k] = "";
      } else if (lk === "headers" || lk === "env") {
        // Strip values of HTTP headers & env vars while keeping key names for visibility
        if (v && typeof v === "object" && !Array.isArray(v)) {
          out[k] = Object.fromEntries(Object.keys(v as Record<string, unknown>).map((hk) => [hk, ""]));
        } else {
          out[k] = {};
        }
      } else {
        out[k] = stripSecretsDeep(v, k);
      }
    }
    return out;
  }
  if (typeof value === "string") {
    if (value.startsWith("enc:v1:") || /apikey|password|token|secret/i.test(keyHint)) {
      return "";
    }
    return redactSensitiveText(value);
  }
  return value;
}

const SAFE_CONFIG_JSON_FILES = [
  "preferences.json",
  "permission-policy.json",
  "plugin-marketplaces.json",
  "mcp.json",
  "api-providers.json",
  "mail-accounts.json",
  "calendar-feeds.json",
  "looms.json",
];

async function addDirectoryToZip(zip: JSZip, sourceDir: string, zipPrefix: string, maxFiles = 400): Promise<number> {
  let count = 0;
  async function walk(cur: string) {
    if (count >= maxFiles) return;
    let entries;
    try {
      entries = await readdir(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (count >= maxFiles) break;
      if (entry.isSymbolicLink()) continue;
      if (entry.name === "mcp-tokens.json" || entry.name.endsWith(".key") || entry.name.endsWith(".pem")) continue;
      const full = join(cur, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const info = await stat(full).catch(() => null);
        if (!info || info.size > 15 * 1024 * 1024) continue;
        const rel = relative(sourceDir, full).replace(/\\/g, "/");
        const buf = await readFile(full);
        zip.file(`${zipPrefix}/${rel}`, buf);
        count += 1;
      }
    }
  }
  await walk(sourceDir);
  return count;
}

export async function exportSanitizedBackupBuffer(params: {
  dataDir: string;
  configDir?: string;
}): Promise<{ buffer: Buffer; fileCount: number }> {
  const configDir = params.configDir ?? join(params.dataDir, "config");
  const zip = new JSZip();
  let fileCount = 0;

  for (const name of SAFE_CONFIG_JSON_FILES) {
    const filePath = join(configDir, name);
    try {
      const raw = await readFile(filePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      const sanitized = stripSecretsDeep(parsed);
      zip.file(`config/${name}`, JSON.stringify(sanitized, null, 2));
      fileCount += 1;
    } catch {
      // optional config file missing
    }
  }

  fileCount += await addDirectoryToZip(zip, join(configDir, "skills"), "config/skills");
  fileCount += await addDirectoryToZip(zip, join(params.dataDir, "loom2"), "loom2");

  zip.file(
    "manifest.json",
    JSON.stringify(
      {
        schema: "veloom-backup-v1",
        createdAt: new Date().toISOString(),
        sanitized: true,
        excludedSecrets: ["apiKey", "password", "encryptedPassword", "mcp-tokens.json", "headers", "env"],
        fileCount,
      },
      null,
      2
    )
  );

  const buffer = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  return { buffer, fileCount };
}

function assertSafeArchiveEntry(entryName: string): string | null {
  const normalized = normalize(entryName.replace(/\\/g, "/")).replace(/^\/+/, "");
  if (!normalized || normalized.startsWith("..") || normalized.includes("/../") || normalized === "..") {
    return null;
  }
  if (normalized === "manifest.json") return null;
  if (normalized.endsWith("mcp-tokens.json")) return null;
  if (!normalized.startsWith("config/") && !normalized.startsWith("loom2/")) return null;
  return normalized;
}

export async function restoreSanitizedBackupBuffer(params: {
  zipBuffer: Buffer;
  dataDir: string;
  configDir?: string;
}): Promise<{ ok: boolean; restoredFiles: number; error?: string }> {
  const zip = await JSZip.loadAsync(params.zipBuffer);
  const manifestEntry = zip.file("manifest.json");
  if (!manifestEntry) {
    return { ok: false, restoredFiles: 0, error: "无效的 Veloom 备份文件：缺少 manifest.json" };
  }
  const manifestRaw = await manifestEntry.async("string");
  let manifest: { schema?: string };
  try {
    manifest = JSON.parse(manifestRaw) as { schema?: string };
  } catch {
    return { ok: false, restoredFiles: 0, error: "备份 manifest.json 格式损坏" };
  }
  if (manifest.schema !== "veloom-backup-v1") {
    return { ok: false, restoredFiles: 0, error: `不支持的备份格式版本：${String(manifest.schema ?? "unknown")}` };
  }

  const targetDataRoot = resolve(params.dataDir);
  const targetConfigRoot = resolve(params.configDir ?? join(targetDataRoot, "config"));
  let restoredFiles = 0;

  for (const [entryName, fileObj] of Object.entries(zip.files)) {
    if (fileObj.dir) continue;
    const safeRel = assertSafeArchiveEntry(entryName);
    if (!safeRel) continue;

    const dest = safeRel.startsWith("config/")
      ? resolve(targetConfigRoot, safeRel.slice("config/".length))
      : resolve(targetDataRoot, safeRel);
    const allowedParent = safeRel.startsWith("config/") ? targetConfigRoot : targetDataRoot;
    if (dest !== allowedParent && !dest.startsWith(allowedParent + sep)) {
      continue;
    }

    await mkdir(dirname(dest), { recursive: true });
    const content = await fileObj.async("nodebuffer");
    await writeFile(dest, content);
    restoredFiles += 1;
  }

  return { ok: true, restoredFiles };
}

export function buildSanitizedDiagnosticsMarkdown(params: {
  appVersion: string;
  platform: string;
  nodeVersion: string;
  keychainEncrypted: boolean;
  providersSummary: Array<{ id: string; ready: boolean; detail?: string }>;
  mcpSummary: Array<{ name: string; enabled: boolean; transport: string; hasAuth: boolean }>;
  mailSummary: Array<{ name: string; enabled: boolean; hasPassword: boolean; lastError?: string | null }>;
  projectCount: number;
}): string {
  const lines: string[] = [
    "# Veloom 脱敏诊断报告",
    "",
    `- 生成时间：${new Date().toISOString()}`,
    `- 应用版本：${params.appVersion}`,
    `- 运行平台：${params.platform} · Node ${params.nodeVersion}`,
    `- 钥匙串加密状态：${params.keychainEncrypted ? "已启用" : "未启用"}`,
    `- 已管理本地空间数：${params.projectCount}`,
    "",
    "## AI 引擎就绪状态",
    ...params.providersSummary.map((p) => `- ${p.id}: ${p.ready ? "就绪" : "未就绪"}${p.detail ? ` (${redactSensitiveText(p.detail)})` : ""}`),
    "",
    "## MCP 连接器概览（已脱敏）",
    ...(params.mcpSummary.length
      ? params.mcpSummary.map((m) => `- ${m.name} [${m.transport}] enabled=${m.enabled} hasAuth=${m.hasAuth}`)
      : ["- 暂无"]),
    "",
    "## 通用邮箱状态（已脱敏）",
    ...(params.mailSummary.length
      ? params.mailSummary.map(
          (m) => `- ${m.name} enabled=${m.enabled} hasPassword=${m.hasPassword}${m.lastError ? ` error=${redactSensitiveText(m.lastError)}` : ""}`
        )
      : ["- 暂无"]),
    "",
    "## 近期运行诊断日志（已脱敏）",
    ...(runtimeDiagnostics.length
      ? runtimeDiagnostics.slice(-80).map((d) => `- [${d.at}] [${d.level.toUpperCase()}] (${d.area}) ${d.message}`)
      : ["- 无异常日志"]),
    "",
  ];
  return redactSensitiveText(lines.join("\n"));
}
