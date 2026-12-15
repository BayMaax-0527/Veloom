import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readProject } from "../apps/desktop/src/CoreSources.js";
import {
  hash,
  iso,
  key,
  type Original,
  type StoredRevision,
} from "../packages/context-loom/src/core/Contracts.js";
import { followupReceipt } from "../packages/context-loom/src/core/DeliveryAmendment.js";
import { currentImpacts } from "../packages/ui/src/components/CoreDeliveryImpact.js";
import { DeliveryJournal } from "../packages/context-loom/src/core/Delivery.js";
import { makeSnapshot } from "../packages/context-loom/src/core/Snapshot.js";
import type { CoreDocument } from "../packages/shared/src/LoomCoreTypes.js";
import type { DeliveryReceipt } from "../packages/shared/src/LoomDelivery.js";
import { ReceiptLine } from "../packages/ui/src/components/CoreDeliveryReviewParts.js";
import { deliverySample } from "./fixtures/DeliveryServices.js";
import { samples } from "./fixtures/CoreSamples.js";
import { task } from "./fixtures/CoreHarness.js";

const metric = (s: string) => s.replace("渠道组", "运营组").replace("营收复核", "人才盘点");
const render = (doc: CoreDocument, receipt: DeliveryReceipt) =>
  renderToStaticMarkup(
    createElement(ReceiptLine, {
      doc,
      receipt,
      waiting: false,
      disabled: false,
      act() {
        assert.fail("passive receipt");
      },
    })
  );

async function submit(t: TestContext, text: string, response?: string, known = false) {
  const sample = await deliverySample(t);
  const { h, workspace, project, issue, edit, events } = sample;
  async function read(name: string, body: string) {
    h.advance(10000);
    const now = h.journal.now();
    const file = join(project.path, name);
    writeFileSync(file, body);
    utimesSync(file, new Date(now - 1000), new Date(now - 1000));
    const rows: Original[] = [];
    for await (const page of readProject(workspace, project, iso(now), new AbortController().signal)) {
      assert.deepEqual(page.gaps, []);
      rows.push(...page.items);
    }
    h.set(workspace, ...rows);
    const run = await h.run();
    assert.equal(run.status, "completed", JSON.stringify(run.issues));
  }
  await read("结算.md", metric(samples.sales));
  if (known) await read("复核.md", metric(samples.correction));
  edit(text);
  if (response !== undefined) events.response = response;
  const receipt = await issue();
  const head = () => h.docs.list().find((d) => d.id === receipt.item.id)!;
  const old = head().evidence.find((f) => f.value === "1200万元")!;
  assert.ok(
    head()
      .proposals.find((p) => p.id === receipt.item.proposal)!
      .refs.includes(old.id)
  );
  assert.equal(events.payloads.length, 1);
  assert.deepEqual(await sample.desktop.deliveryList(), [receipt]);
  return { ...sample, read, receipt, head, old };
}

test("receipt impact: a later correction applies to the actual signed copy, not to the proposal or a later edit", async (t) => {
  for (const [text, adopted] of [
    ["本次营业额为1,200万元。", true],
    ["本次营业额为980万元。", false],
  ] as const)
    await t.test(text, async (t) => {
      const { receipt, desktop, read, head, old, edit, events } = await submit(t, text);
      assert.equal(receipt.status, "accepted");
      edit(adopted ? "营业额980万元。" : "营业额1200万元。");
      await read("复核.md", metric(samples.correction));
      const doc = head(),
        after = doc.evidence.find((f) => f.value === "980万元")!.id;
      assert.ok(doc.links.some((l) => l.relation === "correction" && l.left === old.id && l.right === after));
      const expected = adopted
        ? {
            ...receipt,
            impact: { revision: doc.revision, items: [{ before: old.id, after, relation: "correction" }] },
          }
        : receipt;
      assert.deepEqual(await desktop.deliveryList(), [expected]);
      assert.equal(events.payloads.length, 1);
    });
});

test("receipt impact: unknown only offers verification; later change preserves the earlier state and proof", async (t) => {
  const { receipt, desktop, read, head, old, events, h, writer } = await submit(t, "营业额为1200万元。", "");
  assert.equal(receipt.status, "unknown");
  await read("退单.md", metric(samples.refund));
  const doc = head();
  const after = doc.evidence.find((f) => f.value === "980万元")!.id;
  assert.deepEqual(await desktop.deliveryList(), [receipt]);
  assert.match(render(doc, receipt), /核对已发送/);
  const verified = await desktop.deliveryVerify(receipt.ticket);
  assert.equal(verified.status, "verified");
  assert.ok(verified.proof);
  writer.current = new DeliveryJournal(h.journal);
  const [row] = await desktop.deliveryList();
  assert.deepEqual(row, {
    ...verified,
    impact: { revision: doc.revision, items: [{ before: old.id, after, relation: "revision" }] },
  });
  const markup = render(doc, row);
  assert.match(markup, /后续变化/);
  assert.match(markup, /不能说明当时有误/);
  assert.doesNotMatch(markup, /所用原值已更正|核对已发送|重发|撤回|确认发送/);
  assert.deepEqual(await desktop.deliveryRevoke(receipt.ticket), verified);
  assert.equal(events.payloads.length, 1);
});

test("receipt impact: only an actual adoption on the same metric can explain the result", async (t) => {
  for (const [text, expected] of [
    ["成本1200万元。", undefined],
    ["营业额11200万元。", undefined],
    ["营业额不是1200万元。", undefined],
    ["营业额为1200万元？", "uncertain"],
    ["去年营业额1200万元。", "uncertain"],
    ["按1200万元上报。", "uncertain"],
  ] as const)
    await t.test(text, async (t) => {
      const { desktop, read, head, events } = await submit(t, text);
      await read("复核.md", metric(samples.correction));
      const [row] = await desktop.deliveryList();
      assert.equal(row.impact?.items[0]?.relation, expected);
      assert.doesNotMatch(render(head(), row), /所用原值已更正|重发|撤回/);
      assert.equal(events.payloads.length, 1);
    });
});

test("receipt impact: do not turn a different quarter, an adjacent document or an SMTP rejection into a correction", async (t) => {
  for (const rejected of [true, false])
    await t.test(rejected ? "rejected" : "wrong quarter", async (t) => {
      const { desktop, read, receipt } = await submit(
        t,
        "营业额1200万元。",
        rejected ? "550 refused\r\n" : undefined
      );
      assert.equal(receipt.status, rejected ? "rejected" : "accepted");
      const body = metric(samples.correction);
      await read("复核.md", rejected ? body : body.replace("四季度", "三季度"));
      assert.deepEqual(await desktop.deliveryList(), [receipt]);
      await read("会议.md", samples.other);
      assert.deepEqual(await desktop.deliveryList(), [receipt]);
    });
});

test("receipt impact: a retired original and replacement are a comparison gap, never proof of incorrect delivery", async (t) => {
  const { desktop, read, head, old, h, events } = await submit(t, "营业额1200万元。");
  await read("结算.md", metric(samples.correction));
  assert.equal(h.db.sql.prepare("SELECT id FROM originals WHERE id=?").get(old.origin), undefined);
  const [row] = await desktop.deliveryList();
  const doc = head();
  const after = doc.evidence.find((f) => f.value === "980万元")!.id;
  assert.deepEqual(row.impact, { revision: doc.revision, items: [{ after, relation: "uncertain" }] });
  const markup = render(doc, row);
  assert.match(markup, /影响尚未核实/);
  assert.match(markup, /查看新依据/);
  assert.doesNotMatch(markup, /签发时的依据|终稿所用原值已更正|重发/);
  assert.equal(events.payloads.length, 1);
});

test("receipt impact: a known correction cannot be reannounced by a later edit or unrelated material", async (t) => {
  const { read, head, desktop, receipt, edit } = await submit(t, "营业额1200万元。", undefined, true);
  assert.ok(head().links.some((l) => l.relation === "correction"));
  edit("营业额为980万元。");
  assert.deepEqual(await desktop.deliveryList(), [receipt]);
  await read("日程.md", samples.other);
  assert.deepEqual(await desktop.deliveryList(), [receipt]);
});

test("receipt impact: a verified formatting change replacing its own input is not an error or a retry", async (t) => {
  const { h, issue, desktop, workspace, project, path, hooks, events } = await deliverySample(t);
  let writes = 0;
  hooks.written = () => {
    writes++;
  };
  const receipt = await issue("patch");
  assert.equal(receipt.status, "verified");
  const old = h.docs.get(receipt.item.id)!.evidence.find((f) => f.locator === "说明书.md")!;
  h.advance(10000);
  const stamp = new Date(h.journal.now() - 1000);
  utimesSync(path, stamp, stamp);
  for await (const page of readProject(
    workspace,
    project,
    iso(h.journal.now()),
    new AbortController().signal
  )) {
    assert.deepEqual(page.gaps, []);
    h.set(workspace, ...page.items);
  }
  assert.equal((await h.run()).status, "completed");
  assert.equal(h.db.sql.prepare("SELECT id FROM originals WHERE id=?").get(old.origin), undefined);
  assert.deepEqual(await desktop.deliveryList(), [receipt]);
  assert.equal(writes, 1);
  assert.equal(events.smtpConnections, 0);
});

test("receipt impact: reads are scoped, inert, reversible and free of original text and locators", async (t) => {
  const { receipt, desktop, read, head, old, events, h, workspace, sent, inbox } = await submit(
    t,
    "本次营业额为1200万元。"
  );
  const verified = await desktop.deliveryVerify(receipt.ticket);
  await read("复核.md", metric(samples.correction));
  const doc = head(),
    { db } = h;
  const key = "delivery:" + receipt.ticket;
  const raw = db.meta<Record<string, unknown>>(key);
  const imap = events.imapConnections;
  const changes = () => db.sql.prepare("SELECT total_changes() AS n").get()!.n;
  const total = changes();
  const [shown] = await desktop.deliveryList();
  assert.equal(shown.impact!.items[0].relation, "correction");
  assert.equal(changes(), total);
  assert.deepEqual(db.meta(key), raw);
  const markup = render(doc, shown);
  assert.match(markup, /发出后依据更新/);
  assert.match(markup, /终稿所用原值已更正/);
  assert.match(markup, /签发时的依据/);
  assert.match(markup, /查看新依据/);
  assert.doesNotMatch(markup, /重发|撤回|核对已发送|确认发送|example\.test/);
  for (const view of [
    { ...doc, id: "another" },
    { ...doc, revision: doc.revision + 1 },
    { ...doc, links: [] },
    { ...doc, evidence: [] },
    { ...doc, status: "pending" as const },
    { ...doc, pendingStage: "S4" as const },
  ]) {
    assert.doesNotMatch(render(view, shown), /发出后依据更新|签发时的依据|查看新依据/);
  }
  assert.doesNotMatch(render(doc, { ...shown, status: "unknown" }), /发出后依据更新|签发时的依据|查看新依据/);
  assert.doesNotMatch(
    JSON.stringify([raw, shown]),
    /营业额|运营组|盘点|批次|1200万元|980万元|\.md|example\.test|@|loopback-secret/
  );
  assert.doesNotMatch(JSON.stringify(shown), /nonce|route|basis|output|action|origin|seal|destination/);
  assert.ok(!JSON.stringify(makeSnapshot(db)).includes(receipt.ticket));
  const none = async () => assert.equal((await desktop.deliveryList())[0].impact, undefined);
  for (const tamper of [
    { basis: undefined },
    { submitted: false },
    { proof: hash("other") },
    { output: hash("other") },
    { origin: old.origin },
    { route: hash("other") },
    { nonce: crypto.randomUUID() },
  ]) {
    db.set(key, { ...raw, ...tamper });
    await none();
  }
  db.set(key, raw);
  const docRow = db.sql.prepare("SELECT data FROM matters WHERE id=?").get(doc.id)!;
  const correction = doc.links.find((l) => l.relation === "correction")!;
  db.run(
    "UPDATE matters SET data=? WHERE id=?",
    JSON.stringify({ ...doc, links: [...doc.links, { ...correction, relation: "conflict" }] }),
    doc.id
  );
  assert.deepEqual((await desktop.deliveryList())[0].impact?.items, [
    { before: old.id, after: correction.right, relation: "uncertain" },
  ]);
  for (const tamper of [
    { pendingStage: "S4" },
    { id: "another" },
    { evidence: doc.evidence.map((f) => (f.id === old.id ? { ...f, quote: "tampered" } : f)) },
  ]) {
    db.run("UPDATE matters SET data=? WHERE id=?", JSON.stringify({ ...doc, ...tamper }), doc.id);
    await none();
  }
  db.run("UPDATE matters SET data=? WHERE id=?", docRow.data, doc.id);
  const coverage = db.sql.prepare("SELECT data FROM coverage WHERE id=?").get(workspace.source)!;
  db.run("UPDATE coverage SET data=json_set(data,'$.status','partial') WHERE id=?", workspace.source);
  await none();
  db.run("UPDATE coverage SET data=? WHERE id=?", coverage.data, workspace.source);
  const prior = db.sql.prepare("SELECT identity FROM originals WHERE id=?").get(old.origin)!;
  db.run("UPDATE originals SET identity='unknown' WHERE id=?", old.origin);
  await none();
  db.run("UPDATE originals SET identity=? WHERE id=?", prior.identity, old.origin);
  const auth = db.auth;
  for (const b of [inbox, sent, workspace]) {
    db.set("auth", { ...auth, selection: { ...auth.selection, paused: [b.source] } });
    await none();
    db.set("auth", {
      ...auth,
      bindings: auth.bindings.map((x) => (x.source === b.source ? { ...x, account: "another" } : x)),
    });
    await none();
  }
  db.set("auth", auth);
  assert.deepEqual(await desktop.deliveryList(), [shown]);
  const latest = h.docs.change("edit", { ...task(doc.id, doc.revision), title: "个人批注", body: doc.body });
  assert.deepEqual(await desktop.deliveryList(), [
    { ...verified, impact: { ...shown.impact, revision: latest.revision } },
  ]);
  assert.equal(events.imapConnections, imap);
  assert.equal(events.payloads.length, 1);
  h.configure([inbox, sent]);
  await none();
  h.configure([workspace, inbox, sent]);
  await none();
});

test("the signed result can keep the old rate calculation after a human fixed only the base", async (t) => {
  for (const [text, changed] of [
    ["营业额980万元，分成120万元。详见附件。", true],
    ["营业额980万元，分成98万元。", false],
    ["营业额980万元，差旅费120万元。", false],
    ["营业额980万元，分成不是120万元。", false],
  ] as const)
    await t.test(text, async (t) => {
      const { desktop, read, head, events, receipt } = await submit(t, text);
      await read("复核.md", metric(samples.correction));
      const [row] = await desktop.deliveryList();
      if (changed) {
        const doc = head();
        const item = row.impact?.items[0];
        assert.equal(item?.derivedOnly, true);
        assert.equal(item.rate, doc.evidence.find((f) => f.value === "10%")?.id);
        assert.equal(row.impact?.attachment, "unverified");
        const markup = render(doc, row);
        assert.match(markup, /终稿中的计算结果需更正/);
        assert.match(markup, /分成从 120万元 变为 98万元/);
        assert.match(markup, /缺少签发时的附件版本/);
        assert.doesNotMatch(markup, /终稿所用原值已更正/);
        assert.doesNotMatch(JSON.stringify(row), /万元|10%|附件|营业额|分成/);
      } else assert.deepEqual(row, receipt);
      assert.equal(events.payloads.length, 1);
    });
});

test("a second judgment must have the exact adopted evidence, period and current dependency", async (t) => {
  const { h, receipt, read, head, desktop, old, events } = await submit(t, "营业额1200万元。");
  await read("更正.md", metric(samples.correction));
  const d = head(),
    db = h.db;
  const v = db.get<StoredRevision>(
    "SELECT data FROM revisions WHERE matter=? AND revision=?",
    d.id,
    d.revision
  )!;
  // A new, separate reading of the same cited records contains the correction.
  // The original signed judgment itself has no correction edge.
  const other = { ...d, id: key("second target"), topic: "项目分成", revision: 1 };
  const after = other.evidence.find((f) => f.value === "980万元")!;
  db.tx(() => {
    db.run("UPDATE matters SET data=? WHERE id=?", JSON.stringify({ ...d, links: [] }), d.id);
    db.run("INSERT INTO matters VALUES(?,1,'current',?,?)", other.id, hash(other), JSON.stringify(other));
    db.run(
      "INSERT INTO revisions VALUES(?,1,?)",
      other.id,
      JSON.stringify({ ...v, id: other.id, revision: 1 })
    );
    db.run("INSERT INTO dependencies SELECT ?,origin FROM dependencies WHERE matter=?", other.id, d.id);
  });
  const [row] = await desktop.deliveryList();
  assert.deepEqual(row.impact?.items, [
    { before: old.id, after: after.id, relation: "correction", context: { id: other.id, revision: 1 } },
  ]);
  assert.match(render(head(), row), /关联判断有变化/);
  assert.doesNotMatch(JSON.stringify(row), /营业额|分成|万元/);
  for (const wrong of [
    { period: "2025年三季度" },
    { group: "另一组" },
    { domain: "personal" },
    { pendingStage: "S3" },
    { evidence: other.evidence.filter((f) => f.id !== old.id) },
  ]) {
    db.run("UPDATE matters SET data=? WHERE id=?", JSON.stringify({ ...other, ...wrong }), other.id);
    assert.deepEqual(await desktop.deliveryList(), [receipt]);
  }
  db.run("UPDATE matters SET data=? WHERE id=?", JSON.stringify(other), other.id);
  db.run("DELETE FROM dependencies WHERE matter=? AND origin=?", other.id, old.origin);
  assert.deepEqual(await desktop.deliveryList(), [receipt]);
  assert.equal(events.payloads.length, 1);
});

test("only a fresh signed correction of the actual target can settle a receipt, never a new edit or a retry", async (t) => {
  const { h, receipt, read, head, desktop, events } = await submit(t, "营业额1200万元。分成120万元。");
  await read("复核.md", metric(samples.correction));
  const [row] = await desktop.deliveryList();
  const change = row.impact!.items[0];
  assert.ok(change.rate && !change.derivedOnly);
  type Record = Parameters<typeof followupReceipt>[0];
  const first = h.db.meta<Record>("delivery:" + receipt.ticket);
  const amended = structuredClone(first);
  amended.ticket = crypto.randomUUID();
  amended.status = "verified";
  amended.action = hash("separately authorized request");
  amended.output = hash("new result");
  amended.basis!.index.at!++;
  const use = amended.basis!.index.uses.find((u) => u.ref === change.before)!;
  use.ref = change.after;
  use.value = key("980万元");
  const follow = (later: Record, proof = true) =>
    followupReceipt(first, [later, later], change.after, change.rate, true, () => proof);
  assert.equal(follow(amended, false), undefined);
  for (const bad of [
    { action: first.action },
    { destination: hash("other") },
    { origin: key("other") },
    { submitted: false },
    { output: first.output },
    { source: "foreign" },
    { ticket: first.ticket },
    { status: "rejected" as const },
  ]) {
    assert.equal(follow({ ...amended, ...bad }), undefined);
  }
  const partial = structuredClone(amended);
  delete partial.basis!.index.uses.find((u) => u.ref === change.after)!.rate;
  assert.equal(follow(partial), undefined);
  assert.equal(follow({ ...amended, status: "unknown" })?.status, "pending");
  const remedy = follow(amended)!;
  assert.deepEqual(remedy, { ticket: amended.ticket, status: "verified" });
  const settled = { ...row, impact: { revision: row.impact!.revision, items: [{ ...change, remedy }] } };
  assert.deepEqual(currentImpacts(head(), settled), []);
  assert.match(render(head(), settled), /更正结果已核验/);
  assert.doesNotMatch(render(head(), settled), /如需更正/);
  assert.equal(events.payloads.length, 1);
});
