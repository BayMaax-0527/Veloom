import { GLOBAL_LOOM_ID } from "../../../shared/src/LoomTypes.js";
import type { CoreSelection } from "../../../shared/src/LoomCoreTypes.js";
import {
  type Authorization,
  type Block,
  captureFingerprint,
  hash,
  key,
  type StoredOriginal,
} from "./Contracts.js";
import type { Claim, Observation } from "./Evidence.js";

const label = "本人承诺";
const digest = /^[a-f0-9]{64}$/;

export function ownerSourceSelected(me: CoreSelection, o: StoredOriginal) {
  if (me.paused?.includes(o.source)) return false;
  if (o.category === "capture") return me.captures;
  if (o.category === "chat")
    return (
      !!me.chatIds?.includes(o.account) &&
      o.domain === (me.personalChatIds?.includes(o.account) ? "personal" : "work")
    );
  return o.category === "sent" && me.mailIds.length > 0 && !me.paused?.includes("mail:" + o.source.slice(5));
}

/** The host, never S1, identifies the author. A matching display name, a document
 * copied from a chat, or a message merely addressed to the user is insufficient. */
export function authoredByOwner(auth: Authorization, o: StoredOriginal): boolean {
  const { selection: me, bindings } = auth;
  if (!ownerSourceSelected(me, o)) return false;
  const b = bindings.find((v) => v.source === o.source);
  if (
    !b ||
    b.localOnly ||
    b.domain !== o.domain ||
    b.account !== o.account ||
    b.category !== o.category ||
    !digest.test(b.fingerprint) ||
    !digest.test(o.version) ||
    o.id !== key(b.source, b.fingerprint, o.object, o.version) ||
    o.calendar
  )
    return false;
  if (o.category === "capture") {
    const day = o.locator.slice(0, 10);
    return (
      !o.mail &&
      o.source === "capture:" + o.domain &&
      b.account === GLOBAL_LOOM_ID &&
      b.fingerprint === captureFingerprint(GLOBAL_LOOM_ID, o.domain, me.captureAttachments) &&
      o.actor === "本人记录" &&
      o.origin === key(o.source, o.object) &&
      o.version === hash(o.text, o.when) &&
      /^\d{4}-\d\d-\d\d$/.test(day) &&
      o.locator === day + "#" + o.object &&
      o.title === day + " 速记"
    );
  }
  if (o.category === "chat") {
    // A copied session may legitimately retain the original message ID.
    return (
      !o.mail &&
      o.source === "chat:" + key(b.fingerprint) &&
      o.actor === "本人输入，未经事实核验" &&
      o.title === "本人对话记录" &&
      o.locator === "本人对话 · " + o.when &&
      /^[a-f0-9]{32}$/.test(o.origin) &&
      o.version === hash(o.when, o.text)
    );
  }
  const mail = o.mail;
  if (
    o.category !== "sent" ||
    !mail?.sentBySelf ||
    mail.direct ||
    !mail.recipient ||
    o.actor !== o.account ||
    !/^[^@\s]+@[^@\s]+$/.test(o.actor) ||
    !/^<[^<>\s@]+@[^<>\s@]+>$/.test(mail.message) ||
    o.origin !== key(o.account, mail.message) ||
    o.source !== "sent:" + key(b.fingerprint) ||
    !o.locator.endsWith(" · " + mail.message) ||
    !/^mime-v\d+$/.test(o.stamp ?? "")
  )
    return false;
  return bindings.some(
    (v) =>
      v.category === "mail" &&
      !v.localOnly &&
      v.source === "mail:" + key(b.fingerprint) &&
      v.account === b.account &&
      v.fingerprint === b.fingerprint &&
      v.domain === b.domain
  );
}

export function commitmentHint(_block: Block): boolean {
  return false;
}

export function normalizeCommitment(_o: StoredOriginal, raw: Claim, ownerAuthored: boolean): Claim {
  if (!ownerAuthored && raw.attribute === label) {
    return { ...raw, attribute: "承诺表述" };
  }
  return raw;
}

export function isSelfCommitment(f: Observation): boolean {
  const { claim: c, original: o, view: e } = f;
  return (
    f.ownerAuthored === true &&
    e.type === "request" &&
    e.attribute === label &&
    e.origin === o.id &&
    e.source === o.source &&
    e.version === o.version &&
    e.quote === c.quote
  );
}
