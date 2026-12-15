import { isSelfCommitment, inactiveSelfCommitment } from "./SelfCommitments.js";
import type { CoreDocument, CoreProposal } from "../../../shared/src/LoomCoreTypes.js";
import { key, unique } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import { responsible, type Observation } from "./Evidence.js";
import { obligation, replyRequest, requested } from "./Obligations.js";
import type { Context } from "./Reasoning.js";

const normalize = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/[。.!]+$/, "");
function assignment(text: string, owner: string) {
  let value = normalize(text);
  const name = normalize(owner);
  if (name && value.startsWith(name)) value = value.slice(name.length).replace(/^[,:]+/, "");
  return value.replace(/^(?:另|另外|还|也|再|并|同时)?请(?:你|您)?/, "");
}

// A number in the title, a count, or a person named in the same thread is
// insufficient. Only an explicit, unambiguous business key can bridge updates.
function ticket(text: string) {
  const ids = unique(
    Array.from(
      normalize(text).matchAll(
        /(工单|任务|待办|申请单|订单)(?:编号|号|id|#)[:#]?([a-z0-9][a-z0-9_-]{3,39})(?![a-z0-9_-])/g
      ),
      (m) => m[1] + ":" + m[2]
    )
  );
  return ids.length === 1 ? ids[0] : undefined;
}

export function allowedCommitmentResult(ask: Observation, kind: string, target: unknown, artifact: unknown) {
  return !isSelfCommitment(ask) || (!target && !artifact && ["todo", "plan", "document"].includes(kind));
}

export function inactiveAssignment(ctx: Context, ask: Observation) {
  if (isSelfCommitment(ask)) return inactiveSelfCommitment(ctx.matter, ask);
  const text = requested(ask);
  if (
    /仅供(?:参阅|知悉|参考|知情|了解)|只需知悉|无需(?:你|您|本人)?(?:处理|跟进|回复|办理|操作)|已(?:撤销|撤回|作废|办结)|不再(?:需要|要求|办理)|请勿(?:办理|处理|回复)/.test(
      text
    )
  )
    return true;
  const id = ticket(text);
  if (!id || replyRequest(ask)) return false;
  const later = ctx.matter.facts.filter((f) => {
    if (
      f.original.domain !== ask.original.domain ||
      f.original.category === "sent" ||
      !["change", "result", "correction"].includes(f.claim.kind) ||
      f.original.when < ask.original.when
    )
      return false;
    const body = normalize(requested(f));
    return ticket(body) === id && !/如果|是否|建议|可能|似乎|[?？]/.test(body);
  });
  const latest = later
    .map((f) => f.original.when)
    .sort()
    .at(-1);
  return (
    !!latest &&
    later
      .filter((f) => f.original.when === latest)
      .every((f) => {
        const body = normalize(requested(f));
        // Completing a step, a draft or a review is not closing the whole ticket.
        return /^(?:工单|任务|待办|申请单|订单)(?:编号|号|id|#)[:#]?[a-z0-9_-]{4,40}[,:]?(?:已(?:经)?(?:办结|关闭|撤销|取消|作废|完成)|办理完毕)$/.test(
          body
        );
      })
  );
}

export function reviewOnly(title: string) {
  const text = normalize(title);
  return (
    /(?:审阅|审核|查看|核对|检查|看一下)(?:一下)?(?:ai|脉络|自动)(?:准备|生成|写|拟)(?:好|成)?的(?:草稿|文稿|预览|内容|方案)/.test(
      text
    ) ||
    /^(?:请)?(?:本人)?(?:审阅|查看|检查)(?:一下)?(?:本次|此份|该份)?(?:待审)?(?:草稿|文稿|预览|预览稿)$/.test(
      text
    )
  );
}

/** Only attention is shared. The stricter per-request id remains bound to every
 * decision, preview, delivery target, approval and completion receipt. */
export function taskIdentity(ctx: Context, ask: Observation) {
  const m = ctx.matter,
    owner = ctx.me.name;
  if (
    ask.original.taskState &&
    ask.original.taskState.assignee === owner &&
    m.facts.filter((f) => f.original.id === ask.original.id && responsible(f, ctx.me)).length === 1
  )
    return key("external-duty", m.id, ask.original.source, ask.original.object, owner);
  const fallback = key("duty", m.id, obligation(ask));
  const text = requested(ask);
  if (!owner || replyRequest(ask) || /回复|回邮|答复|回信|格式|排版|标题|签发/.test(text)) return fallback;
  const literal = assignment(text, owner);
  const id = ticket(text);
  if (!id && (literal.length < 6 || !m.group || !m.period)) return fallback;
  const copies = m.facts.filter(
    (f) =>
      responsible(f, ctx.me) &&
      f.original.domain === ask.original.domain &&
      !replyRequest(f) &&
      assignment(requested(f), owner) === literal
  );
  const channels = new Map<string, string>();
  for (const copy of copies) {
    const channel = copy.original.category;
    const prior = channels.get(channel);
    if (prior && prior !== obligation(copy)) return fallback;
    channels.set(channel, obligation(copy));
  }
  // Once a distinct, dated assignment is known, adding its first mirrored
  // source must not reset the duty, edits or output versions.
  return key("shared-duty", m.id, ask.original.domain, owner, id, literal);
}

const rank = { critical: 0, high: 1, normal: 2 };
const order = { decision: 0, plan: 1, draft: 2, patch: 2, document: 3, todo: 4 };
export function proposalOrder(a: CoreProposal, b: CoreProposal) {
  return (
    rank[a.priority] - rank[b.priority] ||
    order[a.kind] - order[b.kind] ||
    Number(!!b.due) - Number(!!a.due) ||
    a.id.localeCompare(b.id)
  );
}

export function dutyGroups(proposals: readonly CoreProposal[]) {
  const groups = new Map<string, CoreProposal[]>();
  for (const p of proposals) {
    const id = p.taskId || p.request || p.id;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(p);
  }
  return Array.from(groups.values(), (items) => items.sort(proposalOrder));
}

export function dutyTitle(doc: Pick<CoreDocument, "evidence">, group: readonly CoreProposal[]) {
  const [lead] = group;
  if (!lead.artifact && group.length === 1) return lead.title;
  // The user owes the assignment, not an instruction to review one particular
  // AI manuscript. Only use an unambiguous verbatim assignment as its name.
  const ids = new Set(group.flatMap((p) => p.refs));
  if (
    !lead.artifact &&
    lead.due &&
    doc.evidence.some(
      (e) => ids.has(e.id) && (e.type === "change" || e.type === "decision") && e.quote.includes(lead.due)
    )
  )
    return lead.title;
  const assignments = unique(
    doc.evidence
      .filter((e) => e.type === "request" && ids.has(e.id) && e.quote.includes(e.value))
      .map((e) => e.value.trim())
  );
  const [goal] = assignments;
  return assignments.length === 1 &&
    goal.length <= 100 &&
    /汇总|协调|统筹|跟进|收集|整理|撰写|编制|编写|制作|准备|起草|拟定/.test(goal)
    ? goal
    : lead.title;
}

// A matching personal entry suppresses duplicate attention, never the underlying
// proof or the owner's own record. Do not send manual titles, notes or IDs to S3.
export function manualMatches(db: CoreDatabase, docs: readonly CoreDocument[]) {
  const hidden = new Set<string>();
  const rows = db.sql
    .prepare(
      "SELECT json_extract(data,'$.title') title,json_extract(data,'$.domain') domain," +
        "json_extract(data,'$.dueAt') due FROM personal WHERE json_extract(data,'$.status')='pending'"
    )
    .all();
  if (!rows.length) return hidden;
  const indexed = new Map<string, CoreProposal[][]>();
  for (const doc of docs) {
    if (doc.status !== "current") continue;
    for (const group of dutyGroups(doc.proposals.filter((p) => p.state !== "changed"))) {
      const ids = new Set(group.flatMap((p) => p.refs));
      const asks = doc.evidence.filter((e) => ids.has(e.id) && e.type === "request");
      const labels = group.map((p) => p.title);
      if (asks.length === 1 && asks[0].quote.includes(asks[0].value)) labels.push(asks[0].value);
      for (const title of unique(labels.map(normalize))) {
        if (title.length < 6 || !asks.some((e) => normalize(e.quote).includes(title))) continue;
        const identity = key(doc.domain, title);
        if (!indexed.has(identity)) indexed.set(identity, []);
        indexed.get(identity)!.push(group);
      }
    }
  }
  for (const row of rows) {
    const groups = indexed.get(key(row.domain, normalize(String(row.title))));
    if (
      groups?.length !== 1 ||
      groups[0].some((p) => p.due && row.due && Date.parse(p.due) !== Date.parse(String(row.due)))
    )
      continue;
    for (const p of groups[0]) hidden.add(p.id);
  }
  return hidden;
}
