import type { LoomAutoCadenceConfig } from "../../../packages/shared/src/Types.js";

export interface AutoCadenceDueResult {
  runFast: boolean;
  runSlow: boolean;
  skipReason?: string;
}

/**
 * Pure scheduler predicate for built-in global Context Loom auto-cadence.
 * Respects master switch, per-cadence switch, quiet hours, and budget limits.
 */
export function evaluateLoomAutoCadenceDue(params: {
  config?: LoomAutoCadenceConfig | null;
  masterAutoEnabled?: boolean;
  nowMs: number;
  lastFastMs: number | null;
  lastSlowMs: number | null;
  inQuietHours: boolean;
  pausedByBudget: boolean;
}): AutoCadenceDueResult {
  if (params.masterAutoEnabled === false) {
    return { runFast: false, runSlow: false, skipReason: "master_disabled" };
  }
  const cfg = params.config ?? {
    enabled: true,
    fastIntervalMinutes: 45,
    slowIntervalHours: 24,
    respectQuietHours: true,
  };
  if (!cfg.enabled) {
    return { runFast: false, runSlow: false, skipReason: "cadence_disabled" };
  }
  if (params.pausedByBudget) {
    return { runFast: false, runSlow: false, skipReason: "budget_paused" };
  }
  if (cfg.respectQuietHours && params.inQuietHours) {
    return { runFast: false, runSlow: false, skipReason: "quiet_hours" };
  }
  const fastIntervalMs = Math.max(15, Math.min(240, cfg.fastIntervalMinutes || 45)) * 60_000;
  const slowIntervalMs = Math.max(6, Math.min(168, cfg.slowIntervalHours || 24)) * 3_600_000;
  const runFast = params.lastFastMs === null || params.nowMs - params.lastFastMs >= fastIntervalMs;
  const runSlow = params.lastSlowMs === null || params.nowMs - params.lastSlowMs >= slowIntervalMs;
  return { runFast, runSlow };
}
