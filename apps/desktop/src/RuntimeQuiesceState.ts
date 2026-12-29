const quiescingRuntimes = new WeakSet<object>();

export function setRuntimeQuiescing(rt: object, quiescing: boolean): void {
  if (quiescing) quiescingRuntimes.add(rt);
  else quiescingRuntimes.delete(rt);
}

export function isRuntimeQuiescing(rt: object): boolean {
  return quiescingRuntimes.has(rt);
}
