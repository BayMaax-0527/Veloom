import {
  type CompiledPolicyEntry,
  type CompiledPolicyRegistrySnapshot as LoomerPolicySnapshot,
  computePolicyRegistryDigest,
  getCompiledPolicyRule as loomerGetCompiledPolicyRule,
  verifyCompiledPolicySnapshot as loomerVerifyCompiledPolicySnapshot,
  ZH_CN_COMPILED_POLICY_ENTRIES,
  ZH_CN_COMPILED_POLICY_SNAPSHOT,
} from "@loomer/core/ldce";

export { computePolicyRegistryDigest, type CompiledPolicyEntry };

export interface CompiledPolicyRegistrySnapshot {
  readonly format: "veloom.ldce-policies.v1";
  readonly calibratedAt: string;
  readonly sha256: string;
  readonly entries: Readonly<Record<string, CompiledPolicyEntry>>;
}

export const COMPILED_POLICY_ENTRIES: Readonly<Record<string, CompiledPolicyEntry>> =
  ZH_CN_COMPILED_POLICY_ENTRIES;

export const COMPILED_POLICY_SNAPSHOT: CompiledPolicyRegistrySnapshot =
  ZH_CN_COMPILED_POLICY_SNAPSHOT as CompiledPolicyRegistrySnapshot;

export function verifyCompiledPolicySnapshot(
  snapshot: CompiledPolicyRegistrySnapshot = COMPILED_POLICY_SNAPSHOT
): boolean {
  return loomerVerifyCompiledPolicySnapshot(snapshot as LoomerPolicySnapshot);
}

export function getCompiledPolicyRule(id: string): string {
  return loomerGetCompiledPolicyRule(id, "zh-CN");
}
