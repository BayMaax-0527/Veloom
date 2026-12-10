import type {
  LoomCyclicFrequency,
  LoomDocCadence,
  LoomDocMetaPatch,
  LoomDocRhythm,
  LoomDocRole,
} from "../../shared/src/LoomTypes.js";
import { type KernelDbContext, mapDocIndexRow, parseJson } from "./KernelContext.js";
import { runImmediateTx } from "./Schema.js";

const DEFAULT_LEAD_DAYS: Record<LoomCyclicFrequency, number> = {
  weekly: 1,
  monthly: 4,
  quarterly: 14,
  semiannual: 21,
  yearly: 28,
};

const WEEKDAY_LABEL = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

export function countTotalDocChars(ctx: KernelDbContext): number {
  const row = ctx.db
    .prepare(`SELECT COALESCE(SUM(body_char_count), 0) AS total FROM loom_doc_index WHERE project_id = ?`)
    .get(ctx.projectId) as { total: number };
  return Number(row.total ?? 0);
}

export function defaultCadenceForRole(role: LoomDocRole): LoomDocCadence {
  return role === "matter" ? "one_off" : "evergreen";
}

export function sanitizeDocRhythm(raw: LoomDocRhythm | null | undefined): LoomDocRhythm | null {
  if (!raw || typeof raw !== "object") return null;
  const freq = raw.frequency;
  if (!["weekly", "monthly", "quarterly", "semiannual", "yearly"].includes(freq)) return null;
  const anchorMonths = Array.isArray(raw.anchorMonths)
    ? [...new Set(raw.anchorMonths.map((m) => Math.trunc(Number(m))).filter((m) => m >= 1 && m <= 12))].sort((a, b) => a - b)
    : undefined;
  const anchorDayOfMonth =
    typeof raw.anchorDayOfMonth === "number" && Number.isFinite(raw.anchorDayOfMonth)
      ? Math.max(1, Math.min(31, Math.trunc(raw.anchorDayOfMonth)))
      : undefined;
  const anchorWeekday =
    typeof raw.anchorWeekday === "number" && Number.isFinite(raw.anchorWeekday)
      ? ((Math.trunc(raw.anchorWeekday) % 7) + 7) % 7
      : undefined;
  const leadDays =
    typeof raw.leadDays === "number" && Number.isFinite(raw.leadDays)
      ? Math.max(0, Math.min(60, Math.trunc(raw.leadDays)))
      : DEFAULT_LEAD_DAYS[freq];
  const anchorHint = typeof raw.anchorHint === "string" && raw.anchorHint.trim() ? raw.anchorHint.trim().slice(0, 64) : undefined;
  return {
    frequency: freq,
    anchorHint,
    anchorMonths: anchorMonths && anchorMonths.length > 0 ? anchorMonths : undefined,
    anchorDayOfMonth,
    anchorWeekday,
    leadDays,
  };
}

export function normalizeDocCadence(
  role: LoomDocRole,
  cadence?: LoomDocCadence,
  rhythm?: LoomDocRhythm | null
): { cadence: LoomDocCadence; rhythm: LoomDocRhythm | null } {
  const cleanRhythm = sanitizeDocRhythm(rhythm);
  const resolved: LoomDocCadence =
    cadence === "evergreen" || cadence === "one_off" || cadence === "cyclic"
      ? cadence
      : cleanRhythm
        ? "cyclic"
        : defaultCadenceForRole(role);
  if (resolved !== "cyclic") {
    return { cadence: resolved, rhythm: null };
  }
  return {
    cadence: "cyclic",
    rhythm: cleanRhythm ?? { frequency: "quarterly", leadDays: DEFAULT_LEAD_DAYS.quarterly },
  };
}

export function formatRhythmSummary(cadence: LoomDocCadence, rhythm?: LoomDocRhythm | null): string {
  if (cadence === "evergreen") return "常青滚动";
  if (cadence === "one_off") return "一次性事项";
  const r = rhythm ?? { frequency: "quarterly" as const, leadDays: 14 };
  const freqLabel: Record<LoomCyclicFrequency, string> = {
    weekly: "每周",
    monthly: "每月",
    quarterly: "季度",
    semiannual: "半年度",
    yearly: "年度",
  };
  const lead = r.leadDays ?? DEFAULT_LEAD_DAYS[r.frequency];
  if (r.anchorHint) {
    return lead > 0 ? `${freqLabel[r.frequency]} · ${r.anchorHint}（提前 ${lead} 天预热）` : `${freqLabel[r.frequency]} · ${r.anchorHint}`;
  }
  if (r.frequency === "weekly") {
    const day = WEEKDAY_LABEL[r.anchorWeekday ?? 5];
    return `${freqLabel.weekly}${day}${lead > 0 ? `（提前 ${lead} 天）` : ""}`;
  }
  if (r.anchorMonths && r.anchorMonths.length > 0) {
    const months = r.anchorMonths.map((m) => `${m}月`).join("/");
    return `${freqLabel[r.frequency]} · ${months}${lead > 0 ? `（提前 ${lead} 天）` : ""}`;
  }
  return `${freqLabel[r.frequency]}${lead > 0 ? `（提前 ${lead} 天预热）` : ""}`;
}

function isoWeekKey(date: Date): string {
  const tmp = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = tmp.getUTCDay() || 7;
  tmp.setUTCDate(tmp.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((tmp.getTime() - yearStart.getTime()) / 86_400_000) + 1) / 7);
  return `${tmp.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

function daysBetween(now: Date, anchor: Date): number {
  const a = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const b = Date.UTC(anchor.getFullYear(), anchor.getMonth(), anchor.getDate());
  return Math.round((b - a) / 86_400_000);
}

export interface CycleWindowEvaluation {
  inWarmupWindow: boolean;
  cycleKey: string;
  daysUntilAnchor: number;
}

/**
 * Evaluate whether `now` falls inside the proactive warmup window `[anchor - leadDays, anchor + 1]`
 * for a cyclic Loom document.
 */
export function evaluateCycleWindow(rhythm: LoomDocRhythm, now: Date): CycleWindowEvaluation {
  const leadDays = rhythm.leadDays ?? DEFAULT_LEAD_DAYS[rhythm.frequency];
  const y = now.getFullYear();
  const m = now.getMonth() + 1;

  if (rhythm.frequency === "weekly") {
    const targetDow = rhythm.anchorWeekday ?? 5; // Default Friday
    const todayDow = now.getDay();
    let diff = (targetDow - todayDow + 7) % 7;
    // Allow 1-day grace right after anchor day
    if (diff === 6 && leadDays === 0) diff = -1;
    const anchorDate = new Date(y, now.getMonth(), now.getDate() + diff);
    return {
      inWarmupWindow: diff >= -1 && diff <= leadDays,
      cycleKey: isoWeekKey(anchorDate),
      daysUntilAnchor: diff,
    };
  }

  const candidateMonths =
    rhythm.anchorMonths && rhythm.anchorMonths.length > 0
      ? rhythm.anchorMonths
      : rhythm.frequency === "monthly"
        ? [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
        : rhythm.frequency === "quarterly"
          ? [3, 6, 9, 12]
          : rhythm.frequency === "semiannual"
            ? [6, 12]
            : [12];
  const dayOfMonth = rhythm.anchorDayOfMonth ?? (rhythm.frequency === "monthly" ? 25 : 15);

  let best: CycleWindowEvaluation = { inWarmupWindow: false, cycleKey: `${y}-${String(m).padStart(2, "0")}`, daysUntilAnchor: 999 };
  for (const year of [y, y + 1]) {
    for (const month of candidateMonths) {
      const maxDay = new Date(year, month, 0).getDate();
      const anchor = new Date(year, month - 1, Math.min(dayOfMonth, maxDay));
      const diff = daysBetween(now, anchor);
      const key =
        rhythm.frequency === "yearly"
          ? `${year}`
          : rhythm.frequency === "semiannual"
            ? `${year}-H${month <= 6 ? 1 : 2}`
            : rhythm.frequency === "quarterly"
              ? `${year}-Q${Math.ceil(month / 3)}`
              : `${year}-${String(month).padStart(2, "0")}`;
      if (diff >= -1 && diff <= leadDays) {
        return { inWarmupWindow: true, cycleKey: key, daysUntilAnchor: diff };
      }
      if (diff >= 0 && diff < best.daysUntilAnchor) {
        best = { inWarmupWindow: false, cycleKey: key, daysUntilAnchor: diff };
      }
    }
  }
  return best;
}

export interface DueCyclicDoc {
  docId: string;
  title: string;
  role: LoomDocRole;
  rhythm: LoomDocRhythm;
  cycleKey: string;
  daysUntilAnchor: number;
  wasCold: boolean;
}

/** Find all cyclic docs currently inside their proactive warmup window that have not fired for this cycleKey yet. */
export function findDueCyclicDocs(ctx: KernelDbContext, nowIso = new Date().toISOString()): DueCyclicDoc[] {
  const now = new Date(nowIso);
  if (Number.isNaN(now.getTime())) return [];
  const rows = ctx.db
    .prepare(
      `SELECT * FROM loom_doc_index
       WHERE project_id = ? AND cadence = 'cyclic' AND lifecycle != 'superseded'`
    )
    .all(ctx.projectId) as Array<Record<string, unknown>>;

  const due: DueCyclicDoc[] = [];
  for (const row of rows) {
    const idx = mapDocIndexRow(row);
    const rhythm = idx.rhythm ?? parseJson<LoomDocRhythm | null>(row.rhythm_json, null);
    if (!rhythm) continue;
    const evalRes = evaluateCycleWindow(rhythm, now);
    if (!evalRes.inWarmupWindow) continue;
    if (idx.lastTriggeredCycleKey === evalRes.cycleKey) continue;
    due.push({
      docId: idx.docId,
      title: idx.title,
      role: idx.role,
      rhythm,
      cycleKey: evalRes.cycleKey,
      daysUntilAnchor: evalRes.daysUntilAnchor,
      wasCold: idx.temperature === "cold",
    });
  }
  return due;
}

/** Warm due cyclic docs from cold -> warm so they re-enter active context. */
export function warmDueCyclicDocs(ctx: KernelDbContext, dueDocs: DueCyclicDoc[], nowIso: string): string[] {
  const warmed: string[] = [];
  if (dueDocs.length === 0) return warmed;
  runImmediateTx(ctx.db, () => {
    for (const item of dueDocs) {
      if (!item.wasCold) continue;
      ctx.db
        .prepare(`UPDATE loom_doc_index SET temperature = 'warm', updated_at = ? WHERE project_id = ? AND doc_id = ?`)
        .run(nowIso, ctx.projectId, item.docId);
      warmed.push(item.docId);
    }
  });
  return warmed;
}

/** Record that a cyclic doc has already triggered proactive reasoning for `cycleKey` (prevents repeated daily nagging). */
export function markCyclicDocTriggered(ctx: KernelDbContext, docId: string, cycleKey: string, nowIso = new Date().toISOString()): void {
  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(
        `UPDATE loom_doc_index SET last_triggered_cycle_key = ?, updated_at = ? WHERE project_id = ? AND doc_id = ?`
      )
      .run(cycleKey, nowIso, ctx.projectId, docId);
  });
}

/** Update light user-facing doc metadata (cadence / rhythm / sensitivity) without altering Markdown body. */
export function updateDocMeta(ctx: KernelDbContext, docId: string, patch: LoomDocMetaPatch): void {
  const row = ctx.db
    .prepare(`SELECT * FROM loom_doc_index WHERE project_id = ? AND doc_id = ?`)
    .get(ctx.projectId, docId) as Record<string, unknown> | undefined;
  if (!row) throw new Error(`找不到脉络文档：${docId}`);
  const current = mapDocIndexRow(row);
  const now = new Date().toISOString();

  runImmediateTx(ctx.db, () => {
    if (patch.cadence !== undefined || patch.rhythm !== undefined) {
      const next = normalizeDocCadence(
        current.role,
        patch.cadence ?? current.cadence,
        patch.rhythm === undefined ? current.rhythm : patch.rhythm
      );
      const resetTrigger =
        next.cadence !== "cyclic" || JSON.stringify(next.rhythm) !== JSON.stringify(current.rhythm);
      ctx.db
        .prepare(
          `UPDATE loom_doc_index
           SET cadence = ?, rhythm_json = ?, last_triggered_cycle_key = ?, updated_at = ?
           WHERE project_id = ? AND doc_id = ?`
        )
        .run(
          next.cadence,
          next.rhythm ? JSON.stringify(next.rhythm) : null,
          resetTrigger ? null : current.lastTriggeredCycleKey,
          now,
          ctx.projectId,
          docId
        );
    }
    if (patch.sensitivity !== undefined) {
      ctx.db
        .prepare(`UPDATE loom_doc_semantics SET sensitivity = ?, updated_at = ? WHERE project_id = ? AND doc_id = ?`)
        .run(patch.sensitivity, now, ctx.projectId, docId);
    }
  });
}
