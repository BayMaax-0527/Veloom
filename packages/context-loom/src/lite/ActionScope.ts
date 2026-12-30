import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  sentBindings as loomerSentBindings,
  standaloneRecipient,
  standaloneSender as loomerStandaloneSender,
  standaloneSnapshot as loomerStandaloneSnapshot,
  turnAuthority as loomerTurnAuthority,
} from "@loomer/core/delivery";
import type {
  LiteCitation,
  LiteDomain,
  LiteFacets,
  LiteFilePlan,
  LiteReplyDraft,
} from "@veloom/shared/LoomLite.js";
import type { Authorization, Binding } from "../core/Contracts.js";

export { standaloneRecipient };

type Product = LiteFilePlan | LiteReplyDraft;
type Row = Record<string, SQLOutputValue>;

export function standaloneSender(auth: Authorization, domain: LiteDomain): Binding | undefined {
  return loomerStandaloneSender(auth, domain) as Binding | undefined;
}

export function sentBindings(auth: Authorization, sender: Binding): Binding[] {
  return loomerSentBindings(auth, sender) as Binding[];
}

export function standaloneSnapshot(
  auth: Authorization,
  domain: LiteDomain,
  turnId: string,
  userTurnId: string,
  facets: LiteFacets
) {
  return loomerStandaloneSnapshot(auth, domain, turnId, userTurnId, facets);
}

export function turnAuthority(db: DatabaseSync, auth: Authorization, card: Row, product: Product) {
  const result = loomerTurnAuthority(db, auth, card, product, { locale: "zh-CN" });
  return result as {
    proof: string;
    citations: LiteCitation[];
    sender?: Binding;
    to?: string;
  };
}
