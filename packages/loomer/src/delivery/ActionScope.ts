import { DEFAULT_LOCALE, type LocaleCode } from "../ldce/LocalePolicies.js";
import { check, hash, requireItem } from "../ldce/Primitives.js";
import type { Namespace } from "../storage/MemoryPrimitives.js";
import { mailAddress } from "./ActionAddress.js";
import {
  checkDeliveryAccess,
  type DeliveryAuthorization,
  type DeliveryBinding,
  type DeliveryCitation,
  type DeliveryFacets,
  type DeliveryFilePlan,
  type DeliveryReplyDraft,
  type DeliverySqliteInput,
  ensureDeliverySqliteDriver,
  mailbox,
} from "./DeliveryPrimitives.js";

const SCOPE_ERRORS: Record<
  LocaleCode,
  {
    unavailable: string;
    senderChanged: string;
    verifyLatest: string;
    notCited: string;
    explicitRecipient: string;
  }
> = {
  en: {
    unavailable:
      "Original conversation, artifact revision, or authorized principal has changed; review again in the current turn.",
    senderChanged: "Verify the single available sender account and sent mailbox within this namespace.",
    verifyLatest: "Verify the latest content and outbound channel before proceeding.",
    notCited: "This turn did not cite the referenced original or attachment; verify again.",
    explicitRecipient:
      "Recipient must come from a complete email address explicitly supplied by the principal.",
  },
  "zh-CN": {
    unavailable: "原对话、成果版本或授权主体已变化，请在当前对话重新核对。",
    senderChanged: "请核对该范围内唯一可用的发件账户和已发送邮箱。",
    verifyLatest: "请先核实最新内容和发件渠道。",
    notCited: "本轮未引用该原件或附件，请重新核对。",
    explicitRecipient: "收件人必须来自本人明确提供的完整邮箱地址。",
  },
};

export type StandaloneProduct = DeliveryFilePlan | DeliveryReplyDraft;

export function standaloneSender(
  auth: DeliveryAuthorization,
  namespace: Namespace
): DeliveryBinding | undefined {
  const mail = auth.bindings.filter((b) => b.domain === namespace && b.category === "mail");
  if (mail.length !== 1 || !mailbox(mail[0]!.account) || auth.selection.blockOutbound) return;
  const sender = mail[0]!;
  const sent = sentBindings(auth, sender);
  if (
    sent.length !== 1 ||
    [sender, sent[0]!].some((b) => b.localOnly || auth.selection.paused?.includes(b.source))
  )
    return;
  return sender;
}

export function sentBindings(auth: DeliveryAuthorization, sender: DeliveryBinding): DeliveryBinding[] {
  return auth.bindings.filter(
    (b) =>
      b.category === "sent" &&
      b.domain === sender.domain &&
      b.fingerprint === sender.fingerprint &&
      b.account === sender.account
  );
}

/**
 * A model may select an explicit address, never complete a fragment or choose a mailbox
 * from a quoted attachment. Human/principal confirmation remains mandatory even on exact matches.
 */
export function standaloneRecipient(text: string, candidate: string): boolean {
  if (!mailbox(candidate)) return false;
  const targetLower = mailAddress(candidate).toLowerCase();
  const tokens = text.match(/[a-z0-9.!#$%&'*+/=?^_`{|}~@-]+/gi) ?? [];
  return tokens.some((t) => mailAddress(t.replace(/\.$/, "")).toLowerCase() === targetLower);
}

function principalDigest(auth: DeliveryAuthorization, namespace: Namespace): string {
  if (auth.selection.principal) {
    return hash(
      "turn-owner-v1",
      namespace,
      auth.selection.name,
      auth.selection.role,
      auth.selection.principal.id
    );
  }
  return hash("turn-owner-v1", namespace, auth.selection.name, auth.selection.role);
}

const mailboxIdentity = (b: DeliveryBinding): string => hash(b.source, b.domain, b.fingerprint, b.account);

/**
 * Only the host writes this marker. No permission, content outside editable plans/drafts,
 * or credential is copied to history. Old cards remain readable only.
 */
export function standaloneSnapshot(
  auth: DeliveryAuthorization,
  namespace: Namespace,
  turnId: string,
  userTurnId: string,
  facets: DeliveryFacets
) {
  const sender = standaloneSender(auth, namespace);
  return {
    filePlans: facets.filePlans,
    replyDrafts: facets.replyDrafts,
    delivery: {
      turnId,
      userTurnId,
      owner: principalDigest(auth, namespace),
      mailbox: sender && mailboxIdentity(sender),
    },
  };
}

function targetOf(p: StandaloneProduct): string {
  if ("fileRef" in p) return hash("patch", p.fileRef, p.optionId, p.dependencies);
  return hash("draft", p.sourceRef, p.channel, p.recipient);
}

export interface TurnAuthorityOptions {
  locale?: LocaleCode;
}

export function turnAuthority(
  db: DeliverySqliteInput,
  auth: DeliveryAuthorization,
  card: Record<string, unknown>,
  product: StandaloneProduct,
  options?: TurnAuthorityOptions
): {
  proof: string;
  citations: DeliveryCitation[];
  sender?: DeliveryBinding;
  to?: string;
} {
  const locale = options?.locale ?? DEFAULT_LOCALE;
  const msgs = SCOPE_ERRORS[locale];
  const driver = ensureDeliverySqliteDriver(db);

  const snapshot = JSON.parse(String(card.initial_snap_json)) as ReturnType<typeof standaloneSnapshot>;
  const scope = snapshot?.delivery;
  const namespace = String(card.domain);
  check(
    card.work_id === null &&
      card.work_revision === null &&
      scope?.turnId &&
      scope.turnId === card.turn_id &&
      scope.userTurnId &&
      scope.owner === principalDigest(auth, namespace),
    msgs.unavailable
  );
  const hasTable = (name: string) =>
    Boolean(driver.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1").get(name));
  const turnTable = hasTable("agent_turns") ? "agent_turns" : hasTable("work_turns") ? "work_turns" : null;
  let turns:
    | {
        request: unknown;
        started: unknown;
        inputs: unknown;
        sources: unknown;
        replied: unknown;
      }
    | undefined;
  if (turnTable) {
    turns = driver
      .prepare(
        `SELECT u.content_md AS request,u.created_at AS started,u.citations_json AS inputs,
      r.citations_json AS sources,r.created_at AS replied
      FROM ${turnTable} r JOIN ${turnTable} u ON u.domain=r.domain
      WHERE r.turn_id=? AND r.domain=? AND r.role='assistant_reply'
      AND u.turn_id=? AND u.role='user' AND u.created_at<=r.created_at`
      )
      .get<{
        request: unknown;
        started: unknown;
        inputs: unknown;
        sources: unknown;
        replied: unknown;
      }>(scope.turnId, namespace, scope.userTurnId);
  }
  if (!turns && hasTable("conversation_turns")) {
    turns = driver
      .prepare(
        `SELECT u.content_md AS request,u.created_at AS started,u.citations_json AS inputs,
      r.citations_json AS sources,r.created_at AS replied
      FROM conversation_turns r JOIN conversation_turns u
        ON u.conversation_id=r.conversation_id AND u.domain=r.domain
      WHERE r.turn_id=? AND r.domain=? AND r.role='assistant'
      AND u.turn_id=? AND u.role='user' AND u.created_at<=r.created_at`
      )
      .get<{
        request: unknown;
        started: unknown;
        inputs: unknown;
        sources: unknown;
        replied: unknown;
      }>(scope.turnId, namespace, scope.userTurnId);
  }
  const verifiedTurns = requireItem(turns, msgs.unavailable);
  check(!("deliveryAvailable" in product && product.deliveryAvailable === false), msgs.verifyLatest);
  const initial = [...(snapshot.filePlans ?? []), ...(snapshot.replyDrafts ?? [])].filter(
    (p) => p.id === product.id
  );
  const firstInitial = initial[0];
  const uneditedDraftMismatch =
    Boolean(firstInitial) &&
    !("fileRef" in product) &&
    !product.edited &&
    "channel" in firstInitial! &&
    hash(firstInitial.attachmentRefs, firstInitial.dependencies, firstInitial.cc) !==
      hash(product.attachmentRefs, product.dependencies, product.cc);
  check(
    initial.length === 1 &&
      firstInitial!.revision <= product.revision &&
      targetOf(firstInitial!) === targetOf(product) &&
      !uneditedDraftMismatch &&
      (firstInitial!.revision !== product.revision || hash(firstInitial) === hash(product)),
    msgs.unavailable
  );

  // The reviewed version binds both ends of the conversation. Editing another
  // product on this card does not consume or invalidate this product's review.
  const proof = hash(
    scope,
    verifiedTurns,
    targetOf(product),
    "fileRef" in product ? undefined : { cc: product.cc ?? [], attachmentRefs: product.attachmentRefs ?? [] }
  );
  const citations: DeliveryCitation[] = [
    verifiedTurns.inputs,
    verifiedTurns.sources,
    card.citations_json,
  ].flatMap((s) => JSON.parse(String(s)));
  const known = new Set(citations.map((c) => c.originalId).filter(Boolean));
  if ("fileRef" in product) {
    check(known.has(product.fileRef), msgs.notCited);
    return { proof, citations };
  }
  if (product.sourceRef) {
    check(known.has(product.sourceRef), msgs.notCited);
  }
  for (const attId of product.attachmentRefs ?? []) {
    if (known.has(attId)) continue;
    // User-edited drafts may attach host-verified active workspace files from authorized projects.
    const verifiedWorkspace =
      product.edited &&
      Boolean(
        driver
          .prepare(
            "SELECT 1 FROM originals o JOIN sources_cursor s USING(source_id) WHERE o.original_id=? AND o.domain=? AND o.active=1 AND o.domain=s.domain AND s.category='workspace' AND s.collection_state='active' AND s.access_tier='full'"
          )
          .get(attId, namespace)
      );
    check(verifiedWorkspace, msgs.notCited);
  }
  if (product.sourceRef !== "") return { proof, citations };

  const sender = requireItem(standaloneSender(auth, namespace), msgs.senderChanged);
  check(scope.mailbox === mailboxIdentity(sender), msgs.senderChanged);
  check(
    product.channel === "email" &&
      product.recipient &&
      standaloneRecipient(String(verifiedTurns.request), product.recipient),
    msgs.explicitRecipient
  );
  const sent = sentBindings(auth, sender)[0]!;
  checkDeliveryAccess(auth, [sender.source, sent.source], { locale });
  for (const b of [sender, sent]) {
    const row = requireItem(
      driver
        .prepare(
          `SELECT cursor_token FROM sources_cursor
      WHERE source_id=? AND category=? AND domain=? AND collection_state='active' AND access_tier='full'`
        )
        .get<{ cursor_token: unknown }>(b.source, b.category, namespace),
      msgs.senderChanged
    );
    let tokenFingerprint: unknown;
    try {
      tokenFingerprint = (JSON.parse(String(row.cursor_token || "{}")) as { fingerprint?: unknown })
        .fingerprint;
    } catch {
      throw new Error(msgs.senderChanged);
    }
    check(tokenFingerprint === b.fingerprint, msgs.senderChanged);
  }
  return { proof, citations, sender, to: mailAddress(product.recipient) };
}
