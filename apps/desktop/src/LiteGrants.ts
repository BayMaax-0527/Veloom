import type { LiteGrant, LiteRequest } from "@veloom/shared/LoomLite.js";
import type { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { destination } from "@veloom/context-loom/lite/ActionDelegation";
import { check, requireItem, type Authorization } from "@veloom/context-loom/core/Contracts";
import type { ActionDelegations } from "./ActionDelegations.js";
import { revokeTemporary } from "./LiteTemporaryScope.js";

// Only the main window can manage live grants. Never export instructions, queued samples or credentials.
export function activeGrants(
  store: LoomLiteDb,
  auth: Authorization,
  actions?: ActionDelegations
): LiteGrant[] {
  const entries: LiteGrant[] = [];
  for (const row of store.db
    .prepare(`SELECT source_id, domain, json_extract(plan_cache_json,'$.project') account,
    json_extract(plan_cache_json,'$.target') target, json_extract(plan_cache_json,'$.purpose') purpose,
    json_extract(plan_cache_json,'$.until') deadline FROM sources_cursor WHERE category='temporary'
    AND collection_state='active' AND plan_cache_json IS NOT NULL`)
    .all()) {
    entries.push({
      id: String(row.source_id),
      kind: "temporary",
      domain: row.domain === "personal" ? "personal" : "work",
      title: row.account + " / " + row.target,
      detail: String(row.purpose),
      until: Number(row.deadline),
    });
  }
  for (const { id, domain, grant } of actions?.listActive(auth) ?? [])
    entries.push({
      id,
      domain,
      kind: "delegation",
      title: destination(grant),
      detail: grant.condition + " · " + grant.scope,
      until: Date.parse(grant.expiresAt),
    });
  return entries.sort((a, b) => a.until - b.until);
}

export function revokeGrant(
  store: LoomLiteDb,
  actions: ActionDelegations | undefined,
  r: Extract<LiteRequest, { op: "revokeGrant" }>,
  popup: boolean
) {
  check(!popup, "请在主窗口停止授权");
  if (r.kind === "temporary") revokeTemporary(store, r.id, r.domain);
  else requireItem(actions, "持续委托暂时不可用").revokeActive(r.id, r.domain);
}
