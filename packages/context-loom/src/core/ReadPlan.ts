import type { SourceRun } from "../../../shared/src/LoomCoreTypes.js";
import {
  check,
  key,
  unique,
  type Authorization,
  type Binding,
  type Grant,
  type RunOptions,
} from "./Contracts.js";

/** Immutable host plan. A paired receive/sent account is a single authorisation boundary. */
export function readPlan(
  auth: Authorization,
  model: string,
  start: string,
  options: RunOptions = {},
  pending?: Record<string, string[]>
) {
  const all = auth.bindings;
  const hold = new Set(auth.selection.paused);
  const requested = options.focus && new Set(options.focus);
  check(
    !requested ||
      (requested.size && [...requested].every((s) => all.some((b) => b.source === s) && !hold.has(s))),
    "来源未授权或已暂停"
  );
  const active = all.filter((b) => !hold.has(b.source) && (!requested || requested.has(b.source)));
  check(active.length, "所有来源均已暂停");
  const focus = active.length < all.length ? active.map((b) => b.source) : undefined;
  const plan: SourceRun[] = all
    .filter((b) => !requested || requested.has(b.source))
    .map((b) => ({
      source: b.source,
      enqueuedAt: start,
      pages: 0,
      status: hold.has(b.source) ? "paused" : "queued",
      model: b.localOnly ? undefined : (options.readers?.[b.source]?.model ?? model),
      provider: b.localOnly ? undefined : (options.readers?.[b.source]?.provider ?? options.provider),
    }));
  const selected = active.filter((b) => pending?.[b.source]?.length);
  const priority = selected.length
    ? Object.fromEntries(selected.map((b) => [b.source, pending![b.source]]))
    : undefined;
  return { plan, focus, priority };
}

/** Recompute from a newly authorized row, never from a supplied locator or plugin arguments. */
export const eventDigest = (source: string, object: string, version: string) =>
  key(source, key(source, object), key(source, version));

export function selectedForRun(grant: Grant, source: string) {
  return !grant.focus || grant.focus.includes(source);
}

export function readResource(b: Binding) {
  if (b.category === "mail" || b.category === "sent") return "mail:" + b.account;
  // Both capture domains share their day file. A shared MCP stdio session cannot cross concurrent calls.
  if (b.category === "capture") return "capture";
  // Stateless read-only CLI tools spawn isolated subprocesses and can safely run in parallel.
  if (b.category === "cli") return "cli:" + b.source;
  return b.category + ":" + (b.resource || b.account);
}

/** Bounded scheduler per resource limit, with optional per-item exclusive locks (e.g. per source). */
export async function runLanes<T>(
  input: readonly T[],
  resource: (v: T) => string,
  signal: AbortSignal,
  run: (item: T) => Promise<void>,
  width = 3,
  limit: (resource: string) => number = () => 1,
  exclusive?: (item: T) => string
) {
  const queue = [...input];
  const active = new Map<string, number>();
  const exclusiveLocks = new Set<string>();
  const waiters: Array<() => void> = [];
  let failure: { error: unknown } | undefined;
  const wakeAll = () => {
    while (waiters.length) waiters.shift()?.();
  };
  const waitForUnlock = () =>
    new Promise<void>((resolve) => {
      if (signal.aborted || failure || active.size === 0) {
        resolve();
        return;
      }
      const done = () => {
        signal.removeEventListener("abort", done);
        resolve();
      };
      signal.addEventListener("abort", done, { once: true });
      waiters.push(done);
    });
  async function lane() {
    while (queue.length && !failure) {
      signal.throwIfAborted();
      const index = queue.findIndex((item) => {
        const id = resource(item);
        const cap = Math.max(1, limit(id));
        if ((active.get(id) ?? 0) >= cap) return false;
        const ex = exclusive?.(item);
        return ex === undefined || !exclusiveLocks.has(ex);
      });
      if (index < 0) {
        if (active.size === 0) break;
        await waitForUnlock();
        continue;
      }
      const [item] = queue.splice(index, 1);
      const id = resource(item);
      const ex = exclusive?.(item);
      active.set(id, (active.get(id) ?? 0) + 1);
      if (ex !== undefined) exclusiveLocks.add(ex);
      try {
        await run(item);
      } catch (error) {
        failure ??= { error };
      } finally {
        const left = (active.get(id) ?? 1) - 1;
        if (left <= 0) active.delete(id);
        else active.set(id, left);
        if (ex !== undefined) exclusiveLocks.delete(ex);
        wakeAll();
      }
    }
  }
  // Drain all running reads before a caller can advance the phase or release the grant.
  const done = await Promise.allSettled(Array.from({ length: Math.min(width, input.length) }, lane));
  wakeAll();
  if (failure) throw failure.error;
  const problem = done.find((r) => r.status === "rejected");
  if (problem?.status === "rejected") throw problem.reason;
}

export function pairedTargets(bindings: Binding[], ids: string[]) {
  const accounts = new Set(
    bindings
      .filter((b) => ids.includes(b.source) && (b.category === "mail" || b.category === "sent"))
      .map((b) => key(b.domain, b.fingerprint, b.account))
  );
  return unique([
    ...ids,
    ...bindings
      .filter(
        (b) =>
          accounts.has(key(b.domain, b.fingerprint, b.account)) &&
          (b.category === "mail" || b.category === "sent")
      )
      .map((b) => b.source),
  ]);
}

export function routeKey(grant: Grant, source: string) {
  const reader = grant.readers?.[source];
  return key(reader?.lane ?? (reader?.provider || grant.provider || grant.model));
}

export function routeConcurrency(grant: Grant, source?: string) {
  if (source && grant.readers && source in grant.readers) {
    return Math.max(1, grant.readers[source]?.maxConcurrency ?? 1);
  }
  return Math.max(1, grant.maxConcurrency ?? 1);
}
