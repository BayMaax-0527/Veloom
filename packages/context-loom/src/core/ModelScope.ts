import { authorityMap, check, hash, key, unique, type Authorization } from "./Contracts.js";

export function verifiedModels(auth: Authorization) {
  const { models, bindings } = auth;
  if (!models) return;
  const sources = bindings.filter((b) => !b.localOnly).map((b) => b.source);
  const digest = (value: string) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  check(
    digest(models.primary) &&
      sources.length === Object.keys(models.readers).length &&
      sources.every((s) => Object.hasOwn(models.readers, s) && digest(models.readers[s])),
    "来源与初筛模型不一致"
  );
  return { primary: models.primary, readers: Object.fromEntries(sources.map((s) => [s, models.readers[s]])) };
}

export const primaryEngine = (auth: Authorization) => auth.models?.primary ?? auth.engine;
export const readerEngine = (auth: Authorization, id: string) => auth.models?.readers[id] ?? auth.engine;
export const mirrorSources = (auth: Authorization, source: string) =>
  auth.bindings
    .filter(
      (b) =>
        !b.localOnly &&
        !auth.selection.paused?.includes(b.source) &&
        readerEngine(auth, source) === readerEngine(auth, b.source)
    )
    .map((b) => b.source);

/** A different assignment in an unrelated project never changes this matter's evidence. */
export function reasoningEngine(auth: Authorization, sources: string[]) {
  const primary = primaryEngine(auth);
  if (!auth.models) return primary;
  const overrides = unique(sources)
    .sort()
    .filter((s) => readerEngine(auth, s) !== primary)
    .map((s) => [s, readerEngine(auth, s)]);
  return overrides.length ? hash(primary, overrides) : primary;
}

export function memoryEngine(auth: Authorization, authorities: string[]) {
  if (!auth.models) return key(auth.engine);
  const sources = [...authorityMap(auth.bindings)]
    .filter(([, id]) => authorities.includes(id))
    .map(([s]) => s);
  return key(reasoningEngine(auth, sources));
}
