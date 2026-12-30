import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  ActionJournal,
  ActionMandates,
  actionMaterial,
  applyHunksPatch,
  applyPatch,
  assertRecipientWithinBoundary,
  bodyWarning,
  calendarEventOutputHash,
  createMandateSignatures,
  type DeliveryAuthorization,
  type DeliveryFacets,
  type DeliveryIO,
  type DeliveryMaterial,
  type DeliverySelection,
  deliveryGuards,
  deliveryKeys,
  deliveryOriginalEvent,
  deliveryOriginalId,
  destination,
  disclosure,
  executeWithActionJournal,
  fileMaterial,
  fileTarget,
  guardedDelivery,
  type MailMandate,
  type Mandate,
  mailAddress,
  mandateEvidence,
  mandateFile,
  mandateFileAuditSignature,
  mandateFilePatchSignature,
  mandateMailAuditSignature,
  mandateMailDraftSignature,
  mandateMaterial,
  mandateReader,
  missedMandateNoticeSignature,
  normalizeAndValidateCc,
  ownerProhibitsMail,
  principalProhibitsChannel,
  restoreDeliveryGuards,
  reviewFile,
  reviewMandate,
  standaloneRecipient,
  standaloneSnapshot,
  type TransportAdapterPort,
  temporaryWatchCheckSignature,
  validateMandate,
  verifyWithActionJournal,
} from "../src/delivery/Index.js";
import { compileSignatureRequest, hash, iso, runSignature } from "../src/ldce/Index.js";
import {
  createNodeSqliteDriver,
  type FileDisposalPort,
  initMemoryCoreSchema,
  type SyncSqliteDriver,
} from "../src/storage/Index.js";

const NOW = Date.parse("2026-12-30T10:00:00.000Z");

function makeTempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "loomer-delivery-test-"));
  t.after(() => {
    if (process.platform === "darwin" && existsSync("/usr/bin/trash") && existsSync(dir)) {
      try {
        execFileSync("/usr/bin/trash", [dir], { stdio: "ignore" });
      } catch {
        // best-effort temp cleanup
      }
    }
  });
  return dir;
}

function makeMat(
  overrides: Partial<DeliveryMaterial> = {},
  item: DeliverySelection = { id: "a".repeat(32), revision: 1, proposal: "b".repeat(32) }
): DeliveryMaterial {
  const action = overrides.action ?? hash("webhook-action", item.id, item.proposal);
  const dest = overrides.destination ?? hash("webhook-dest", "https://hooks.acme.example/v1/notify");
  const body = overrides.body ?? "Deployment #42 succeeded for tenant:acme.";
  const output = overrides.output ?? hash("webhook-output", action, body);
  const base: Omit<DeliveryMaterial, "seal"> = {
    item,
    kind: "draft",
    title: "Notify webhook endpoint",
    target: "https://hooks.acme.example/v1/notify",
    from: "deploy-bot",
    subject: "Deployment #42",
    body,
    risk: "",
    source: "webhook:prod",
    origin: "orig-1",
    grant: 1,
    action,
    output,
    destination: dest,
    refs: [],
    ...overrides,
  };
  return { ...base, seal: overrides.seal ?? hash("seal", base) };
}

function authTicket(
  journal: ActionJournal,
  mat: DeliveryMaterial,
  route: string,
  notBefore = NOW,
  expiresAt = NOW + 3_600_000,
  resolver: (sel: DeliverySelection) => DeliveryMaterial = () => mat
): string {
  const res = journal.handle(
    {
      op: "authorize",
      item: mat.item,
      seal: mat.seal,
      route,
      window: { notBefore: iso(notBefore), expiresAt: iso(expiresAt) },
    },
    resolver
  );
  assert.equal(res.receipt?.status, "authorized");
  return res.receipt!.ticket;
}

function initHistory(driver: SyncSqliteDriver) {
  initMemoryCoreSchema(driver);
  driver.exec(`
    CREATE TABLE IF NOT EXISTS agent_turns (
      turn_id TEXT PRIMARY KEY NOT NULL, domain TEXT NOT NULL, role TEXT NOT NULL,
      content_md TEXT NOT NULL, focused_card_id TEXT, citations_json TEXT NOT NULL DEFAULT '[]',
      execution_json TEXT NOT NULL DEFAULT '{"status":"completed"}', unread INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS work_items (
      work_id TEXT PRIMARY KEY NOT NULL, domain TEXT NOT NULL, item_kind TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1, progress_state TEXT NOT NULL DEFAULT 'open',
      counterparty_id TEXT NOT NULL DEFAULT '', title TEXT NOT NULL, next_steps_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS work_cards (
      card_id TEXT PRIMARY KEY NOT NULL, turn_id TEXT, work_id TEXT, work_revision INTEGER,
      domain TEXT NOT NULL, title TEXT NOT NULL, card_state TEXT NOT NULL DEFAULT 'open',
      citations_json TEXT NOT NULL DEFAULT '[]', facets_json TEXT NOT NULL DEFAULT '{}',
      initial_snap_json TEXT NOT NULL DEFAULT '{}'
    );
  `);
}

function seedTenant(
  driver: SyncSqliteDriver,
  ns: string,
  account: string,
  projectLabel: string,
  principalId: string,
  rules = ""
): DeliveryAuthorization {
  const mailFp = hash("fp-mail", ns);
  const wsFp = hash("fp-ws", ns);
  const auth: DeliveryAuthorization = {
    revision: 1,
    engine: "openai/gpt-5",
    automaticEngine: "openai/gpt-5",
    selection: {
      name: "Principal",
      role: "Owner",
      rules,
      principal: { id: principalId, displayName: "Principal", role: "Owner" },
      automation: { cadence: "daily", events: true, independent: true, notifications: true },
    },
    bindings: [
      { source: `mail:${ns}`, category: "mail", label: "Mail", account, domain: ns, fingerprint: mailFp },
      { source: `sent:${ns}`, category: "sent", label: "Sent", account, domain: ns, fingerprint: mailFp },
      {
        source: `ws:${ns}`,
        category: "workspace",
        label: projectLabel,
        account: "repo-1",
        domain: ns,
        fingerprint: wsFp,
      },
    ],
  };
  const stmt = driver.prepare(
    "INSERT INTO sources_cursor(source_id,category,domain,collection_state,access_tier,cursor_token,last_synced_at,last_gap_note) VALUES(?,?,?,'active','full',?,?,'')"
  );
  for (const b of auth.bindings) {
    stmt.run(b.source, b.category, ns, JSON.stringify({ fingerprint: b.fingerprint, at: NOW }), NOW);
  }
  return auth;
}

function seedOrig(
  driver: SyncSqliteDriver,
  id: string,
  source: string,
  ns: string,
  object: string,
  version: string,
  actorId: string,
  text: string,
  observedAt = NOW
) {
  driver
    .prepare(
      "INSERT INTO originals(original_id,source_id,domain,external_object,version_stamp,origin_class,channel_kind,actor_id,actor_name,recipient_scope,thread_key,title,locator,raw_text,metadata_json,est_tokens,fast_wake,ingest_status,occurred_at,observed_at,active) VALUES(?,?,?,?,?,'direct','human',?,'Actor','','',?,?,?,'{}',10,0,'processed',?,?,1)"
    )
    .run(id, source, ns, object, version, actorId, object, object, text, observedAt - 1000, observedAt);
}

function seedTurn(driver: SyncSqliteDriver, id: string, ns: string, role: string, md: string, at: number) {
  driver
    .prepare(
      "INSERT INTO agent_turns(turn_id,domain,role,content_md,citations_json,execution_json,created_at) VALUES(?,?,?,?,?,?,?)"
    )
    .run(id, ns, role, md, "[]", '{"status":"completed"}', at);
}

test("ActionJournal full lifecycle: prepare -> claim -> 1-shot permit -> deliver, resend lock, crash unknown guard, scheduled recall, and FileDisposalPort", async (t) => {
  const root = makeTempDir(t);
  const disposed: string[] = [];
  const trashBin = join(root, "disposed");
  mkdirSync(trashBin, { recursive: true });
  const disposal: FileDisposalPort = {
    async dispose(filePath: string) {
      disposed.push(filePath);
      renameSync(filePath, join(trashBin, `${disposed.length}-${basename(filePath) || "file"}`));
    },
  };

  const journalDir = join(root, "ledger");
  const journal = new ActionJournal(journalDir, { now: () => NOW, disposal });
  const item: DeliverySelection = { id: "1".repeat(32), revision: 1, proposal: "2".repeat(32) };
  const mat = makeMat({}, item);
  const resolveMat = () => mat;
  const route = hash("route", "smtp-v1");

  // Scheduled recall window: blocked before notBefore and revocable prior to submission
  const futureTicket = authTicket(journal, mat, route, NOW + 60_000);
  assert.equal(journal.handle({ op: "prepare", ticket: futureTicket }, resolveMat).material, undefined);
  assert.equal(journal.handle({ op: "revoke", ticket: futureTicket }, resolveMat).receipt?.status, "revoked");

  // Full immediate lifecycle: authorize -> prepare -> claim -> 1-shot permit -> finish -> verify
  const ticket = authTicket(journal, mat, route);
  assert.equal(journal.handle({ op: "prepare", ticket }, resolveMat).material?.seal, mat.seal);

  const nonce = journal.handle({ op: "claim", ticket, seal: mat.seal, route }, resolveMat).nonce!;
  assert.throws(() =>
    journal.handle({ op: "permit", ticket, nonce: "wrong", seal: mat.seal, route }, resolveMat)
  );
  assert.equal(
    journal.handle({ op: "permit", ticket, nonce, seal: mat.seal, route }, resolveMat).nonce,
    nonce
  );
  // Second permit attempt is rejected/ignored; revoke cannot undo after durable permit
  assert.equal(
    journal.handle({ op: "permit", ticket, nonce, seal: mat.seal, route }, resolveMat).nonce,
    undefined
  );
  assert.equal(journal.handle({ op: "revoke", ticket }, resolveMat).receipt?.status, "attempting");

  const done = journal.handle(
    { op: "finish", ticket, nonce, status: "accepted", result: mat.output },
    resolveMat
  );
  assert.equal(done.receipt?.status, "accepted");
  assert.equal(done.applied, true);

  const ver = journal.handle({ op: "verification", ticket }, resolveMat).verification!;
  const verified = journal.handle(
    { op: "verified", ticket, route: ver.route, result: ver.output },
    resolveMat
  );
  assert.equal(verified.receipt?.status, "verified");
  assert.ok(verified.receipt?.proof);

  // Resend idempotency lock & portable guard transfer
  assert.throws(() => journal.handle({ op: "review", item }, resolveMat), /duplicate/i);
  const guards = journal.guards();
  assert.equal(guards.length, 2);
  const fresh = new ActionJournal(":memory:", { now: () => NOW });
  t.after(() => fresh.close());
  fresh.importGuards(guards);
  assert.throws(() => fresh.handle({ op: "review", item }, resolveMat), /duplicate/i);

  // Crash suspension guard: in-flight `attempting` entry transitions to `unknown` on reopen
  const crashItem: DeliverySelection = { id: "3".repeat(32), revision: 1, proposal: "4".repeat(32) };
  const crashMat = makeMat({ title: "Crash test", body: "In-flight payload" }, crashItem);
  const crashTicket = authTicket(journal, crashMat, route, NOW, NOW + 3_600_000, () => crashMat);
  const crashNonce = journal.handle(
    { op: "claim", ticket: crashTicket, seal: crashMat.seal, route },
    () => crashMat
  ).nonce!;
  journal.handle(
    { op: "permit", ticket: crashTicket, nonce: crashNonce, seal: crashMat.seal, route },
    () => crashMat
  );
  journal.close();

  const reopened = new ActionJournal(journalDir, { now: () => NOW, disposal });
  const crashReceipt = reopened
    .handle({ op: "list" }, () => crashMat)
    .list!.find((r) => r.ticket === crashTicket);
  assert.equal(crashReceipt?.status, "unknown");
  assert.throws(() => reopened.handle({ op: "review", item: crashItem }, () => crashMat), /duplicate/i);

  await reopened.disposeStorage();
  assert.ok(disposed.some((p) => p.endsWith("actions.sqlite")));
  assert.equal(existsSync(join(journalDir, "actions.sqlite")), false);
});

test("CAS material version sealing, standaloneRecipient & Cc injection guards, and multi-tenant Principal isolation", () => {
  const driver = createNodeSqliteDriver(":memory:");
  initHistory(driver);
  const ns = "tenant:acme:ops";
  const auth = seedTenant(
    driver,
    ns,
    "ops@acme.example",
    "Runbooks",
    "principal:ops-lead-01",
    'Never send to *@competitor.example; "TopSecretCode" must not be sent externally.'
  );
  const fileVer = hash("v1-runbook");
  const fileId = deliveryOriginalId(auth.bindings[2]!, "docs/postmortem.md", fileVer);
  seedOrig(
    driver,
    fileId,
    `ws:${ns}`,
    ns,
    "docs/postmortem.md",
    fileVer,
    "ops@acme.example",
    "Incident summary"
  );

  // standaloneRecipient & Cc injection guards
  assert.equal(standaloneRecipient("Email alice@partner.example now.", "alice@partner.example"), true);
  assert.equal(standaloneRecipient("Email xalice@partner.example", "alice@partner.example"), false);
  assert.equal(standaloneRecipient("Email alice@partner.example.evil.test", "alice@partner.example"), false);
  assert.equal(mailAddress("Alice.Ops@Partner.EXAMPLE"), "Alice.Ops@partner.example");

  assert.throws(() => normalizeAndValidateCc(["evil@acme.example\r\nBcc: spy@evil.example"]));
  assert.throws(() => normalizeAndValidateCc(["ops@acme.example"], { from: "ops@acme.example" }));
  assert.throws(() => normalizeAndValidateCc(["alice@partner.example"], { to: ["alice@partner.example"] }));
  assert.throws(() => normalizeAndValidateCc(Array.from({ length: 11 }, (_, i) => `cc${i}@partner.example`)));
  assert.deepEqual(
    normalizeAndValidateCc(["Bob@Partner.EXAMPLE", "bob@partner.example"], {
      from: "ops@acme.example",
      to: ["alice@partner.example"],
      normalize: mailAddress,
    }),
    ["Bob@partner.example"]
  );

  const facets: DeliveryFacets = {
    replyDrafts: [
      {
        id: "d".repeat(32),
        revision: 1,
        sourceRef: "",
        channel: "email",
        recipient: "alice@partner.example",
        subject: "Incident #42 Update",
        bodyText: "Service recovered at 10:00 UTC.",
        attachmentRefs: [fileId],
      },
    ],
  };
  seedTurn(driver, "u-turn", ns, "user", "Send an update to alice@partner.example.", NOW - 500);
  seedTurn(driver, "a-turn", ns, "assistant_reply", "Draft prepared.", NOW - 100);
  const snap = standaloneSnapshot(auth, ns, "a-turn", "u-turn", facets);
  const cardId = "c".repeat(32);
  driver
    .prepare(
      "INSERT INTO work_cards(card_id,turn_id,work_id,work_revision,domain,title,card_state,citations_json,facets_json,initial_snap_json) VALUES(?,?,NULL,NULL,?,?,'open',?,?,?)"
    )
    .run(
      cardId,
      "a-turn",
      ns,
      "Incident Update",
      JSON.stringify([{ originalId: fileId }]),
      JSON.stringify(facets),
      JSON.stringify(snap)
    );

  const sel: DeliverySelection = { id: cardId, revision: 1, proposal: "d".repeat(32) };
  const matV1 = actionMaterial(driver, auth, sel, NOW);
  assert.equal(matV1.target, "alice@partner.example");
  assert.equal(matV1.attachments?.length, 1);

  // CAS version mismatch transitions ticket to `changed`
  const journal = new ActionJournal(createNodeSqliteDriver(":memory:"), { history: driver, now: () => NOW });
  const route = hash("route", "ops-smtp");
  const resolveLive = (s: DeliverySelection) => actionMaterial(driver, auth, s, NOW);
  const ticket = authTicket(journal, matV1, route, NOW, NOW + 3_600_000, resolveLive);

  const saveFacets = () =>
    driver.prepare("UPDATE work_cards SET facets_json=? WHERE card_id=?").run(JSON.stringify(facets), cardId);
  facets.replyDrafts![0]!.bodyText = "Tampered body after review.";
  saveFacets();
  const stale = journal.handle({ op: "claim", ticket, seal: matV1.seal, route }, resolveLive);
  assert.equal(stale.nonce, undefined);
  assert.equal(stale.receipt?.status, "changed");

  // Principal swap, unedited Cc injection, banned Cc domain, and quoted literal prohibition all reject
  facets.replyDrafts![0]!.bodyText = "Service recovered at 10:00 UTC.";
  saveFacets();
  assert.throws(() =>
    actionMaterial(
      driver,
      { ...auth, selection: { ...auth.selection, principal: { id: "principal:other" } } },
      sel,
      NOW
    )
  );
  facets.replyDrafts![0]!.cc = ["spy@partner.example"];
  saveFacets();
  assert.throws(() => actionMaterial(driver, auth, sel, NOW));

  facets.replyDrafts![0]!.cc = ["leak@competitor.example"];
  facets.replyDrafts![0]!.edited = true;
  facets.replyDrafts![0]!.revision = 2;
  saveFacets();
  assert.throws(() => actionMaterial(driver, auth, { ...sel, revision: 2 }, NOW));

  facets.replyDrafts![0]!.cc = [];
  facets.replyDrafts![0]!.bodyText = "Leaking TopSecretCode externally";
  saveFacets();
  assert.throws(() => actionMaterial(driver, auth, { ...sel, revision: 2 }, NOW));

  journal.close();
  driver.close();
});

test("ActionMandates + MandateSignatures dual-model review: retryable === false invariant, en & zh-CN locales, mail & file flows", async () => {
  const enSigs = createMandateSignatures("en");
  const zhSigs = createMandateSignatures("zh-CN");
  for (const sig of [
    mandateMailDraftSignature,
    mandateMailAuditSignature,
    mandateFilePatchSignature,
    mandateFileAuditSignature,
    missedMandateNoticeSignature,
    temporaryWatchCheckSignature,
    ...Object.values(enSigs),
    ...Object.values(zhSigs),
  ]) {
    assert.equal(sig.retryable, false, `${sig.id} must keep retryable === false`);
    assert.equal(sig.stage, "S2");
  }

  let calls = 0;
  await assert.rejects(() =>
    runSignature(
      {
        now: NOW,
        principal: "principal:sec",
        remainingCalls: () => 10,
        infer: async () => {
          calls += 1;
          return JSON.stringify({ invalid: true });
        },
      },
      missedMandateNoticeSignature,
      {},
      {}
    )
  );
  assert.equal(calls, 1);

  const enReq = compileSignatureRequest(
    { now: NOW, principal: "ops", infer: async () => "{}" },
    mandateMailAuditSignature,
    { hasDirectoryOrMore: true, hasFile: false },
    {}
  );
  assert.equal(enReq.locale, "en");
  assert.match(enReq.request.system, /Independently audit the concrete outbound email/);

  const zhReq = compileSignatureRequest(
    { now: NOW, owner: "陈澈", role: "负责人", locale: "zh-CN", infer: async () => "{}" },
    zhSigs.mandateMailAuditSignature,
    { hasDirectoryOrMore: true, hasFile: false },
    {}
  );
  assert.equal(zhReq.locale, "zh-CN");
  assert.match(zhReq.request.system, /独立复核 actual 中的实际邮件/);

  const ns = "tenant:northstar";
  const history = createNodeSqliteDriver(":memory:");
  initHistory(history);
  const auth = seedTenant(history, ns, "release@northstar.example", "ReleaseRepo", "principal:dana");

  const triggerVer = hash("v-trigger");
  const triggerId = deliveryOriginalId(auth.bindings[0]!, "msg/101", triggerVer);
  seedOrig(
    history,
    triggerId,
    `mail:${ns}`,
    ns,
    "msg/101",
    triggerVer,
    "client@buyer.example",
    "Customer approved v2.1 rollout.",
    NOW - 2_000
  );
  assert.equal(deliveryOriginalEvent(history, triggerId).observedAt, NOW - 2_000);

  const mandateText =
    "When customer approves rollout, send from release@northstar.example to client@buyer.example covering v2.1 rollout confirmation.";
  const grant: MailMandate = {
    operation: "compose_and_send_mail",
    from: "release@northstar.example",
    to: "client@buyer.example",
    scope: "v2.1 rollout confirmation",
    condition: "customer approves rollout",
    startsAt: iso(NOW - 60_000),
    expiresAt: iso(NOW + 3_600_000),
    trigger: "event",
    windows: [],
  };
  validateMandate(grant, mandateText, NOW);
  assert.equal(destination(grant), "release@northstar.example → client@buyer.example");
  seedTurn(history, "user-m1", ns, "user", mandateText, NOW - 10_000);

  const mandate: Mandate = {
    id: "00000000-0000-4000-8000-000000000001",
    domain: ns,
    userId: "user-m1",
    requestHash: hash(mandateText),
    sources: [`mail:${ns}`],
    permission: hash(auth),
    route: hash("route-northstar"),
    registeredAt: NOW - 10_000,
    grant,
  };
  const ledgerDb = createNodeSqliteDriver(":memory:");
  const mandates = new ActionMandates(ledgerDb, { locale: "en" });
  mandates.register(mandate);
  assert.equal(mandates.active(NOW).length, 1);

  const ev = mandateEvidence(history, mandate, NOW);
  const mailReplies = [
    {
      step: "decide",
      readRequest: null,
      decisionPayload: {
        decision: "send",
        from: "release@northstar.example",
        to: "client@buyer.example",
        subject: "v2.1 Rollout Confirmed",
        body: "Rollout has begun.",
        evidence: ["O1"],
      },
    },
    {
      step: "audit",
      readRequest: null,
      audit: { authorized: true, withinScope: true, conditionMet: true, missingEvidence: false },
    },
  ];
  const systems: string[] = [];
  const io: DeliveryIO = {
    now: NOW,
    principal: "principal:dana",
    namespace: ns,
    locale: "en",
    infer: async (req) => {
      systems.push(req.system);
      return JSON.stringify(mailReplies.shift());
    },
  };
  const occ = { since: NOW - 10_000, key: triggerId, until: NOW + 3_600_000, eventId: triggerId };
  const verdict = await reviewMandate(
    io,
    mandate,
    mandateText,
    occ,
    mandateReader(io, ev, [ev.event(triggerId)], async () => {})
  );
  assert.equal(verdict.decision, "send");
  assert.match(systems[0]!, /\[Sig:MandateMailDraft#/);
  assert.match(systems[1]!, /\[Sig:MandateMailAudit#/);
  if (verdict.decision === "send") {
    assert.equal(mandateMaterial(history, auth, mandate, occ, verdict, NOW).title, "Standing Email Mandate");
  }

  // Dual-model file patch mandate flow
  const fileVer = hash("v-changelog");
  const changelogId = deliveryOriginalId(auth.bindings[2]!, "CHANGELOG.md", fileVer);
  seedOrig(
    history,
    changelogId,
    `ws:${ns}`,
    ns,
    "CHANGELOG.md",
    fileVer,
    "ci",
    "Status: pending\nKeep notes.",
    NOW - 1_500
  );
  const fileText = "Update ReleaseRepo CHANGELOG.md status line once rollout is approved.";
  const fileMandate: Mandate = {
    id: "00000000-0000-4000-8000-000000000002",
    domain: ns,
    userId: "user-m2",
    requestHash: hash(fileText),
    sources: [`ws:${ns}`],
    permission: hash(auth),
    route: hash("route-file"),
    registeredAt: NOW - 10_000,
    grant: {
      operation: "replace_file_text",
      project: "ReleaseRepo",
      path: "CHANGELOG.md",
      scope: "status line",
      condition: "rollout is approved",
      startsAt: iso(NOW - 60_000),
      expiresAt: iso(NOW + 3_600_000),
      trigger: "event",
      windows: [],
    },
  };
  seedTurn(history, "user-m2", ns, "user", fileText, NOW - 10_000);

  const found = mandateFile(
    history,
    auth,
    ns,
    fileMandate.grant as Extract<Mandate["grant"], { operation: "replace_file_text" }>,
    NOW
  );
  const fileReplies = [
    {
      decision: "replace",
      project: "ReleaseRepo",
      path: "CHANGELOG.md",
      before: "Status: pending",
      after: "Status: released",
      evidence: ["O1"],
    },
    { authorized: true, withinScope: true, conditionMet: true, missingEvidence: false },
  ];
  const fileIo: DeliveryIO = {
    now: NOW,
    principal: "principal:dana",
    namespace: ns,
    locale: "en",
    readFile: async () => ({ offset: 0, text: "Status: pending\nKeep notes." }),
    verifyPlan: async (plan) => ({
      ...plan,
      verified: true,
      preview: "− Status: pending\n+ Status: released",
      seal: hash("verified-file-output"),
    }),
    infer: async () => JSON.stringify(fileReplies.shift()),
  };
  const fileEv = mandateEvidence(history, fileMandate, NOW);
  const fileOcc = { since: NOW - 10_000, key: changelogId, until: NOW + 3_600_000, eventId: changelogId };
  const fileRes = await reviewFile(
    fileIo,
    fileMandate,
    fileText,
    fileOcc,
    mandateReader(fileIo, fileEv, [found.file], async () => {}),
    found.file
  );
  assert.equal(fileRes.decision, "replace");
  if (fileRes.decision === "replace") {
    assert.equal(fileMaterial(history, auth, fileMandate, fileOcc, fileRes, NOW).target, "CHANGELOG.md");
  }

  ledgerDb.close();
  history.close();
});

test("TransportAdapterPort custom webhook/API execution with 1-shot permit fencing, crash handling, and read-back verification", async () => {
  const journal = new ActionJournal(":memory:", { now: () => NOW, locale: "en" });
  const mat = makeMat({
    transportTarget: {
      transportId: "webhook:pagerduty",
      kind: "webhook",
      operation: "create_incident_note",
      endpoint: "https://api.pagerduty.example/incidents/INC-99/notes",
    },
  });

  const delivered: string[] = [];
  const verifiedTickets: string[] = [];
  const webhook: TransportAdapterPort = {
    id: "webhook:pagerduty",
    kind: "webhook",
    resolveRoute: (m) => hash("webhook-route", m.target, m.transportTarget?.endpoint ?? ""),
    async execute(req) {
      const permit = await req.acquirePermit();
      assert.equal(permit.receipt.status, "attempting");
      await assert.rejects(() => req.acquirePermit(), /already been consumed/i);
      delivered.push(req.ticket);
      return { status: "accepted", result: req.material.output, externalId: "wh_evt_123" };
    },
    async verify(v) {
      verifiedTickets.push(v.ticket);
      return { verified: true, result: v.output };
    },
  };

  const route = await webhook.resolveRoute(mat);
  const ticket = authTicket(journal, mat, route);
  const outcome = await executeWithActionJournal(journal, webhook, {
    ticket,
    namespace: "service:checkout",
    principal: { id: "sre:oncall-1", role: "Incident Commander" },
    material: () => mat,
  });
  assert.equal(outcome.permitIssued, true);
  assert.equal(outcome.receipt.status, "accepted");
  assert.deepEqual(delivered, [ticket]);
  assert.equal((await verifyWithActionJournal(journal, webhook, ticket, () => mat)).status, "verified");
  assert.deepEqual(verifiedTickets, [ticket]);

  // Post-permit throw -> `unknown`; skipped-permit -> fail-closed `rejected`
  const mat2 = makeMat(
    { title: "Flaky API", body: "Retry danger" },
    { id: "c".repeat(32), revision: 1, proposal: "d".repeat(32) }
  );
  const out2 = await executeWithActionJournal(
    journal,
    {
      id: "api:flaky",
      kind: "api",
      resolveRoute: () => route,
      async execute(req) {
        await req.acquirePermit();
        throw new Error("socket hang up after HTTP POST");
      },
    },
    { ticket: authTicket(journal, mat2, route), namespace: "service:checkout", material: () => mat2 }
  );
  assert.equal(out2.permitIssued, true);
  assert.equal(out2.receipt.status, "unknown");

  const mat3 = makeMat(
    { title: "Bypass", body: "Skipped permit" },
    { id: "e".repeat(32), revision: 1, proposal: "f".repeat(32) }
  );
  const out3 = await executeWithActionJournal(
    journal,
    {
      id: "api:bypass",
      kind: "api",
      resolveRoute: () => route,
      async execute(req) {
        return { status: "accepted", result: req.material.output };
      },
    },
    { ticket: authTicket(journal, mat3, route), namespace: "service:checkout", material: () => mat3 }
  );
  assert.equal(out3.permitIssued, false);
  assert.equal(out3.receipt.status, "rejected");

  journal.close();
});

test("DeliveryGuards, Disclosure bilingual policies, TolerantTextPatch, and calendar output hashing", () => {
  const metaDriver = createNodeSqliteDriver(":memory:");
  metaDriver.exec("CREATE TABLE meta (id TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;");
  const mat = makeMat();
  const keys = deliveryKeys(mat.action, hash(mat.output, mat.destination));
  assert.equal(guardedDelivery(metaDriver, mat), false);
  metaDriver.exec("BEGIN IMMEDIATE");
  restoreDeliveryGuards(metaDriver, keys);
  metaDriver.exec("COMMIT");
  assert.equal(guardedDelivery(metaDriver, mat), true);
  assert.deepEqual(deliveryGuards(metaDriver), [...keys].sort());
  metaDriver.close();

  assertRecipientWithinBoundary("ops@acme.example", {
    allowedDomains: ["acme.example"],
    deniedDomains: ["evil.example"],
  });
  assert.throws(() =>
    assertRecipientWithinBoundary("leak@evil.example", { deniedDomains: ["evil.example"] })
  );
  assert.throws(() =>
    assertRecipientWithinBoundary("stranger@other.example", {
      allowedDomains: ["acme.example"],
      strictAllowlist: true,
    })
  );

  assert.equal(
    principalProhibitsChannel("Never send to *@competitor.example", "sales@competitor.example", "Hi", "Body"),
    true
  );
  assert.equal(
    principalProhibitsChannel("Do not post on slack channel", "#general", "Alert", "Body", {
      channel: "slack",
    }),
    true
  );
  assert.equal(
    principalProhibitsChannel("Do not post on slack channel", "alice@acme.example", "Alert", "Body", {
      channel: "email",
    }),
    false
  );
  assert.equal(
    principalProhibitsChannel(
      '"Project Apollo" must not be disclosed externally',
      "alice@acme.example",
      "Update",
      "Notes on Project Apollo"
    ),
    true
  );
  assert.equal(
    ownerProhibitsMail("严禁通过 Loomi 发邮件", "alice@acme.example", "月报", "正文", {
      productAliases: ["loomi"],
    }),
    true
  );
  assert.equal(
    ownerProhibitsMail("如果没有批准，严禁通过 Loomi 发邮件", "alice@acme.example", "月报", "正文", {
      productAliases: ["loomi"],
    }),
    false
  );
  assert.match(disclosure("This document is confidential.", "", true, { locale: "en" }), /confidentiality/i);
  assert.match(bodyWarning("Reach me at alice@acme.example", { locale: "en" }), /email address/i);
  assert.match(bodyWarning("Reach me at alice@acme.example", { locale: "zh-CN" }), /邮箱/);

  assert.equal(applyPatch("# Title\nBody", fileTarget("− # Title\n+ ## Title")), "## Title\nBody");
  assert.equal(
    applyHunksPatch("Line A\r\nLine B\r\n", [{ before: "Line A", after: "Line A1" }]),
    "Line A1\r\nLine B\r\n"
  );

  const h1 = calendarEventOutputHash(
    "cal:1",
    "Offsite",
    "2026-12-30T00:00:00.000Z",
    "2026-12-31T00:00:00.000Z",
    true,
    "Etc/UTC",
    "HQ"
  );
  const h2 = calendarEventOutputHash("cal:1", "Offsite", "2026-12-30", "2026-12-30", true, "UTC", "HQ");
  assert.equal(h1, h2);
});
