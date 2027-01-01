import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { DesktopDelivery, type DeliveryAccess } from "../apps/desktop/src/CoreDelivery.js";
import { mailBinding, parseOriginal } from "../apps/desktop/src/CoreMail.js";
import { projectBinding, readProject } from "../apps/desktop/src/CoreSources.js";
import { verifyLitePlan } from "../apps/desktop/src/LiteFile.js";
import { parseRawMimeMessage } from "../apps/desktop/src/MailClient.js";
import {
  check,
  hash,
  iso,
  key,
  liteOriginalId,
  type Authorization,
  type Binding,
  type Original,
} from "../packages/context-loom/src/core/Contracts.js";
import {
  applyPatch,
  fileTarget,
  type DeliveryCommand,
  type DeliveryResult,
  type WindowSpec,
} from "../packages/context-loom/src/core/DeliveryPrimitives.js";
import { dayMs } from "../packages/context-loom/src/core/WindowAging.js";
import { ActionJournal } from "../packages/context-loom/src/lite/ActionJournal.js";
import { actionMaterial } from "../packages/context-loom/src/lite/ActionMaterial.js";
import { LoomLiteDb } from "../packages/context-loom/src/lite/LoomLiteDb.js";
import type {
  DeliveryBatchResult,
  DeliveryReview,
  DeliverySelection,
} from "../packages/shared/src/LoomDelivery.js";
import type { LiteFacets } from "../packages/shared/src/LoomLite.js";
import type { MailAccountConfig } from "../packages/shared/src/OfficeConnectorTypes.js";
import { isolatedRoot, noon, owner, samples } from "./fixtures/CoreSamples.js";
import { deliveryServices } from "./fixtures/DeliveryServices.js";

type SampleHooks = {
  enabled: boolean;
  paused: string[];
  confirms: DeliveryReview[];
  batches: DeliveryReview[][];
  confirm?: (v: DeliveryReview, w: WindowSpec) => Promise<boolean>;
  confirmBatch?: (v: DeliveryReview[], w: WindowSpec) => Promise<boolean>;
  trash?: (p: string) => Promise<void>;
  written?: (p: string) => void;
  before?: (c: DeliveryCommand) => void;
  after?: (c: DeliveryCommand, r: DeliveryResult) => void;
  changed?: () => void;
};

const batchStatuses = (rows: DeliveryBatchResult[]) => rows.map((r) => r.receipt?.status);
function waitForSent(hooks: SampleHooks, events: { payloads: string[] }, label: string) {
  return new Promise<void>((done, fail) => {
    const timer = setTimeout(() => fail(new Error(label)), 3000);
    hooks.changed = () => {
      if (events.payloads.length !== 1) return;
      clearTimeout(timer);
      done();
    };
  });
}

async function deliverySample(t: TestContext, extraHeaders: string[] = [], pair = false) {
  const root = isolatedRoot(t);
  const store = new LoomLiteDb(join(root, "history.sqlite"));
  const { db } = store;
  const journalDir = join(root, "loom-core");
  const { events, account } = await deliveryServices(t, extraHeaders);
  if (pair) {
    const hdr = extraHeaders.length ? extraHeaders.join("\r\n") + "\r\n" : "";
    events.inbox.push(
      `Message-ID: <ask2@example.test>\r\nSubject: 统计二\r\nFrom: peer@example.test\r\nTo: chen@example.test\r\nDate: Mon, 07 Dec 2026 05:30:00 GMT\r\nContent-Type: text/plain; charset=utf-8\r\n${hdr}\r\n${samples.ask}`
    );
  }
  const accounts: MailAccountConfig[] = [account];
  const project = { id: "project1", name: "项目资料", path: join(root, "project") };
  fs.mkdirSync(project.path);
  const guide = "\uFEFF" + samples.guide;
  const path = join(project.path, "说明书.md");
  const basisPath = join(project.path, "依据.md");
  let now = Date.parse(noon);
  fs.writeFileSync(path, guide);
  fs.writeFileSync(basisPath, "评审委员会已批准，本批按15人上报，实名名册仅限内部核对。");
  for (const fp of [path, basisPath]) fs.utimesSync(fp, new Date(now - 5000), new Date(now - 5000));

  const [workspace, inbox, sent] = [
    await projectBinding(project),
    mailBinding(account, "mail"),
    mailBinding(account, "sent"),
  ];
  const bindings = [workspace, inbox, sent];
  const insSrc = db.prepare(
    "INSERT INTO sources_cursor(source_id,category,domain,access_tier,collection_state,last_synced_at,cursor_token) VALUES(?,?,?,'full','active',?,?)"
  );
  for (const b of bindings)
    insSrc.run(b.source, b.category, b.domain, now, JSON.stringify({ fingerprint: b.fingerprint, at: now }));
  const insOrig = db.prepare(
    "INSERT INTO originals(original_id,source_id,domain,external_object,version_stamp,origin_class,actor_id,title,locator,raw_text,metadata_json,occurred_at,observed_at) VALUES(?,?,?,?,?,'direct',?,?,?,?,?,?,?)"
  );
  const ingestOrig = (b: Binding, o: Original) => {
    const id = liteOriginalId(b, o.object, o.version);
    const meta = JSON.stringify({ mail: o.mail, stamp: o.stamp, origin: o.origin });
    const row = [id, b.source, b.domain, o.object, o.version, o.actor, o.title, o.locator, o.text, meta];
    insOrig.run(...row, Date.parse(o.when), now);
    return id;
  };
  const wsRefs = new Map<string, string>();
  for await (const pg of readProject(workspace, project, noon, new AbortController().signal)) {
    assert.deepEqual(pg.gaps, []);
    for (const o of pg.items) wsRefs.set(o.object, ingestOrig(workspace, o));
  }
  const mail1 = parseOriginal(events.inbox[0]!, inbox, "99", 1);
  const mail1Ref = ingestOrig(inbox, mail1);
  const mail2 = pair ? parseOriginal(events.inbox[1]!, inbox, "99", 2) : undefined;
  const mail2Ref = mail2 ? ingestOrig(inbox, mail2) : undefined;
  const [guideRef, basisRef] = [wsRefs.get("说明书.md")!, wsRefs.get("依据.md")!];

  const hooks: SampleHooks = { enabled: true, paused: [], confirms: [], batches: [] };
  const authBox: { current: Authorization } = {
    current: {
      bindings,
      selection: { ...owner, projectIds: [project.id], mailIds: [account.id] },
      revision: 1,
      engine: "test",
    },
  };
  const currentAccess = (): DeliveryAccess => {
    const selection = hooks.paused.length
      ? { ...authBox.current.selection, paused: [...hooks.paused] }
      : { ...authBox.current.selection };
    return {
      enabled: hooks.enabled,
      excludedRoot: "",
      auth: { ...authBox.current, selection },
      options: { selection, projects: [project] },
    };
  };

  const [cardId, patchCardId, draftId, secondDraftId, patchId] = ["c1", "c2", "d1", "d2", "p1"].map((s) =>
    key("delivery-" + s)
  );
  const makeDraft = (id: string, ref: string, recipient: string, subject: string, bodyText: string) => ({
    id,
    revision: 1,
    sourceRef: ref,
    channel: "email" as const,
    recipient,
    subject,
    bodyText,
    dependencies: [{ originalId: ref }, { originalId: basisRef }],
  });
  const mailFacets: LiteFacets = {
    sensitive: "实名名册仅限内部核对",
    replyDrafts: [
      makeDraft(draftId, mail1Ref, mail1.actor, "Re: 统计", "本批确认按15人上报。"),
      ...(mail2 && mail2Ref
        ? [makeDraft(secondDraftId, mail2Ref, mail2.actor, "Re: 统计二", "已同步按15人上报。")]
        : []),
    ],
  };
  const patchFacets: LiteFacets = {
    filePlans: [
      await verifyLitePlan(currentAccess(), db, {
        id: patchId,
        revision: 1,
        fileRef: guideRef,
        intent: { op: "replace_text", before: "# 试点流程", after: "## 试点流程" },
      }),
    ],
  };
  const insWork = db.prepare(
    "INSERT INTO work_items(work_id,item_kind,progress_state,title,created_at,updated_at) VALUES(?,'owner_todo','open',?,?,?)"
  );
  const insCard = db.prepare(
    "INSERT INTO work_cards(card_id,work_id,work_revision,domain,dedupe_key,title,prepared_summary,card_state,citations_json,facets_json,initial_snap_json,created_at,updated_at) VALUES(?,?,1,'work',?,?,'已备好','open',?,?,'{}',?,?)"
  );
  const addCard = (cid: string, wid: string, title: string, cits: string[], facets: LiteFacets) => {
    insWork.run(wid, title, now, now);
    const refs = JSON.stringify(cits.map((originalId) => ({ originalId })));
    insCard.run(cid, wid, cid, title, refs, JSON.stringify(facets), now, now);
  };
  addCard(cardId, "work1", "人才盘点", [basisRef, mail1Ref, ...(mail2Ref ? [mail2Ref] : [])], mailFacets);
  addCard(patchCardId, "work2", "北辰试点", [guideRef], patchFacets);

  const writer = { current: new ActionJournal(journalDir, db, () => now) };
  const material = (sel: DeliverySelection) => {
    const scope = currentAccess();
    check(scope.enabled, "当前授权已停用");
    return actionMaterial(db, scope.auth, sel, now);
  };
  const send = (cmd: DeliveryCommand, target = writer.current) => target.handle(cmd, material);
  const trashArea = join(root, "trashed-original");
  const confirmOne = async (view: DeliveryReview, win: WindowSpec) => {
    hooks.confirms.push(structuredClone(view));
    return hooks.confirm ? hooks.confirm(view, win) : true;
  };
  const confirmBatch = async (views: DeliveryReview[], win: WindowSpec) => {
    hooks.batches.push(structuredClone(views));
    return hooks.confirmBatch ? hooks.confirmBatch(views, win) : true;
  };
  const make = (withBatch = true) =>
    new DesktopDelivery(
      { dataDir: root, configStore: { listMailAccountsWithSecrets: async () => accounts } },
      {
        call: async (_op, cmd) => {
          hooks.before?.(cmd);
          const res = send(cmd);
          hooks.after?.(cmd, res);
          return res;
        },
      },
      async () => currentAccess(),
      confirmOne,
      () => hooks.changed?.(),
      {
        now: () => now,
        written: (v) => hooks.written?.(v),
        trash: async (p) => (hooks.trash ? hooks.trash(p) : fs.renameSync(p, trashArea)),
        ...(withBatch ? { confirmBatch } : {}),
      }
    );
  const desktop = make();
  t.after(async () => {
    await desktop.close();
    writer.current.close();
    store.close();
  });
  const item = (kind: "draft" | "patch" = "draft"): DeliverySelection =>
    kind === "patch"
      ? { id: patchCardId, proposal: patchId, revision: patchFacets.filePlans![0]!.revision }
      : { id: cardId, proposal: draftId, revision: mailFacets.replyDrafts![0]!.revision };
  const edit = (body = "修改后的回信。") => {
    const d = mailFacets.replyDrafts![0]!;
    Object.assign(d, { bodyText: body, edited: true, revision: d.revision + 1 });
    db.prepare("UPDATE work_cards SET facets_json=? WHERE card_id=?").run(JSON.stringify(mailFacets), cardId);
  };
  const issue = async (kind: "draft" | "patch" = "draft", delayMs?: number) => {
    const view = await desktop.deliveryReview(item(kind));
    return desktop.deliveryIssue({
      reviewId: view.reviewId,
      ...(delayMs !== undefined ? { notBefore: iso(now + delayMs) } : {}),
    });
  };
  const h = {
    root,
    journalDir,
    store,
    authBox,
    now: () => now,
    advance: (ms: number) => (now += ms),
    reopen: () => new ActionJournal(journalDir, db, () => now),
    refreshSources: () => {
      const upd = db.prepare("UPDATE sources_cursor SET last_synced_at=?,cursor_token=? WHERE source_id=?");
      for (const b of bindings)
        upd.run(now, JSON.stringify({ fingerprint: b.fingerprint, at: now }), b.source);
    },
  };
  const env = { workspace, inbox, sent, project, path, guide, trashArea, account, accounts };
  const draftIds = pair ? [draftId, secondDraftId] : [draftId];
  return { h, env, desktop, make, writer, send, events, hooks, draftIds, item, edit, issue };
}

test("delivery: original sender and mailbox, one sealed response, targeted sent verification, bounded receipt", async (t) => {
  const { desktop, item, events, hooks, h, edit } = await deliverySample(t);
  const review = await desktop.deliveryReview(item());
  assert.equal(review.target, "lead@example.test");
  assert.equal(review.from, "chen@example.test");
  assert.equal(review.thread, "<ask@example.test>");
  assert.equal(review.subject, "Re: 统计");
  assert.match(review.risk, /实名/);
  assert.match(review.body, /15人/);
  assert.equal(events.smtpConnections, 0);
  const receipt = await desktop.deliveryIssue({ reviewId: review.reviewId });
  assert.deepEqual(hooks.confirms, [review]);
  assert.equal(receipt.status, "accepted");
  assert.equal(receipt.proof, undefined);
  assert.equal(events.smtpConnections, 1);
  assert.deepEqual(events.smtp, [
    "EHLO veloom.local",
    "AUTH",
    "MAIL FROM:<chen@example.test>",
    "RCPT TO:<lead@example.test>",
    "DATA",
  ]);
  assert.equal(events.payloads.length, 1);
  const raw = events.payloads[0]!;
  const parsed = parseRawMimeMessage(raw, 30000, "complete");
  assert.equal(parsed.subject, review.subject);
  assert.equal(parsed.from, review.from);
  assert.equal(parsed.to, review.target);
  assert.equal(parsed.textBody, review.body);
  assert.equal(parsed.messageId, "<veloom." + receipt.ticket + "@example.test>");
  assert.match(raw, /^In-Reply-To: <ask@example\.test>\r?$/m);
  assert.match(raw, /^References: <ask@example\.test>\r?$/m);
  assert.doesNotMatch(raw, /^(?:Cc|Bcc|Reply-To|Content-Disposition):/im);
  assert.ok(!events.imap.some((s) => /^UID SEARCH SINCE|^SELECT|^APPEND|^STORE/.test(s)));
  const verified = await desktop.deliveryVerify(receipt.ticket);
  assert.equal(verified.status, "verified");
  assert.match(verified.proof ?? "", /^[0-9a-f]{64}$/);
  assert.ok(events.imap.includes('UID SEARCH HEADER Message-ID "' + parsed.messageId + '"'));
  assert.deepEqual(await desktop.deliveryList(), [verified]);
  assert.deepEqual(await desktop.deliveryRevoke(receipt.ticket), verified);
  await assert.rejects(desktop.deliveryVerify(receipt.ticket));
  await assert.rejects(desktop.deliveryIssue({ reviewId: review.reviewId }));
  await assert.rejects(desktop.deliveryReview(item()), /重复/);
  edit("改过的回信。");
  await assert.rejects(desktop.deliveryReview(item()), /重复/);
  assert.equal(events.smtpConnections, 1);
  const actionsDb = new DatabaseSync(join(h.journalDir, "actions.sqlite"));
  const stored = String(
    actionsDb.prepare("SELECT data FROM actions WHERE ticket=?").get(receipt.ticket)?.data ?? ""
  );
  actionsDb.close();
  assert.doesNotMatch(stored, /@|loopback-secret|15人|统计|实名|example\.test|回信/);
  assert.doesNotMatch(JSON.stringify(verified), /@|secret|15人|统计|实名|nonce|route|example\.test|回信/);
  assert.ok(!JSON.stringify(h.store.backup()).includes(receipt.ticket));
});

test("delivery: exact reviewed patch preserves BOM, non-target facts and recoverable original", async (t) => {
  const { desktop, item, env, hooks, events } = await deliverySample(t);
  const { path, guide, trashArea, project } = env;
  const review = await desktop.deliveryReview(item("patch"));
  assert.equal(review.target, path);
  assert.equal(review.body, "− # 试点流程\n+ ## 试点流程");
  const written: string[] = [];
  hooks.written = (v) => written.push(v);
  const receipt = await desktop.deliveryIssue({ reviewId: review.reviewId });
  assert.equal(receipt.status, "verified");
  assert.ok(receipt.proof);
  assert.equal(fs.readFileSync(path, "utf8"), guide.replace("# 试点流程", "## 试点流程"));
  assert.equal(fs.readFileSync(join(trashArea, "说明书.md"), "utf8"), guide);
  assert.deepEqual(written, [path]);
  assert.ok(!fs.readdirSync(project.path).some((name) => name.startsWith(".veloom-original")));
  await assert.rejects(desktop.deliveryReview(item("patch")), /重复/);
  assert.equal(events.smtpConnections, 0);
  assert.equal(events.imapConnections, 0);
});

test("delivery: renderer cannot supply a command, address, body, attachment or receipt and native cancellation consumes review", async (t) => {
  const { desktop, item, hooks, events } = await deliverySample(t);
  const input = item();
  for (const [k, v] of Object.entries({
    op: "claim",
    to: "third@example.test",
    body: "new",
    path: "../elsewhere",
    attachments: ["private"],
    risk: "",
    revision: 0,
    proposal: "not-a-proposal",
  }))
    await assert.rejects(desktop.deliveryReview({ ...input, [k]: v } as DeliverySelection));
  const review = await desktop.deliveryReview(input);
  const original = structuredClone(review);
  const { reviewId } = review;
  for (const [k, v] of Object.entries({
    command: "shell",
    target: "replace",
    body: "replace",
    nonce: "pretend",
    approved: true,
    ticket: reviewId,
  }))
    await assert.rejects(desktop.deliveryIssue({ reviewId, [k]: v } as never));
  review.body = "tamper";
  review.target = "other@example.test";
  review.item.revision++;
  hooks.confirm = async () => false;
  await assert.rejects(desktop.deliveryIssue({ reviewId }), /取消/);
  assert.deepEqual(hooks.confirms, [original]);
  await assert.rejects(desktop.deliveryIssue({ reviewId }), /重新/);
  await assert.rejects(desktop.deliveryRevoke(reviewId));
  await assert.rejects(desktop.deliveryVerify("invalid"));
  assert.deepEqual(await desktop.deliveryList(), []);
  assert.equal(events.smtpConnections, 0);
});

test("delivery: review and signed deadlines are enforced, no silent extension, revoked future work never runs", async (t) => {
  const { desktop, item, h, issue, hooks, events } = await deliverySample(t);
  const first = await desktop.deliveryReview(item());
  h.advance(5 * 60000);
  await assert.rejects(desktop.deliveryIssue({ reviewId: first.reviewId }), /过期/);
  const cur = h.now();
  for (const invalid of [
    { expiresAt: iso(cur) },
    { expiresAt: iso(cur + dayMs + 1) },
    { notBefore: iso(cur + dayMs) },
    { notBefore: iso(cur + 60000), expiresAt: iso(cur + 60000) },
    { notBefore: iso(cur - 600000) },
    { expiresAt: "2026-12-08" },
    { expiresAt: "not-a-date" },
  ]) {
    const { reviewId } = await desktop.deliveryReview(item());
    await assert.rejects(desktop.deliveryIssue({ reviewId, ...invalid }));
  }
  assert.deepEqual(hooks.confirms, []);
  const authorized = await issue("draft", 60000);
  assert.equal(authorized.status, "authorized");
  assert.equal(authorized.notBefore, iso(cur + 60000));
  assert.equal(authorized.expiresAt, iso(cur + 660000));
  await assert.rejects(desktop.deliveryReview(item()), /重复/);
  assert.equal((await desktop.deliveryRevoke(authorized.ticket)).status, "revoked");
  const expiredAuth = await issue("draft", 60000);
  h.advance(660000);
  assert.equal(
    (await desktop.deliveryList()).find((r) => r.ticket === expiredAuth.ticket)?.status,
    "expired"
  );
  const third = await issue("draft", 60000);
  await desktop.invalidate();
  assert.equal((await desktop.deliveryRevoke(third.ticket)).status, "revoked");
  assert.equal(events.smtpConnections, 0);
  assert.equal(events.imapConnections, 0);
});

test("delivery: stale revisions, a cancelled or superseded native confirmation and an edited disclosure require new review", async (t) => {
  const { desktop, hooks, item, edit, issue, events } = await deliverySample(t);
  const pending = await desktop.deliveryReview(item());
  edit("机密，请按适用范围查阅。");
  await assert.rejects(desktop.deliveryIssue({ reviewId: pending.reviewId }));
  assert.equal(hooks.confirms.length, 0);
  const newer = await desktop.deliveryReview(item());
  assert.match(newer.risk, /保密/);
  hooks.confirm = async () => {
    edit("签发时改了正文。");
    return true;
  };
  await assert.rejects(desktop.deliveryIssue({ reviewId: newer.reviewId }));
  hooks.confirm = async () => {
    await desktop.invalidate();
    return true;
  };
  await assert.rejects(issue(), /撤回/);
  assert.deepEqual(await desktop.deliveryList(), []);
  assert.equal(events.smtpConnections, 0);
});

test("delivery: a paused sender, sent folder or cited file blocks review, submission and readback before any connection", async (t) => {
  const { desktop, hooks, item, issue, events, env } = await deliverySample(t);
  const all = [env.workspace, env.inbox, env.sent];
  for (const b of all) {
    hooks.paused = [b.source];
    await assert.rejects(desktop.deliveryReview(item()), /暂停/);
    hooks.paused = [];
    hooks.after = (cmd) => {
      if (cmd.op === "authorize") hooks.paused = [b.source];
    };
    assert.equal((await issue()).status, "changed");
    assert.equal(events.imapConnections, 0);
    assert.equal(events.smtpConnections, 0);
  }
  hooks.after = undefined;
  hooks.paused = [];
  const sentReceipt = await issue();
  assert.equal(sentReceipt.status, "accepted");
  const baseline = events.imapConnections;
  for (const b of all) {
    hooks.paused = [b.source];
    await assert.rejects(desktop.deliveryVerify(sentReceipt.ticket), /暂停/);
    assert.equal(events.imapConnections, baseline);
  }
  hooks.enabled = false;
  assert.deepEqual(await desktop.deliveryList(), []);
  await assert.rejects(desktop.deliveryVerify(sentReceipt.ticket));
  assert.equal(events.imapConnections, baseline);
});

test("delivery: refuse an unrecognized sender route, changed approval, new response, wrong UID or changed mailbox version", async (t) => {
  const { env, hooks, item, desktop, events, issue } = await deliverySample(t);
  const { account, accounts, project } = env;
  accounts.unshift({ ...account, id: "other", username: "someone@example.test" });
  const review = await desktop.deliveryReview(item());
  const port = account.smtpPort;
  account.smtpPort = account.imapPort;
  await assert.rejects(desktop.deliveryIssue({ reviewId: review.reviewId }));
  account.smtpPort = port;
  account.enabled = false;
  await assert.rejects(desktop.deliveryReview(item()));
  account.enabled = true;
  accounts.push({ ...account });
  await assert.rejects(desktop.deliveryReview(item()));
  accounts.pop();
  const initial = events.inbox[0]!;
  const mutations: Array<[() => void, () => void]> = [
    [
      () => (events.inbox[0] = initial.replace("lead@example.test", "changed@example.test")),
      () => (events.inbox[0] = initial),
    ],
    [() => events.validity++, () => events.validity--],
    [() => (events.wrongUid = true), () => (events.wrongUid = false)],
    [() => (events.specialSent = false), () => (events.specialSent = true)],
    [() => events.sent.push("In-Reply-To: <ask@example.test>\r\n\r\n新回复"), () => events.sent.pop()],
  ];
  for (const [mutate, restore] of mutations) {
    mutate();
    assert.equal((await issue()).status, "changed");
    restore();
  }
  fs.writeFileSync(join(project.path, "依据.md"), "批准依据已修订");
  assert.equal((await issue()).status, "changed");
  hooks.enabled = false;
  await assert.rejects(desktop.deliveryReview(item()));
  assert.equal(events.smtpConnections, 0);
});

for (const header of [
  "Reply-To: third@example.test",
  "Sender: third@example.test",
  "Reply-To: lead@example.test, secondary@example.test",
]) {
  test("delivery: reject conflicting original identity " + header.split(":")[0], async (t) => {
    const { events, issue } = await deliverySample(t, [header]);
    assert.equal((await issue()).status, "changed");
    assert.equal(events.smtpConnections, 0);
  });
}

for (const response of [
  "",
  "250 accepted but truncated",
  "250 ambiguous\r\n250 duplicate\r\n",
  "550 private-remote-message\r\n",
]) {
  test(
    "delivery: no replay after " +
      (response.startsWith("550") ? "SMTP refusal" : "lost or ambiguous acceptance"),
    async (t) => {
      const { desktop, events, issue, writer, h, item } = await deliverySample(t);
      events.response = response;
      const result = await issue();
      const refused = response.startsWith("550");
      assert.equal(result.status, refused ? "rejected" : "unknown");
      assert.doesNotMatch(JSON.stringify(result), /private-remote-message|loopback-secret/);
      writer.current.close();
      writer.current = h.reopen();
      assert.deepEqual(await desktop.deliveryList(), [result]);
      await assert.rejects(desktop.deliveryReview(item()), /重复/);
      if (refused) await assert.rejects(desktop.deliveryVerify(result.ticket));
      else {
        const actual = events.sent[0]!;
        for (const tampered of [
          actual.replace("lead@example.test", "third@example.test"),
          actual.replace("chen@example.test", "other@example.test"),
          actual.replace(/^Subject: .+$/m, "Subject: different"),
          actual.replace(/^In-Reply-To: .+$/m, "In-Reply-To: <other@example.test>"),
          actual.replace(/(?:\r\n){2}[\s\S]*$/, "\r\n\r\nYQ=="),
          "Cc: third@example.test\r\n" + actual,
          "Subject: hidden\r\n" + actual,
          "Content-Disposition: attachment\r\n" + actual,
        ]) {
          events.sent[0] = tampered;
          await assert.rejects(desktop.deliveryVerify(result.ticket));
          assert.equal((await desktop.deliveryList())[0]!.status, "unknown");
        }
        events.sent.length = 0;
        await assert.rejects(desktop.deliveryVerify(result.ticket));
        events.sent.push(actual, actual);
        await assert.rejects(desktop.deliveryVerify(result.ticket));
        events.sent.pop();
        assert.equal((await desktop.deliveryVerify(result.ticket)).status, "verified");
      }
      assert.equal(events.smtpConnections, 1);
      assert.equal(events.payloads.length, 1);
    }
  );
}

for (const at of ["reply", "edit", "swap", "paused", "revoke", "expire", "plugin", "permit"] as const) {
  test("delivery: stop before SMTP body when waiting for DATA and interrupted by " + at, async (t) => {
    const { desktop, events, issue, edit, hooks, env, h } = await deliverySample(t);
    if (at === "permit") hooks.before = (cmd) => cmd.op === "permit" && edit();
    events.onData = async () => {
      if (at === "reply") events.sent.push("In-Reply-To: <ask@example.test>\r\n\r\n新回复");
      if (at === "edit") edit();
      if (at === "swap") env.account.smtpPort = env.account.imapPort;
      if (at === "paused") hooks.paused = [env.sent.source];
      if (at === "revoke") await desktop.deliveryRevoke((await desktop.deliveryList())[0]!.ticket);
      if (at === "expire") h.advance(11 * 60000);
      if (at === "plugin") await desktop.invalidate();
    };
    const receipt = await issue();
    assert.equal(events.smtpConnections, 1);
    assert.equal(events.payloads.length, 0);
    if (at === "revoke" || at === "plugin") assert.equal(receipt.status, "revoked");
    else if (at === "expire") assert.equal(receipt.status, "expired");
    else if (at === "permit" || at === "edit") assert.equal(receipt.status, "changed");
    else assert.ok(["rejected", "changed"].includes(receipt.status));
    assert.deepEqual(await desktop.deliveryList(), [receipt]);
  });
}

test("delivery: after irreversible boundary withdrawal never claims an action was stopped, and a lost finish is not replayed", async (t) => {
  const { desktop, issue, events, hooks, writer, h, send, item } = await deliverySample(t);
  const selected = item();
  hooks.before = (cmd) => {
    if (cmd.op === "finish") throw new Error("simulated writer exit");
  };
  await assert.rejects(issue(), /simulated/);
  assert.equal(events.payloads.length, 1);
  const receipt = (await desktop.deliveryList())[0]!;
  assert.equal(receipt.status, "attempting");
  assert.equal((await desktop.deliveryRevoke(receipt.ticket)).status, "attempting");
  await desktop.close();
  writer.current.close();
  const reopened = h.reopen();
  try {
    assert.equal(send({ op: "list" }, reopened).list?.[0]?.status, "unknown");
    assert.equal(send({ op: "prepare", ticket: receipt.ticket }, reopened).receipt?.status, "unknown");
    assert.throws(() => send({ op: "review", item: selected }, reopened), /重复/);
  } finally {
    reopened.close();
  }
  assert.equal(events.smtpConnections, 1);
});

test("delivery: claim and permit are atomic single-use transitions and crash before permit is conservatively unresolved", async (t) => {
  const { issue, writer, h, send, events, item } = await deliverySample(t);
  const { ticket } = await issue("draft", 60000);
  assert.equal(send({ op: "prepare", ticket }).material, undefined);
  h.advance(60000);
  const prepared = send({ op: "prepare", ticket });
  const [seal, route] = [prepared.material!.seal, prepared.route!];
  const nonce = send({ op: "claim", ticket, seal, route }).nonce!;
  assert.ok(nonce);
  assert.equal(send({ op: "claim", ticket, seal, route }).nonce, undefined);
  assert.throws(() => send({ op: "permit", ticket, seal, route, nonce: "other" }));
  assert.equal(
    send({ op: "finish", ticket, nonce: "other", status: "accepted" }).receipt?.status,
    "attempting"
  );
  writer.current.close();
  const restarted = h.reopen();
  try {
    assert.equal(send({ op: "permit", ticket, seal, route, nonce }, restarted).receipt?.status, "unknown");
    assert.throws(() => send({ op: "review", item: item() }, restarted), /重复/);
  } finally {
    restarted.close();
  }
  assert.equal(events.smtpConnections, 0);
});

test("delivery: duplicate submission permit absent and a mismatched output cannot be verified", async (t) => {
  const { desktop, issue, send, events, hooks } = await deliverySample(t);
  let duplicate = false;
  hooks.after = (command, result) => {
    if (command.op !== "permit") return;
    assert.ok(result.nonce);
    assert.equal(send(command).nonce, undefined);
    duplicate = true;
  };
  hooks.before = (command) => {
    if (command.op === "finish") command.result = hash("other");
  };
  const receipt = await issue();
  assert.ok(duplicate);
  assert.equal(receipt.status, "unknown");
  const v = send({ op: "verification", ticket: receipt.ticket }).verification!;
  assert.throws(() => send({ op: "verified", ticket: v.ticket, result: v.output, route: hash("other") }));
  assert.throws(() => send({ op: "verified", ticket: v.ticket, result: hash("other"), route: v.route }));
  assert.equal((await desktop.deliveryVerify(receipt.ticket)).status, "verified");
  assert.equal(events.payloads.length, 1);
});

test("delivery: pending window survives restart, starts once and sends once even with concurrent wake-up calls", async (t) => {
  const { desktop, issue, writer, h, events, make, hooks } = await deliverySample(t);
  const receipt = await issue("draft", 60000);
  assert.equal(receipt.status, "authorized");
  await desktop.close();
  h.advance(60000);
  writer.current.close();
  writer.current = h.reopen();
  const resumed = make();
  const complete = waitForSent(hooks, events, "window never woke");
  resumed.start();
  resumed.start();
  await complete;
  assert.equal(events.smtpConnections, 1);
  assert.equal(events.payloads.length, 1);
  const [result] = await resumed.deliveryList();
  assert.equal(result!.status, "accepted");
  assert.equal(result!.ticket, receipt.ticket);
  await resumed.close();
});

test("delivery: strict file diff never changes facts, applies an ambiguous match, or accepts a path from the renderer", async (t) => {
  for (const bad of [
    "− 12人\n+ 15人",
    "− # A\n+ ## A\n+ ### A",
    "− 2*3\n+ 23",
    "− 1 2\n+ 12",
    "− >12人\n+ 12人",
  ])
    assert.throws(() => fileTarget(bad));
  assert.throws(() => applyPatch("aa", { before: "a", after: "b" }));
  assert.throws(() => applyPatch("unrelated", { before: "a phrase", after: "a new phrase" }));
  assert.deepEqual(fileTarget("− 汇总\n+ **汇总**"), { before: "汇总", after: "**汇总**" });
  const { desktop, item, env } = await deliverySample(t);
  const { path, guide, project } = env;
  const review = await desktop.deliveryReview(item("patch"));
  await assert.rejects(desktop.deliveryIssue({ ...review, target: join(project.path, "依据.md") } as never));
  fs.writeFileSync(path, "其他编辑");
  await assert.rejects(desktop.deliveryIssue({ reviewId: review.reviewId }));
  assert.notEqual(fs.readFileSync(path, "utf8"), guide);
  assert.equal(fs.readFileSync(path, "utf8"), "其他编辑");
});

for (const kind of ["file", "symlink", "hardlink", "post-permit"] as const) {
  test("delivery: concurrent " + kind + " replacement must remain untouched", async (t) => {
    const { issue, env, hooks, h } = await deliverySample(t);
    const { path, guide, project } = env;
    const [alternate, saved] = [join(h.root, "other.md"), join(h.root, "saved.md")];
    fs.writeFileSync(alternate, "并发新版本");
    let symlinkSkipped = false;
    hooks.after = (cmd) => {
      if (cmd.op !== (kind === "post-permit" ? "permit" : "authorize")) return;
      fs.renameSync(path, saved);
      if (kind === "symlink") {
        try {
          fs.symlinkSync(alternate, path);
        } catch (err) {
          if (process.platform === "win32" && /^(EPERM|EACCES)$/.test(`${(err as { code?: string }).code}`)) {
            symlinkSkipped = true;
            return fs.renameSync(saved, path);
          }
          throw err;
        }
      } else if (kind === "hardlink") fs.linkSync(alternate, path);
      else fs.writeFileSync(path, "并发新版本");
    };
    const receipt = await issue("patch");
    if (symlinkSkipped) return t.skip("symlink requires elevation on Windows");
    assert.equal(receipt.status, kind === "post-permit" ? "unknown" : "changed");
    assert.equal(fs.readFileSync(path, "utf8"), "并发新版本");
    assert.equal(fs.readFileSync(alternate, "utf8"), "并发新版本");
    assert.equal(fs.readFileSync(saved, "utf8"), guide);
    assert.ok(!fs.readdirSync(project.path).some((name) => name.startsWith(".veloom-original")));
  });
}

test("delivery: trash failure retains deterministic original, read-only reconciliation accepts only the exact result", async (t) => {
  const { issue, env, hooks, desktop, item } = await deliverySample(t);
  const { path, guide, project } = env;
  hooks.trash = async () => {
    throw new Error("trash currently unavailable");
  };
  const receipt = await issue("patch");
  assert.equal(receipt.status, "unknown");
  assert.match(receipt.detail, /原位置核对/);
  const saved = join(project.path, ".veloom-original-" + receipt.ticket, "说明书.md");
  assert.equal(fs.readFileSync(saved, "utf8"), guide);
  const expected = guide.replace("# 试点流程", "## 试点流程");
  assert.equal(fs.readFileSync(path, "utf8"), expected);
  fs.writeFileSync(path, "成品已再次改变");
  await assert.rejects(desktop.deliveryVerify(receipt.ticket));
  assert.equal(fs.readFileSync(path, "utf8"), "成品已再次改变");
  await assert.rejects(desktop.deliveryReview(item("patch")), /重复/);
  fs.writeFileSync(path, expected.slice(1));
  await assert.rejects(desktop.deliveryVerify(receipt.ticket));
  fs.writeFileSync(path, expected);
  assert.equal((await desktop.deliveryVerify(receipt.ticket)).status, "verified");
  assert.equal(fs.readFileSync(saved, "utf8"), guide);
});

test("delivery: revocation limits stored metadata without releasing an earlier attempt for duplicate delivery", async (t) => {
  const { issue, desktop, h, item, send } = await deliverySample(t);
  const first = await issue();
  assert.equal(first.status, "accepted");
  assert.equal((await desktop.deliveryVerify(first.ticket)).status, "verified");
  const patch = item("patch");
  const m = send({ op: "review", item: patch }).material!;
  const window = { notBefore: iso(h.now()), expiresAt: iso(h.now() + 60000) };
  for (let i = 0; i < 135; i++) {
    const row = send({ op: "authorize", item: patch, window, route: hash("route"), seal: m.seal });
    assert.equal(send({ op: "revoke", ticket: row.receipt!.ticket }).receipt?.status, "revoked");
  }
  const list = await desktop.deliveryList();
  assert.ok(list.length <= 129);
  assert.ok(list.some((e) => e.ticket === first.ticket));
  const staleDraft = item();
  await assert.rejects(desktop.deliveryReview(staleDraft), /重复/);
  h.advance(31 * dayMs + 1);
  await assert.rejects(desktop.deliveryReview(staleDraft));
  assert.ok(!(await desktop.deliveryList()).some((e) => e.ticket === first.ticket));
  h.refreshSources();
  await assert.rejects(desktop.deliveryReview(staleDraft), /重复/);
});

async function paired(t: TestContext) {
  const sample = await deliverySample(t, [], true);
  const chosen = sample.item();
  assert.equal(sample.draftIds.length, 2);
  const views = await Promise.all(
    sample.draftIds.map((proposal) => sample.desktop.deliveryReview({ ...chosen, proposal }))
  );
  return { ...sample, views, reviewIds: views.map((v) => v.reviewId) };
}

test("delivery batch: one native review, each original recipient has a separate attempt and verified receipt", async (t) => {
  const { desktop, views, reviewIds, hooks, events } = await paired(t);
  const rows = await desktop.deliveryBatch({ reviewIds });
  assert.deepEqual(hooks.batches, [views]);
  assert.deepEqual(hooks.confirms, []);
  assert.deepEqual(
    rows.map((r) => r.reviewId),
    reviewIds
  );
  assert.deepEqual(batchStatuses(rows), ["accepted", "accepted"]);
  assert.notEqual(rows[0]!.receipt!.ticket, rows[1]!.receipt!.ticket);
  assert.equal(events.smtpConnections, 2);
  assert.deepEqual(
    events.payloads.map((raw) => parseRawMimeMessage(raw).to),
    views.map((v) => v.target)
  );
  assert.notEqual(views[0]!.target, views[1]!.target);
  for (const row of rows)
    assert.equal((await desktop.deliveryVerify(row.receipt!.ticket)).status, "verified");
  const again = await desktop.deliveryBatch({ reviewIds });
  assert.ok(again.every((row) => row.error && !row.receipt));
  assert.equal(events.smtpConnections, 2);
});

test("delivery batch: cross-matter, repeated, malformed and unsupported requests cannot open a confirmation", async (t) => {
  const { desktop, item, reviewIds, hooks, events, make } = await paired(t);
  const other = await desktop.deliveryReview(item("patch"));
  const duplicate = await desktop.deliveryReview(item());
  await assert.rejects(desktop.deliveryBatch({ reviewIds, body: "改写内容" } as never));
  await assert.rejects(desktop.deliveryBatch({ reviewIds: [] }));
  await assert.rejects(desktop.deliveryBatch({ reviewIds: [...reviewIds, other.reviewId] }));
  await assert.rejects(desktop.deliveryBatch({ reviewIds: [...reviewIds, duplicate.reviewId] }));
  await assert.rejects(desktop.deliveryBatch({ reviewIds: [...reviewIds, reviewIds[0]!] }));
  await assert.rejects(make(false).deliveryBatch({ reviewIds }), /不支持/);
  assert.equal(hooks.batches.length, 0);
  assert.equal(events.smtpConnections, 0);
});

test("delivery batch: one cancellation consumes every token and a changed native view cannot substitute payloads", async (t) => {
  const { desktop, reviewIds, hooks, events } = await paired(t);
  hooks.confirmBatch = async (views) => {
    views[0]!.target = "replacement@example.test";
    await assert.rejects(desktop.deliveryIssue({ reviewId: views[1]!.reviewId }), /上一项/);
    return false;
  };
  for (let pass = 0; pass < 2; pass++) {
    const rows = await desktop.deliveryBatch({ reviewIds });
    assert.ok(rows.every((row) => row.error && !row.receipt));
  }
  assert.equal(hooks.batches.length, 1);
  assert.deepEqual(await desktop.deliveryList(), []);
  assert.equal(events.smtpConnections, 0);
});

test("delivery batch: signing checks each deadline again after one confirmation, only the live item is sent", async (t) => {
  const { desktop, views, h, hooks, events } = await paired(t);
  h.advance(4 * 60000);
  const second = await desktop.deliveryReview(views[1]!.item);
  hooks.confirmBatch = async (items, window) => {
    items[1]!.target = "forged@example.test";
    items[1]!.body = "forged";
    h.advance(61000);
    window.expiresAt = iso(h.now() - 1);
    return true;
  };
  const rows = await desktop.deliveryBatch({ reviewIds: [views[0]!.reviewId, second.reviewId] });
  assert.deepEqual(hooks.batches, [[views[0]!, second]]);
  assert.ok(rows[0]!.error && !rows[0]!.receipt);
  assert.equal(rows[1]!.receipt?.status, "accepted");
  assert.equal(events.smtpConnections, 1);
  assert.equal(parseRawMimeMessage(events.payloads[0]!).to, second.target);
  assert.equal(parseRawMimeMessage(events.payloads[0]!).textBody, second.body);
});

test("delivery batch: a newer reply invalidates only that target after signing", async (t) => {
  const { desktop, views, reviewIds, hooks, events } = await paired(t);
  hooks.confirmBatch = async () => {
    events.sent.push("In-Reply-To: " + views[0]!.thread + "\r\n\r\n新回复");
    return true;
  };
  const rows = await desktop.deliveryBatch({ reviewIds });
  assert.deepEqual(hooks.batches, [views]);
  assert.deepEqual(batchStatuses(rows), ["changed", "accepted"]);
  assert.equal(events.smtpConnections, 1);
  assert.equal(parseRawMimeMessage(events.payloads[0]!).to, views[1]!.target);
});

test("delivery batch: one unknown outcome does not block a sibling or trigger an automatic retry", async (t) => {
  const { desktop, reviewIds, events } = await paired(t);
  events.onData = async () => {
    events.response = events.payloads.length ? "250 accepted\r\n" : "";
  };
  const rows = await desktop.deliveryBatch({ reviewIds });
  assert.deepEqual(batchStatuses(rows), ["unknown", "accepted"]);
  assert.equal((await desktop.deliveryVerify(rows[0]!.receipt!.ticket)).status, "verified");
  assert.equal(events.smtpConnections, 2);
  assert.equal(events.payloads.length, 2);
});

test("delivery batch: future approvals are independently revocable and a revoked ticket stays stopped on resume", async (t) => {
  const { desktop, reviewIds, h, events, hooks, make } = await paired(t);
  const rows = await desktop.deliveryBatch({ reviewIds, notBefore: iso(h.now() + 60000) });
  assert.deepEqual(batchStatuses(rows), ["authorized", "authorized"]);
  assert.equal(events.smtpConnections, 0);
  await desktop.deliveryRevoke(rows[0]!.receipt!.ticket);
  await desktop.close();
  h.advance(60000);
  const resumed = make();
  const complete = waitForSent(hooks, events, "batch window never woke");
  resumed.start();
  await complete;
  const receipts = await resumed.deliveryList();
  assert.equal(receipts.find((r) => r.ticket === rows[0]!.receipt!.ticket)?.status, "revoked");
  assert.equal(receipts.find((r) => r.ticket === rows[1]!.receipt!.ticket)?.status, "accepted");
  assert.equal(events.smtpConnections, 1);
  await resumed.close();
});

test("delivery: the writer independently checks paused permissions, unknown sources and misleading text", async (t) => {
  const { send, hooks, h, env, desktop, item, events, edit } = await deliverySample(t);
  const auth = h.authBox.current;
  const reviewed = item();
  for (const source of [env.inbox.source, env.sent.source, env.workspace.source]) {
    hooks.paused = [source];
    assert.throws(() => send({ op: "review", item: reviewed }), /暂停/);
  }
  hooks.paused = [];
  const unknown = structuredClone(auth);
  Object.assign(unknown.bindings.find((b) => b.source === env.workspace.source)!, { category: "unverified" });
  h.authBox.current = unknown;
  await assert.rejects(desktop.deliveryReview(reviewed));
  h.authBox.current = auth;
  edit("请改用\u202e新的回复范围");
  await assert.rejects(desktop.deliveryReview(item()));
  assert.equal(events.imapConnections, 0);
  assert.equal(events.smtpConnections, 0);
});

test("delivery: original changed after review, no SMTP envelope is opened for a fresh account route", async (t) => {
  const { hooks, issue, env, events } = await deliverySample(t);
  hooks.after = (command) => {
    if (command.op === "claim") env.account.smtpPort = env.account.imapPort;
  };
  assert.equal((await issue()).status, "rejected");
  assert.equal(events.smtpConnections, 0);
  assert.equal(events.payloads.length, 0);
});
