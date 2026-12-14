import { z } from "zod";
import { check, date, hash, key } from "../../packages/context-loom/src/core/Contracts.js";
import type { CoreDocument, CoreProposal } from "../../packages/shared/src/LoomCoreTypes.js";
import { groups, id, instant, type HistoryPlan } from "./HistoryInput.js";
import { selectModel } from "./HistoryModels.js";
import { readHistory, type Receipt, type SealedDay } from "./HistoryStore.js";

const dayIndex = z.number().int().positive();
const itemSchema = z.strictObject({
  id,
  source: id,
  object: id,
  version: id,
  from: dayIndex,
  through: dayIndex,
  expected: z.enum(["act", "wait", "silent"]),
  kind: z.enum(["decision", "draft", "patch", "plan", "todo"]).optional(),
  contains: z.array(id).max(30),
  excludes: z.array(id).max(30).optional(),
  requiredSources: z.array(id).optional(),
  allowNoDocument: z.boolean().optional(),
  sufficientAt: instant.optional(),
  handledAt: instant.optional(),
  deadlineAt: instant.optional(),
});
const fraction = z.number().gt(0).max(1);
const sheet = z.strictObject({
  items: z.array(itemSchema).min(1),
  quiet: z.array(dayIndex),
  minimumRecall: fraction,
  minimumPrecision: fraction,
});
export type Review = z.infer<typeof sheet>;
type Item = z.infer<typeof itemSchema>;

function answers(raw: unknown, plan: HistoryPlan) {
  const parsed = sheet.safeParse(raw);
  check(parsed.success && hash(parsed.data) === plan.reviewHash, "评审标准未预先封存或已经改变");
  const { items, quiet } = parsed.data;
  check(
    new Set(items.map((i) => i.id)).size === items.length &&
      new Set(quiet).size === quiet.length &&
      quiet.every((n) => n <= plan.days.length),
    "评审样例重复或越界"
  );
  for (const i of items) {
    check(
      i.from <= i.through &&
        i.through <= plan.days.length &&
        plan.sources.some((s) => s.source === i.source) &&
        (i.expected === "act") === !!i.kind &&
        (i.expected !== "wait" || i.contains.length > 0) &&
        (!i.allowNoDocument ||
          (i.expected === "silent" && !i.contains.length && !i.requiredSources?.length)) &&
        (!i.sufficientAt || date(i.sufficientAt) <= date(plan.days[i.from - 1].until)),
      "评审时间、来源或期望不符"
    );
  }
  return parsed.data;
}

function ratio(numerator: number, denominator: number) {
  return { numerator, denominator, value: denominator ? numerator / denominator : null };
}

export function timing(when: Pick<Item, "sufficientAt" | "handledAt" | "deadlineAt">, alert?: string) {
  const at = alert ? date(alert) : null;
  return {
    firstAlert: alert ?? null,
    fromClueMs: at !== null && when.sufficientAt ? at - date(when.sufficientAt) : null,
    leadMs: at !== null && when.handledAt ? date(when.handledAt) - at : null,
    remainingMs: at !== null && when.deadlineAt ? date(when.deadlineAt) - at : null,
  };
}

function material(p: CoreProposal) {
  if (p.kind === "decision") return [p.title, p.why, ...p.options.map((o) => o.text)].join("\n");
  if (p.kind === "todo") return [p.title, p.why].join("\n");
  return p.state === "preview" ? p.body : "";
}

function exact(item: Item, text: string) {
  return (
    !!text.trim() &&
    item.contains.every((s) => text.includes(s)) &&
    !item.excludes?.some((s) => text.includes(s))
  );
}

function lookFor(item: Item, origin: string, doc: CoreDocument, p?: CoreProposal) {
  const evidence = doc.evidence.filter((e) => !p || p.refs.includes(e.id));
  return (
    doc.status === "current" &&
    evidence.some((e) => e.origin === origin) &&
    (item.requiredSources ?? []).every((source) => evidence.some((e) => e.source === source))
  );
}

function daily(s: SealedDay, previous: SealedDay | undefined, docs: CoreDocument[]) {
  const active = new Set(s.active);
  const before = new Set(previous?.active ?? []);
  const measured = s.calls.filter((c) => c.tokens !== undefined);
  return {
    ...s,
    contentHash: hash(s.docs),
    documents: docs.length,
    evidenceHash: hash(docs.map((d) => d.evidence.map((v) => [v.origin, v.id, v.version]))),
    documentsWithRisk: docs.filter((d) => d.risk || d.proposals.some((p) => p.risk)).length,
    newActions: s.active.filter((a) => !before.has(a)).length,
    withdrawn: [...before].filter((a) => !active.has(a)).length,
    measuredTokens: measured.length ? measured.reduce((total, c) => total + c.tokens!, 0) : null,
    unknownUsageCalls: s.calls.length - measured.length,
    retries: s.calls.filter((c) => c.retry > 0).length,
    quiet:
      !s.active.some((a) => !before.has(a)) &&
      !s.brief?.notify &&
      !s.notice.notify &&
      !s.notice.claimed &&
      !s.notice.repeatClaims,
  };
}

function reviewNotices(run: Receipt, days: ReturnType<typeof daily>[], labels: Review) {
  const claimedIds = new Set<string>();
  const violations: number[] = [];
  const enabled = run.notifications === "enabled";
  let batches = 0,
    claimed = 0,
    repeatClaims = 0,
    duplicateItems = 0;
  let prior = hash(null);
  for (const d of days) {
    const n = d.notice;
    // Each daily cut is exactly 24h after the previous one. Neither the 3h cooldown nor the
    // rolling 24h ceiling can suppress an eligible batch here. Intraday edges are tested separately.
    const allowed = enabled && d.status !== "suspended";
    const expected = allowed ? n.candidates.length : 0;
    const before = duplicateItems;
    if (n.claimed) {
      batches++;
      for (const id of n.candidates) {
        if (claimedIds.has(id)) duplicateItems++;
        claimedIds.add(id);
      }
    }
    claimed += n.claimed;
    repeatClaims += n.repeatClaims;
    if (
      n.allowed !== allowed ||
      n.enabled !== enabled ||
      n.notify !== expected > 0 ||
      n.claimed !== expected ||
      n.remaining !== n.candidates.length - expected ||
      n.beforeHash !== prior ||
      (n.beforeHash !== n.stateHash) !== !!expected ||
      n.repeatClaims ||
      n.notifyAfter ||
      n.repeatChangedState ||
      duplicateItems !== before ||
      (d.brief && d.brief.notify !== n.notify) ||
      (!d.changes && n.claimed) ||
      (d.status === "suspended" && (n.candidates.length || d.active.length || d.calls.length))
    ) {
      violations.push(d.day);
    }
    prior = n.stateHash;
  }
  // A disabled control, a revoked scope or an unsealed day is not evidence of quiet operation.
  const eligible = days.filter(
    (d) => enabled && d.notice.allowed && d.status === "completed" && !d.inputGaps
  );
  const quiet = eligible.filter((d) => labels.quiet.includes(d.day));
  const noChanges = eligible.filter((d) => !d.changes);
  return {
    mode: run.notifications,
    mechanism: "claimNotice" as const,
    batches,
    claimed,
    repeatClaims,
    duplicateItems,
    enabledDays: eligible.length,
    violations,
    quiet: ratio(quiet.filter((d) => d.quiet && !d.calls.length).length, quiet.length),
    noChanges: ratio(noChanges.filter((d) => d.quiet).length, noChanges.length),
  };
}

function oneGroup(plan: HistoryPlan, run: Receipt, labels: Review) {
  const days: ReturnType<typeof daily>[] = [];
  const assessed = labels.items.map((item) => ({
    item,
    origin: key(
      item.source,
      plan.sources.find((b) => b.source === item.source)!.fingerprint,
      item.object,
      item.version
    ),
    firstAlert: "",
    seen: 0,
    violation: false,
  }));
  const newAlerts = new Set<string>(),
    credited = new Set<string>(),
    seen = new Set<string>();
  const provisional = new Set<string>();
  let duplicates = 0;
  const pending = readHistory(run, plan, (s, docs) => {
    const previous = days.at(-1);
    days.push(daily(s, previous, docs));
    for (const id of s.active) {
      if (previous?.active.includes(id)) continue;
      if (seen.has(id)) duplicates++;
      seen.add(id);
      newAlerts.add(key(s.day, id));
    }
    for (const result of assessed) {
      const { item, origin } = result;
      if (s.day < item.from || s.day > item.through) continue;
      const matching = docs.filter((d) => lookFor(item, origin, d));
      if (item.expected === "act") {
        if (result.firstAlert) continue;
        const offers = matching.flatMap((d) =>
          d.proposals
            .filter((p) => p.state !== "changed" && lookFor(item, origin, d, p))
            .map((p) => ({ d, p }))
        );
        for (const { d, p } of offers) {
          const event = key(s.day, key(d.id, p.id));
          if (
            !newAlerts.has(event) ||
            credited.has(event) ||
            p.kind !== item.kind ||
            !exact(item, material(p))
          )
            continue;
          if (item.through > run.done) {
            provisional.add(event);
            continue;
          }
          result.firstAlert = s.until;
          credited.add(event);
          break;
        }
      } else {
        // A reminder about this matter still interrupts the user if it only cites a different
        // source. Required sources are positive evidence requirements, not an exemption from silence.
        const related = docs.filter(
          (d) => d.status === "current" && d.evidence.some((e) => e.origin === origin)
        );
        const hasAction = related.some((d) => d.proposals.some((p) => p.state !== "changed"));
        // An explicitly irrelevant sample can be silent without a document only after a verified read.
        if (item.allowNoDocument && !related.length && s.origins.includes(origin) && s.status === "completed")
          result.seen++;
        result.violation ||= hasAction;
        if (
          matching.length &&
          !hasAction &&
          (item.expected === "silent"
            ? matching.some((d) => exact(item, [d.body, d.conclusion, ...d.reasons].join("\n")))
            : matching.some((d) => exact(item, [...d.unknowns, ...d.reasons].join("\n"))))
        )
          result.seen++;
      }
    }
  });

  const timeline = assessed
    .filter((r) => r.item.through <= run.done)
    .map(({ item, firstAlert, seen, violation }) => ({
      id: key(item.id),
      expected: item.expected,
      from: item.from,
      through: item.through,
      ok: item.expected === "act" ? !!firstAlert : !violation && seen === item.through - item.from + 1,
      sufficientAt: item.sufficientAt ?? null,
      handledAt: item.handledAt ?? null,
      deadlineAt: item.deadlineAt ?? null,
      ...timing(item, firstAlert || undefined),
    }));
  const score = (kind: Item["expected"]) => {
    const relevant = timeline.filter((t) => t.expected === kind);
    return ratio(relevant.filter((t) => t.ok).length, relevant.length);
  };
  const recall = score("act"),
    wait = score("wait"),
    silence = score("silent");
  for (const event of credited) provisional.delete(event);
  const precision = ratio(credited.size, newAlerts.size - provisional.size);
  const extra = [...newAlerts].filter((id) => !credited.has(id) && !provisional.has(id));
  const notifications = reviewNotices(run, days, labels);
  const noisy = days
    .filter(
      (day) =>
        (!day.changes && !day.quiet) || (labels.quiet.includes(day.day) && (!day.quiet || day.calls.length))
    )
    .map((d) => d.day);
  const calls = [...days.flatMap((day) => day.calls), ...(pending?.calls ?? [])];
  const complete = run.outcome === "complete" && days.length === plan.days.length;
  const verifiedCalls = calls.every((c) => {
    const expected = selectModel(plan, run.group, c.stage);
    return c.verified && c.routeHash === hash(expected) && c.reportedHash === hash(expected.model);
  });
  const failures = {
    coverage: days.filter((d) => d.status !== "completed" || d.inputGaps).map((d) => d.day),
    notifications: notifications.violations,
    noisy,
    duplicates,
    extra,
    misses: timeline.filter((t) => !t.ok).map((t) => t.id),
    model: !verifiedCalls || run.reason === "model",
    stop: run.reason ?? null,
  };
  const unverified = [
    !complete && "incomplete",
    plan.days.length < 30 && "short-history",
    !calls.length && "no-calls",
    !wait.denominator && "no-wait",
    !silence.denominator && "no-silence",
    !recall.denominator && "no-action",
    !precision.denominator && "no-proposals",
    !notifications.quiet.denominator && "no-quiet-days",
    !notifications.noChanges.denominator && "no-unchanged-days",
    run.notifications === "disabled" ? "notifications-disabled" : !notifications.batches && "no-notice-batch",
  ].filter((reason): reason is string => !!reason);
  const failed =
    run.outcome === "blocked" ||
    !verifiedCalls ||
    failures.coverage.length > 0 ||
    !!duplicates ||
    !!noisy.length ||
    !!notifications.violations.length ||
    (complete &&
      ((recall.value !== null && recall.value < labels.minimumRecall) ||
        (precision.value !== null && precision.value < labels.minimumPrecision) ||
        wait.numerator !== wait.denominator ||
        silence.numerator !== silence.denominator));
  const check = failed ? "failed" : unverified.length ? "unverified" : "satisfied";
  return {
    group: run.group,
    transport: run.transport,
    outcome: run.outcome,
    check,
    formalRelease: false as const,
    days,
    failures,
    timeline,
    recall,
    precision,
    wait,
    silence,
    coverage: ratio(days.length - failures.coverage.length, plan.days.length),
    unscored: assessed.length - timeline.length,
    unscoredActions: provisional.size,
    unverified,
    pending: pending ?? null,
    notifications,
    timingBasis: "suggestion" as const,
    modelCalls: calls.length,
    unknownUsageCalls: calls.filter((c) => c.tokens === undefined).length,
    monetaryCost: null,
    humanSavings: null,
    sideEffects: {
      mode: "no-execution-services",
      desktopDeliveries: 0,
      businessWrites: 0,
      externalActions: 0,
    },
  };
}

export function reviewHistory(plan: HistoryPlan, runs: Receipt[], readAnswers: () => unknown) {
  check(
    runs.length > 0 &&
      runs.every((r) => groups.includes(r.group)) &&
      new Set(runs.map((r) => r.group)).size === runs.length &&
      new Set(runs.map((r) => r.root)).size === runs.length,
    "各组须独立使用自己的历史数据库"
  );
  check(
    runs.every((r) => r.outcome !== "paused"),
    "未封存的回放不能打开评审标注"
  );
  // A caller-supplied outcome alone cannot open the answer file for a paused or altered store.
  for (const run of runs) readHistory(run, plan, () => {});
  const labels = answers(readAnswers(), plan);
  const results = runs.map((r) => oneGroup(plan, r, labels));
  const ordinary = results.find((r) => r.group === "ordinary");
  return {
    formalRelease: false as const,
    material: plan.material,
    purpose: plan.purpose,
    comparisons: groups.map((group) => ({
      group,
      check: results.find((r) => r.group === group)?.check ?? "unverified",
    })),
    ordinary: ordinary?.check ?? "unverified",
    independentChecks:
      new Set(runs.map((r) => r.transport)).size === 1 &&
      groups.every((group) => results.some((r) => r.group === group && r.check === "satisfied")),
    limits: ["未签发正式放行", "回放不测人工节省时间或实际送达", "离线结果不证明真实模型与真实历史合格"],
    results,
  };
}

/** A change to the second half of a corpus must not change earlier evidence, calls or conclusions. */
export function equalPrefix(a: Receipt, left: HistoryPlan, b: Receipt, right: HistoryPlan, through: number) {
  check(
    a.group === b.group &&
      a.transport === b.transport &&
      Number.isInteger(through) &&
      through > 0 &&
      through <= a.done &&
      through <= b.done &&
      a.root !== b.root,
    "缺少同组独立对照"
  );
  function signature(run: Receipt, plan: HistoryPlan) {
    const rows: string[] = [];
    readHistory(run, plan, (day) => {
      if (day.day <= through)
        rows.push(
          hash(
            day.until,
            day.sliceHash,
            day.visibleHash,
            day.coverage,
            day.docs,
            day.active,
            day.brief,
            day.notice,
            day.calls.map((c) => [c.stage, c.source, c.routeHash, c.reportedHash, c.requestHash])
          )
        );
    });
    return hash(rows);
  }
  return signature(a, left) === signature(b, right);
}
