import { useEffect, useState } from "react";
import { PERMISSION_SWITCH_COOLDOWN_MS } from "./ComputerUseAuthCard.js";

/**
 * Tracks transitions between consecutive non-null approval/elicitation request IDs
 * across keyed component remounts, returning a non-zero cooldown (ms) whenever
 * a new request replaces a previous one so rapid double-clicks cannot auto-approve it.
 */
export function usePermissionSwitchCooldown(
  currentId: string | null | undefined,
  cooldownDurationMs = PERMISSION_SWITCH_COOLDOWN_MS
): number {
  const normalizedId = currentId ?? null;
  const [transition, setTransition] = useState<{
    currentId: string | null;
    lastNonNullId: string | null;
    cooldownForId: string | null;
  }>(() => ({
    currentId: normalizedId,
    lastNonNullId: normalizedId,
    cooldownForId: null,
  }));

  if (transition.currentId !== normalizedId) {
    const switchedFromAnother = Boolean(
      normalizedId && transition.lastNonNullId && transition.lastNonNullId !== normalizedId
    );
    setTransition({
      currentId: normalizedId,
      lastNonNullId: normalizedId ?? transition.lastNonNullId,
      cooldownForId: switchedFromAnother ? normalizedId : null,
    });
  }

  useEffect(() => {
    if (normalizedId !== null || transition.lastNonNullId === null) return;
    const timer = window.setTimeout(() => {
      setTransition((prev) => (prev.currentId === null ? { ...prev, lastNonNullId: null } : prev));
    }, cooldownDurationMs);
    return () => window.clearTimeout(timer);
  }, [normalizedId, transition.lastNonNullId, cooldownDurationMs]);

  return normalizedId && transition.cooldownForId === normalizedId ? cooldownDurationMs : 0;
}
