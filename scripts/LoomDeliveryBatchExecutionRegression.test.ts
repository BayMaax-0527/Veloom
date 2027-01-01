import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { type DeliveryAccess, DesktopDelivery } from "../apps/desktop/src/CoreDelivery.js";
import { mailBinding, parseOriginal } from "../apps/desktop/src/CoreMail.js";
import { projectBinding, readProject } from "../apps/desktop/src/CoreSources.js";
import { verifyLitePlan } from "../apps/desktop/src/LiteFile.js";
import { parseRawMimeMessage } from "../apps/desktop/src/MailClient.js";
import {
  type Authorization,
  type Binding,
  check,
  iso,
  key,
  liteOriginalId,
  type Original,
} from "../packages/context-loom/src/core/Contracts.js";
import type {
  DeliveryCommand,
  DeliveryResult,
  WindowSpec,
} from "../packages/context-loom/src/core/DeliveryPrimitives.js";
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
