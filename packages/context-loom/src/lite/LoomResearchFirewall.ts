import {
  buildResearchPrivateLexicon as loomerBuildResearchPrivateLexicon,
  inspectOutboundResearchTarget as loomerInspectOutboundResearchTarget,
  isHighEntropySecretToken,
  type ResearchFirewallOptions,
  type ResearchFirewallVerdict,
  type ResearchPrivateLexicon,
  type ResearchTarget,
  shannonEntropy,
} from "@loomer/core/proactive";
import type { LoomLiteDb } from "./LoomLiteDb.js";
import { cachedNodeSqliteDriver } from "./LoomShortFts.js";

export {
  isHighEntropySecretToken,
  type ResearchFirewallOptions,
  type ResearchFirewallVerdict,
  type ResearchPrivateLexicon,
  shannonEntropy,
};

export function buildResearchPrivateLexicon(
  store: LoomLiteDb | undefined,
  options: ResearchFirewallOptions = {}
): ResearchPrivateLexicon {
  return loomerBuildResearchPrivateLexicon(store ? cachedNodeSqliteDriver(store.db) : undefined, options);
}

export function inspectOutboundResearchTarget(
  store: LoomLiteDb | undefined,
  target: ResearchTarget,
  options: ResearchFirewallOptions = {}
): ResearchFirewallVerdict {
  return loomerInspectOutboundResearchTarget(
    store ? cachedNodeSqliteDriver(store.db) : undefined,
    target,
    options
  );
}
