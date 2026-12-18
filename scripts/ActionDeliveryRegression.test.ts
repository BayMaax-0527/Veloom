import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ActionDelivery } from "../apps/desktop/src/ActionDelivery.js";
import type { DeliveryAccess } from "../apps/desktop/src/CoreDelivery.js";
import { splitAttachments } from "../apps/desktop/src/CoreDeliveryAttachments.js";
import { mailBinding, parseOriginal } from "../apps/desktop/src/CoreMail.js";
import { projectBinding, readProject } from "../apps/desktop/src/CoreSources.js";
import { verifyLitePlan } from "../apps/desktop/src/LiteFile.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { hash, iso, liteOriginalId } from "../packages/context-loom/src/core/Contracts.js";
import { ActionJournal } from "../packages/context-loom/src/lite/ActionJournal.js";
import {
  actionMaterial,
  standaloneRecipient,
  standaloneSnapshot,
} from "../packages/context-loom/src/lite/ActionMaterial.js";
import { LoomLiteDb } from "../packages/context-loom/src/lite/LoomLiteDb.js";
import { insertTurn } from "../packages/context-loom/src/lite/LoomWork.js";
import type { DeliveryReview } from "../packages/shared/src/LoomDelivery.js";
import type { LiteFacets } from "../packages/shared/src/LoomLite.js";
import { isolatedRoot, owner } from "./fixtures/CoreSamples.js";
import { deliveryServices } from "./fixtures/DeliveryServices.js";

const email = { id: "card", proposal: "note", revision: 1 };
const patch = { ...email, proposal: "edit" };
const to = "purchase@example.test";

async function setup(t: TestContext, attach = false) {
  const root = isolatedRoot(t);
  const store = new LoomLiteDb(join(root, "history.sqlite"));
  const { db } = store;
  const { events, account } = await deliveryServices(t, []);
  const project = { id: "project", name: "采购", path: join(root, "p") };
  mkdirSync(project.path);
  const file = join(project.path, "报价.md");
  writeFileSync(file, "合同尚未签署");
  const ws = await projectBinding(project);
  const bindings = [ws, mailBinding(account, "mail"), mailBinding(account, "sent")];
  const selection = { ...owner, mailIds: [account.id], projectIds: [project.id] };
  const access: DeliveryAccess = {
    auth: { bindings, selection, revision: 1, engine: "test" },
    enabled: true,
    excludedRoot: "",
    options: { selection, projects: [project] },
  };
  let now = Date.now();
  for (const b of bindings)
    store.source({
      source_id: b.source,
      category: b.category,
      domain: b.domain,
      access_tier: "full",
      collection_state: "active",
      last_synced_at: b === ws ? now : 0,
      cursor_token: JSON.stringify({ fingerprint: b.fingerprint, at: b === ws ? now : undefined }),
    });
  let fileRef = "",
    version = "";
  for await (const page of readProject(ws, project, iso(now + 1000), new AbortController().signal)) {
    assert.deepEqual(page.gaps, []);
    for (const o of page.items) {
      version = o.version;
      fileRef = store.ingest({
        original_id: liteOriginalId(ws, o.object, o.version),
        source_id: ws.source,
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
  const facets: LiteFacets = {
    sensitive: "仅限采购部",
    filePlans: [
      await verifyLitePlan(access, db, {
        id: "edit",
        revision: 1,
        fileRef,
        intent: { op: "replace_text", before: "尚未签署", after: "等待签署" },
      }),
    ],
    replyDrafts: [
      {
        id: "note",
        revision: 1,
        sourceRef: "",
        channel: "email",
        recipient: to,
        subject: "采购报价",
        bodyText: "请核对报价。",
        ...(attach ? { attachmentRefs: [fileRef] } : {}),
      },
    ],
  };
  insertTurn(db, "input", "work", "user", "拟给 " + to + " 的一封信。", now, []);
  insertTurn(db, "answer", "work", "assistant_reply", "草稿已备好。", now, []);
  const snap = standaloneSnapshot(access.auth, "work", "answer", "input", facets);
  store.card(
    {
      card_id: email.id,
      turn_id: "answer",
      domain: "work",
      dedupe_key: "dedupe",
      title: "采购报价",
      prepared_summary: "待核对",
      card_state: "open",
      citations_json: JSON.stringify([{ originalId: fileRef }]),
      facets_json: JSON.stringify(facets),
      initial_snap_json: JSON.stringify(snap),
    },
    now
  );
  const save = () => db.prepare("UPDATE work_cards SET facets_json=?").run(JSON.stringify(facets));
  const runtime = {
    dataDir: root,
    configStore: { listMailAccountsWithSecrets: async () => [account] },
  } as unknown as MainRuntime;
  const reviews: DeliveryReview[] = [];
  const hooks = { confirm: () => true };
  const open = () =>
    new ActionDelivery(
      runtime,
      db,
      async () => access,
      () => {},
      {
        now: () => now,
        confirm: async (view) => {
          reviews.push(view);
          return hooks.confirm();
        },
        trash: async (path) => renameSync(path, join(root, "retained")),
      }
    );
  const desktop = open();
  t.after(async () => {
    await desktop.close();
    store.close();
  });
  return {
    desktop,
    store,
    open,
    db,
    reviews,
    hooks,
    facets,
    events,
    access,
    save,
    file,
    version,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test("independent draft: exact recipient, native approval once, checked file version and sent copy, zero work rows", async (t) => {
  const h = await setup(t, true);
  const view = await h.desktop.deliveryReview(email);
  assert.equal(view.target, to);
  assert.equal(view.channel, "mail_standalone");
  assert.equal(view.from, "chen@example.test");
  assert.equal(view.risk, "仅限采购部");
  assert.deepEqual(view.attachmentNames, ["报价.md"]);
  assert.deepEqual(view.attachmentVersions, [h.version]);
  assert.equal(h.events.smtpConnections, 0);
  const submit = () => h.desktop.deliveryIssue({ reviewId: view.reviewId });
  const [receipt] = await Promise.all([submit(), assert.rejects(submit())]);
  assert.equal(receipt.status, "accepted", receipt.detail);
  assert.equal(h.reviews.length, 1);
  assert.equal(h.events.payloads.length, 1);
  assert.deepEqual(splitAttachments(h.events.payloads[0]).files, [
    { name: "报价.md", bytes: readFileSync(h.file) },
  ]);
  assert.equal(h.events.smtp.filter((c) => c === "RCPT TO:<" + to + ">").length, 1);
  const checked = await h.desktop.deliveryVerify(receipt.ticket);
  assert.equal(checked.status, "verified");
  assert.doesNotMatch(JSON.stringify(checked), /@|报价|secret|nonce/);
  assert.equal(h.db.prepare("SELECT count(*) AS n FROM work_items").get()?.n, 0);
  await assert.rejects(h.desktop.deliveryReview(email), /重复/);
});

test("independent draft: lost acceptance after DATA remains unknown after restart, verifies without retry", async (t) => {
  const h = await setup(t);
  h.db.exec("UPDATE work_cards SET citations_json='[]'");
  h.events.response = "";
  const { reviewId } = await h.desktop.deliveryReview(email);
  const receipt = await h.desktop.deliveryIssue({ reviewId });
  assert.equal(receipt.status, "unknown", receipt.detail);
  await h.desktop.close();
  const reopened = h.open();
  try {
    assert.equal((await reopened.deliveryList())[0].status, "unknown");
    await assert.rejects(reopened.deliveryIssue({ reviewId }));
    await assert.rejects(reopened.deliveryReview(email), /重复/);
    assert.equal((await reopened.deliveryVerify(receipt.ticket)).status, "verified");
    assert.equal(h.events.payloads.length, 1);
  } finally {
    await reopened.close();
  }
});

test("independent draft: no recipient substitution or inherited authority across domains, turns and accounts", async (t) => {
  const h = await setup(t);
  assert.equal(standaloneRecipient("请发给 x" + to, to), false);
  assert.equal(standaloneRecipient("请发给 " + to + ".org", to), false);
  assert.equal(standaloneRecipient("请发给 <" + to + ">", to), true);
  const review = () => h.desktop.deliveryReview(email);
  h.access.auth.bindings.push({ ...h.access.auth.bindings[1], source: "another" });
  await assert.rejects(review());
  h.access.auth.bindings.pop();
  h.access.auth.selection.name = "另一人";
  await assert.rejects(review());
  h.access.auth.selection.name = owner.name;
  const { reviewId } = await review();
  h.hooks.confirm = () => {
    h.facets.replyDrafts![0].recipient = "elsewhere@example.test";
    h.save();
    return true;
  };
  await assert.rejects(h.desktop.deliveryIssue({ reviewId }));
  h.facets.replyDrafts![0].recipient = to;
  h.save();
  h.db.exec("UPDATE agent_turns SET domain='personal' WHERE turn_id='input'");
  await assert.rejects(review());
  h.db.exec("UPDATE agent_turns SET domain='work',content_md='客户邮箱未定' WHERE turn_id='input'");
  await assert.rejects(review());
  h.db.exec(
    "UPDATE agent_turns SET content_md='purchase@example.test' WHERE turn_id='input'; UPDATE agent_turns SET role='assistant_proactive' WHERE turn_id='answer'"
  );
  await assert.rejects(review());
  h.db.exec(
    "UPDATE agent_turns SET role='assistant_reply' WHERE turn_id='answer'; UPDATE work_cards SET initial_snap_json='{}'"
  );
  await assert.rejects(review());
  assert.equal(h.events.smtpConnections, 0);
});

test("independent actions: a stale sibling and a declined patch do not discard the current draft", async (t) => {
  const h = await setup(t);
  const fileView = await h.desktop.deliveryReview(patch);
  assert.equal(fileView.channel, "file_patch");
  const first = await h.desktop.deliveryReview(email);
  const draft = h.facets.replyDrafts![0];
  draft.revision++;
  draft.bodyText = "按最新口径核对。";
  h.save();
  await assert.rejects(h.desktop.deliveryIssue({ reviewId: first.reviewId }));
  h.hooks.confirm = () => false;
  await assert.rejects(h.desktop.deliveryIssue({ reviewId: fileView.reviewId }), /取消/);
  assert.equal(readFileSync(h.file, "utf8"), "合同尚未签署");
  const latest = await h.desktop.deliveryReview({ ...email, revision: 2 });
  assert.equal(latest.body, draft.bodyText);
  h.hooks.confirm = () => true;
  const next = await h.desktop.deliveryReview(patch);
  const result = await h.desktop.deliveryIssue({ reviewId: next.reviewId });
  assert.equal(result.status, "verified");
  assert.equal(readFileSync(h.file, "utf8"), "合同等待签署");
  assert.equal(h.events.smtpConnections, 0);
});

test("independent actions: local-only evidence, renewed grant, expired review and changed attachment all fail closed", async (t) => {
  const h = await setup(t, true);
  const review = () => h.desktop.deliveryReview(email);
  const first = await review();
  h.access.auth.revision++;
  await assert.rejects(h.desktop.deliveryIssue({ reviewId: first.reviewId }));
  const second = await review();
  h.advance(5 * 60000);
  await assert.rejects(h.desktop.deliveryIssue({ reviewId: second.reviewId }), /过期/);
  h.db.exec("UPDATE sources_cursor SET access_tier='local_only' WHERE category='workspace'");
  await assert.rejects(review());
  h.db.exec("UPDATE sources_cursor SET access_tier='full' WHERE category='workspace'");
  const third = await review();
  h.hooks.confirm = () => {
    writeFileSync(h.file, "替换内容");
    return true;
  };
  await assert.rejects(h.desktop.deliveryIssue({ reviewId: third.reviewId }));
  await assert.rejects(review());
  assert.equal(h.events.smtpConnections, 0);
  assert.equal(readFileSync(h.file, "utf8"), "替换内容");
});

test("independent delivery: unrelated originals, stale derived draft, completed work and restored snapshot are not signable", async (t) => {
  const h = await setup(t, true);
  const before = h.store.backup();
  const review = () => h.desktop.deliveryReview(email);
  const { reviewId } = await review();
  Object.assign(h.facets.replyDrafts![0], { revision: 2, deliveryAvailable: false });
  h.save();
  await assert.rejects(h.desktop.deliveryIssue({ reviewId }));
  await assert.rejects(h.desktop.deliveryReview({ ...email, revision: 2 }), /最新内容/);
  h.db.exec(
    "UPDATE work_cards SET facets_json=json_remove(initial_snap_json,'$.delivery'), citations_json='[]'"
  );
  await assert.rejects(review(), /未引用/);
  await assert.rejects(h.desktop.deliveryReview(patch), /未引用/);
  h.db
    .prepare("UPDATE work_cards SET citations_json=?")
    .run(JSON.stringify([{ originalId: h.facets.filePlans![0].fileRef }]));
  await review();
  h.db.exec(`INSERT INTO work_items(work_id,item_kind,progress_state,title,created_at,updated_at) VALUES('w','owner_todo','done','已结束',1,1);
    UPDATE work_cards SET work_id='w',work_revision=1`);
  await assert.rejects(h.desktop.deliveryReview(patch), /已变化/);
  h.db.exec("UPDATE work_items SET revision=2, progress_state='open'");
  await assert.rejects(h.desktop.deliveryReview(patch), /已变化/);
  h.store.restore(before);
  assert.equal(h.db.prepare("SELECT card_state FROM work_cards").get()?.card_state, "superseded");
  await assert.rejects(review());
  assert.equal(h.events.smtpConnections, 0);
  assert.deepEqual(await h.desktop.deliveryList(), []);
});

test("independent reply: binds the cited thread and account without having to create work", async (t) => {
  const h = await setup(t);
  const [, inbox, sent] = h.access.auth.bindings;
  const message = parseOriginal(h.events.inbox[0], inbox, "99", 1);
  const at = Date.now() - 1000;
  for (const b of [inbox, sent])
    h.db
      .prepare("UPDATE sources_cursor SET last_synced_at=?,cursor_token=? WHERE source_id=?")
      .run(at, JSON.stringify({ at, fingerprint: b.fingerprint }), b.source);
  const sourceRef = h.store.ingest({
    original_id: liteOriginalId(inbox, message.object, message.version),
    source_id: inbox.source,
    external_object: message.object,
    version_stamp: message.version,
    origin_class: "direct",
    actor_id: message.actor,
    title: message.title,
    locator: message.locator,
    raw_text: message.text,
    observed_at: at,
    occurred_at: Date.parse(message.when),
    metadata_json: JSON.stringify({ mail: message.mail, stamp: message.stamp, origin: message.origin }),
  });
  const facets: LiteFacets = {
    replyDrafts: [{ ...h.facets.replyDrafts![0], sourceRef, recipient: message.actor }],
  };
  h.db
    .prepare("UPDATE work_cards SET citations_json=?,facets_json=?,initial_snap_json=?")
    .run(
      JSON.stringify([{ originalId: sourceRef }]),
      JSON.stringify(facets),
      JSON.stringify(standaloneSnapshot(h.access.auth, "work", "answer", "input", facets))
    );
  const view = await h.desktop.deliveryReview(email);
  assert.equal(view.channel, "mail_reply");
  assert.equal(view.target, message.actor);
  assert.equal(view.thread, message.mail?.message);
  assert.equal(view.pendingSubject, undefined);
  const receipt = await h.desktop.deliveryIssue({ reviewId: view.reviewId });
  assert.equal(receipt.status, "accepted");
  assert.equal((await h.desktop.deliveryVerify(receipt.ticket)).status, "verified");
  assert.equal(h.events.payloads.length, 1);
  assert.match(h.events.payloads[0], /In-Reply-To: <ask@example.test>/);
});

test("plugin receipts prove acceptance without claiming remote readback or losing replay guards", async (t) => {
  const h = await setup(t);
  const journal = new ActionJournal(isolatedRoot(t), h.db);
  const base = actionMaterial(h.db, h.access.auth, email);
  const material = () => ({
    ...base,
    standaloneMail: undefined,
    pluginDispatch: { kind: "mcp" as const, pluginId: "test", actionName: "post", params: {} },
  });
  const route = hash("plugin");
  const seal = base.seal;
  try {
    const ticket = journal.handle(
      {
        op: "authorize",
        item: email,
        route,
        seal,
        window: { notBefore: iso(Date.now()), expiresAt: iso(Date.now() + 60000) },
      },
      material
    ).receipt!.ticket;
    const nonce = journal.handle({ op: "claim", ticket, seal, route }, material).nonce!;
    journal.handle({ op: "permit", ticket, nonce, seal, route }, material);
    const before = journal.guards();
    const receipt = journal.handle(
      { op: "finish", ticket, nonce, status: "accepted", result: hash("service-response") },
      material
    ).receipt!;
    assert.equal(receipt.status, "accepted");
    assert.equal(receipt.readback, "manual");
    assert.match(receipt.detail, /未核实最终送达/);
    assert.ok(receipt.proof);
    assert.deepEqual(journal.guards(), before);
    assert.throws(() => journal.handle({ op: "verification", ticket }, material));
    assert.throws(() => journal.handle({ op: "review", item: email }, material), /重复/);
  } finally {
    journal.close();
  }
});

test("audit hardening: work cards honor deliveryAvailable=false and actionMaterial surfaces disclosure risk", async (t) => {
  const h = await setup(t);
  Object.assign(h.facets.replyDrafts![0], {
    bodyText: "正文含敏感口令 password=EXAMPLE_SECRET_TOKEN 请确认",
    edited: true,
    revision: 2,
  });
  h.save();
  const withRisk = actionMaterial(h.db, h.access.auth, { ...email, revision: 2 });
  assert.ok(withRisk.risk.length > 0, "Expected actionMaterial to surface disclosure/bodyWarning risk");
  h.db.exec(
    "INSERT INTO work_items(work_id,item_kind,progress_state,title,created_at,updated_at) VALUES('w-dis','owner_todo','open','核对邮件',1,1)"
  );
  h.facets.replyDrafts![0].deliveryAvailable = false;
  h.save();
  h.db.exec("UPDATE work_cards SET work_id='w-dis',work_revision=1");
  assert.throws(() => actionMaterial(h.db, h.access.auth, { ...email, revision: 2 }), /最新内容/);
});
