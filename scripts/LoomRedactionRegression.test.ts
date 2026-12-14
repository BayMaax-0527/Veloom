import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { markDisclosures, ownerProhibitsMail } from "../packages/context-loom/src/core/Disclosure.js";
import { listTasks } from "../packages/context-loom/src/core/Tasks.js";
import { findRedactions, redactionPreview } from "../packages/shared/src/LoomRedaction.js";
import { CoreRedaction } from "../packages/ui/src/components/CoreRedaction.js";
import { previewUndo } from "../packages/ui/src/components/CoreReprepare.js";
import { setUp, task } from "./fixtures/CoreHarness.js";

const mailbox = "ops.review+v2@east.example.test";
const original =
  "📌 周报 · 2026/12/12\r\n联系 " +
  mailbox +
  "，手机：+86 138-0000-0000。" +
  "\r座机 010-12345678\n证件号码：11010519491231002x\r\n银行卡：4111 1111 1111 1111\n" +
  "审批金额 108,620.30 元。保留空格  \t\n";
const masked =
  "📌 周报 · 2026/12/12\r\n联系 〔邮箱遮盖〕，手机：〔手机号遮盖〕。" +
  "\r座机 〔座机遮盖〕\n证件号码：〔身份证遮盖〕\r\n银行卡：〔银行卡遮盖〕\n" +
  "审批金额 108,620.30 元。保留空格  \t\n";

test("D15 exact spans preserve markdown, amounts, line endings and the repeated occurrences of one contact", () => {
  const result = redactionPreview(original);
  assert.ok(result);
  assert.equal(result.masked, masked);
  assert.deepEqual(
    result.locations.map((h) => [h.kind, h.line, original.slice(h.start, h.end)]),
    [
      ["邮箱", 2, mailbox],
      ["手机号", 2, "+86 138-0000-0000"],
      ["座机", 3, "010-12345678"],
      ["身份证", 4, "11010519491231002x"],
      ["银行卡", 5, "4111 1111 1111 1111"],
    ]
  );
  assert.doesNotMatch(JSON.stringify(result.locations), /example|1949|4111|138-/);
  assert.equal(redactionPreview(masked), undefined);
  assert.equal(
    redactionPreview("**" + mailbox + "**，抄送 " + mailbox + ".")?.masked,
    "**〔邮箱遮盖〕**，抄送 〔邮箱遮盖〕."
  );
  const fullWidth = "① 采购（３件）　手机号：１３８００００００００。邮箱 a＠b．co。";
  assert.equal(
    redactionPreview(fullWidth)?.masked,
    "① 采购（３件）　手机号：〔手机号遮盖〕。邮箱 〔邮箱遮盖〕。"
  );
  assert.equal(redactionPreview("联系电话：13800000000@example.test")?.masked, "联系电话：〔邮箱遮盖〕");
  assert.equal(
    redactionPreview("手机号码是 13800000000，身份证号为 11010519491231002Ｘ，信用卡号为 4111111111111111。")
      ?.masked,
    "手机号码是 〔手机号遮盖〕，身份证号为 〔身份证遮盖〕，信用卡号为 〔银行卡遮盖〕。"
  );
});

test("D15 ambiguous, invalid or incomplete identifiers cannot become a suggested edit", () => {
  for (const value of [
    "",
    "评审会安排在 2026-12-12 20:30，预算 13800000000.00 元，另有 1,390,000 元。",
    "订单 13800000000，申请编号 11010519491231002X，采购单号 4111111111111111。",
    "项目批次 20261212183000；货号 2026-0001-1234；现金流 4111 1111 1111 1111 元。",
    "手机销量 13800000000 台；联系电话：13800000000.25 元。电话：13800000000万元。",
    "库存 138 0000 0000 件，证件编号 20261212。电话 13800000000-123。",
    "手机号 138000000000，联系电话 13800000000A，电话 1380000\n0000，手机 138****0000。",
    "信用卡号：4111111111111112，银行卡：4111-1111-1111-1111-5555，银行卡 611111。",
    "身份证号：110105194912310021，证件号 11010519490231002X，证件号 11010519491231002X1。",
    "v1.2.3, npm@1.2.3，a..b@test.example，a@server，a@-site.example，a@x.y。",
    "内部专用，合同涉及保密。请核对外发范围。",
    "a".repeat(29995) + "@t.co",
  ]) {
    assert.deepEqual(findRedactions(value), []);
    assert.equal(redactionPreview(value), undefined);
  }
  const many = "u@a.co ".repeat(4000);
  assert.equal(redactionPreview(many)?.masked, "〔邮箱遮盖〕 ".repeat(4000));
});

test("D15 the closed editor offers a local review without exposing body text or running any action", () => {
  const render = (body: string, disabled = false) =>
    renderToStaticMarkup(
      createElement(CoreRedaction, {
        body,
        disabled,
        onApply() {
          assert.fail("render cannot replace the input");
        },
      })
    );
  for (const disabled of [false, true]) {
    const view = render(original, disabled);
    assert.match(view, /第 2 行邮箱、 第 2 行手机号|第 2 行邮箱、第 2 行手机号/);
    assert.match(view, /预览遮盖建议/);
    assert.match(view, /aria-expanded="false"/);
    assert.equal(view.includes("disabled"), disabled);
    assert.doesNotMatch(view, /example|110105|4111|138-|采用遮盖建议|审批金额|发送|复制|已脱敏/);
  }
  assert.equal(render("12 月 12 日 18:00 完成，费用 230 元。"), "");
  assert.equal(render(masked), "");
});

test("D15 only body text adds contact warnings. Envelopes stay quiet and model and owner policies remain authoritative", async (t) => {
  const h = setUp(t);
  h.seed();
  await h.run();
  h.decision();
  await h.run();
  const clean = () => {
    const [doc] = h.docs.list();
    const p = doc.proposals[0];
    doc.risk = p.risk = "";
    p.target = "sender@example.test · 复盘 · <message@example.test>";
    for (const e of doc.evidence) {
      e.actor = "sender@example.test";
      e.locator = "<message@example.test>";
      e.positions = ["archive@example.test"];
    }
    return { doc, p };
  };
  const row = clean();
  markDisclosures(row.doc, "");
  assert.equal(row.doc.risk, "");
  assert.equal(row.p.risk, "");
  for (const kind of ["proposal", "document"] as const) {
    const { doc, p } = clean();
    if (kind === "proposal") {
      p.edited = true;
      p.body = mailbox;
    } else {
      doc.author = "human";
      doc.body = mailbox;
    }
    markDisclosures(doc, "");
    assert.match(p.risk, /邮箱/);
    assert.match(doc.risk!, /邮箱/);
    assert.doesNotMatch(p.risk, /ops|example/);
    assert.ok(listTasks(h.journal, [doc])[0].reasoningView.risks.includes(p.risk));
  }
  const warned = clean();
  warned.doc.risk = "原有事项风险";
  warned.p.risk = "原有模型风险";
  warned.p.body = original;
  markDisclosures(warned.doc, "不得外发");
  assert.equal(warned.doc.risk, "原有事项风险");
  assert.equal(warned.p.risk, "原有模型风险");
  assert.equal(ownerProhibitsMail("", mailbox, "会议", original), false);
  assert.equal(ownerProhibitsMail("禁止外发", mailbox, "会议", masked), true);
});

test("D15 choosing the preview is a normal edit. Its previous version can be restored exactly without model calls", async (t) => {
  const h = setUp(t);
  h.seed();
  await h.run();
  h.decision();
  await h.run();
  const calls = h.service.calls.length;
  const read = () => h.docs.list()[0];
  const save = (body: string) => {
    const d = read();
    return h.docs.change("preview", { ...task(d.id, d.revision), proposal: d.proposals[0].id, body });
  };
  const hand = save(original);
  const before = read();
  const proposed = redactionPreview(before.proposals[0].body);
  assert.ok(proposed);
  assert.deepEqual(read(), before);
  assert.equal(h.docs.history(before.id).at(-1)?.revision, hand.revision);
  const next = save(proposed.masked);
  assert.equal(next.editedPreview?.before, original);
  assert.equal(next.editedPreview?.body, masked);
  const current = read();
  const undo = previewUndo(current, current.proposals[0], h.docs.history(current.id));
  assert.equal(undo?.before, original);
  const restored = save(undo!.before);
  assert.equal(read().proposals[0].body, original);
  assert.equal(restored.revision, hand.revision + 2);
  assert.equal(h.service.calls.length, calls);
});
