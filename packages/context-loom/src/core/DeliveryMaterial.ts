import { pendingSubmission } from "./DeliveryCondition.js";
import { isAbsolute } from "node:path";
import { z } from "zod";
import type { CoreDocument, CoreProposal } from "../../../shared/src/LoomCoreTypes.js";
import type { DeliveryReview, DeliverySelection } from "../../../shared/src/LoomDelivery.js";
import {
  check,
  date,
  hash,
  key,
  originalKey,
  requireItem,
  unique,
  type Authorization,
  type Binding,
  type StoredOriginal,
  type StoredRevision,
} from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import { disclosure, markDisclosures, ownerProhibitsMail } from "./Disclosure.js";
import { outputProof } from "./Duties.js";
import { isContentPatchRequest, isFormatPatchRequest } from "./HeadingChange.js";
import { dayMs, type Journal } from "./Journal.js";
import { currentReferences } from "./LibraryLinks.js";
import type { StoredClaim } from "./LibraryStorage.js";
import { readableRevision } from "./RevisionAccess.js";
import { windowState } from "./WindowAging.js";
import { sourceRead } from "./SourceVerification.js";
import { approvalFingerprint } from "./DeliveryHistory.js";

const opaque = z.string().regex(/^[a-f0-9]{32}$/);
export const deliverySelection = z.strictObject({
  id: opaque,
  revision: z.number().int().positive(),
  proposal: opaque,
});
export const ticketId = z.uuid();
export const timeWindow = z.strictObject({
  onlyIfPending: z.literal(true).optional(),
  notBefore: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});
export type WindowSpec = z.infer<typeof timeWindow>;
export const deliveryIssue = timeWindow.partial().extend({ reviewId: ticketId }).strict();
export const deliveryBatch = timeWindow
  .partial()
  .extend({
    reviewIds: z
      .array(ticketId)
      .min(1)
      .max(8)
      .refine((ids) => new Set(ids).size === ids.length),
  })
  .strict();
export const maxWindow = dayMs;

const DELIVERABLE_SUPPORT_SOURCES = new Set([
  "workspace",
  "mail",
  "sent",
  "capture",
  "calendar",
  "chat",
  "cli",
  "mcp",
]);

export function checkDeliveryAccess(auth: Authorization, sources: string[]) {
  const selection: Authorization["selection"] & { paused?: string[] } = auth.selection;
  for (const source of unique(sources)) {
    const b = requireItem(
      auth.bindings.find((b) => b.source === source),
      "相关来源已撤权"
    );
    check(!selection.paused?.includes(source), "相关来源已暂停，请核实来源权限");
    check(DELIVERABLE_SUPPORT_SOURCES.has(b.category), "相关来源尚不支持执行前独立核验");
  }
}

export function checkWindow(window: WindowSpec, now: number) {
  const end = date(window.expiresAt),
    start = date(window.notBefore);
  check(!window.onlyIfPending || start > now, "条件签发须明确指定稍后的核验时段");
  check(
    end > now && end <= now + maxWindow && start < end && start >= now - 5 * 60000,
    "请核对执行时段，授权最长 24 小时"
  );
}

/** A proposal ID can survive a human edit. A signature belongs to one version only. */
export function currentDeliveryPreview(journal: Journal, item: DeliverySelection, seal?: string) {
  return !!checkedDelivery(journal, item, seal);
}

export function checkedDelivery(journal: Journal, item: DeliverySelection, seal?: string) {
  // A stable judgment revision does not imply a stable paragraph, output or source.
  if (!seal) return;
  try {
    return deliveryMaterial(journal, item, seal);
  } catch {
    return;
  }
}

/** Bind only the paragraphs adopted by this output. Document titles, paragraph
 * order and edits outside those anchors cannot change its authorization. */
function approvedOutput(db: CoreDatabase, doc: CoreDocument, p: CoreProposal) {
  const stale = "待办、成果或段落依据已变化，请更新后重新审阅";
  const refs = p.documentRefs;
  check(!p.artifact && p.taskId && p.targetRef && refs?.length && currentReferences(db, refs), stale);
  const adopted = new Set(refs.flatMap((r) => r.refs));
  const selected = doc.documentRefs?.filter(
    (d) => !d.refs.length || d.refs.some((ref) => p.refs.includes(ref))
  );
  check(hash(selected) === hash(refs) && p.refs.every((id) => adopted.has(id)), stale);
  const pinned = db.sql.prepare(`SELECT 1 FROM library_uses WHERE context=? AND document=?
    AND anchor=? AND revision=? AND digest=?`);
  check(
    refs.every((r) => pinned.get(doc.id, r.id, r.anchor, r.revision, r.digest)),
    stale
  );
  const claims = db.sql.prepare(`SELECT c.data FROM library_index i
    JOIN library_heads h ON h.id=i.document AND h.scope=i.scope
    JOIN library_claims c ON c.scope=i.scope AND c.ref=i.ref
    JOIN library_members m ON m.document=i.document AND m.source=? AND m.authority=json_extract(c.data,'$.authority')
    WHERE i.document=? AND i.anchor=? AND i.ref=? AND c.origin=?`);
  for (const r of refs)
    for (const id of r.refs) {
      if (!p.refs.includes(id)) continue;
      const e = requireItem(
        doc.evidence.find((f) => f.id === id),
        stale
      );
      const row = requireItem(claims.get(e.source, r.id, r.anchor, id, e.origin), stale);
      const claim = JSON.parse(String(row.data)) as StoredClaim;
      check(
        hash(claim.evidence) === hash({ ...e, positions: [e.locator] }),
        "文档引文与原件记录不一致，请更新后重新审阅"
      );
    }
  const output = db.sql
    .prepare(`SELECT o.version,o.proof FROM duty_outputs o JOIN duties d ON d.id=o.duty
    WHERE o.id=? AND o.duty=? AND d.context=? AND d.phase='current'
      AND json_extract(d.data,'$.id')=d.id AND json_extract(d.data,'$.context')=d.context
      AND json_extract(d.data,'$.domain')=? AND json_extract(o.data,'$.request')=?
      AND json_extract(o.data,'$.kind')=? AND json_extract(o.data,'$.artifact') IS NULL
      AND json_extract(o.data,'$.targetRef')=? AND json_extract(o.data,'$.state')='preview'
      AND EXISTS (SELECT 1 FROM json_each(d.data,'$.members') m WHERE json_extract(m.value,'$.id')=o.id)`)
    .get(p.id, p.taskId, doc.id, doc.domain, p.request, p.kind, p.targetRef);
  check(output && output.proof === outputProof(p), stale);
  return { task: p.taskId, version: output.version, proof: output.proof };
}

export type SourceCheck = {
  source: string;
  object: string;
  version: string;
  locator: string;
  stamp?: string;
  when: string;
};
export type MailTarget = { message: string; sentSource: string; knownReplies: string[] };
export type StandaloneMailTarget = { to: string[]; cc?: string[]; sentSource: string };
export type PluginDispatchTarget = {
  kind: "cli" | "mcp";
  pluginId: string;
  actionName: string;
  params: Record<string, string | number | boolean>;
};
export type FileTarget = { before: string; after: string };
export type DeliveryMaterial = Omit<DeliveryReview, "reviewId" | "expiresAt"> & {
  source: string;
  origin: string;
  grant: number;
  action: string;
  seal: string;
  output: string;
  destination: string;
  refs: SourceCheck[];
  mail?: MailTarget;
  standaloneMail?: StandaloneMailTarget;
  pluginDispatch?: PluginDispatchTarget;
  patch?: FileTarget;
};

// Require a single ASCII mailbox. No groups, quoted local parts, routes or header syntax.
export function mailbox(value: string) {
  const [local, domain, extra] = value.split("@");
  return (
    value.length <= 254 &&
    extra === undefined &&
    !!local &&
    local.length <= 64 &&
    /^[a-z0-9!#$%&'*+/=?^_{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_{|}~-]+)*$/i.test(local) &&
    !!domain &&
    domain.includes(".") &&
    domain.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
  );
}

const hidden = /[\0-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\uFEFF]/u;
export function safeLine(value: string) {
  return (
    !!value.trim() && value.trim() === value && !hidden.test(value) && !/[\r\n\t\u2028\u2029]/.test(value)
  );
}

export function fileTarget(body: string, allowContentUpdate = false) {
  const parts = body.split("\n+ ");
  check(body.startsWith("− ") && parts.length === 2, "修改对比不明确，不能提交");
  const before = parts[0].slice(2),
    after = parts[1];
  if (allowContentUpdate) {
    check(
      before !== after &&
        before.trim().length > 0 &&
        after.trim().length > 0 &&
        before.length <= 4000 &&
        after.length <= 4000,
      "内容修改范围不明确或超出限制"
    );
    return { before, after };
  }
  // Recognize standard Markdown structural/inline formatting (headings, blockquotes,
  // list bullets, paired bold/italic/code spans) without altering words, numbers or math.
  const plain = (s: string) =>
    s
      .split(/\r?\n/)
      .map((line) =>
        line
          .replace(/^( {0,3})#{1,6}[\t ]+/, "$1")
          .replace(/^( {0,3})>[\t ]+(?!\d)/, "$1")
          .replace(/^( {0,3})[-*+][\t ]+(?!\d)/, "$1")
          .replace(/(\*\*|__)([^\s*_](?:.*?[^\s*_])?)\1/g, "$2")
          .replace(/(?<![\dA-Za-z_*])(\*|_)([^\s*_](?:.*?[^\s*_])?)\1(?![\dA-Za-z_*])/g, "$2")
          .replace(/`([^`\r\n]+)`/g, "$1")
          .replace(/[\t ]+/g, " ")
      )
      .join("\n")
      .trim();
  check(
    before !== after &&
      before.length <= 4000 &&
      after.length <= 4000 &&
      plain(before) &&
      plain(before) === plain(after),
    "只支持不改变文字的精确格式修改"
  );
  return { before, after };
}

export function applyPatch(text: string, patch: FileTarget) {
  const pos = text.indexOf(patch.before);
  check(pos >= 0 && text.lastIndexOf(patch.before) === pos, "未找到唯一匹配的原文");
  const following = pos + patch.before.length;
  if ([patch.before, patch.after].some((s) => /^ {0,3}#{1,6}[\t ]+/m.test(s))) {
    check(
      (!pos || text[pos - 1] === "\n") && (following === text.length || /[\r\n]/.test(text[following])),
      "标题修改须包含唯一完整的原行"
    );
  }
  const edges = [patch.before, patch.after];
  check(
    !(/[\d.]/.test(text[pos - 1] || "") && edges.some((s) => /^\s*[\d.*_]/.test(s))) &&
      !(/[\d.]/.test(text[following] || "") && edges.some((s) => /[\d.*_]\s*$/.test(s))),
    "修改边界涉及数量或运算，不能按格式提交"
  );
  const next = text.slice(0, pos) + patch.after + text.slice(pos + patch.before.length);
  check(Buffer.byteLength(next) <= 256000, "修改后的文件超出可核验范围");
  return next;
}

export function mailOutput(from: string, to: string, subject: string, thread: string, body: string) {
  return hash("mail-result", from, to, subject, thread, body);
}

function getMail(journal: Journal, original: StoredOriginal, binding: Binding): MailTarget {
  const { actor, mail } = original;
  check(
    binding.category === "mail" &&
      mail?.direct &&
      !mail.sentBySelf &&
      mailbox(actor) &&
      mailbox(binding.account) &&
      actor.toLowerCase() !== binding.account.toLowerCase() &&
      mail.recipient.split(", ").includes(binding.account) &&
      /^<[^<>@\s]+@[^<>@\s]+>$/.test(mail.message) &&
      mailbox(mail.message.slice(1, -1)) &&
      original.origin === key(binding.account, mail.message),
    "无法确认原邮件、本人邮箱或原发件人"
  );
  const candidates = journal.db.auth.bindings.filter(
    (b) =>
      b.category === "sent" &&
      b.account === binding.account &&
      b.fingerprint === binding.fingerprint &&
      b.domain === binding.domain
  );
  check(candidates.length === 1, "原邮箱的已发送范围没有独立确认");
  const sentSource = candidates[0].source;
  const replies = journal.db.sql
    .prepare(
      "SELECT object,version FROM originals WHERE active=1 AND source=? AND json_extract(data,'$.mail.replyTo')=? ORDER BY object LIMIT 33"
    )
    .all(sentSource, mail.message);
  check(replies.length <= 32, "线程回复较多，请在原邮箱核实");
  return { message: mail.message, sentSource, knownReplies: replies.map((r) => hash(r.object, r.version)) };
}

/** Reconstruct only inside the writer. No sender, path, body or receipt supplied by a caller
 * can substitute for the live proposal, evidence, source ownership and source-specific read. */
export function deliveryMaterial(
  journal: Journal,
  item: DeliverySelection,
  signedSeal?: string
): DeliveryMaterial {
  const { db } = journal;
  const auth = db.auth;
  deliverySelection.parse(item);
  const doc = requireItem(
    db.get<CoreDocument>(
      "SELECT data FROM matters WHERE id=? AND revision=json_extract(data,'$.revision') AND state='current'",
      item.id
    ),
    "事项已变化，请重新打开预览"
  );
  check(
    doc.revision === item.revision || (!!signedSeal && doc.revision > item.revision),
    "事项已变化，请重新打开预览"
  );
  const version = requireItem(
    db.get<StoredRevision>("SELECT data FROM revisions WHERE matter=? AND revision=?", item.id, item.revision)
  );
  check(
    version.id === item.id &&
      version.revision === item.revision &&
      !("fromSnapshot" in version) &&
      readableRevision(db)(version) &&
      doc.id === item.id &&
      doc.status === "current" &&
      !doc.pendingStage &&
      windowState(doc, journal.now()) === "current",
    "事项未完成、原始依据已经撤回或超出执行时窗"
  );
  checkDeliveryAccess(auth, version.sources);
  const approved = approvalFingerprint(journal, doc, version, item);
  markDisclosures(doc, auth.selection.rules);
  const p = requireItem(
    doc.proposals.find((p) => p.id === item.proposal),
    "预览已撤下"
  );
  check(
    p.state === "preview" &&
      (p.kind === "draft" || p.kind === "patch") &&
      p.targetRef &&
      p.refs.includes(p.targetRef) &&
      p.body.trim() &&
      p.body.length <= 30000 &&
      !hidden.test(p.body) &&
      !/\r(?!\n)/.test(p.body) &&
      Buffer.from(p.body).toString() === p.body,
    "仅能签发有明确对象和完整正文的原邮件回复或文件修改"
  );
  const signedOutput = approvedOutput(db, doc, p);
  const refs = new Map<string, StoredOriginal>();
  const find = (source: string) =>
    requireItem(
      auth.bindings.find((b) => b.source === source),
      "来源已撤权"
    );
  let target: StoredOriginal | undefined;
  const citedBySource = new Map<string, Set<string>>();
  for (const id of unique(p.refs)) {
    const e = doc.evidence.find((x) => x.id === id);
    if (!e) continue;
    let bucket = citedBySource.get(e.source);
    if (!bucket) {
      bucket = new Set<string>();
      citedBySource.set(e.source, bucket);
    }
    bucket.add(e.locator);
    const objRow = db.sql
      .prepare("SELECT object FROM originals WHERE id=? AND source=?")
      .get(e.origin, e.source);
    if (typeof objRow?.object === "string" && objRow.object) bucket.add(objRow.object);
  }
  const checked = new Map<string, ReturnType<typeof sourceRead>>();
  const covered = (binding: Binding) => {
    const proof =
      checked.get(binding.source) ??
      sourceRead(journal, auth.revision, binding, citedBySource.get(binding.source));
    checked.set(binding.source, proof);
    return proof;
  };
  for (const id of unique(p.refs)) {
    const e = requireItem(
      doc.evidence.find((e) => e.id === id),
      "依据缺失"
    );
    check(version.sources.includes(e.source), "依据与已审核版本的来源不符");
    const b = find(e.source);
    const read = covered(b);
    let o = refs.get(e.origin);
    if (!o) {
      const row = requireItem(
        db.sql
          .prepare(
            "SELECT object,identity,data FROM originals WHERE id=? AND source=? AND version=? AND active=1 AND seen=?"
          )
          .get(e.origin, e.source, e.version, read.generation),
        "依据未在该来源的最近一次读取中核实"
      );
      o = JSON.parse(String(row.data)) as StoredOriginal;
      check(o.object === row.object && originalKey(o) === row.identity, "引用原件与读取记录不一致");
    }
    check(
      o.id === e.origin &&
        o.source === b.source &&
        o.category === b.category &&
        o.account === b.account &&
        e.id === key(originalKey(o), e.start, e.end, e.subject, e.value, e.attribute) &&
        o.id === key(b.source, b.fingerprint, o.object, o.version) &&
        o.version === e.version &&
        o.locator === e.locator &&
        o.actor === e.actor &&
        o.when === e.when &&
        o.title === e.title &&
        o.domain === doc.domain &&
        o.domain === b.domain &&
        o.text.slice(e.start, e.end) === e.quote &&
        e.quote &&
        date(o.when) >= read.from &&
        date(o.when) <= read.until &&
        date(o.when) > journal.now() - 30 * dayMs,
      "引用原件不完整、已变更或超出执行时窗"
    );
    refs.set(o.id, o);
    if (id === p.targetRef) target = o;
  }
  check(
    target && p.id === key(doc.id, p.kind, p.request, target.origin) && refs.size <= 32,
    "预览缺少可核实的单一目标或超出逐项核验上限"
  );
  const binding = find(target.source);
  let from: string, to: string, subject: string, action: string, output: string;
  let mail: MailTarget | undefined;
  let standaloneMail: StandaloneMailTarget | undefined;
  let pluginDispatch: PluginDispatchTarget | undefined;
  let patch: FileTarget | undefined;
  if (p.kind === "draft") {
    check(!auth.selection.blockOutbound, "Velo 外发已在权限与安全中禁用，草稿已保留。");
    if ((binding.category === "cli" || binding.category === "mcp") && target.dispatch) {
      const d = target.dispatch;
      check(safeLine(d.pluginId) && safeLine(d.actionName), "插件外发目标或动作声明不完整");
      pluginDispatch = {
        kind: binding.category,
        pluginId: d.pluginId,
        actionName: d.actionName,
        params: { ...(d.params ?? {}) },
      };
      from = binding.label;
      to = d.targetLabel?.trim() || target.locator;
      subject = target.title.trim() || p.title.trim();
      check(
        safeLine(subject) &&
          Buffer.byteLength(subject) <= 680 &&
          (p.target === to ||
            p.target === to + " · " + target.title + " · " + target.locator ||
            p.target === target.locator),
        "插件外发对象或摘要不明确"
      );
      check(
        !ownerProhibitsMail(auth.selection.rules, to, subject, p.body),
        "与本人设置的禁止外发规则冲突。草稿已保留，请核对正文、接收对象和规则。"
      );
      action = hash("plugin-dispatch", binding.source, d.pluginId, d.actionName, d.params ?? {}, p.request);
      output = hash("plugin-dispatch-preview", action, p.body);
    } else if (binding.category === "mail" && !target.mail?.direct) {
      check(!target.mail?.sentBySelf, "不能对本人发出的邮件生成独立回信");
      const recipient = target.actor.trim().toLowerCase();
      check(
        mailbox(binding.account) && mailbox(recipient) && recipient !== binding.account.toLowerCase(),
        "无法确认独立发信的本人邮箱或唯一收件人"
      );
      const candidates = auth.bindings.filter(
        (b) =>
          b.category === "sent" &&
          b.account === binding.account &&
          b.fingerprint === binding.fingerprint &&
          b.domain === binding.domain
      );
      check(candidates.length === 1, "原邮箱的已发送范围没有独立确认");
      standaloneMail = { to: [recipient], sentSource: candidates[0].source };
      from = binding.account;
      to = recipient;
      subject = target.title.trim();
      check(
        safeLine(subject) &&
          Buffer.byteLength(subject) <= 680 &&
          (p.target === to + " · " + target.title + " · " + target.locator ||
            p.target === to + " · " + subject),
        "邮件对象或主题不明确"
      );
      check(
        !ownerProhibitsMail(auth.selection.rules, to, subject, p.body),
        "与本人设置的禁止外发规则冲突。草稿已保留，请核对正文、收件人和规则。"
      );
      action = hash("standalone-mail", from, to, subject, p.request);
      output = hash("mail-standalone", from, [to], [], subject, p.body);
    } else {
      mail = getMail(journal, target, binding);
      from = binding.account;
      to = target.actor;
      subject = /^re:/i.test(target.title) ? target.title : "Re: " + target.title;
      check(
        safeLine(subject) &&
          Buffer.byteLength(subject) <= 680 &&
          p.target === to + " · " + target.title + " · " + target.locator,
        "邮件对象或主题不明确"
      );
      check(
        !ownerProhibitsMail(auth.selection.rules, to, subject, p.body),
        "与本人设置的禁止外发规则冲突。草稿已保留，请核对正文、收件人和规则。"
      );
      action = hash("reply", from, to, mail.message, p.request);
      output = mailOutput(from, to, subject, mail.message, p.body);
    }
  } else {
    check(
      target.category === "workspace" &&
        target.object === target.locator &&
        target.object === p.target &&
        safeLine(p.target) &&
        !isAbsolute(p.target) &&
        !p.target.split(/[\\/]/).some((s) => !s || s.startsWith(".")) &&
        /\.(?:md|mdx|txt|rst|csv|tsv|json)$/i.test(p.target),
      "只能修改原工作区内可核实的纯文本文件"
    );
    const targetStem = target.title.replace(/\.[a-z0-9]+$/i, "");
    const citedEvidence = unique(p.refs).map((id) =>
      requireItem(
        doc.evidence.find((e) => e.id === id),
        "依据缺失"
      )
    );
    const authorizedContentPatch =
      Boolean(targetStem) &&
      citedEvidence.some(
        (e) =>
          e.type === "request" &&
          e.quote.includes(targetStem) &&
          !isFormatPatchRequest(e.quote) &&
          isContentPatchRequest(e.quote)
      );
    patch = fileTarget(p.body, authorizedContentPatch);
    if (authorizedContentPatch) {
      const extractTokens = (s: string) =>
        s
          .normalize("NFKC")
          .replace(/(\d),(?=\d{3})/g, "$1")
          .match(/\d{4}-\d{2}-\d{2}|(?:\d{4}年)?\d{1,2}月\d{1,2}[日号]|\d+(?:\.\d+)?/g) ?? [];
      const allowedTokens = new Set(
        [
          patch.before,
          doc.topic,
          doc.period,
          ...citedEvidence.flatMap((e) => [e.quote, e.value]),
          ...(doc.decisions ?? []),
        ].flatMap(extractTokens)
      );
      for (const tok of extractTokens(patch.after)) {
        check(allowedTokens.has(tok), "文件修改包含未在所引依据中核实的数值或日期 " + tok);
      }
    }
    check(!p.edited, "文件对比已变化，请重新生成");
    from = binding.label;
    to = target.locator;
    subject = target.title;
    action = hash("patch", binding.source, to, target.version);
    output = hash("file-result", applyPatch(target.text, patch));
  }
  const needed = new Set([...refs.values()].map((o) => o.source));
  if (mail) needed.add(mail.sentSource);
  if (standaloneMail) needed.add(standaloneMail.sentSource);
  checkDeliveryAccess(auth, [...needed]);
  if (mail) {
    const read = covered(find(mail.sentSource));
    check(
      date(target.when) >= read.from && date(target.when) <= read.until,
      "已发送邮件的核验时窗未覆盖原来信"
    );
  } else if (standaloneMail) {
    const read = covered(find(standaloneMail.sentSource));
    check(
      date(target.when) >= read.from && date(target.when) <= read.until,
      "已发送邮件的核验时窗未覆盖原依据"
    );
  }
  const values = [target, ...[...refs.values()].filter((o) => o !== target)];
  const risk = unique(
    [p.risk || doc.risk || "", disclosure(p.body, auth.selection.rules, p.kind !== "patch")]
      .map((s) => s.trim().replace(/。+$/, ""))
      .filter(Boolean)
  ).join("。");
  check([p.title, from, to, subject].every(safeLine) && !hidden.test(risk), "签发信息含有无法安全显示的字符");
  const pendingSubject = pendingSubmission(doc, p, target, values);
  const fields = {
    ...(pendingSubject ? { pendingSubject } : {}),
    ...(standaloneMail ? { standaloneMail } : {}),
    ...(pluginDispatch ? { pluginDispatch } : {}),
    item,
    kind: p.kind,
    title: p.title,
    target: to,
    from,
    subject,
    body: p.body,
    risk,
    source: binding.source,
    origin: target.id,
    grant: auth.revision,
    action,
    output,
    mail,
    patch,
    thread: mail?.message,
    destination: hash(binding.source, target.object),
    refs: values.map(({ source, object, version, locator, stamp, when }) => ({
      source,
      object,
      version,
      locator,
      stamp,
      when,
    })),
  };
  const seal = hash(
    db.meta<string>("instance"),
    fields,
    p.request,
    p.refs,
    version.authorities,
    approved,
    signedOutput
  );
  check(signedSeal === undefined || signedSeal === seal, "签发内容或依据已变化");
  return { ...fields, seal };
}
