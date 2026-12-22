import { mailAddress } from "./ActionAddress.js";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type {
  LiteCitation,
  LiteDomain,
  LiteFacets,
  LiteFilePlan,
  LiteReplyDraft,
} from "@veloom/shared/LoomLite.js";
import { check, hash, requireItem, type Authorization, type Binding } from "../core/Contracts.js";
import { checkDeliveryAccess, mailbox } from "../core/DeliveryPrimitives.js";

const unavailable = "原对话、成果版本或授权主体已变化，请在当前对话重新核对。";
const senderChanged = "请核对该范围内唯一可用的发件账户和已发送邮箱。";
type Product = LiteFilePlan | LiteReplyDraft;
type Row = Record<string, SQLOutputValue>;

export function standaloneSender(auth: Authorization, domain: LiteDomain): Binding | undefined {
  const mail = auth.bindings.filter((b) => b.domain === domain && b.category === "mail");
  if (mail.length !== 1 || !mailbox(mail[0].account) || auth.selection.blockOutbound) return;
  const sender = mail[0];
  const sent = sentBindings(auth, sender);
  if (
    sent.length !== 1 ||
    [sender, sent[0]].some((b) => b.localOnly || auth.selection.paused?.includes(b.source))
  )
    return;
  return sender;
}

export function sentBindings(auth: Authorization, sender: Binding) {
  return auth.bindings.filter(
    (b) =>
      b.category === "sent" &&
      b.domain === sender.domain &&
      b.fingerprint === sender.fingerprint &&
      b.account === sender.account
  );
}

// A model may select an explicit address, never complete a fragment or choose a mailbox
// from a quoted attachment. Human confirmation is still mandatory even for an exact match.
export function standaloneRecipient(text: string, candidate: string): boolean {
  if (!mailbox(candidate)) return false;
  const tokens = text.match(/[a-z0-9.!#$%&'*+/=?^_`{|}~@-]+/gi) ?? [];
  return tokens.some((t) => mailAddress(t.replace(/\.$/, "")) === mailAddress(candidate));
}

const principal = (auth: Authorization, domain: LiteDomain) =>
  hash("turn-owner-v1", domain, auth.selection.name, auth.selection.role);

const mailboxIdentity = (b: Binding) => hash(b.source, b.domain, b.fingerprint, b.account);

// Only the host writes this marker. No permission, content outside the editable
// plans/drafts, or credential is copied to history. Old cards remain readable only.
export function standaloneSnapshot(
  auth: Authorization,
  domain: LiteDomain,
  turnId: string,
  userTurnId: string,
  facets: LiteFacets
) {
  const sender = standaloneSender(auth, domain);
  return {
    filePlans: facets.filePlans,
    replyDrafts: facets.replyDrafts,
    delivery: {
      turnId,
      userTurnId,
      owner: principal(auth, domain),
      mailbox: sender && mailboxIdentity(sender),
    },
  };
}

function targetOf(p: Product) {
  if ("fileRef" in p) return hash("patch", p.fileRef, p.optionId, p.dependencies);
  return hash("draft", p.sourceRef, p.channel, p.recipient);
}

export function turnAuthority(db: DatabaseSync, auth: Authorization, card: Row, product: Product) {
  const snapshot = JSON.parse(String(card.initial_snap_json)) as ReturnType<typeof standaloneSnapshot>;
  const scope = snapshot?.delivery;
  const domain = card.domain as LiteDomain;
  check(
    card.work_id === null &&
      card.work_revision === null &&
      scope?.turnId &&
      scope.turnId === card.turn_id &&
      scope.userTurnId &&
      scope.owner === principal(auth, domain),
    unavailable
  );
  const turns = requireItem(
    db
      .prepare(`SELECT u.content_md AS request,u.created_at AS started,u.citations_json AS inputs,
      r.citations_json AS sources,r.created_at AS replied
      FROM agent_turns r JOIN agent_turns u ON u.domain=r.domain
      WHERE r.turn_id=? AND r.domain=? AND r.role='assistant_reply'
      AND u.turn_id=? AND u.role='user' AND u.created_at<=r.created_at`)
      .get(scope.turnId, domain, scope.userTurnId),
    unavailable
  );
  check(
    !("deliveryAvailable" in product && product.deliveryAvailable === false),
    "请先核实最新内容和发件渠道。"
  );
  const initial = [...(snapshot.filePlans ?? []), ...(snapshot.replyDrafts ?? [])].filter(
    (p) => p.id === product.id
  );
  const uneditedDraftMismatch =
    !("fileRef" in product) &&
    !product.edited &&
    "channel" in initial[0] &&
    hash(initial[0].attachmentRefs, initial[0].dependencies, initial[0].cc) !==
      hash(product.attachmentRefs, product.dependencies, product.cc);
  check(
    initial.length === 1 &&
      initial[0].revision <= product.revision &&
      targetOf(initial[0]) === targetOf(product) &&
      !uneditedDraftMismatch &&
      (initial[0].revision !== product.revision || hash(initial[0]) === hash(product)),
    unavailable
  );
  // The reviewed version binds both ends of the conversation. Editing another
  // product on this card does not consume or invalidate this product's review.
  const proof = hash(
    scope,
    turns,
    targetOf(product),
    "fileRef" in product ? undefined : { cc: product.cc ?? [], attachmentRefs: product.attachmentRefs ?? [] }
  );
  const citations: LiteCitation[] = [turns.inputs, turns.sources, card.citations_json].flatMap((s) =>
    JSON.parse(String(s))
  );
  const known = new Set(citations.map((c) => c.originalId).filter(Boolean));
  if ("fileRef" in product) {
    check(known.has(product.fileRef), "本轮未引用该原件或附件，请重新核对。");
    return { proof, citations };
  }
  if (product.sourceRef) {
    check(known.has(product.sourceRef), "本轮未引用该原件或附件，请重新核对。");
  }
  for (const attId of product.attachmentRefs ?? []) {
    if (known.has(attId)) continue;
    // User-edited drafts may attach host-verified active workspace files from authorized projects.
    const verifiedWorkspace =
      product.edited &&
      Boolean(
        db
          .prepare(
            "SELECT 1 FROM originals o JOIN sources_cursor s USING(source_id) WHERE o.original_id=? AND o.domain=? AND o.active=1 AND o.domain=s.domain AND s.category='workspace' AND s.collection_state='active' AND s.access_tier='full'"
          )
          .get(attId, domain)
      );
    check(verifiedWorkspace, "本轮未引用该原件或附件，请重新核对。");
  }
  if (product.sourceRef !== "") return { proof, citations };

  const sender = requireItem(standaloneSender(auth, domain), senderChanged);
  check(scope.mailbox === mailboxIdentity(sender), senderChanged);
  check(
    product.channel === "email" &&
      product.recipient &&
      standaloneRecipient(String(turns.request), product.recipient),
    "收件人必须来自本人明确提供的完整邮箱地址。"
  );
  const sent = sentBindings(auth, sender)[0];
  checkDeliveryAccess(auth, [sender.source, sent.source]);
  // No inbox message was used to infer the addressee. Verify current account
  // authorization without making a background inbox scan a prerequisite.
  for (const b of [sender, sent]) {
    const row = requireItem(
      db
        .prepare(`SELECT cursor_token FROM sources_cursor
      WHERE source_id=? AND category=? AND domain=? AND collection_state='active' AND access_tier='full'`)
        .get(b.source, b.category, domain),
      senderChanged
    );
    let tokenFingerprint: unknown;
    try {
      tokenFingerprint = JSON.parse(String(row.cursor_token || "{}")).fingerprint;
    } catch {
      throw new Error(senderChanged);
    }
    check(tokenFingerprint === b.fingerprint, senderChanged);
  }
  return { proof, citations, sender, to: mailAddress(product.recipient) };
}
