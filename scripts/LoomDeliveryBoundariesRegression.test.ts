import { ownerProhibitsMail } from "../packages/context-loom/src/core/Disclosure.js";
import assert from "node:assert/strict";
import { readFileSync, utimesSync, writeFileSync } from "node:fs";
import test from "node:test";
import { verifyFileResult } from "../apps/desktop/src/CoreDeliveryFile.js";
import { readProject } from "../apps/desktop/src/CoreSources.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { DeliveryJournal } from "../packages/context-loom/src/core/Delivery.js";
import { Journal } from "../packages/context-loom/src/core/Journal.js";
import { deliverySample } from "./fixtures/DeliveryServices.js";
import { noon } from "./fixtures/CoreSamples.js";

test("an unknown file result can still be checked after a later read retires its old version and the writer restarts", async (t) => {
  const { h, hooks, desktop, workspace, project, issue, path, guide } = await deliverySample(t);
  hooks.trash = async () => {
    throw new Error("trash temporarily unavailable");
  };
  const { ticket, status } = await issue("patch");
  assert.equal(status, "unknown");
  const expected = guide.replace("# 试点流程", "## 试点流程");
  assert.equal(readFileSync(path, "utf8"), expected);
  const { origin } = h.db.meta<{ origin: string }>("delivery:" + ticket);
  const stamp = new Date(Date.parse(noon) - 2000);
  utimesSync(path, stamp, stamp);
  const originals = [];
  for await (const p of readProject(workspace, project, noon, new AbortController().signal)) {
    assert.deepEqual(p.gaps, []);
    originals.push(...p.items);
  }
  h.set(workspace, ...originals);
  const progress = await h.run();
  assert.equal(progress.status, "completed", progress.issues.join());
  const refreshed = h.docs.list().find((d) => d.topic === "北辰试点")!;
  assert.ok(refreshed);
  assert.equal(refreshed.proposals.length, 0);
  assert.match(refreshed.conclusion, /级别符合要求/);
  assert.ok(progress.calls.every((c) => c.stage !== "S4"));
  assert.equal(h.db.sql.prepare("SELECT id FROM originals WHERE id=?").get(origin), undefined);
  await desktop.close();
  h.db.close();
  const db = new CoreDatabase(h.root);
  t.after(() => db.close());
  const journal = new Journal(db, () => Date.parse(noon));
  const writer = new DeliveryJournal(journal);
  const v = writer.handle({ op: "verification", ticket }).verification!;
  assert.equal(v.locator, "说明书.md");
  const file = { binding: workspace, project, excludedRoot: "", office: false };
  writeFileSync(path, expected + "其他人新增内容");
  const wrong = await verifyFileResult(file, v);
  assert.throws(() => writer.handle({ op: "verified", ticket, route: v.route, result: wrong }), /不符/);
  assert.equal(writer.handle({ op: "list" }).list![0].status, "unknown");
  writeFileSync(path, expected);
  const result = await verifyFileResult(file, v);
  assert.equal(writer.handle({ op: "verified", ticket, route: v.route, result }).receipt!.status, "verified");
  assert.doesNotMatch(JSON.stringify(db.meta("delivery:" + ticket)), /说明书|试点流程/);
  assert.equal(readFileSync(path, "utf8"), expected);
});

test("an explicit owner-wide no-mail rule blocks external submission but leaves local writing and file previews available", async (t) => {
  const { h, desktop, item, events, edit } = await deliverySample(t);
  const { bindings, selection, engine, revision } = h.db.auth;
  h.journal.configure(
    { bindings, selection: { ...selection, rules: "全部资料禁止外发。" }, engine, revision },
    revision
  );
  assert.equal((await h.run()).status, "completed");
  edit("给本人保留的待审说明。");
  assert.ok(h.docs.list().some((d) => d.proposals.some((p) => p.body.includes("给本人保留"))));
  await assert.rejects(desktop.deliveryReview(item()), /本人.*规则/);
  const local = await desktop.deliveryReview(item("patch"));
  assert.equal(local.kind, "patch");
  assert.equal(events.smtpConnections, 0);
});

test("only unambiguous directives from the owner can bar the final mail; risk, quotation and qualified language are advisory", () => {
  const blocked = (rule: string, to = "a@example.test", body = "内部专用。") =>
    ownerProhibitsMail(rule, to, "Re: 月报", body);
  for (const rule of [
    "禁止发送邮件",
    "本账号禁止发送任何邮件",
    "全部资料禁止外发。",
    "只发汇总；任何信息不得外传",
    "禁止向A@example.test发送邮件",
    "禁止发给a@example.test",
    "「月报」禁止外发",
    "「内部专用」不得外传",
  ])
    assert.ok(blocked(rule), rule);
  for (const rule of [
    "实名名册不发群",
    "保密",
    "如尚未确认，禁止发送邮件",
    "禁止外发？",
    "不要忘记禁止外发",
    "我撤销了禁止发送邮件",
    "禁止向b@example.test发送邮件",
    "禁止发给a@example.test.cn",
    "「实名名册」禁止外发",
    "禁止给a@example.test发邮件除非本人同意",
  ]) {
    assert.equal(blocked(rule), false, rule);
  }
  assert.equal(blocked("", "a@example.test", "禁止发送邮件"), false);
  assert.equal(blocked("「内部专用」不得外传", "a@example.test", "已删减的汇总。"), false);
});
