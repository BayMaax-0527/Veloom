import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CoreDocument, CoreProposal } from "../packages/shared/src/LoomCoreTypes.js";
import type {
  DeliveryReceipt,
  DeliveryReview,
  DeliveryStatus,
  LoomDeliveryBridge,
} from "../packages/shared/src/LoomDelivery.js";
import { CoreDeliveryReview } from "../packages/ui/src/components/CoreDeliveryReview.js";
import {
  candidates,
  defaultSchedule,
  deliveryWindow,
  readReviews,
  ReceiptLine,
  requestDelivery,
  ReviewContent,
  type Reviewed,
} from "../packages/ui/src/components/CoreDeliveryReviewParts.js";

const now = Date.parse("2026-12-08T04:00:00.000Z");
const iso = (offset: number) => new Date(now + offset * 60000).toISOString();
const mail: CoreProposal = {
  id: "first",
  request: "ask",
  title: "回复上报口径",
  target: "lead@example.test · 统计 · 原邮件",
  kind: "draft",
  priority: "high",
  due: "",
  targetRef: "ask",
  refs: ["ask"],
  risk: "请勿发送实名名册",
  options: [],
  body: "第一行\n<第二行>",
  edited: true,
  state: "preview",
  why: "本人需回复",
};
const patch: CoreProposal = {
  ...mail,
  id: "second",
  kind: "patch",
  title: "调整说明书标题",
  target: "说明书.md",
  targetRef: "guide",
  refs: ["guide"],
  risk: "",
  body: "− # 流程\n+ ## 流程",
  edited: false,
};
const doc: CoreDocument = {
  id: "matter",
  revision: 3,
  author: "human",
  createdAt: iso(-60),
  note: "",
  domain: "work",
  status: "current",
  title: "本次盘点",
  body: "说明",
  proposals: [mail, patch],
  period: "本期",
  group: "运营组",
  topic: "盘点",
  unknowns: [],
  reasons: [],
  decisions: [],
  links: [],
  evidence: [],
  conclusion: "",
};
function reviewed(proposal: CoreProposal): Reviewed {
  const draft = proposal.kind === "draft";
  const view: DeliveryReview = {
    item: { id: doc.id, revision: doc.revision, proposal: proposal.id },
    reviewId: "review-" + proposal.id,
    kind: draft ? "draft" : "patch",
    title: proposal.title,
    target: draft ? "lead@example.test" : "/合成项目/说明书.md",
    from: draft ? "chen@example.test" : "合成工作区",
    subject: draft ? "Re: 统计" : proposal.target,
    thread: draft ? "<ask@example.test>" : undefined,
    body: proposal.body,
    risk: proposal.risk,
    expiresAt: iso(5),
  };
  return { proposal, view };
}
const reply = reviewed(mail),
  file = reviewed(patch);
function receipt(entry: Reviewed, status: DeliveryStatus): DeliveryReceipt {
  return {
    ticket: "ticket-" + entry.proposal.id,
    item: entry.view.item,
    kind: entry.view.kind,
    status,
    notBefore: iso(1),
    expiresAt: iso(11),
    updatedAt: iso(1),
    detail: "请核对原位置。",
  };
}
function renderReceipt(r: DeliveryReceipt, disabled = false) {
  return renderToStaticMarkup(
    createElement(ReceiptLine, { receipt: r, doc, disabled, waiting: false, act() {} })
  );
}
function render(d: CoreDocument, disabled = false) {
  return renderToStaticMarkup(
    createElement(CoreDeliveryReview, { doc: d, disabled, onRefresh: async () => {} })
  );
}
const bridge = (calls: unknown[]): Pick<LoomDeliveryBridge, "deliveryIssue" | "deliveryBatch"> => ({
  async deliveryIssue(input) {
    calls.push(input);
    return receipt(reply, "accepted");
  },
  async deliveryBatch(input) {
    calls.push(input);
    return [
      { reviewId: file.view.reviewId, receipt: receipt(file, "verified") },
      { reviewId: reply.view.reviewId, receipt: receipt(reply, "unknown") },
    ];
  },
});

test("delivery UI: surface only the current eligible previews without a separate work area or automatic execution", () => {
  assert.deepEqual(candidates(doc, []), [mail, patch]);
  const one = render({ ...doc, proposals: [mail] });
  assert.match(one, /审阅回复/);
  assert.doesNotMatch(one, /type="checkbox"|确认发送|第二行|原线程/);
  assert.match(render({ ...doc, proposals: [patch] }), /审阅修改/);
  const markup = render(doc);
  assert.equal(markup.match(/type="checkbox"/g)?.length, 2);
  assert.match(markup, /可选多项/);
  assert.match(render(doc, true), /请先结束编辑/);
  for (const status of ["restricted", "pending", "history"] as const)
    assert.equal(render({ ...doc, status }), "");
  assert.equal(render({ ...doc, pendingStage: "S4" }), "");
  assert.equal(
    render({
      ...doc,
      proposals: [
        { ...mail, state: "changed" },
        { ...mail, state: "pending" },
        { ...mail, kind: "plan" },
        { ...mail, kind: "decision" },
        { ...patch, targetRef: undefined },
        { ...mail, refs: [] },
        { ...patch, body: "" },
        { ...mail, target: "" },
      ],
    }),
    ""
  );
});

test("delivery UI: disclose actual recipient, sender, subject, thread, original path and complete inert content", () => {
  const markup = renderToStaticMarkup(createElement(ReviewContent, { entry: reply }));
  for (const value of [
    "本人已修改",
    "可能含敏感信息",
    "请核对外发范围",
    "请勿发送实名名册",
    "lead@example.test",
    "chen@example.test",
    "Re: 统计",
    "&lt;ask@example.test&gt;",
    "第一行\n&lt;第二行&gt;",
  ])
    assert.ok(markup.includes(value), value);
  assert.doesNotMatch(markup, /<第二行>|<a\s|<button|<input/);
  const diff = renderToStaticMarkup(
    createElement(ReviewContent, { entry: file, fallbackRisk: "包含内部文件" })
  );
  assert.match(diff, /核对文件共享范围/);
  assert.match(diff, /合成工作区/);
  assert.match(diff, /\/合成项目\/说明书\.md/);
  assert.match(diff, /<del>− # 流程<\/del><ins>\+ ## 流程<\/ins>/);
});

test("delivery UI: reviewed identities must match, failed items do not authorize or discard unaffected siblings", async () => {
  const calls: unknown[] = [];
  const reviews = await readReviews(
    {
      async deliveryReview(item) {
        calls.push(item);
        if (item.proposal === mail.id)
          throw new Error("Error invoking remote method 'review': Error: 来源已暂停");
        return file.view;
      },
    },
    doc,
    [mail, patch]
  );
  assert.deepEqual(calls, [reply.view.item, file.view.item]);
  assert.deepEqual(reviews.ready, [file]);
  assert.equal(reviews.errors.length, 1);
  assert.match(reviews.errors[0], /已暂停/);
  assert.doesNotMatch(reviews.errors[0], /invoking remote/);
  for (const data of [
    { target: "other@example.test" },
    { kind: "patch" as const },
    { subject: "" },
    { from: "" },
    { thread: undefined },
    { reviewId: "" },
    { item: { ...reply.view.item, id: "other" } },
    { item: { ...reply.view.item, revision: 4 } },
    { item: { ...reply.view.item, proposal: patch.id } },
    { title: "另一个事项" },
    { body: "已改稿" },
    { expiresAt: "unknown" },
  ]) {
    const stale = await readReviews(
      {
        async deliveryReview() {
          return { ...reply.view, ...data };
        },
      },
      doc,
      [mail]
    );
    assert.equal(stale.ready.length, 0);
    assert.equal(stale.errors.length, 1);
  }
  const wrongFile = await readReviews(
    {
      async deliveryReview() {
        return { ...file.view, target: "/合成项目/其他.md" };
      },
    },
    doc,
    [patch]
  );
  assert.equal(wrongFile.ready.length, 0);
});

test("delivery UI: use only host review IDs and optional UTC times, preserve displayed order even with unordered receipts", async () => {
  const calls: unknown[] = [];
  const core = bridge(calls);
  const result = await requestDelivery(core, [reply], null, now);
  assert.deepEqual(result.receipts, [receipt(reply, "accepted")]);
  const batch = await requestDelivery(core, [reply, file], defaultSchedule(now), now);
  assert.deepEqual(batch.receipts, [receipt(reply, "unknown"), receipt(file, "verified")]);
  assert.deepEqual(calls, [
    { reviewId: "review-first" },
    { reviewIds: ["review-first", "review-second"], notBefore: iso(30), expiresAt: iso(40) },
  ]);
  assert.doesNotMatch(JSON.stringify(calls), /example\.test|第一行|明书|发送|target|body/);
});

test("delivery UI: expired, malformed, past, overlong or empty authorization windows cannot reach the host", async () => {
  const calls: unknown[] = [];
  const core = bridge(calls);
  assert.deepEqual(deliveryWindow(null, now), {});
  const time = defaultSchedule(now);
  const later = defaultSchedule(now + 2 * 86400000);
  for (const window of [
    { ...time, start: "" },
    { ...time, end: "" },
    { ...time, start: "2026-02-30T10:00" },
    { ...time, end: time.start },
    { start: time.end, end: time.start },
    { ...time, end: later.end },
    later,
    defaultSchedule(now - 3600000),
  ])
    await assert.rejects(requestDelivery(core, [reply], window, now));
  await assert.rejects(requestDelivery(core, [reply], null, now + 300000), /过期/);
  await assert.rejects(requestDelivery(core, [], null, now));
  await assert.rejects(
    requestDelivery(
      core,
      Array.from({ length: 9 }, () => reply),
      null,
      now
    )
  );
  assert.deepEqual(calls, []);
});

test("delivery UI: identify missing and mismatched results, never resubmit to repair an incomplete batch", async () => {
  const calls: unknown[] = [];
  const result = await requestDelivery(
    {
      ...bridge(calls),
      async deliveryBatch(input) {
        calls.push(input);
        return [{ reviewId: reply.view.reviewId, receipt: receipt(file, "verified") }];
      },
    },
    [reply, file],
    null,
    now
  );
  assert.equal(calls.length, 1);
  assert.equal(result.receipts.length, 0);
  assert.equal(result.errors.length, 2);
  assert.match(result.errors[0], /切勿重复提交/);
  assert.match(result.errors[1], /切勿重复提交/);
  await assert.rejects(
    requestDelivery(
      {
        ...bridge(calls),
        async deliveryIssue(input) {
          calls.push(input);
          throw new Error("取消签发");
        },
      },
      [reply],
      null,
      now
    ),
    /取消签发/
  );
  assert.equal(calls.length, 2);
});

test("delivery UI: keep revoke available while editing, permit readback only for accepted or uncertain outcomes", () => {
  for (const state of ["authorized", "attempting", "accepted", "unknown", "verified", "rejected"] as const) {
    assert.deepEqual(candidates(doc, [receipt(reply, state)]), [patch]);
  }
  for (const state of ["revoked", "expired", "changed"] as const)
    assert.deepEqual(candidates(doc, [receipt(reply, state)]), [mail, patch]);
  const cancel = renderReceipt(receipt(reply, "authorized"), true);
  assert.match(cancel, /撤回授权/);
  assert.doesNotMatch(cancel, /disabled|核对已发送/);
  assert.match(renderReceipt(receipt(reply, "attempting")), /尝试撤回/);
  const accepted = renderReceipt({
    ...receipt(reply, "accepted"),
    detail: "发信服务器已接受，不能据此认定对方已收到。",
  });
  assert.equal(accepted.match(/发信服务器已接受/g)?.length, 1);
  assert.match(accepted, /不能据此认定对方已收到/);
  assert.match(accepted, /核对已发送/);
  assert.doesNotMatch(accepted, /已核验/);
  const unknown = renderReceipt(receipt(reply, "unknown"));
  assert.match(unknown, /结果未知/);
  assert.match(unknown, /核对已发送/);
  assert.doesNotMatch(unknown, /确认发送|重发|撤回授权/);
  assert.match(renderReceipt(receipt(file, "unknown")), /核对原文件/);
  assert.match(renderReceipt(receipt(file, "unknown"), true), /disabled/);
  for (const state of ["verified", "rejected", "changed", "revoked", "expired"] as const) {
    assert.doesNotMatch(renderReceipt(receipt(reply, state)), /<button/);
  }
  const intact = {
    ...receipt(reply, "authorized"),
    item: { ...reply.view.item, revision: 2 },
    matchingRevision: 3,
  };
  assert.match(renderReceipt(intact), /撤回授权 · 回复上报口径 · lead@example.test/);
  assert.doesNotMatch(renderReceipt({ ...intact, matchingRevision: 4 }), /lead@example.test/);
  assert.doesNotMatch(renderReceipt({ ...intact, status: "changed" }), /lead@example.test/);
  const old = renderReceipt({ ...receipt(reply, "verified"), item: { ...reply.view.item, revision: 2 } });
  assert.match(old, /v2/);
  assert.doesNotMatch(old, /lead@example.test|回复上报口径/);
});
