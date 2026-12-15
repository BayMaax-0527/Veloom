import assert from "node:assert/strict";
import test from "node:test";
import type { LibraryDocument } from "../packages/shared/src/LoomCoreTypes.js";
import { replayLibraryMonths } from "./fixtures/LibraryMonths.js";

type Session = Awaited<ReturnType<typeof replayLibraryMonths>>;
type Paragraph = LibraryDocument["paragraphs"][number];

// All product assertions use the document a person can open and the citations attached
// to its actual text. No precomputed pattern, intermediate proposal or direct fact query.
function review(h: Session, gap = false) {
  const partial = h.runs.filter((run) => run.status !== "completed");
  assert.equal(partial.length, gap ? 1 : 0, JSON.stringify(partial.map((run) => run.issues)));
  if (gap) {
    assert.equal(partial[0].status, "partial");
    assert.match(partial[0].issues.join(), /缺页/);
  }
  const docs = h.docs.library();
  const matches = docs.flatMap((doc) =>
    doc.paragraphs
      .filter((p) => p.pattern && p.text.includes("处理进度") && /口径\s*V2/.test(p.text))
      .map((part) => ({ doc, part }))
  );
  assert.equal(matches.length, 1, "同一口径的半年汇总应只有一个当前段落");
  const { doc, part } = matches[0];
  assert.equal(doc.domain, "work");
  assert.equal(doc.status, "current");
  assert.equal(doc.body, doc.paragraphs.map((p) => p.text).join("\n\n"));
  assert.equal(doc.body.split(part.text).length, 2, "汇总正文只能出现一次");
  assert.match(part.text, /财务复核/);
  assert.match(part.text, /近半年/);
  assert.match(part.text, /2026-07-01.*2026-12-31/);
  assert.match(part.text, /\b80\s*个不同编号/);
  assert.match(part.text, /延期\s*32\s*笔/);
  assert.match(part.text, /正常\s*48\s*笔/);
  assert.ok((doc.body.match(/AP-\d{4}/g) ?? []).length < 80, "汇总后不应再逐笔复制整份流水");
  assert.deepEqual(doc.proposals, []);
  assert.equal(part.human, false);
  return { doc, part, docs };
}

function checkCitations(h: Session, doc: LibraryDocument, part: Paragraph) {
  const evidence = new Map(doc.evidence.map((e) => [e.id, e]));
  const files = new Map(h.files.map((f) => [f.locator, f]));
  const outcomes = new Map<string, string>();
  assert.equal(new Set(part.refs).size, part.refs.length, "同一引用不应重复");
  for (const ref of part.refs) {
    const e = evidence.get(ref);
    assert.ok(e, "段落应指向可查的原件证据");
    const original = files.get(e.locator);
    assert.ok(original);
    assert.equal(e.version, original.version);
    assert.equal(e.when, original.when);
    assert.equal(e.quote, original.text.slice(e.start, e.end));
    assert.match(e.quote, /口径：V2，/, "不同口径不得混进分母");
    const match = /审批单号 (AP-\d{4})，.*处理进度：(延期|正常)。/.exec(e.quote);
    assert.ok(match);
    const [, id, outcome] = match;
    assert.equal(e.subject, id);
    assert.equal(e.value, outcome);
    if (outcomes.has(id)) assert.equal(outcomes.get(id), outcome);
    outcomes.set(id, outcome);
  }
  assert.deepEqual(
    [...outcomes.keys()].sort(),
    Array.from({ length: 80 }, (_, i) => "AP-" + String(i + 1).padStart(4, "0"))
  );
  assert.equal([...outcomes.values()].filter((s) => s === "延期").length, 32);
  assert.equal([...outcomes.values()].filter((s) => s === "正常").length, 48);
}

function checkComplete(h: Session) {
  const { doc, part, docs } = review(h);
  checkCitations(h, doc, part);
  assert.match(part.text, /延期\s*32\s*笔\s*[（(]40(?:\.0+)?%[）)]/);
  assert.match(part.text, /正常\s*48\s*笔\s*[（(]60(?:\.0+)?%[）)]/);
  assert.doesNotMatch(part.text, /仅列已读样本|未覆盖/);
  return { doc, part, docs };
}

// Query storage only to verify how a document's history is retained. Version rows
// must be manifests of paragraph pointers, never another copy of the document.
function checkVersions(h: Session, doc: LibraryDocument) {
  const history = h.docs.history(doc.id);
  assert.ok(history.length > 1);
  assert.equal(history.at(-1)?.body, doc.body);
  for (const version of history) {
    const paragraphs = version.body.split("\n\n");
    assert.equal(new Set(paragraphs).size, paragraphs.length, "历史版本中同一段正文不应出现两次");
  }
  const rows = h.db.sql
    .prepare("SELECT revision,data FROM library_versions WHERE document=? ORDER BY revision")
    .all(doc.id);
  assert.deepEqual(
    rows.map((r) => r.revision),
    history.map((v) => v.revision)
  );
  for (const row of rows) {
    const manifest = JSON.parse(String(row.data));
    assert.ok(!("body" in manifest));
    assert.ok(manifest.parts.length);
    for (const point of manifest.parts)
      assert.deepEqual(Object.keys(point).sort(), ["digest", "id", "revision"]);
  }
  const copies = h.db.sql
    .prepare(
      "SELECT anchor,digest FROM library_nodes WHERE document=? " + "GROUP BY anchor,digest HAVING count(*)>1"
    )
    .all(doc.id);
  assert.deepEqual(copies, []);
  return history;
}

test("six months of approvals yield one traceable 32/80 distribution and stable versions on replay", async (t) => {
  const h = await replayLibraryMonths(t);
  assert.equal(h.files.length, 80);
  const { doc } = checkComplete(h);
  const history = checkVersions(h, doc);
  const repeat = await h.repeat();
  assert.equal(repeat.status, "completed", repeat.issues.join());
  const again = checkComplete(h).doc;
  assert.equal(again.id, doc.id);
  assert.equal(again.revision, doc.revision);
  assert.deepEqual(checkVersions(h, again), history);
});

test("a late duplicate and a different rule stay out of the denominator across overlapping reads in reverse order", async (t) => {
  const h = await replayLibraryMonths(t, { stepDays: 26, reverse: true, duplicate: true, otherRule: true });
  assert.equal(h.files.length, 83);
  const { doc, docs } = checkComplete(h);
  const other = docs.flatMap((item) => item.paragraphs).filter((p) => p.pattern && /口径\s*V1/.test(p.text));
  assert.equal(other.length, 1, "对照口径应分开归纳，不能靠丢弃材料通过");
  assert.match(other[0].text, /\b2\s*个不同编号/);
  checkVersions(h, doc);
});

test("a missing archive page prevents an overall percentage even with the same 80 observed approvals", async (t) => {
  const h = await replayLibraryMonths(t, { gap: true });
  const { doc, part, docs } = review(h, true);
  checkCitations(h, doc, part);
  assert.match(part.text, /未覆盖|缺页|不完整/);
  assert.match(part.text, /样本/);
  for (const item of docs) assert.doesNotMatch(item.body, /[％%]|百分之/);
  checkVersions(h, doc);
});
