import assert from "node:assert/strict";
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { ActionDelivery } from "../apps/desktop/src/ActionDelivery.js";
import type { DeliveryAccess } from "../apps/desktop/src/CoreDelivery.js";
import { verifyFileResult } from "../apps/desktop/src/CoreDeliveryFile.js";
import { mailBinding, parseOriginal } from "../apps/desktop/src/CoreMail.js";
import { projectBinding, readProject } from "../apps/desktop/src/CoreSources.js";
import { verifyLitePlan } from "../apps/desktop/src/LiteFile.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { iso, liteOriginalId } from "../packages/context-loom/src/core/Contracts.js";
import { ownerProhibitsMail } from "../packages/context-loom/src/core/Disclosure.js";
import { ActionJournal } from "../packages/context-loom/src/lite/ActionJournal.js";
import { actionMaterial } from "../packages/context-loom/src/lite/ActionMaterial.js";
import { LoomLiteDb } from "../packages/context-loom/src/lite/LoomLiteDb.js";
import type { LiteFacets } from "../packages/shared/src/LoomLite.js";
import { isolatedRoot, noon, owner, samples } from "./fixtures/CoreSamples.js";
import { deliveryServices } from "./fixtures/DeliveryServices.js";

async function boundarySetup(t: TestContext, trash?: (path: string) => Promise<void>) {
  const root = isolatedRoot(t);
  const dbPath = join(root, "history.sqlite");
  const store = new LoomLiteDb(dbPath);
  const { db } = store;
  const { events, account } = await deliveryServices(t, []);
  const project = { id: "project1", name: "北辰试点", path: join(root, "project") };
  mkdirSync(project.path);
  const guide = samples.guide;
  const path = join(project.path, "说明书.md");
  const now = Date.parse(noon);
  writeFileSync(path, guide);
  utimesSync(path, new Date(now - 5000), new Date(now - 5000));
  const workspace = await projectBinding(project);
  const inbox = mailBinding(account, "mail");
  const sent = mailBinding(account, "sent");
  const bindings = [workspace, inbox, sent];
  const selection = { ...owner, projectIds: [project.id], mailIds: [account.id] };
  const access: DeliveryAccess = {
    auth: { bindings, selection, revision: 1, engine: "test" },
    enabled: true,
    excludedRoot: "",
    options: { selection, projects: [project] },
  };
  for (const b of bindings) {
    store.source({
      source_id: b.source,
      category: b.category,
      domain: b.domain,
      access_tier: "full",
      collection_state: "active",
      last_synced_at: now,
      cursor_token: JSON.stringify({ fingerprint: b.fingerprint, at: now }),
    });
  }
  let fileRef = "";
  for await (const page of readProject(workspace, project, noon, new AbortController().signal)) {
    assert.deepEqual(page.gaps, []);
    for (const o of page.items) {
      fileRef = store.ingest({
        original_id: liteOriginalId(workspace, o.object, o.version),
        source_id: workspace.source,
        external_object: o.object,
        version_stamp: o.version,
        origin_class: "direct",
        locator: o.locator,
        raw_text: o.text,
        metadata_json: JSON.stringify({ stamp: o.stamp }),
        title: o.title,
        observed_at: now,
        occurred_at: Date.parse(o.when),
      });
    }
  }
  const mailOrig = parseOriginal(events.inbox[0], inbox, "99", 1);
  const mailRef = store.ingest({
    original_id: liteOriginalId(inbox, mailOrig.object, mailOrig.version),
    source_id: inbox.source,
    external_object: mailOrig.object,
    version_stamp: mailOrig.version,
    origin_class: "direct",
    actor_id: mailOrig.actor,
    title: mailOrig.title,
    locator: mailOrig.locator,
    raw_text: mailOrig.text,
    observed_at: now,
    occurred_at: Date.parse(mailOrig.when),
    metadata_json: JSON.stringify({ mail: mailOrig.mail, stamp: mailOrig.stamp, origin: mailOrig.origin }),
  });
  const facets: LiteFacets = {
    filePlans: [
      await verifyLitePlan(access, db, {
        id: "patch",
        revision: 1,
        fileRef,
        intent: { op: "replace_text", before: "# 试点流程", after: "## 试点流程" },
      }),
    ],
    replyDrafts: [
      {
        id: "draft",
        revision: 1,
        sourceRef: mailRef,
        channel: "email",
        recipient: mailOrig.actor,
        subject: "Re: 统计",
        bodyText: "本批确认按15人上报。",
        dependencies: [{ originalId: mailRef }],
      },
    ],
  };
  db.prepare(
    "INSERT INTO work_items(work_id,item_kind,progress_state,title,created_at,updated_at) VALUES('work1','owner_todo','open','北辰试点',?,?)"
  ).run(now, now);
  store.card(
    {
      card_id: "card1",
      work_id: "work1",
      work_revision: 1,
      domain: "work",
      dedupe_key: "boundary-card",
      title: "北辰试点",
      prepared_summary: "已备好文件修改与回信",
      card_state: "open",
      citations_json: JSON.stringify([{ originalId: fileRef }, { originalId: mailRef }]),
      facets_json: JSON.stringify(facets),
      initial_snap_json: "{}",
    },
    now
  );
  const save = () =>
    db.prepare("UPDATE work_cards SET facets_json=? WHERE card_id='card1'").run(JSON.stringify(facets));
  const runtime = {
    dataDir: root,
    configStore: { listMailAccountsWithSecrets: async () => [account] },
  } as unknown as MainRuntime;
  const desktop = new ActionDelivery(
    runtime,
    db,
    async () => access,
    () => {},
    {
      now: () => now,
      confirm: async () => true,
      trash,
    }
  );
  t.after(async () => {
    await desktop.close();
    store.close();
  });
  return {
    root,
    dbPath,
    store,
    db,
    desktop,
    workspace,
    project,
    path,
    guide,
    fileRef,
    facets,
    access,
    events,
    now,
    save,
  };
}

test("an unknown file result can still be checked after a later read retires its old version and the writer restarts", async (t) => {
  const h = await boundarySetup(t, async () => {
    throw new Error("trash temporarily unavailable");
  });
  const patchItem = { id: "card1", proposal: "patch", revision: 1 };
  const view = await h.desktop.deliveryReview(patchItem);
  const { ticket, status } = await h.desktop.deliveryIssue({ reviewId: view.reviewId });
  assert.equal(status, "unknown");
  const expected = h.guide.replace("# 试点流程", "## 试点流程");
  assert.equal(readFileSync(h.path, "utf8"), expected);
  const stamp = new Date(h.now - 2000);
  utimesSync(h.path, stamp, stamp);
  const originals = [];
  for await (const p of readProject(h.workspace, h.project, noon, new AbortController().signal)) {
    assert.deepEqual(p.gaps, []);
    originals.push(...p.items);
  }
  assert.equal(originals.length, 1);
  const updated = originals[0]!;
  h.store.ingest({
    original_id: liteOriginalId(h.workspace, updated.object, updated.version),
    source_id: h.workspace.source,
    external_object: updated.object,
    version_stamp: updated.version,
    origin_class: "direct",
    locator: updated.locator,
    raw_text: updated.text,
    metadata_json: JSON.stringify({ stamp: updated.stamp }),
    title: updated.title,
    observed_at: h.now,
    occurred_at: Date.parse(updated.when),
  });
  assert.equal(
    h.db.prepare("SELECT active FROM originals WHERE original_id=?").get(h.fileRef)?.active,
    0,
    "later read must retire the previous file version"
  );
  await h.desktop.close();
  h.store.close();

  const reopened = new LoomLiteDb(h.dbPath);
  const writer = new ActionJournal(join(h.root, "loom-core"), reopened.db, () => h.now);
  t.after(() => {
    writer.close();
    reopened.close();
  });
  const material = (sel: typeof patchItem) => actionMaterial(reopened.db, h.access.auth, sel, h.now);
  const v = writer.handle({ op: "verification", ticket }, material).verification!;
  assert.equal(v.locator, "说明书.md");
  const file = { binding: h.workspace, project: h.project, excludedRoot: "", office: false };
  writeFileSync(h.path, expected + "其他人新增内容");
  const wrong = await verifyFileResult(file, v);
  assert.throws(
    () => writer.handle({ op: "verified", ticket, route: v.route, result: wrong }, material),
    /不符/
  );
  assert.equal(writer.handle({ op: "list" }, material).list![0]!.status, "unknown");
  writeFileSync(h.path, expected);
  const result = await verifyFileResult(file, v);
  assert.equal(
    writer.handle({ op: "verified", ticket, route: v.route, result }, material).receipt!.status,
    "verified"
  );
  const actionsDb = new DatabaseSync(join(h.root, "loom-core", "actions.sqlite"));
  try {
    const stored = String(
      actionsDb.prepare("SELECT data FROM actions WHERE ticket=?").get(ticket)?.data ?? ""
    );
    assert.doesNotMatch(stored, /说明书|试点流程/);
  } finally {
    actionsDb.close();
  }
  assert.equal(readFileSync(h.path, "utf8"), expected);
});

test("an explicit owner-wide no-mail rule blocks external submission but leaves local writing and file previews available", async (t) => {
  const h = await boundarySetup(t);
  h.access.auth.selection = { ...h.access.auth.selection, rules: "全部资料禁止外发。" };
  h.access.auth.revision++;
  h.facets.replyDrafts![0]!.bodyText = "给本人保留的待审说明。";
  h.facets.replyDrafts![0]!.revision++;
  h.save();
  const storedFacets = JSON.parse(
    String(h.db.prepare("SELECT facets_json FROM work_cards WHERE card_id='card1'").get()?.facets_json)
  ) as LiteFacets;
  assert.ok(storedFacets.replyDrafts!.some((d) => d.bodyText.includes("给本人保留")));
  await assert.rejects(
    h.desktop.deliveryReview({ id: "card1", proposal: "draft", revision: 2 }),
    /本人.*外发/
  );
  const local = await h.desktop.deliveryReview({ id: "card1", proposal: "patch", revision: 1 });
  assert.equal(local.kind, "patch");
  assert.equal(h.events.smtpConnections, 0);
  assert.ok(iso(h.now));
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
