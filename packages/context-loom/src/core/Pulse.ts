import { defaultEventBatchLimit } from "@veloom/shared/LoomCoreTypes.js";
import type {
  EventQuota,
  SourceEvent,
  CoreAutomation,
  CoreProgress,
  RunTrigger,
  BackgroundStatus,
} from "@veloom/shared/LoomCoreTypes.js";
import type { ConnectorChangeSet } from "@veloom/shared/ConnectorReadTypes.js";
import { check, date, hash, iso, key, type Authorization, type Grant } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";

export interface PulseHost {
  readonly db: CoreDatabase;
  now(): number;
}

const minute = 60000;
const day = 1440 * minute;
const queueKey = "pulse:v1";
const maxRecent = 192;
// One bounded desktop metadata scan. Only replay digests can outlive the detailed cache.
const maxListing = 5000;
const maxBatch = 6;
type Reason = "capture" | "chat" | "event";
type Mark = [string, number, string[]?];
type QueuedEvent = SourceEvent & { seq?: number };
interface Track {
  signatures?: Record<string, Mark>;
  overflow?: Record<string, number>;
  started?: number;
  // Captured observations awaiting a committed model judgment. No bodies.
  review?: { events: QueuedEvent[]; ready: number; tries?: number };
  // Failed planning without a listing is not evidence of another change.
  planRetryAt?: number;
  pending?: {
    seq: number;
    at: number;
    latest: number;
    ready: number;
    reason: Reason;
    tries: number;
    charged?: boolean;
    objectSeq?: Record<string, number>;
    continuations?: number;
    objects?: string[];
    events?: QueuedEvent[];
  };
  probeAt?: number;
  listening?: boolean;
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
  retryJudgment?: boolean;
  from?: Record<string, string>;
  batch?: { trigger: RunTrigger; targets?: string[] };
}
type PulseEvent =
  | { op: "snapshot" | "probe"; source: string; set: ConnectorChangeSet; push?: boolean }
  | { op: "note"; source: string; object: string; version: string; reason: "capture" | "chat" }
  | { op: "failure"; source: string; review?: boolean };
export type PulseCommand = { revision: number } & (
  | PulseEvent
  | { op: "digested"; at: number; localClock?: boolean }
  | { op: "view"; localClock?: boolean; connected?: string[] }
  | { op: "pause" | "resume" | "stop" | "defer"; localClock?: boolean }
);
export interface PulseWire {
  pulse(command: PulseCommand): Promise<WakePlan>;
}

export function automationConfigured(a?: CoreAutomation) {
  return !!a && (a.events || a.cadence !== "manual" || a.notifications || !!a.digestTime);
}

export function backgroundAllowed(auth: Authorization, localClock = false) {
  const a = auth.selection.automation;
  return (
    !!auth.automaticEngine &&
    auth.engine === auth.automaticEngine &&
    automationConfigured(a) &&
    (localClock || auth.bindings.some((b) => !auth.selection.paused?.includes(b.source)))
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
    {
      ...selection,
      automation: { cadence: selection.automation?.cadence, events: selection.automation?.events },
    }
  );
}

/** Reset capability-scoped queue on a settings change. It never stores event bodies, tokens or paths. */
export function resetPulse(db: CoreDatabase, now: number, previous?: Authorization) {
  const auth = db.auth;
  const old = db.get<Pulse>("SELECT value AS data FROM meta WHERE id=?", queueKey);
  const next = read(db, auth, now);
  // The rolling spend belongs to the application, not to a source or settings revision.
  next.recent = old?.recent.filter((ts) => ts > now - day) ?? [];
  if ((old?.userPaused || backgroundAllowed(auth, true)) && old?.skipUntil && old.skipUntil > now) {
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
  if (time && backgroundAllowed(auth, true)) {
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
    next.cursor = old?.cursor ?? 0;
  }
  db.set(queueKey, next);
}

function schedule(
  state: Pulse,
  track: Track,
  reason: Reason,
  now: number,
  changed: string[],
  event?: SourceEvent
) {
  if (
    event?.kind === "due" &&
    !changed.length &&
    (track.pending || track.review || (track.planRetryAt ?? 0) > now)
  )
    return;
  if (changed.length || event?.kind === "recovered") delete track.planRetryAt;
  const first = track.pending?.at ?? now;
  const seq = (state.cursor ?? 0) + 1;
  state.cursor = seq;
  const objects = [...new Set([...changed, ...(track.pending?.objects ?? [])])].slice(0, 32);
  track.pending = {
    seq: state.cursor,
    reason,
    at: first,
    latest: now,
    ready: Math.min(first + 3 * minute, now + 20000),
    tries: 0,
    objects,
    objectSeq: Object.fromEntries(
      objects.map((id) => [
        id,
        changed.includes(id) ? seq : (track.pending?.objectSeq?.[id] ?? track.pending?.seq ?? seq),
      ])
    ),
    events: event
      ? [...(track.pending?.events ?? []), { ...event, seq: state.cursor }].slice(-32)
      : track.pending?.events,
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
  if (event.op === "failure" || (event.op !== "note" && event.set.review === "failed")) {
    if (!track.failed && (event.op !== "failure" || event.review))
      schedule(state, track, "event", now, [], { source, kind: "failed", at: iso(now) });
    track.failed = Math.min((track.failed ?? 0) + 1, 7);
    const retry = event.op !== "failure" && Date.parse(event.set.nextProbeAt ?? "");
    const backoff = now + Math.min(240, 5 * 2 ** track.failed) * minute;
    track.probeAt = retry && Number.isFinite(retry) ? Math.max(backoff, Math.min(now + day, retry)) : backoff;
    track.limited = true;
    track.listening = false;
    return;
  }
  const snapshot = event.op !== "note";
  const recovering = snapshot && !event.push && !!track.failed;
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
  if (snapshot && (event.push || event.set.review === "due")) {
    // A subscription delta or a request to plan a probe is never a complete listing.
    track.completeAt ??= 0;
  }
  if (snapshot && !event.push) {
    track.listening = event.set.listening === true;
    // Truncation or an unusable row means we cannot prove any absence.
    track.limited = event.set.status !== "complete" || incoming.length !== set.changes.length;
    if ((!track.limited && event.set.review !== "due") || event.set.review === "recovered") track.failed = 0;
    const requested = Date.parse(event.set.nextProbeAt ?? "");
    track.probeAt = Number.isFinite(requested)
      ? Math.max(now + 30000, Math.min(now + day, requested))
      : now + (track.limited ? 30 : 5) * minute;
    if (event.set.review === "due" && track.failed && !incoming.length)
      track.probeAt = Math.max(track.probeAt, now + Math.min(240, 5 * 2 ** track.failed) * minute);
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
    const baseline = !old && (source.startsWith("mail:") || source.startsWith("sent:")) && !track.completeAt;
    if (!baseline && replay === undefined && (!snapshot || old || (time > track.started && time >= cutoff)))
      changed.push(id);
    const sameTime = old && old[1] === time ? [old[0], ...(old[2] ?? [])].slice(0, 8) : undefined;
    seen.set(id, [signature, time, sameTime]);
  }
  // A limited incremental feed does not prove that an unlisted object disappeared.
  if (snapshot && !event.push && !track.limited && source.startsWith("workspace:")) {
    for (const [id, [, at]] of seen)
      if (!listed.has(id) && at >= now - 7 * day) {
        seen.delete(id);
        removed = true;
      }
  }
  if (snapshot && !event.push && !track.limited && event.set.review !== "due") {
    const through = event.set.through ? Date.parse(event.set.through) : now;
    if (through >= (track.completeAt ?? 0) && through <= now) track.completeAt = through;
    else track.limited = true;
  }
  const kind =
    recovering && !track.failed ? "recovered" : snapshot && event.set.review === "due" ? "due" : undefined;
  if (changed.length || removed || kind)
    schedule(
      state,
      track,
      snapshot ? "event" : event.reason,
      now,
      changed,
      kind && !(removed && kind === "due") ? { source, kind, at: iso(now) } : undefined
    );
  retain(track, seen, now, snapshot);
}

function eventQuota(settings: CoreAutomation, state: Pulse, now: number): EventQuota {
  const limit = settings.eventBatchLimit ?? defaultEventBatchLimit;
  const recent = state.recent.filter((at) => at > now - day).sort((a, b) => a - b);
  const remaining = Math.max(0, limit - recent.length);
  const available = Math.max(
    remaining ? 0 : recent[recent.length - limit] + day,
    recent.length ? recent[recent.length - 1] + 5 * minute : 0
  );
  return { limit, remaining, ...(available > now ? { nextAvailableAt: iso(available) } : {}) };
}

export function pulseContext(
  db: CoreDatabase,
  now: number
): { eventQuota?: EventQuota; sourceEvents?: SourceEvent[]; retryEvents?: SourceEvent[] } {
  const auth = db.auth;
  const settings = auth.selection.automation;
  if (!settings?.events || !backgroundAllowed(auth)) return {};
  const state = read(db, auth, now);
  const tracks = active(auth).map((b) => state.sources[b.source]);
  const plain = ({ source, kind, at }: QueuedEvent): SourceEvent => ({ source, kind, at });
  const sourceEvents = tracks
    .flatMap((t) => [...(t?.review?.events ?? []), ...(t?.pending?.events ?? [])])
    .map(plain);
  const retryEvents = tracks
    .flatMap((t) => (t?.review && t.review.ready <= now ? t.review.events : []))
    .map(plain);
  return {
    eventQuota: eventQuota(settings, state, now),
    ...(sourceEvents.length ? { sourceEvents } : {}),
    ...(retryEvents.length ? { retryEvents } : {}),
  };
}

export function pulsePlan(
  auth: Authorization,
  state: Pulse,
  now: number,
  localClock = false,
  connected?: string[]
): WakePlan {
  const settings = auth.selection.automation;
  const configured = automationConfigured(settings);
  const onHold = (state.skipUntil ?? 0) > now;
  if (!settings || !configured || !backgroundAllowed(auth, localClock)) {
    return {
      poll: [],
      status: {
        running: false,
        independent: false,
        waiting: 0,
        ...(onHold && state.userPaused ? { userPaused: true, pausedUntil: iso(state.skipUntil!) } : {}),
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
  const waiting = active(auth).filter(
    (b) => state.sources[b.source]?.pending || state.sources[b.source]?.review
  );
  const poll: string[] = [];
  const quota = settings.events ? eventQuota(settings, state, now) : undefined;
  const throttled = !!quota?.nextAvailableAt;
  const limited = Object.values(state.sources).some((t) => t.limited);
  const status: BackgroundStatus = {
    running: !onHold,
    ...(quota ? { eventQuota: quota } : {}),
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
  if (!active(auth).length) return wake;
  if (state.periodic && now >= state.periodic) return { ...wake, batch: { trigger: "periodic" } };
  if (!settings.events) return wake;
  if (waiting.some((b) => (state.sources[b.source]?.review?.ready ?? Infinity) <= now))
    wake.retryJudgment = true;
  {
    const due = waiting
      .filter((b) => state.sources[b.source]?.pending)
      .map((b) => ({ source: b.source, ...state.sources[b.source].pending! }))
      .filter((p) => p.ready <= now && (!throttled || p.charged))
      .sort((a, b) => a.at - b.at)
      .slice(0, maxBatch);
    if (due.length) return { ...wake, batch: { trigger: due[0].reason, targets: due.map((p) => p.source) } };
  }
  // Oldest observation first. Repeated reconnects cannot monopolise all three slots.
  const candidates = active(auth).sort(
    (a, b) =>
      (state.sources[a.source]?.checked ?? -Infinity) - (state.sources[b.source]?.checked ?? -Infinity)
  );
  for (const b of candidates) {
    if (!["workspace", "mcp", "cli", "mail", "sent"].includes(b.category) || b.localOnly) continue;
    const track = state.sources[b.source];
    if ((track?.probeAt ?? 0) <= now || (connected && track?.listening && !connected.includes(b.source)))
      poll.push(b.source);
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

export function controlPulse(journal: PulseHost, input: PulseCommand): WakePlan {
  const { db } = journal;
  const auth = db.auth;
  check(input.revision === auth.revision, "后台范围已改变");
  const now = journal.now();
  const state = read(db, auth, now);
  const localClock = "localClock" in input && input.localClock === true;
  if (input.op === "view") return pulsePlan(auth, state, now, localClock, input.connected);
  return db.tx(() => {
    if (input.op === "pause") {
      state.userPaused = true;
      state.skipUntil = now + 60 * minute;
    }
    if (
      input.op === "resume" ||
      (input.op === "defer" && !(state.userPaused && (state.skipUntil ?? 0) > now))
    ) {
      delete state.userPaused;
      if (input.op === "resume") delete state.skipUntil;
      else state.skipUntil = now + 15 * minute;
    }
    if (input.op === "digested") {
      check(input.at === pulsePlan(auth, state, now, localClock).digestAt, "汇报时间已变化");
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
          : !b.localOnly &&
              (["workspace", "mail", "sent"].includes(b.category) ||
                (["cli", "mcp"].includes(b.category) && (b.signals || input.op !== "snapshot"))),
        "来源与事件不匹配"
      );
      const track = (state.sources[b.source] ??= {});
      observe(state, track, b.source, input, now);
      state.lastScan = now;
    }
    db.set(queueKey, state);
    return pulsePlan(auth, state, now, localClock);
  });
}

export function newPulseBatch(db: CoreDatabase, targets: string[], now: number) {
  const state = read(db, db.auth, now);
  return targets.some((id) => {
    const pending = state.sources[id]?.pending;
    return !!pending && !pending.charged;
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
type BatchScope = Pick<Grant, "trigger" | "focus" | "pulseCursor">;
export function discardPulse(
  db: CoreDatabase,
  grant: BatchScope & { revision: number; clock?: boolean },
  now: number
) {
  const auth = db.auth;
  if (!backgroundAllowed(auth) || auth.revision !== grant.revision) return;
  const state = read(db, auth, now);
  if (grant.trigger === "periodic") state.periodic = nextPeriod(auth, now);
  for (const [id, track] of Object.entries(state.sources)) {
    if (grant.focus && !grant.focus.includes(id)) continue;
    const cursor = grant.pulseCursor ?? 0;
    if (grant.clock) {
      if (track.review) {
        track.review.events = track.review.events.filter((e) => (e.seq ?? 0) > cursor);
        if (!track.review.events.length) delete track.review;
      }
      continue;
    }
    const next = track.pending;
    if (!next) continue;
    if (next.seq <= cursor) delete track.pending;
    else {
      next.events = next.events?.filter((e) => (e.seq ?? 0) > cursor);
      next.objects = next.objects?.filter((id) => (next.objectSeq?.[id] ?? next.seq) > cursor);
      if (next.objectSeq)
        for (const [id, seq] of Object.entries(next.objectSeq)) if (seq <= cursor) delete next.objectSeq[id];
    }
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
  grant: BatchScope & { charge?: boolean },
  run: CoreProgress,
  now: number,
  processed?: ReadonlySet<string>,
  judgment?: { confirmed: string[]; clock: boolean }
) {
  const auth = db.auth;
  if (!backgroundAllowed(auth)) return;
  const state = read(db, auth, now);
  if (judgment) {
    const cursor = grant.pulseCursor ?? 0;
    const confirmed = new Set(judgment.confirmed);
    for (const { source } of active(auth)) {
      const track = state.sources[source];
      if (!track || (grant.focus && !grant.focus.includes(source))) continue;
      if (confirmed.has(source)) {
        if (track.review) {
          track.review.events = track.review.events.filter((e) => (e.seq ?? 0) > cursor);
          if (!track.review.events.length) delete track.review;
        }
        if (!judgment.clock && track.pending?.events)
          track.pending.events = track.pending.events.filter((e) => (e.seq ?? track.pending!.seq) > cursor);
      } else if (judgment.clock && track.review && track.review.ready <= date(run.startedAt)) {
        track.review.tries = Math.min(7, (track.review.tries ?? 0) + 1);
        track.review.ready = now + Math.min(360, 5 * 2 ** track.review.tries) * minute;
      }
    }
    if (judgment.clock) {
      db.set(queueKey, state);
      return;
    }
  }
  const archive = (track: Track) => {
    const events = track.pending?.events;
    if (judgment && events?.length)
      track.review = {
        events: [...(track.review?.events ?? []), ...events].slice(-32),
        ready: now + 5 * minute,
      };
    delete track.pending;
  };
  const canContinueBacklog = isPulseBacklogContinuation(run);
  const batched = ["chat", "event", "capture"].includes(grant.trigger ?? "");
  // A run may fail before returning even one receipt. Settle its original
  // targets at the captured cursor, never a later observation or unrelated source.
  const receipts = new Map(run.sources?.map((item) => [item.source, item]));
  const targets = batched
    ? (grant.focus ??
      (receipts.size
        ? [...receipts.keys()]
        : (pulsePlan(auth, state, date(run.startedAt)).batch?.targets ?? [])))
    : [...receipts.keys()];
  let charge = false;
  if (
    grant.trigger === "periodic" ||
    (grant.trigger === "manual" && !grant.focus && run.status === "completed")
  )
    state.periodic = nextPeriod(auth, now);
  for (const source of new Set(targets)) {
    const track = state.sources[source];
    const item = receipts.get(source);
    if (item?.status === "paused" || !track?.pending) continue;
    if (track.pending.latest > date(run.startedAt) || track.pending.seq > (grant.pulseCursor ?? Infinity)) {
      // The completed receipt still counts even when its source was re-enqueued while reading.
      if (item) charge = true;
      continue;
    }
    if (batched && !track.pending.charged) {
      charge = true;
      track.pending.charged = true;
    }
    if (item?.status === "complete" && (run.status === "completed" || processed?.has(source))) {
      delete track.planRetryAt;
      archive(track);
    } else if (
      canContinueBacklog &&
      item &&
      item.status !== "failed" &&
      (track.pending.continuations ?? 0) < MAX_PULSE_CONTINUATIONS
    ) {
      track.pending.continuations = (track.pending.continuations ?? 0) + 1;
      track.pending.ready = now + 20_000;
    } else {
      track.pending.tries++;
      if (track.pending.tries >= 3) {
        archive(track);
        track.planRetryAt = now + day;
        track.limited = true;
      } else track.pending.ready = now + 15 * 2 ** track.pending.tries * minute;
    }
  }
  // One merged collection is charged once. A continuation remains eligible
  // even if the first attempt consumed the last available batch.
  if (batched && (grant.charge ?? charge)) {
    state.recent = [...state.recent.filter((at) => now - at < day), now];
  }
  db.set(queueKey, state);
}
