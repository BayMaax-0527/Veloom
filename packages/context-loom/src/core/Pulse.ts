import type {
  CoreAutomation,
  CoreProgress,
  RunTrigger,
  BackgroundStatus,
} from "../../../shared/src/LoomCoreTypes.js";
import type { ConnectorChangeSet } from "../../../shared/src/ConnectorReadTypes.js";
import { check, date, hash, iso, key, type Authorization, type Grant } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import type { Journal } from "./Journal.js";

const minute = 60000;
const day = 1440 * minute;
const queueKey = "pulse:v1";
const maxRecent = 192;
// One bounded desktop metadata scan. Only replay digests can outlive the detailed cache.
const maxListing = 5000;
const maxBatch = 6;
type Reason = "capture" | "chat" | "event";
type Mark = [string, number, string[]?];
interface Track {
  signatures?: Record<string, Mark>;
  overflow?: Record<string, number>;
  started?: number;
  pending?: {
    seq: number;
    at: number;
    latest: number;
    ready: number;
    reason: Reason;
    tries: number;
    continuations?: number;
    objects?: string[];
  };
  probeAt?: number;
  // Last observation may have failed or returned a partial list. Only a full
  // listing advances the lower bound used for first-seen objects.
  checked?: number;
  completeAt?: number;
  failed?: number;
  limited?: boolean;
}
interface Pulse {
  revision: number;
  cursor?: number;
  periodic?: number;
  recent: number[];
  sources: Record<string, Track>;
  lastScan?: number;
  skipUntil?: number;
  userPaused?: boolean;
  digestSince?: number;
}
export interface WakePlan {
  status: BackgroundStatus;
  poll: string[];
  /** Latest elapsed local report boundary. Acknowledged independently of reads. */
  digestAt?: number;
  from?: Record<string, string>;
  batch?: { trigger: RunTrigger; targets?: string[] };
}
type PulseEvent =
  | { op: "snapshot"; source: string; set: ConnectorChangeSet }
  | { op: "note"; source: string; object: string; version: string; reason: "capture" | "chat" }
  | { op: "failure"; source: string };
export type PulseCommand = { revision: number } & (
  | PulseEvent
  | { op: "digested"; at: number }
  | { op: "view" | "pause" | "resume" | "stop" | "defer" }
);
export interface PulseWire {
  pulse(command: PulseCommand): Promise<WakePlan>;
}

export function automationConfigured(a?: CoreAutomation) {
  return !!a && (a.events || a.cadence !== "manual" || a.notifications || !!a.digestTime);
}

export function backgroundAllowed(auth: Authorization) {
  const a = auth.selection.automation;
  return (
    !!auth.automaticEngine &&
    auth.engine === auth.automaticEngine &&
    automationConfigured(a) &&
    auth.bindings.some((b) => !auth.selection.paused?.includes(b.source))
  );
}

function digestBoundary(time: string, now: number) {
  const [hour, minute] = time.split(":").map(Number);
  const date = new Date(now);
  date.setHours(hour, minute, 0, 0);
  if (+date > now) {
    date.setDate(date.getDate() - 1);
    date.setHours(hour, minute, 0, 0);
  }
  return +date;
}

function nextPeriod(auth: Authorization, now: number) {
  const cadence = auth.selection.automation?.cadence;
  if (cadence !== "daily" && cadence !== "weekly") return;
  const next = new Date(now);
  next.setHours(9, 0, 0, 0);
  if (next.getTime() <= now) next.setDate(next.getDate() + 1);
  if (cadence === "weekly") next.setDate(next.getDate() + ((8 - next.getDay()) % 7));
  return next.getTime();
}
function active(auth: Authorization) {
  return auth.bindings.filter((b) => !auth.selection.paused?.includes(b.source));
}

function read(db: CoreDatabase, auth: Authorization, now: number): Pulse {
  const prior = db.get<Pulse>("SELECT value AS data FROM meta WHERE id=?", queueKey);
  if (prior?.revision === auth.revision) return prior;
  return { revision: auth.revision, periodic: nextPeriod(auth, now), recent: [], sources: {} };
}

function readingScope(auth: Authorization) {
  const { selection, ...grant } = auth;
  return hash(
    { ...grant, revision: undefined },
    { ...selection, automation: { ...selection.automation, digestTime: undefined } }
  );
}

/** Reset capability-scoped queue on a settings change. It never stores event bodies, tokens or paths. */
export function resetPulse(db: CoreDatabase, now: number, previous?: Authorization) {
  const auth = db.auth;
  const old = db.get<Pulse>("SELECT value AS data FROM meta WHERE id=?", queueKey);
  const next = read(db, auth, now);
  if (backgroundAllowed(auth) && old?.skipUntil && old.skipUntil > now) {
    next.skipUntil = old.skipUntil;
    next.userPaused = old.userPaused;
  }
  const time = auth.selection.automation?.digestTime;
  // Editing the report clock cannot consume an overdue periodic read.
  if (
    previous &&
    old?.revision === previous.revision &&
    old.periodic &&
    readingScope(previous) === readingScope(auth)
  ) {
    next.periodic = old.periodic;
  }
  if (time && backgroundAllowed(auth)) {
    next.digestSince =
      previous?.selection.automation?.digestTime === time && old?.revision === previous.revision
        ? (old.digestSince ?? now)
        : now;
  }
  if (backgroundAllowed(auth) && auth.selection.automation?.events) {
    const retained =
      previous &&
      old?.revision === previous.revision &&
      backgroundAllowed(previous) &&
      previous.selection.automation?.events
        ? active(previous)
        : [];
    for (const b of active(auth)) {
      // A role, cadence or display-name edit does not start a new opt-in window.
      // Losing event permission, pausing this source or changing identity does.
      const track = retained.some(
        (p) =>
          p.source === b.source &&
          p.fingerprint === b.fingerprint &&
          p.domain === b.domain &&
          p.account === b.account &&
          p.category === b.category &&
          p.signals === b.signals &&
          p.resource === b.resource &&
          p.localOnly === b.localOnly
      )
        ? old?.sources[b.source]
        : undefined;
      next.sources[b.source] = { ...track, started: track?.started ?? now };
      if (track?.checked) next.lastScan = Math.max(next.lastScan ?? 0, track.checked);
    }
    next.recent = old?.recent.filter((ts) => ts >= now - day) ?? [];
    next.cursor = old?.cursor ?? 0;
  }
  db.set(queueKey, next);
}

function schedule(state: Pulse, track: Track, reason: Reason, now: number, changed: string[]) {
  const first = track.pending?.at ?? now;
  state.cursor = (state.cursor ?? 0) + 1;
  const objects = [...new Set([...changed, ...(track.pending?.objects ?? [])])].slice(0, 32);
  track.pending = {
    seq: state.cursor,
    reason,
    at: first,
    latest: now,
    ready: Math.min(first + 3 * minute, now + 20000),
    tries: 0,
    objects,
  };
}

function retain(track: Track, seen: Map<string, Mark>, now: number, snapshot: boolean) {
  // Keep detailed marks for the small priority set, then the newest items. A
  // delayed event can be older than every object on the latest page.
  const requested = new Set(track.pending?.objects);
  const ordered = [...seen]
    .reverse()
    .filter(([, v]) => v[1] >= now - 7 * day)
    .sort(([a, x], [b, y]) => Number(requested.has(b)) - Number(requested.has(a)) || y[1] - x[1]);
  track.signatures = Object.fromEntries(ordered.slice(0, maxRecent));
  if (ordered.length <= maxRecent && !track.overflow) return;

  // Partial pages can rotate for hours. An evicted object+version can suppress
  // a replay but cannot supply a target, grant, priority or deletion.
  const cutoff = Math.max(
    now - 7 * day,
    (track.completeAt ?? 0) - 5 * minute,
    (track.started ?? now) + (snapshot ? 1 : 0)
  );
  const overflow = new Map(Object.entries(track.overflow ?? {}).filter(([, at]) => at >= cutoff));
  for (const [id, [signature, at]] of ordered.slice(maxRecent)) {
    if (at >= cutoff) overflow.set(key(id, signature), at);
  }
  if (overflow.size) {
    for (const [id, [signature]] of ordered.slice(0, maxRecent)) overflow.delete(key(id, signature));
  }
  if (overflow.size)
    track.overflow = Object.fromEntries([...overflow].sort((a, b) => b[1] - a[1]).slice(0, maxListing));
  else delete track.overflow;
}

// Event adapters feed only object IDs, revisions and occurrence times. Never use one as a fact.
function observe(state: Pulse, track: Track, source: string, event: PulseEvent, now: number) {
  // Older queues recorded only 'checked', even on limited probes. Never treat
  // one of those as complete unless it explicitly recorded a full result.
  if (track.limited === false) track.completeAt ??= track.checked;
  track.checked = now;
  track.started ??= now;
  if (event.op === "failure") {
    track.failed = Math.min((track.failed ?? 0) + 1, 7);
    track.probeAt = now + Math.min(240, 5 * 2 ** track.failed) * minute;
    track.limited = true;
    return;
  }
  const snapshot = event.op === "snapshot";
  const set = snapshot
    ? event.set
    : { changes: [{ object: event.object, version: event.version, when: iso(now) }] };
  const seen = new Map(Object.entries(track.signatures ?? {}));
  const cutoff = (track.completeAt ?? 0) - 5 * minute;
  const incoming = set.changes
    .slice(0, maxListing)
    .filter(
      (c) =>
        !!c.object &&
        !!c.version &&
        c.object.length <= 512 &&
        c.version.length <= 512 &&
        Number.isFinite(Date.parse(c.when)) &&
        date(c.when) <= now
    );
  if (snapshot) {
    track.failed = 0;
    // Truncation or an unusable row means we cannot prove any absence.
    track.limited = event.set.status !== "complete" || incoming.length !== set.changes.length;
    track.probeAt = now + (track.limited ? 30 : 5) * minute;
  }
  const changed: string[] = [];
  let removed = false;
  incoming.sort(
    (a, b) =>
      date(b.when) - date(a.when) || a.object.localeCompare(b.object) || b.version.localeCompare(a.version)
  );
  const listed = new Set<string>();
  for (const item of incoming) {
    const time = date(item.when);
    if (time < now - 7 * day) continue;
    const id = key(source, item.object);
    if (listed.has(id)) continue;
    listed.add(id);
    const signature = key(source, item.version);
    const old = seen.get(id);
    if (old && (old[0] === signature || time < old[1] || (time === old[1] && old[2]?.includes(signature))))
      continue;
    // Never replay pre-grant objects. The overlap covers a listing straddling a
    // successful probe, while failed and limited probes leave the window open.
    const replay = track.overflow?.[key(id, signature)];
    if (replay === undefined && (!snapshot || old || (time > track.started && time >= cutoff)))
      changed.push(id);
    const sameTime = old && old[1] === time ? [old[0], ...(old[2] ?? [])].slice(0, 8) : undefined;
    seen.set(id, [signature, time, sameTime]);
  }
  // A limited incremental feed does not prove that an unlisted object disappeared.
  if (snapshot && !track.limited && source.startsWith("workspace:")) {
    for (const [id, [, at]] of seen)
      if (!listed.has(id) && at >= now - 7 * day) {
        seen.delete(id);
        removed = true;
      }
  }
  if (snapshot && !track.limited) {
    const through = event.set.through ? Date.parse(event.set.through) : now;
    if (through >= (track.completeAt ?? 0) && through <= now) track.completeAt = through;
    else track.limited = true;
  }
  if (changed.length || removed) schedule(state, track, snapshot ? "event" : event.reason, now, changed);
  retain(track, seen, now, snapshot);
}

export function pulsePlan(auth: Authorization, state: Pulse, now: number): WakePlan {
  const settings = auth.selection.automation;
  const configured = automationConfigured(settings);
  if (!settings || !configured || !backgroundAllowed(auth)) {
    return {
      poll: [],
      status: {
        running: false,
        independent: false,
        waiting: 0,
        ...(configured
          ? {
              issue: !active(auth).length
                ? "暂无可更新的授权来源。"
                : "模型已变化，请在「视野」核对后恢复自动整理。",
            }
          : {}),
      },
    };
  }
  const onHold = (state.skipUntil ?? 0) > now;
  const waiting = active(auth).filter((b) => state.sources[b.source]?.pending);
  const poll: string[] = [];
  const throttled =
    state.recent.filter((at) => now - at < day).length >= 8 ||
    state.recent.some((at) => now - at < 5 * minute);
  const limited = Object.values(state.sources).some((t) => t.limited);
  const status: BackgroundStatus = {
    running: !onHold,
    independent: settings.independent,
    waiting: waiting.length,
    ...(onHold ? { pausedUntil: iso(state.skipUntil!) } : {}),
    ...(onHold && state.userPaused ? { userPaused: true } : {}),
    nextUpdate: state.periodic ? iso(state.periodic) : undefined,
    lastScan: state.lastScan ? iso(state.lastScan) : undefined,
    issue: onHold
      ? state.userPaused
        ? "自动整理已暂停"
        : "后台已暂停"
      : limited
        ? "部分变化无法核实，将按周期或手动更新"
        : throttled && waiting.length
          ? "已合并近期变化，稍后继续"
          : undefined,
  };
  if (onHold) return { poll, status };
  const wake: WakePlan = { poll, status };
  if (settings.digestTime) {
    const boundary = digestBoundary(settings.digestTime, now);
    if (boundary > (state.digestSince ?? 0)) wake.digestAt = boundary;
  }
  if (state.periodic && now >= state.periodic) return { ...wake, batch: { trigger: "periodic" } };
  if (!settings.events) return wake;
  if (!throttled) {
    const due = waiting
      .map((b) => ({ source: b.source, ...state.sources[b.source].pending! }))
      .filter((p) => p.ready <= now)
      .sort((a, b) => a.at - b.at)
      .slice(0, maxBatch);
    if (due.length) return { ...wake, batch: { trigger: due[0].reason, targets: due.map((p) => p.source) } };
  }
  for (const b of active(auth)) {
    if (!(b.category === "workspace" || ((b.category === "mcp" || b.category === "cli") && b.signals)))
      continue;
    if ((state.sources[b.source]?.probeAt ?? 0) <= now) poll.push(b.source);
    if (poll.length === 3) break;
  }
  const from: Record<string, string> = {};
  for (const id of poll) {
    const source = state.sources[id];
    if (source?.started !== undefined && !id.startsWith("workspace:")) {
      from[id] = iso(Math.max(now - 7 * day, source.started, (source.completeAt ?? 0) - 5 * minute));
    }
  }
  return { ...wake, ...(Object.keys(from).length ? { from } : {}) };
}

export function controlPulse(journal: Journal, input: PulseCommand): WakePlan {
  const { db } = journal;
  const auth = db.auth;
  check(input.revision === auth.revision, "后台范围已改变");
  const now = journal.now();
  const state = read(db, auth, now);
  if (input.op === "view") return pulsePlan(auth, state, now);
  return db.tx(() => {
    if (input.op === "pause") {
      state.userPaused = (state.skipUntil ?? 0) <= now || !!state.userPaused;
      state.skipUntil = now + 60 * minute;
    }
    if (input.op === "resume" || input.op === "defer") {
      delete state.userPaused;
      if (input.op === "resume") delete state.skipUntil;
      else state.skipUntil = now + 15 * minute;
    }
    if (input.op === "digested") {
      check(input.at === pulsePlan(auth, state, now).digestAt, "汇报时间已变化");
      state.digestSince = input.at;
    }
    if (input.op === "stop") {
      const selection = { ...auth.selection, automation: undefined };
      db.set("auth", { ...auth, selection, automaticEngine: undefined, revision: auth.revision + 1 });
      resetPulse(db, now);
      return pulsePlan(db.auth, read(db, db.auth, now), now);
    }
    if ("source" in input) {
      const b = active(auth).find((b) => b.source === input.source);
      check(backgroundAllowed(auth) && auth.selection.automation?.events && b, "该来源没有事件权限");
      check(
        input.op === "note"
          ? input.reason === b.category
          : b.category === "workspace" || (["cli", "mcp"].includes(b.category) && b.signals),
        "来源与事件不匹配"
      );
      const track = (state.sources[b.source] ??= {});
      observe(state, track, b.source, input, now);
      state.lastScan = now;
    }
    db.set(queueKey, state);
    return pulsePlan(auth, state, now);
  });
}

export function pulseCursor(db: CoreDatabase) {
  return db.get<Pulse>("SELECT value AS data FROM meta WHERE id=?", queueKey)?.cursor ?? 0;
}

/** Resolve only pending, unexpired changes under the current authority. The host has to
 * independently list the object and version again to reconstruct the same digest. */
export function pulsePriorities(db: CoreDatabase, at: number) {
  const auth = db.auth;
  if (!auth.selection.automation?.events || !backgroundAllowed(auth)) return;
  const state = read(db, auth, at);
  const hints: Record<string, string[]> = {};
  for (const { source } of active(auth)) {
    const track = state.sources[source];
    if (!track?.pending?.objects?.length || track.pending.latest > at) continue;
    const ids = track.pending.objects.flatMap((id) => {
      const mark = track.signatures?.[id];
      return mark && mark[1] <= at && mark[1] > at - 7 * day ? [key(source, id, mark[0])] : [];
    });
    if (ids.length) hints[source] = ids;
  }
  return hints;
}

// An explicit cancellation must not be undone at the next timer tick. A newer signal is independent.
export function discardPulse(db: CoreDatabase, grant: Grant, now: number) {
  const auth = db.auth;
  if (!backgroundAllowed(auth) || auth.revision !== grant.revision) return;
  const state = read(db, auth, now);
  if (grant.trigger === "periodic") state.periodic = nextPeriod(auth, now);
  for (const [id, track] of Object.entries(state.sources)) {
    if (grant.focus && !grant.focus.includes(id)) continue;
    if (track.pending && track.pending.seq <= (grant.pulseCursor ?? 0)) delete track.pending;
  }
  db.set(queueKey, state);
}

/** Commit progress and consumption of each pending signal together. A later event stays queued. */
const PULSE_CONTINUATION_PHRASES = [
  "达到本轮调用上限",
  "已达本轮调用上限",
  "已达本轮归纳限额",
  "已达本轮关联限额",
  "尚有未读取的分页",
  "还有较早的速记待归纳",
  "存在未签收或未归纳的材料",
  "达到本轮时间上限",
  "分页超出范围，稍后继续",
] as const;

const MAX_PULSE_CONTINUATIONS = 5;

function isPulseBacklogContinuation(run: CoreProgress): boolean {
  if (run.status !== "partial" || run.issues.length === 0) return false;
  if (!run.issues.every((issue) => PULSE_CONTINUATION_PHRASES.some((p) => issue.includes(p)))) {
    return false;
  }
  const madeModelProgress = run.calls.some((c) => !c.error);
  const madeReadProgress = Boolean(run.sources?.some((s) => s.pages > 0 && s.status !== "failed"));
  return madeModelProgress || madeReadProgress;
}

export function settlePulse(
  db: CoreDatabase,
  grant: Pick<Grant, "trigger" | "focus" | "pulseCursor">,
  run: CoreProgress,
  now: number,
  processed?: ReadonlySet<string>
) {
  const auth = db.auth;
  if (!backgroundAllowed(auth)) return;
  const state = read(db, auth, now);
  const canContinueBacklog = isPulseBacklogContinuation(run);
  let scheduledContinuation = false;
  if (
    grant.trigger === "periodic" ||
    (grant.trigger === "manual" && !grant.focus && run.status === "completed")
  )
    state.periodic = nextPeriod(auth, now);
  for (const item of run.sources ?? []) {
    const track = state.sources[item.source];
    if (
      item.status === "paused" ||
      !track?.pending ||
      track.pending.latest > date(run.startedAt) ||
      track.pending.seq > (grant.pulseCursor ?? Infinity)
    )
      continue;
    if (item.status === "complete" && (run.status === "completed" || processed?.has(item.source))) {
      delete track.pending;
    } else if (
      canContinueBacklog &&
      item.status !== "failed" &&
      (track.pending.continuations ?? 0) < MAX_PULSE_CONTINUATIONS
    ) {
      track.pending.continuations = (track.pending.continuations ?? 0) + 1;
      track.pending.ready = now + 20_000;
      scheduledContinuation = true;
    } else {
      track.pending.tries++;
      if (track.pending.tries >= 3) {
        delete track.pending;
        track.limited = true;
      } else track.pending.ready = now + 15 * 2 ** track.pending.tries * minute;
    }
  }
  // Do not impose the 5-minute inter-batch throttle between intermediate backlog continuation slices.
  if (["chat", "event", "capture"].includes(grant.trigger ?? "") && !scheduledContinuation) {
    state.recent = [...state.recent.filter((at) => now - at < day), now].slice(-8);
  }
  db.set(queueKey, state);
}
