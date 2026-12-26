import type { DatabaseSync } from "node:sqlite";
import type { LiteDomain } from "@veloom/shared/LoomLite.js";
import { check, hash } from "../core/Contracts.js";
import { isVisible, type LiteScope } from "./LoomSearch.js";
import {
  active,
  getWork,
  mergeSteps,
  nextCheck,
  permitted,
  refsOf,
  refreshUnread,
  saveSteps,
  steps,
  type Work,
} from "./LoomWork.js";

function hasActiveUpstreamEvidence(
  db: DatabaseSync,
  upstream: Pick<Work, "domain" | "citations_json">
): boolean {
  const refs = refsOf(upstream);
  if (!refs.length) return true;
  const checkOrig = db.prepare("SELECT 1 FROM originals WHERE original_id=? AND domain=? AND active=1");
  const checkFact = db.prepare(
    "SELECT 1 FROM narrative_facts WHERE fact_id=? AND domain=? AND recorded_until IS NULL"
  );
  for (const r of refs) {
    if (r.originalId && !checkOrig.get(r.originalId, upstream.domain)) return false;
    if (r.factId && !checkFact.get(r.factId, upstream.domain)) return false;
  }
  return true;
}

export type WorkWaitingState = "none" | "blocked" | "ready" | "unverified";

export interface WorkWaitingEvaluation {
  state: WorkWaitingState;
  upstreamWorkId?: string;
  upstreamRevision?: number;
  upstreamProgress?: Work["progress_state"];
  upstreamTitle?: string;
  condition?: string;
  /** Safe user-facing label (never leaks hidden/unauthorized upstream work title). */
  label?: string;
}

const MAX_CYCLE_HOPS = 8;

/**
 * Validate a single-hop waiting link (`work -> targetWorkId`).
 * Enforces same domain, authorization visibility, no self-loop, and no cycle.
 */
export function validateWaitingLink(
  db: DatabaseSync,
  work: Pick<Work, "work_id" | "domain">,
  targetWorkId: string,
  external = true
): Work {
  check(targetWorkId && targetWorkId !== work.work_id, "前置工作不能指向自身");
  const target = getWork(db, targetWorkId);
  check(target && target.domain === work.domain, "前置工作不存在或不在同一范围内");
  check(permitted(db, target, external), "前置工作不可用或超出当前授权");

  // Guard against direct and bounded indirect cycles
  let cursor: string | undefined = steps(target).waitingOnWorkId;
  const visited = new Set<string>([work.work_id, target.work_id]);
  for (let hop = 0; hop < MAX_CYCLE_HOPS && cursor; hop += 1) {
    check(!visited.has(cursor), "前置工作不能形成循环依赖");
    visited.add(cursor);
    const next = getWork(db, cursor);
    if (!next) {
      cursor = undefined;
      break;
    }
    cursor = steps(next).waitingOnWorkId;
  }
  check(!cursor, "前置工作依赖链过深或存在循环");
  return target;
}

/**
 * Evaluate the live status of a work item's single-hop waiting link.
 * Fail-closed: if the upstream item is missing, hidden, or unauthorized, returns
 * `state: "unverified"` without ever disclosing the hidden upstream title.
 */
export function evaluateWorkWaiting(
  db: DatabaseSync,
  work: Pick<Work, "work_id" | "domain" | "next_steps_json">,
  scope?: Partial<LiteScope>
): WorkWaitingEvaluation {
  const s = steps(work as Work);
  if (!s.waitingOnWorkId) return { state: "none" };

  const upstream = getWork(db, s.waitingOnWorkId);
  const checkScope: LiteScope = {
    domain: work.domain,
    external: scope?.external ?? false,
    projectId: scope?.projectId,
    sourceIds: scope?.sourceIds,
  };
  if (!upstream || upstream.domain !== work.domain || !isVisible(db, upstream.citations_json, checkScope)) {
    return {
      state: "unverified",
      upstreamWorkId: s.waitingOnWorkId,
      condition: s.waitingCondition,
      label: s.waitingCondition ? `前置条件待核对：${s.waitingCondition}` : "前置条件待核对",
    };
  }

  if (upstream.progress_state === "done") {
    if (!hasActiveUpstreamEvidence(db, upstream)) {
      return {
        state: "unverified",
        condition: s.waitingCondition,
        label: s.waitingCondition ? `前置证据已变更待核对：${s.waitingCondition}` : "前置证据已变更待核对",
      };
    }
    return {
      state: "ready",
      upstreamWorkId: upstream.work_id,
      upstreamRevision: upstream.revision,
      upstreamProgress: upstream.progress_state,
      upstreamTitle: upstream.title,
      condition: s.waitingCondition,
      label: s.waitingCondition
        ? `前置已完成：${upstream.title}（${s.waitingCondition}）`
        : `前置已完成：${upstream.title}`,
    };
  }

  if (upstream.progress_state === "cancelled") {
    return {
      state: "blocked",
      upstreamWorkId: upstream.work_id,
      upstreamRevision: upstream.revision,
      upstreamProgress: upstream.progress_state,
      upstreamTitle: upstream.title,
      condition: s.waitingCondition,
      label: `前置「${upstream.title}」已取消，请重新确认`,
    };
  }

  return {
    state: "blocked",
    upstreamWorkId: upstream.work_id,
    upstreamRevision: upstream.revision,
    upstreamProgress: upstream.progress_state,
    upstreamTitle: upstream.title,
    condition: s.waitingCondition,
    label: s.waitingCondition
      ? `等待「${upstream.title}」（${s.waitingCondition}）`
      : `等待「${upstream.title}」完成`,
  };
}

export function isWaitingBlocked(
  db: DatabaseSync,
  work: Pick<Work, "work_id" | "domain" | "next_steps_json">,
  external = false
): boolean {
  const status = evaluateWorkWaiting(db, work, { external });
  return status.state === "blocked" || status.state === "unverified";
}

/**
 * Schedule one targeted recheck for active downstream works waiting on `upstreamWorkId`.
 * Must be called inside the same transaction that mutates the upstream work.
 * - Preserves personal alarms (`alarmAt`) and user hand-edits.
 * - Reopening/cancelling/invalidating upstream invalidates downstream auto-prepared nudges.
 */
export function scheduleDownstreamRecheck(
  db: DatabaseSync,
  upstreamWorkId: string,
  domain: LiteDomain,
  now: number,
  options?: { invalidated?: boolean }
): string[] {
  const downstream = db
    .prepare(
      `SELECT * FROM work_items
       WHERE domain=? AND progress_state IN ('open','acknowledged','in_progress')
         AND json_extract(next_steps_json,'$.waitingOnWorkId')=?`
    )
    .all(domain, upstreamWorkId) as unknown as Work[];

  const triggered: string[] = [];
  for (const w of downstream) {
    if (!active(w)) continue;
    const prev = steps(w);
    const keepAlarm = prev.alarmAt;
    const nextCheckAt = prev.checkAt != null ? Math.min(prev.checkAt, now) : now;
    const next = mergeSteps(prev, {
      checkAt: nextCheckAt,
      ...(options?.invalidated
        ? {
            invalidated: true,
            prepareAt: undefined,
            notifyAt: keepAlarm != null && prev.notifyAt === keepAlarm ? keepAlarm : undefined,
          }
        : {}),
    });
    if (
      next.checkAt === prev.checkAt &&
      next.invalidated === prev.invalidated &&
      next.notifyAt === prev.notifyAt &&
      next.prepareAt === prev.prepareAt
    ) {
      continue;
    }
    if (!options?.invalidated) {
      saveSteps(db, w, next);
    } else {
      db.prepare(
        "UPDATE work_items SET revision=revision+1, next_steps_json=?, next_check_at=?, updated_at=? WHERE work_id=? AND revision=?"
      ).run(JSON.stringify(next), nextCheck(next), now, w.work_id, w.revision);
      const superseded = db
        .prepare(
          "UPDATE work_cards SET card_state='superseded', updated_at=? WHERE work_id=? AND card_state IN ('prepared','open') RETURNING turn_id"
        )
        .all(now, w.work_id);
      for (const turnId of new Set(superseded.map((row) => row.turn_id))) {
        if (turnId) refreshUnread(db, String(turnId));
      }
    }
    triggered.push(w.work_id);
  }
  return triggered;
}

/**
 * Verify that a work item's single-hop prerequisite is satisfied before allowing
 * external delivery review/issue/permit. Returns a deterministic fingerprint of
 * the upstream state so any post-approval upstream reopen or evidence withdrawal invalidates prior permits.
 */
export function assertWaitingSatisfiedForDelivery(
  db: DatabaseSync,
  work: Pick<Work, "work_id" | "domain" | "next_steps_json">,
  external = true
): string | undefined {
  const s = steps(work as Work);
  if (!s.waitingOnWorkId) return undefined;
  const evalResult = evaluateWorkWaiting(db, work, { external });
  check(
    evalResult.state === "ready" && evalResult.upstreamWorkId && evalResult.upstreamRevision != null,
    evalResult.state === "unverified"
      ? "前置条件待核对，暂不能执行交付。"
      : `前置工作尚未完成（${evalResult.label ?? "等待前置条件"}），暂不能执行交付。`
  );
  const upstream = getWork(db, evalResult.upstreamWorkId);
  check(upstream && hasActiveUpstreamEvidence(db, upstream), "前置工作证据已变化，暂不能执行交付。");
  return hash(
    "waiting-ready-v1",
    evalResult.upstreamWorkId,
    evalResult.upstreamRevision,
    evalResult.upstreamProgress,
    upstream.citations_json,
    upstream.updated_at
  );
}

/**
 * Silence ordinary stale nudges for a waiting-blocked work item while keeping
 * personal alarms and a single approaching-deadline risk alert (scheduled on
 * notifyAt without leaving a due checkAt that would spin-wake).
 */
export function consumeBlockedWorkSchedule(db: DatabaseSync, w: Work, now: number): void {
  const s = steps(w);
  const keepAlarm = s.alarmAt != null && s.notifyAt === s.alarmAt ? s.alarmAt : undefined;
  const dueRiskAt =
    w.due_at != null && w.due_at > now && !w.muted && w.notify_count === 0
      ? Math.max(now, w.due_at - 24 * 3600000)
      : undefined;
  const nextNotifyAt =
    keepAlarm != null && dueRiskAt != null ? Math.min(keepAlarm, dueRiskAt) : (keepAlarm ?? dueRiskAt);
  const next = mergeSteps(s, {
    notifyAt: nextNotifyAt,
    prepareAt: undefined,
    checkAt: undefined,
  });
  if (next.notifyAt !== s.notifyAt || next.prepareAt !== s.prepareAt || next.checkAt !== s.checkAt) {
    saveSteps(db, w, next);
  }
}
