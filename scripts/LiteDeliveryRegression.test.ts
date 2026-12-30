import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, basename } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import Excel from "exceljs";
import { ActionDelivery, type AppliedProduct } from "../apps/desktop/src/ActionDelivery.js";
import { splitAttachments } from "../apps/desktop/src/CoreDeliveryAttachments.js";
import type { DeliveryAccess } from "../apps/desktop/src/CoreDelivery.js";
import { mailBinding, parseOriginal } from "../apps/desktop/src/CoreMail.js";
import { projectBinding, readProject } from "../apps/desktop/src/CoreSources.js";
import { readLiteFile, verifyLitePlan } from "../apps/desktop/src/LiteFile.js";
import { checkMovedRows, workbookRows } from "../apps/desktop/src/LiteFileWorkbook.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { hash, iso, key, type Binding, type Original } from "../packages/context-loom/src/core/Contracts.js";
import { ActionJournal } from "../packages/context-loom/src/lite/ActionJournal.js";
import { actionMaterial } from "../packages/context-loom/src/lite/ActionMaterial.js";
import { liteSchema } from "../packages/context-loom/src/lite/LoomLiteSchema.js";
import type { LiteFacets } from "../packages/shared/src/LoomLite.js";
import type { DeliveryReview } from "../packages/shared/src/LoomDelivery.js";
import { isolatedRoot, owner } from "./fixtures/CoreSamples.js";
import { deliveryServices } from "./fixtures/DeliveryServices.js";

const patch = { id: "card1", proposal: "plan", revision: 1 };
const draft = { ...patch, proposal: "reply" };
async function sample(t: TestContext, office = false) {
  const root = isolatedRoot(t);
  const db = new DatabaseSync(":memory:");
  db.exec(liteSchema);
  const project = { id: "project1", name: "采购", path: join(root, "work") };
  mkdirSync(project.path);
  const file = join(project.path, "表.md");
  writeFileSync(file, "客户要求：确认分期，尚未答复。");
  const xlsx = join(project.path, "采购方案.xlsx");
  if (office) {
    const book = new Excel.Workbook();
    const detail = book.addWorksheet("采购明细");
    detail.addRow(["编号", "项目", "规格", "金额(元)", "备注"]);
    for (const [i, amount] of [38, 30, 30, 22, 38].entries())
      detail.addRow([i + 1, i === 0 ? "备用节点" : "主要设备" + i, "8卡×2", amount * 10000, ""]);
    book.addWorksheet("预算汇总").getCell("D14").value = { formula: "SUM(采购明细!D2:D6)", result: 1580000 };
    await book.xlsx.writeFile(xlsx);
  }
  const ws = await projectBinding(project, "work", "", office);
  const { events, account } = await deliveryServices(t, []);
  const inbox = mailBinding(account, "mail");
  const sent = mailBinding(account, "sent");
  const bindings = [ws, inbox, sent];
  const now = Date.now();
  const selection = {
    ...owner,
    projectIds: [project.id],
    officeProjectIds: office ? [project.id] : [],
    mailIds: [account.id],
  };
  const access: DeliveryAccess = {
    auth: { revision: 1, engine: "test", selection, bindings },
    enabled: true,
    options: { selection, projects: [project] },
    excludedRoot: "",
  };
  for (const b of bindings)
    db.prepare(
      "INSERT INTO sources_cursor(source_id,category,collection_state,access_tier,last_synced_at,cursor_token) VALUES(?,?,'active','full',?,?)"
    ).run(b.source, b.category, now, JSON.stringify({ at: now, fingerprint: b.fingerprint }));
  const add = (b: Binding, o: Original) => {
    const id = key(b.source, b.fingerprint, o.object, o.version);
    db.prepare(
      "INSERT INTO originals(original_id,source_id,external_object,version_stamp,origin_class,actor_id,title,locator,raw_text,metadata_json,occurred_at,observed_at) VALUES(?,?,?,?,'direct',?,?,?,?,?,?,?)"
    ).run(
      id,
      b.source,
      o.object,
      o.version,
      o.actor,
      o.title,
      o.locator,
      o.text,
      JSON.stringify({ mail: o.mail, stamp: o.stamp, origin: o.origin }),
      Date.parse(o.when),
      now
    );
    return id;
  };
  const originals = new Map<string, string>();
  for await (const page of readProject(
    ws,
    project,
    iso(now + 1000),
    new AbortController().signal,
    [],
    "",
    office
  )) {
    assert.deepEqual(page.gaps, []);
    for (const o of page.items) originals.set(o.object, add(ws, o));
  }
  const sourceRef = add(inbox, parseOriginal(events.inbox[0], inbox, "99", 1));
  const fileRef = originals.get(basename(file))!;
  const facets: LiteFacets = {
    filePlans: [
      await verifyLitePlan(access, db, {
        id: "plan",
        fileRef,
        revision: 1,
        intent: { op: "replace_text", before: "尚未答复", after: "建议分期" },
      }),
    ],
    replyDrafts: [
      {
        id: "reply",
        revision: 1,
        channel: "email",
        subject: "Re: 统计",
        recipient: "lead@example.test",
        sourceRef,
        bodyText: "可以分期吗？",
        dependencies: [{ originalId: sourceRef }],
      },
    ],
  };
  db.prepare(
    "INSERT INTO work_items(work_id,item_kind,title,created_at,updated_at) VALUES('work1','owner_todo','核对',?,?)"
  ).run(now, now);
  db.prepare(
    "INSERT INTO work_cards(card_id,work_id,work_revision,domain,dedupe_key,title,prepared_summary,created_at,updated_at) VALUES('card1','work1',1,'work','digest1','采购调整','已备好',?,?)"
  ).run(now, now);
  const save = () =>
    db.prepare("UPDATE work_cards SET facets_json=? WHERE card_id='card1'").run(JSON.stringify(facets));
  save();
  const runtime = {
    dataDir: root,
    configStore: { listMailAccountsWithSecrets: async () => [account] },
  } as unknown as MainRuntime;
  const approved: DeliveryReview[] = [];
  const applied: AppliedProduct[] = [];
  const confirm = async (reviews: DeliveryReview[]) => {
    approved.push(...reviews);
    return true;
  };
  const desktop = new ActionDelivery(
    runtime,
    db,
    async () => access,
    (e) => {
      if (e) applied.push(e);
    },
    {
      confirm: (review) => confirm([review]),
      confirmBatch: confirm,
      trash: async (p) => renameSync(p, join(root, basename(p))),
    }
  );
  t.after(async () => {
    await desktop.close();
    db.close();
  });
  return {
    root,
    db,
    desktop,
    events,
    approved,
    applied,
    facets,
    access,
    save,
    fileRef,
    file,
    xlsx,
    originals,
    ws,
  };
}

test("Loomi outbound restriction blocks signing a reply but preserves the draft and local preview", async (t) => {
  const h = await sample(t);
  h.access.auth.selection.blockOutbound = true;
  await assert.rejects(h.desktop.deliveryReview(draft), /外发已在权限与安全中禁用/);
  assert.equal(h.approved.length, 0);
  assert.equal((await h.desktop.deliveryReview(patch)).kind, "patch");
  h.access.auth.selection.blockOutbound = false;
  assert.equal((await h.desktop.deliveryReview(draft)).body, h.facets.replyDrafts![0].bodyText);
});
test("Lite delivery: unchanged paths share a card, not permissions or outcomes", async (t) => {
  const h = await sample(t);
  const f = await h.desktop.deliveryReview(patch),
    m = await h.desktop.deliveryReview(draft);
  await assert.rejects(
    h.desktop.deliveryReview({ ...draft, target: "another@example.test" } as typeof draft)
  );
  h.facets.replyDrafts![0].bodyText = "按原计划处理吗？";
  h.facets.replyDrafts![0].revision++;
  h.save();
  const results = await h.desktop.deliveryBatch({ reviewIds: [f.reviewId, m.reviewId] });
  assert.equal(results[0].receipt?.status, "verified");
  assert.match(readFileSync(h.file, "utf8"), /建议分期/);
  assert.ok(results[1].error);
  assert.equal(h.events.smtpConnections, 0);
  assert.deepEqual(h.applied, [{ cardId: "card1", productId: "plan", revision: 1 }]);
  assert.equal(h.approved.length, 1);
  await assert.rejects(h.desktop.deliveryReview(patch), /重复/);
  const later = await h.desktop.deliveryReview({ ...draft, revision: 2 });
  const approval = await h.desktop.deliveryIssue({
    reviewId: later.reviewId,
    notBefore: iso(Date.now() + 30000),
  });
  assert.equal(approval.status, "authorized");
  assert.equal((await h.desktop.deliveryRevoke(approval.ticket)).status, "revoked");
  assert.equal((await h.desktop.deliveryList()).length, 2);
});

test("Lite delivery: matching totals cannot hide an equal-price row swap; exact workbook is applied", async (t) => {
  const h = await sample(t, true);
  const fileRef = h.originals.get(basename(h.xlsx))!;
  const context = await readLiteFile(h.access, h.db, fileRef);
  const rows = context.sheets![0].rows;
  const intent = { op: "move_detail" as const, rowRef: rows[1].rowRef, destinationSheet: "二期" };
  const before = readFileSync(h.xlsx);
  const plan = await verifyLitePlan(h.access, h.db, {
    id: "plan",
    revision: 1,
    fileRef,
    intent,
    optionId: "split",
  });
  assert.match(plan.preview!, /1580000 = 1200000 \+ 380000/);
  assert.equal(plan.workbook?.row, rows[1].row);
  assert.equal(plan.workbook?.source, "采购明细");
  assert.equal(plan.workbook?.destination, "二期");
  assert.deepEqual(
    plan.workbook?.totals.map(({ before, remaining, moved }) => [before, remaining, moved]),
    [[1580000, 1200000, 380000]]
  );
  assert.deepEqual(readFileSync(h.xlsx), before);
  h.facets.advice = { options: [{ id: "split", title: "分期" }] };
  h.facets.filePlans = [plan];
  h.save();
  await assert.rejects(h.desktop.deliveryReview(patch), /方案/);
  h.facets.chosenOptionId = "split";
  h.save();
  const { reviewId } = await h.desktop.deliveryReview(patch);
  const receipt = await h.desktop.deliveryIssue({ reviewId });
  assert.equal(receipt.status, "verified", receipt.detail);
  const after = await workbookRows(readFileSync(h.xlsx), "next");
  assert.deepEqual(
    after[0].rows.slice(1).map((r) => r.values[0]),
    [2, 3, 4, 5]
  );
  assert.equal(after[1].rows[0].values[3], "=SUM(采购明细!D2:D5)");
  assert.deepEqual(after[2].rows[1].values, rows[1].values);
  // A faulty move can keep the same amounts and number of rows.
  after[0].rows[4].values = rows[1].values;
  assert.throws(() => checkMovedRows(context.sheets!, after, intent), /不符/);
});

test("Lite delivery: replacing the file or withdrawing a source invalidates the signed selection", async (t) => {
  const h = await sample(t);
  const f = await h.desktop.deliveryReview(patch);
  writeFileSync(h.file, "他人已编辑");
  await assert.rejects(h.desktop.deliveryIssue({ reviewId: f.reviewId }));
  assert.equal(readFileSync(h.file, "utf8"), "他人已编辑");
  const m = await h.desktop.deliveryReview(draft);
  const auth = await h.desktop.deliveryIssue({ reviewId: m.reviewId, notBefore: iso(Date.now() + 20000) });
  h.db.exec("UPDATE sources_cursor SET access_tier='local_only' WHERE category='mail'");
  assert.equal((await h.desktop.deliveryList()).find((r) => r.ticket === auth.ticket)?.status, "changed");
  await assert.rejects(h.desktop.deliveryReview(draft));
  assert.equal(h.events.smtpConnections, 0);
});

test("Lite delivery: attachments bind bytes, subject, thread, original sender and checked sent copy", async (t) => {
  const h = await sample(t);
  h.facets.replyDrafts![0].attachmentRefs = [h.fileRef];
  h.save();
  const draftView = await h.desktop.deliveryReview(draft);
  assert.deepEqual(draftView.attachmentNames, [basename(h.file)]);
  const receipt = await h.desktop.deliveryIssue({ reviewId: draftView.reviewId });
  assert.equal(receipt.status, "accepted", receipt.detail);
  assert.equal(h.events.payloads.length, 1);
  const { files } = splitAttachments(h.events.payloads[0]);
  assert.deepEqual(files, [{ name: basename(h.file), bytes: readFileSync(h.file) }]);
  const actual = h.events.sent[0];
  h.events.sent[0] = actual.replace(files[0].bytes.toString("base64"), "eA==");
  await assert.rejects(h.desktop.deliveryVerify(receipt.ticket));
  h.events.sent[0] = actual;
  assert.equal((await h.desktop.deliveryVerify(receipt.ticket)).status, "verified");
  assert.equal(h.applied.length, 1);
  await assert.rejects(h.desktop.deliveryReview(draft), /重复/);
  assert.equal(h.events.payloads.length, 1);
});

test("Lite delivery: attachment changes after native approval abort the SMTP write", async (t) => {
  const h = await sample(t);
  h.facets.replyDrafts![0].attachmentRefs = [h.fileRef];
  h.save();
  const m = await h.desktop.deliveryReview(draft);
  h.events.onData = async () => {
    writeFileSync(h.file, "对方更新了文件");
  };
  const receipt = await h.desktop.deliveryIssue({ reviewId: m.reviewId });
  assert.notEqual(receipt.status, "accepted");
  assert.equal(h.events.payloads.length, 0);
});

test("Lite delivery: persistent one-time permit, crash recovery and no blind replay", async (t) => {
  const h = await sample(t);
  const dir = join(h.root, "journal");
  const authorize = (item: typeof draft) => actionMaterial(h.db, h.access.auth, item);
  const journal = new ActionJournal(dir, h.db);
  const m = authorize(draft);
  const route = hash("route");
  const ticket = journal.handle(
    {
      op: "authorize",
      item: draft,
      route,
      seal: m.seal,
      window: { notBefore: iso(Date.now()), expiresAt: iso(Date.now() + 60000) },
    },
    authorize
  ).receipt!.ticket;
  const args = { ticket, seal: m.seal, route };
  const nonce = journal.handle({ op: "claim", ...args }, authorize).nonce!;
  assert.ok(nonce);
  assert.equal(journal.handle({ op: "claim", ...args }, authorize).nonce, undefined);
  const permit = { op: "permit" as const, nonce, ...args };
  assert.throws(() => journal.handle({ ...permit, nonce: "other" }, authorize));
  assert.equal(journal.handle(permit, authorize).nonce, nonce);
  assert.equal(journal.handle(permit, authorize).nonce, undefined);
  assert.equal(journal.handle({ op: "revoke", ticket }, authorize).receipt?.status, "attempting");
  journal.close();
  const resumed = new ActionJournal(dir, h.db);
  try {
    const receipt = resumed.handle({ op: "list" }, authorize).list![0];
    assert.equal(receipt.status, "unknown");
    assert.doesNotMatch(JSON.stringify(receipt), /@|loopback-secret|统计|nonce/);
    assert.throws(() => resumed.handle({ op: "review", item: draft }, authorize), /重复/);
    const migrated = new ActionJournal(join(h.root, "migrated"), h.db);
    try {
      const guards = resumed.guards();
      assert.equal(guards.length, 2);
      assert.ok(guards.every((key) => /^[a-f0-9]{64}$/.test(key)));
      migrated.importGuards(guards);
      assert.deepEqual(migrated.handle({ op: "list" }, authorize).list, []);
      assert.throws(() => migrated.handle({ op: "review", item: draft }, authorize), /重复/);
    } finally {
      migrated.close();
    }
    assert.equal(h.events.payloads.length, 0);
  } finally {
    resumed.close();
  }
});

test("Lite delivery: a revised wait invalidates only the previous conditional grant", async (t) => {
  const h = await sample(t);
  const set = (condition: string) =>
    h.db
      .prepare(
        "UPDATE work_items SET item_kind='awaiting_other',counterparty_id='lead@example.test',next_steps_json=?"
      )
      .run(JSON.stringify({ condition }));
  set("签字件");
  const view = await h.desktop.deliveryReview(draft);
  assert.equal(view.pendingSubject, "签字件");
  const signed = await h.desktop.deliveryIssue({
    reviewId: view.reviewId,
    onlyIfPending: true,
    notBefore: iso(Date.now() + 60000),
  });
  assert.equal(signed.status, "authorized");
  await assert.rejects(h.desktop.deliveryReview(draft), /重复/);
  set("补充合同");
  const revised = await h.desktop.deliveryReview(draft);
  assert.equal(revised.pendingSubject, "补充合同");
  assert.equal((await h.desktop.deliveryList())[0].status, "changed");
  const next = await h.desktop.deliveryIssue({
    reviewId: revised.reviewId,
    onlyIfPending: true,
    notBefore: iso(Date.now() + 60000),
  });
  h.db.exec("UPDATE work_items SET progress_state='done'");
  assert.equal((await h.desktop.deliveryList()).find((r) => r.ticket === next.ticket)?.status, "changed");
  assert.equal(h.events.smtpConnections, 0);
});

test("Lite delivery: an ambiguous SMTP result can be verified without a second submission", async (t) => {
  const h = await sample(t);
  h.events.response = "250 accepted but truncated";
  const view = await h.desktop.deliveryReview(draft);
  const result = await h.desktop.deliveryIssue({ reviewId: view.reviewId });
  assert.equal(result.status, "unknown");
  assert.equal(h.applied.length, 0);
  await assert.rejects(h.desktop.deliveryReview(draft), /重复/);
  assert.equal((await h.desktop.deliveryVerify(result.ticket)).status, "verified");
  assert.deepEqual(h.applied, [{ cardId: "card1", productId: "reply", revision: 1 }]);
  assert.equal(h.events.payloads.length, 1);
});

for (const backgroundOnly of [false, true])
  test(
    "暂停自动整理保留审阅、预约和定时器，手动更新及完整停止互不混淆，独立后台=" + backgroundOnly,
    async (t) => {
      const { DesktopLoom } = await import("./LoomCoreWorkerTestHarness.js");
      const { setUp } = await import("./fixtures/CoreHarness.js");
      const { controlPulse, resetPulse } = await import("../packages/context-loom/src/core/Pulse.js");
      const clock = setUp(t);
      const original = clock.db.auth;
      const selection = {
        ...original.selection,
        automation: {
          cadence: "manual" as const,
          events: true,
          notifications: false,
          independent: backgroundOnly,
        },
      };
      clock.db.tx(() => {
        const old = clock.db.auth;
        clock.db.set("auth", {
          ...old,
          selection,
          automaticEngine: old.engine,
          revision: old.revision + 1,
        });
        resetPulse(clock.db, clock.now(), old);
      });
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
      const h = await sample(t);
      const rt = { dataDir: h.root, cachedPreferences: {} } as unknown as MainRuntime;
      const loom = new DesktopLoom(rt);
      const calls: string[] = [];
      Object.assign(loom, {
        backgroundOnly,
        authorized: true,
        delivery: h.desktop,
        access: async () => ({ auth: clock.db.auth, enabled: true, options: {} }),
        assistant: {
          cancel: () => {},
          run: async (session: import("../apps/desktop/src/CoreAccess.js").ReadSession, trigger: string) => {
            assert.equal(trigger, "manual");
            if (loom.background.running) await loom.controlBackground("pause");
            assert.equal(session.controller.signal.aborted, false);
            return { status: "completed" };
          },
        },
        refresh: async () =>
          loom["continuity"].sync({
            auth: clock.db.auth,
            enabled: true,
          } as import("../apps/desktop/src/CoreAccess.js").Access),
        connection: {
          call: async (
            op: string,
            command: import("../packages/context-loom/src/core/Pulse.js").PulseCommand
          ) => {
            calls.push(op);
            if (op === "pulse") return controlPulse(clock.pulseHost, command);
            assert.ok(op === "interruptRun" || op === "cancel");
          },
        },
      });
      t.after(() => loom["continuity"].close());
      await loom.refresh();
      const pending = await loom.deliveryReview(draft);
      const file = await loom.deliveryReview(patch);
      const delivery = await loom.deliveryIssue({
        reviewId: file.reviewId,
        notBefore: iso(Date.now() + 60000),
      });
      assert.equal(delivery.status, "authorized");
      await new Promise((resolve) => setImmediate(resolve));
      const timer = h.desktop["timer"];
      assert.ok(timer);
      await loom.controlBackground("pause");
      assert.ok(loom.background.userPaused);
      assert.equal(loom.background.independent, backgroundOnly);
      assert.equal(h.desktop["timer"], timer);
      assert.ok(h.desktop["reviews"].has(pending.reviewId));
      await loom.controlBackground("resume");
      assert.equal(h.desktop["timer"], timer);
      assert.ok(h.desktop["reviews"].has(pending.reviewId));
      assert.equal((await loom.run()).status, "completed");
      assert.ok(loom.background.userPaused);
      assert.equal((await loom.run()).status, "completed");
      assert.equal(calls.filter((c) => c === "interruptRun").length, 1);
      clock.advance(60000);
      t.mock.timers.tick(60000);
      const active = [...h.desktop["active"].values()];
      assert.equal(active.length, 1);
      assert.equal((await active[0].result).status, "verified");
      assert.equal(loom.background.running, false);
      assert.equal(h.applied.length, 1);
      assert.match(readFileSync(h.file, "utf8"), /建议分期/);
      const approval = await loom.deliveryIssue({
        reviewId: pending.reviewId,
        notBefore: iso(Date.now() + 60000),
      });
      assert.equal(approval.status, "authorized");
      await loom.controlBackground("stop");
      assert.equal(
        (await h.desktop.deliveryList()).find((r) => r.ticket === approval.ticket)?.status,
        "revoked"
      );
      assert.equal(h.desktop["reviews"].size, 0);
      assert.equal(h.events.smtpConnections, 0);
    }
  );
