const ATTESTED_DROP_TTL_MS = 2 * 60 * 1000;
const MAX_ATTESTED_DROPS_PER_SENDER = 256;

const attestedDropsBySender = new WeakMap<object, Map<string, number>>();

function pruneExpired(map: Map<string, number>, now: number): void {
  for (const [path, ts] of map) {
    if (now - ts > ATTESTED_DROP_TTL_MS) {
      map.delete(path);
    }
  }
}

export function recordAttestedNativeDrop(sender: object, paths: readonly string[]): void {
  const now = Date.now();
  let map = attestedDropsBySender.get(sender);
  if (!map) {
    map = new Map<string, number>();
    attestedDropsBySender.set(sender, map);
  }
  pruneExpired(map, now);
  for (const raw of paths) {
    const clean = typeof raw === "string" ? raw.trim() : "";
    if (!clean) continue;
    if (map.has(clean)) map.delete(clean);
    map.set(clean, now);
    while (map.size > MAX_ATTESTED_DROPS_PER_SENDER) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
}

export function filterAttestedNativeDropPaths(sender: object, paths: readonly string[]): string[] {
  const map = attestedDropsBySender.get(sender);
  if (!map || map.size === 0) return [];
  const now = Date.now();
  pruneExpired(map, now);
  const out: string[] = [];
  for (const raw of paths) {
    const clean = typeof raw === "string" ? raw.trim() : "";
    if (!clean) continue;
    const ts = map.get(clean);
    if (ts !== undefined && now - ts <= ATTESTED_DROP_TTL_MS) {
      out.push(clean);
    }
  }
  return out;
}

export function revokeAttestedNativeDropPaths(sender: object, paths: readonly string[]): void {
  const map = attestedDropsBySender.get(sender);
  if (!map || map.size === 0) return;
  for (const raw of paths) {
    const clean = typeof raw === "string" ? raw.trim() : "";
    if (clean) map.delete(clean);
  }
}
