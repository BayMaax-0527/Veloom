import { date, hash, key, type StoredRevision } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import { compareLatest, day, headFor, normalize, sameScope, type Entry, type Scene } from "./MemoryStore.js";
import { readableRevision } from "./RevisionAccess.js";

// Both direct instructions and repeated edits project to the same finite
// vocabulary. No names, figures, heading contents or custom titles reach S4.
const headings = [
  "结论",
  "异常指标",
  "异常",
  "原因",
  "风险",
  "需拍板的事项",
  "需拍板事项",
  "需决策事项",
  "口径",
  "明细",
  "行动",
  "建议",
] as const;
const section = headings.join("|");
const item = "(?:列出|列|给|写|说|说明)?(" + section + ")";
const ordered = new RegExp("(?:首先|先)" + item + "(?:,?(?:然后|最后|再)" + item + "){1,3}(?=[。;,!]|$)");
const heading = new RegExp(item, "g");

function orderOf(names: string[]) {
  return names.length >= 2 && names.length <= 4 && names.length === new Set(names).size
    ? names.map((name, i) => (i ? "再列" : "先列") + name).join("，")
    : "";
}

export function structuralStyle(text: string) {
  for (const sentence of normalize(text).split(/[。;!]/)) {
    if (
      /不|别|避免|禁止|拒绝|无需|取消|停用|临时|仅限|假设|如果|是否|转述|引用|示例|例如|[?“”「」"]/.test(
        sentence
      )
    )
      continue;
    const order = ordered.exec(sentence)?.[0];
    if (order) return orderOf([...order.matchAll(heading)].map((hit) => hit[1]));
  }
  return "";
}

const lineTitle = new RegExp(
  "^(?:#{1,4}\\s*|[一二三四1-4][、.]\\s*)?(?:\\*\\*)?(" + section + ")(?:\\*\\*)?\\s*(?:[:：]|$)"
);
const orderedHeadings = (text: string) =>
  orderOf(text.split(/\r?\n/).flatMap((line) => line.trim().match(lineTitle)?.[1] ?? []));
const temporary =
  /模板|格式要求|临时|赶时间|仅本次|只此一次|这次例外|按要求|照抄|代写|转发|引用|示例|未采用|未采纳|不采纳|不采用|[?？]/;
const adoptedEdit =
  /^(?:我|本人)?(?:已|已经)?(?:采用|采纳)(?:了)?(?:这份|此|当前|本次|我|本人|自己)*(?:手改|修改|调整|修订|改)(?:后|过|好)?的?(?:稿件|稿|版本|文稿|终稿|草稿|周报|月报|报告)[。!！]?$/;

// An adopted suggestion normally expires in 60 days. Allow a rolling quarter
// of distinct edited reports to be considered without copying draft contents.
export const editReceipt = (p: Entry) => p.kind === "adopted" && adoptedEdit.test(normalize(p.text));

function audience(scene: Scene) {
  const asks = scene.facts.filter((e) => e.type === "request");
  if (
    asks.length !== 1 ||
    scene.facts.some((e) => temporary.test(e.quote) || /任命|改由|离任|换岗|离职|不再负责/.test(e.quote))
  )
    return;
  const ask = asks[0];
  const recipient = /(?:给|供|呈交|报送)([\p{L}]{2,18})(?=[，,。；;]|$)/u.exec(ask.quote)?.[1];
  const actor = !/^(workspace|capture|sent|chat):/.test(ask.source) && ask.actor.trim();
  if (!recipient && !actor) return;
  const form = ask.quote.match(/月报|周报|季报|年报|汇报|报告|通知/)?.[0];
  if (!form) return;
  return key(actor, recipient, form);
}

function choice(db: CoreDatabase, item: Entry, target: string) {
  const previous = headFor(db, item.matter);
  if (
    !previous ||
    !sameScope(item, previous.scene) ||
    item.authorities.length !== previous.scene.authorities.length ||
    audience(previous.scene) !== target
  )
    return;
  const row = db.sql
    .prepare("SELECT id,hash,revision FROM requests WHERE matter=? AND rowid=?")
    .get(item.matter, item.sequence);
  if (
    !row ||
    key("memory", item.matter, row.id) !== item.id ||
    row.hash !==
      hash("memory", item.owner, {
        id: item.matter,
        revision: row.revision,
        requestId: row.id,
        kind: item.kind,
        text: item.text,
      })
  )
    return;
  const revision = Number(row.revision);
  const get = (n: number) =>
    db.get<StoredRevision>("SELECT data FROM revisions WHERE matter=? AND revision=?", item.matter, n);
  const adopted = get(revision);
  const original = get(revision - 1);
  const edit = adopted?.editedPreview;
  const allowed = readableRevision(db);
  if (
    !adopted ||
    !original ||
    adopted.author !== "human" ||
    original.author !== "model" ||
    !allowed(adopted) ||
    !allowed(original) ||
    date(adopted.createdAt) > date(item.supportedAt) ||
    !edit?.before ||
    !edit.body ||
    temporary.test(edit.body) ||
    temporary.test(edit.before)
  )
    return;
  const order = orderedHeadings(edit.body);
  if (!order || order === orderedHeadings(edit.before)) return;
  return { order, choice: key(normalize(edit.body)), period: normalize(item.period) };
}

// Derived at read time from scoped, undoable receipts. This neither generates
// an additional note nor gives an AI-generated preview independent weight.
export function inferredOrder(
  db: CoreDatabase,
  scene: Scene,
  peers: Entry[],
  now: number
): Entry | undefined {
  if (
    !scene.shared ||
    peers.some(
      (p) => p.kind === "preference" || (p.kind === "failure" && /格式|写法|结构|先列|顺序|排版/.test(p.text))
    )
  )
    return;
  const edits = peers.filter(
    (p) =>
      editReceipt(p) &&
      p.matter !== scene.matter &&
      p.activity === scene.activity &&
      date(p.supportedAt) + 180 * day > now
  );
  if (edits.length < 3) return;
  const target = audience(scene);
  if (!target) return;
  const choices = new Set<string>();
  const periods = new Set<string>();
  let latest: Entry | undefined;
  let order = "";
  for (const entry of edits.sort(compareLatest)) {
    const hit = choice(db, entry, target);
    if (!hit) continue;
    if (order && hit.order !== order) return;
    if (choices.has(hit.choice) || periods.has(hit.period)) continue;
    latest ??= entry;
    order = hit.order;
    choices.add(hit.choice);
    periods.add(hit.period);
    if (choices.size === 3)
      return {
        ...latest,
        id: key("adopted-order", scene.scene, [...choices]),
        kind: "preference",
        text: "从本人多期采纳的改稿推断，" + order + "。",
        sensitive: false,
      };
  }
}
