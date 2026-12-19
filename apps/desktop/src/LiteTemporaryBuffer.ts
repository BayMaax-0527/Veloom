import type { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";

export type Sample = {
  version: string;
  at: number;
  observed: number;
  text: string;
  offset: number;
  length: number;
};

type Payload = { pending: Sample[]; progress?: string };
type BufferState = Payload & { timer: NodeJS.Timeout };
type Grant = Payload & { retain: boolean; until: number; volatile?: boolean; once: boolean; start: number };

// A grant can survive restart. Samples from a no-memory grant and its model notes cannot.
// The durable marker tells the next processor that its coverage is incomplete.
const buffers = new WeakMap<LoomLiteDb, Map<string, BufferState>>();
export const recoveryWindow = 60 * 60000;
export function forgetTemporaryBuffer(store: LoomLiteDb, id: string) {
  const entries = buffers.get(store);
  const entry = entries?.get(id);
  if (entry) clearTimeout(entry.timer);
  entries?.delete(id);
}

export function loadTemporaryBuffer(store: LoomLiteDb, id: string, grant: Grant) {
  if (grant.retain || !grant.volatile) return true;
  const prior = buffers.get(store)?.get(id);
  if (!prior) return false;
  grant.pending = prior.pending.slice();
  grant.progress = prior.progress;
  return true;
}

export function saveTemporaryBuffer(store: LoomLiteDb, id: string, grant: Grant, wake: number) {
  if (grant.retain) return JSON.stringify({ ...grant, wake });
  forgetTemporaryBuffer(store, id);
  const volatile = !!(grant.pending.length || grant.progress);
  if (volatile) {
    const entries = buffers.get(store) ?? new Map<string, BufferState>();
    buffers.set(store, entries);
    const expires = Math.min(grant.until, grant.once ? grant.start : Infinity) + recoveryWindow;
    const schedule = (): NodeJS.Timeout =>
      setTimeout(
        () => {
          const entry = entries.get(id);
          if (!entry) return;
          if (Date.now() < expires) entry.timer = schedule();
          else forgetTemporaryBuffer(store, id);
        },
        Math.max(1, Math.min(expires - Date.now(), 2147483647))
      ).unref();
    const timer = schedule();
    entries.set(id, { pending: grant.pending.slice(), progress: grant.progress, timer });
  }
  return JSON.stringify({ ...grant, pending: [], progress: undefined, volatile, wake });
}

// Scrub plaintext left by older builds even if background inference is disabled.
export function purgeLegacyTemporaryBuffers(store: LoomLiteDb) {
  store.db
    .prepare(`UPDATE sources_cursor SET plan_cache_json=json_set(
    json_remove(plan_cache_json,'$.progress'),'$.pending',json('[]'),'$.volatile',json('true'))
    WHERE category='temporary' AND plan_cache_json IS NOT NULL AND json_extract(plan_cache_json,'$.retain')=0
    AND (json_array_length(plan_cache_json,'$.pending')>0 OR json_extract(plan_cache_json,'$.progress') IS NOT NULL)`)
    .run();
}

export function releaseTemporaryBuffers(store: LoomLiteDb) {
  const records = buffers.get(store);
  if (records) for (const entry of records.values()) clearTimeout(entry.timer);
  buffers.delete(store);
}
