import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { present, presentation } from "../packages/context-loom/src/lite/ConversationProducts.js";
import { actOnCard, ownerOriginal } from "../packages/context-loom/src/lite/LoomCardActions.js";
import { LoomLiteDb } from "../packages/context-loom/src/lite/LoomLiteDb.js";
import { learnPreference } from "../packages/context-loom/src/lite/LoomPreference.js";
import { parsePreparedReplyItem } from "../packages/context-loom/src/lite/LoomPrepareSignatures.js";
import { getWork, type LiteIO, original, steps } from "../packages/context-loom/src/lite/LoomWork.js";
import { presentFacetsWireSchema } from "../packages/shared/src/LoomTools.js";
import { mailbox, owner } from "./fixtures/CoreSamples.js";
import { deliveryServices } from "./fixtures/DeliveryServices.js";
import { dialog, runtime } from "./LoomCoreWorkerTestHarness.js";

const { recordDeliveryFeedback, recordSentMail } = await import(
  "../apps/desktop/src/LiteDeliveryFeedback.js"
);
const { handleProduct } = await import("../apps/desktop/src/LoomiFiles.js");
const { mailBinding } = await import("../apps/desktop/src/CoreMail.js");
const now = Date.parse("2026-12-31T10:00:00+08:00");
const io: LiteIO = {
  now,
  owner: "test",
  role: "assistant",
  infer: () => {
    throw Error("unexpected model call");
  },
  signal: new AbortController().signal,
};
const subject = "合同确认",
  to = "supplier@example.test";
const followUpExpectation = { expectsReply: true, expectedByMs: now + 86400000, topic: "等供应商确认" };
const inbound = {
  domain: "work",
  version_stamp: "v1",
  origin_class: "direct",
  actor_id: to,
  title: "Re: " + subject,
  locator: "mail:1",
  raw_text: "已经确认。",
  occurred_at: now + 2000,
  observed_at: now + 2000,
} as const;

test("standalone presentation and preparation preserve reply intent through a delivery receipt", async (t) => {
  const store = new LoomLiteDb(":memory:");
  t.after(() => store.db.close());
  store.source({
    source_id: mailbox.source,
    category: "mail",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
  });
  const requestId = ownerOriginal(store, "work", "写信", `发给 ${to} 请对方明天十点前回复`, now - 1000);
  const draft = { subject, bodyText: "请于明日 10:00 前回复确认。", recipient: to, followUpExpectation };
  const wire = presentFacetsWireSchema.parse({ replyDrafts: [draft] });
  const prepared = parsePreparedReplyItem({ ...draft, sourceRef: "O1" });
  assert.ok(prepared.success);
  assert.deepEqual(prepared.data.followUpExpectation, followUpExpectation);
  const { facets } = await present(
    store,
    io,
    { domain: "work", now, os: [original(store.db, requestId, "work")!], facts: [], works: [], pending: [] },
    { selection: owner, engine: "test", bindings: [mailbox], revision: 1 },
    presentation.parse({ facets: wire }),
    []
  );
  const product = facets?.replyDrafts?.[0];
  assert.ok(product);
  assert.deepEqual(product.followUpExpectation, followUpExpectation);
  const cardId = store.card(
    {
      domain: "work",
      title: subject,
      prepared_summary: "待发",
      card_state: "open",
      facets_json: JSON.stringify(facets),
      citations_json: JSON.stringify([{ originalId: requestId }]),
      dedupe_key: "demo",
    },
    now
  );
  assert.equal(store.db.prepare("SELECT * FROM work_items").get(), undefined);
  assert.equal(
    recordDeliveryFeedback(store, { cardId, productId: product.id, revision: product.revision }, now).updated,
    true
  );
  const tracked = store.db.prepare("SELECT * FROM work_items").get();
  assert.equal(tracked?.due_at, followUpExpectation.expectedByMs);
  assert.equal(tracked?.title, followUpExpectation.topic);
});

test("standalone Surface receipt tracks exactly the sender mailbox and does not close on unrelated mail", async (t) => {
  const { rt } = await runtime(t);
  const [account] = await rt.configStore.listMailAccountsWithSecrets();
  assert.ok(account);
  const store = new LoomLiteDb(":memory:");
  t.after(() => store.db.close());
  const source_id = mailBinding(account, "mail").source;
  for (const id of [source_id, "mail:other"])
    store.source({
      source_id: id,
      domain: "work",
      category: "mail",
      collection_state: "active",
      access_tier: "full",
    });
  const sent = { id: "mail:sample", account, to, subject };
  assert.equal(recordSentMail(store, sent, now).tracked, false);
  const result = recordSentMail(store, { ...sent, followUpExpectation }, now);
  assert.ok("workId" in result && result.workId);
  const workId = result.workId;
  recordSentMail(store, { ...sent, followUpExpectation }, now);
  assert.equal(store.db.prepare("SELECT count(*) n FROM work_items").get()?.n, 1);
  assert.equal(steps(getWork(store.db, workId)!).watch?.source, source_id);
  for (const [i, changes] of [
    { title: "节日快乐" },
    { title: "Re: 合同确认书" },
    { actor_id: "colleague@example.test" },
    { channel_kind: "system_notice" as const },
    { source_id: "mail:other" },
  ].entries()) {
    store.ingest({ ...inbound, source_id, external_object: "mail-" + i, ...changes });
    assert.equal(getWork(store.db, workId)?.progress_state, "open");
  }
  store.ingest({ ...inbound, source_id, external_object: "answer" });
  assert.equal(getWork(store.db, workId)?.progress_state, "done");
  const tracked = ["a", "b"].map((x) => {
    const item = recordSentMail(store, { ...sent, id: x.repeat(64), followUpExpectation }, now);
    assert.ok("workId" in item && item.workId);
    return item.workId;
  });
  for (const x of ["", "c", "a"]) {
    const replyTo = x ? "<veloom." + x.repeat(24) + "@" + account.email.split("@")[1] + ">" : "";
    store.ingest({
      ...inbound,
      source_id,
      external_object: "same-title-" + x,
      metadata_json: JSON.stringify({ mail: { replyTo } }),
    });
    assert.deepEqual(
      tracked.map((id) => getWork(store.db, id)?.progress_state),
      [x === "a" ? "done" : "open", "open"]
    );
  }
});

test("editing an inline document only feeds style learning after Save As completes", async (t) => {
  const { rt } = await runtime(t);
  const store = new LoomLiteDb(":memory:");
  t.after(() => store.db.close());
  const evidence = ownerOriginal(store, "work", "汇报", "请准备周报", now);
  const productId = "weekly",
    title = "本周进度";
  const cardId = store.card(
    {
      domain: "work",
      title,
      prepared_summary: "初稿",
      card_state: "open",
      facets_json: JSON.stringify({
        artifacts: [{ id: productId, kind: "document", revision: 1, title, content: "先介绍背景。" }],
      }),
      initial_snap_json: "{}",
      citations_json: JSON.stringify([{ originalId: evidence }]),
      dedupe_key: "weekly",
    },
    now
  );
  const bodyText = "先列结论，再按负责人列本周进度和下周待办。";
  await actOnCard(store, { op: "edit", cardId, productId, revision: 1, bodyText }, io);
  const filePath = join(rt.db.listProjects()[0]!.path, title + ".md");
  const request = { op: "saveProduct", cardId, productId, revision: 2 } as const;
  let saved = false;
  const onSaved = () => {
    saved = true;
  };
  const originalDialog = dialog.showSaveDialog;
  t.after(() => {
    dialog.showSaveDialog = originalDialog;
  });
  dialog.showSaveDialog = async () => ({ canceled: true, filePath: "" });
  await handleProduct(rt, store, request, undefined, onSaved);
  assert.equal(saved, false);
  dialog.showSaveDialog = async () => ({ canceled: false, filePath });
  await handleProduct(rt, store, request, undefined, onSaved);
  assert.equal(saved, true);
  assert.equal(await readFile(filePath, "utf8"), bodyText);
  const preference = "汇报先列结论，再按负责人汇总。";
  await learnPreference(
    store,
    { ...io, infer: async () => JSON.stringify({ action: "new", preference }) },
    request
  );
  assert.equal(
    store.db.prepare("select narrative from narrative_facts where fact_kind='preference'").get()?.narrative,
    preference
  );
  saved = false;
  dialog.showSaveDialog = async () => {
    await actOnCard(store, { ...request, op: "edit", bodyText: "更新版本。" }, io);
    return { canceled: false, filePath };
  };
  await assert.rejects(handleProduct(rt, store, request, undefined, onSaved), /请重新打开/);
  assert.equal(saved, false);
  assert.equal(await readFile(filePath, "utf8"), bodyText);
});

test("SMTP delivery and IMAP reply close only the referenced follow-up across two same-subject messages", async (t) => {
  const { submitStandaloneMail } = await import("../apps/desktop/src/CoreDeliveryMail.js");
  const { readMailbox } = await import("../apps/desktop/src/CoreMail.js");
  const { toLiteOriginal } = await import("../apps/desktop/src/LiteSources.js");
  const { events, account } = await deliveryServices(t, []);
  const store = new LoomLiteDb(":memory:");
  t.after(() => store.db.close());
  const binding = mailBinding(account, "mail");
  store.source({
    source_id: binding.source,
    domain: "work",
    category: "mail",
    collection_state: "active",
    access_tier: "full",
  });
  const signal = AbortSignal.timeout(10000);
  const started = Date.now() - 5000;
  const ids: string[] = [];
  for (const x of ["a", "b"]) {
    const id = x.repeat(64);
    const result = await submitStandaloneMail(
      account,
      { from: account.email, to: [to], subject, body: "Order " + x },
      id.slice(0, 24),
      async () => {},
      signal
    );
    assert.equal(result.status, "accepted");
    const sent = recordSentMail(store, { id, account, to, subject, followUpExpectation }, started);
    assert.ok("workId" in sent && sent.workId);
    ids.push(sent.workId);
  }
  const reply = events.sent[0]!.match(/^Message-ID: (.+)$/im)![1]!.trim();
  assert.ok(!events.sent[1]!.includes(reply));
  events.inbox = [
    [
      "Date: " + new Date().toUTCString(),
      "From: " + to,
      "To: " + account.email,
      "Message-ID: <answer@example.test>",
      "In-Reply-To: " + reply,
      "References: " + reply,
      "Subject: Re: " + subject,
      "",
      "Order A only.",
    ].join("\r\n"),
  ];
  for await (const page of readMailbox(account, binding, new Date().toISOString(), signal)) {
    for (const item of page.items) store.ingest(toLiteOriginal(binding, item, Date.now()));
  }
  assert.deepEqual(
    ids.map((id) => getWork(store.db, id)?.progress_state),
    ["done", "open"]
  );
});
