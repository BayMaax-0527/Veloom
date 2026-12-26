import type { QuietHoursConfig } from "../../../packages/shared/src/CoreTypes.js";

import { redactSensitiveText } from "./BackupConfig.js";
import { logRuntimeEvent, readRecentPersistedLogs } from "./VeloomLogger.js";

export { redactSensitiveText };
export { exportSanitizedBackupBuffer, restoreSanitizedBackupBuffer } from "./BackupArchive.js";

export interface RuntimeDiagnosticEntry {
  at: string;
  level: "info" | "warn" | "error";
  area: string;
  message: string;
}

const MAX_DIAGNOSTIC_ENTRIES = 250;
const runtimeDiagnostics: RuntimeDiagnosticEntry[] = [];

export function appendRuntimeDiagnostic(
  level: RuntimeDiagnosticEntry["level"],
  area: string,
  message: string
): void {
  const safeMsg = redactSensitiveText(message).slice(0, 1200);
  runtimeDiagnostics.push({
    at: new Date().toISOString(),
    level,
    area,
    message: safeMsg,
  });
  if (runtimeDiagnostics.length > MAX_DIAGNOSTIC_ENTRIES) {
    runtimeDiagnostics.splice(0, runtimeDiagnostics.length - MAX_DIAGNOSTIC_ENTRIES);
  }
  logRuntimeEvent(level, area, safeMsg);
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

export function buildSanitizedDiagnosticsMarkdown(params: {
  appVersion: string;
  platform: string;
  nodeVersion: string;
  electronVersion?: string;
  keychainEncrypted: boolean;
  providersSummary: Array<{ id: string; ready: boolean; detail?: string }>;
  mcpSummary: Array<{ name: string; enabled: boolean; transport: string; hasAuth: boolean }>;
  mailSummary: Array<{ name: string; enabled: boolean; hasPassword: boolean; lastError?: string | null }>;
  projectCount: number;
  storageSummary?: {
    mainDbBytes: number;
    mainWalBytes: number;
    loomDbBytes?: number;
    quickCheckOk: boolean;
  };
  workerHealth?: {
    state: string;
    restartsInWindow: number;
    totalRestarts: number;
    lastFault: string | null;
    circuitOpen: boolean;
  };
}): string {
  const lines: string[] = [
    "# Veloom 脱敏诊断报告",
    "",
    `- 生成时间：${new Date().toISOString()}`,
    `- 应用版本：${params.appVersion}`,
    `- 运行平台：${params.platform} · Node ${params.nodeVersion}${params.electronVersion ? ` · Electron ${params.electronVersion}` : ""}`,
    `- 钥匙串加密状态：${params.keychainEncrypted ? "已启用" : "未启用"}`,
    `- 已管理本地空间数：${params.projectCount}`,
    ...(params.storageSummary
      ? [
          `- 主库体积：${Math.round(params.storageSummary.mainDbBytes / 1024)} KiB · WAL：${Math.round(params.storageSummary.mainWalBytes / 1024)} KiB${params.storageSummary.loomDbBytes !== undefined ? ` · 脉络库：${Math.round(params.storageSummary.loomDbBytes / 1024)} KiB` : ""} · 完整性：${params.storageSummary.quickCheckOk ? "OK" : "ERROR"}`,
        ]
      : []),
    "",
    "## AI 引擎就绪状态",
    ...params.providersSummary.map(
      (p) =>
        `- ${p.id}: ${p.ready ? "就绪" : "未就绪"}${p.detail ? ` (${redactSensitiveText(p.detail)})` : ""}`
    ),
    "",
    "## MCP 连接器概览（已脱敏）",
    ...(params.mcpSummary.length
      ? params.mcpSummary.map((m) => `- ${m.name} [${m.transport}] enabled=${m.enabled} hasAuth=${m.hasAuth}`)
      : ["- 暂无"]),
    "",
    "## 通用邮箱状态（已脱敏）",
    ...(params.mailSummary.length
      ? params.mailSummary.map(
          (m) =>
            `- ${m.name} enabled=${m.enabled} hasPassword=${m.hasPassword}${m.lastError ? ` error=${redactSensitiveText(m.lastError)}` : ""}`
        )
      : ["- 暂无"]),
    ...(params.workerHealth
      ? [
          "",
          "## 后台脉络 Worker 健康状态",
          `- state=${params.workerHealth.state} circuitOpen=${params.workerHealth.circuitOpen} restartsInWindow=${params.workerHealth.restartsInWindow} totalRestarts=${params.workerHealth.totalRestarts}${params.workerHealth.lastFault ? ` lastFault=${redactSensitiveText(params.workerHealth.lastFault)}` : ""}`,
        ]
      : []),
    "",
    "## 近期运行诊断日志（已脱敏）",
    ...(() => {
      const merged: Array<{ ts: string; line: string }> = [];
      const seen = new Set<string>();
      for (const d of runtimeDiagnostics.slice(-80)) {
        const key = `${d.at}|${d.level}|${d.area}|${d.message}`;
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push({ ts: d.at, line: `- [${d.at}] [${d.level.toUpperCase()}] (${d.area}) ${d.message}` });
      }
      for (const d of readRecentPersistedLogs(80)) {
        const key = `${d.ts}|${d.level}|${d.area}|${d.msg}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const metaStr =
          d.meta !== undefined
            ? ` meta=${redactSensitiveText(
                typeof d.meta === "string" ? d.meta : JSON.stringify(d.meta)
              ).slice(0, 400)}`
            : "";
        merged.push({
          ts: d.ts,
          line: `- [${d.ts}] [${d.level.toUpperCase()}] (${d.area})${d.traceId ? ` #${d.traceId}` : ""} ${d.msg}${metaStr}`,
        });
      }
      if (merged.length > 0) {
        merged.sort((a, b) => a.ts.localeCompare(b.ts));
        return merged.slice(-100).map((entry) => entry.line);
      }
      return ["- 无异常日志"];
    })(),
    "",
  ];
  return redactSensitiveText(lines.join("\n"));
}
