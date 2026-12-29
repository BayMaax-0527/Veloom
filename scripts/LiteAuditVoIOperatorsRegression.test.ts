import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import Excel from "exceljs";
import JSZip from "jszip";
import { actOnCard, stopPreference } from "@veloom/context-loom/lite/LoomConversation";
import { findTwinActiveWork, type SettlingSteps } from "@veloom/context-loom/lite/LoomInterruptibility";
import { type LiteOriginal, LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import {
  notificationScopeTarget,
  recordNotificationDismiss,
  shouldDowngradeToDigest,
} from "@veloom/context-loom/lite/LoomPreference";
import { type LiteIO, runLoom } from "@veloom/context-loom/lite/LoomUnderstand";
import { viewLoom, visibleWork } from "@veloom/context-loom/lite/LoomView";
import { getWork, insertTurn, steps } from "@veloom/context-loom/lite/LoomWork";
import { applyTolerantTextHunks } from "@veloom/shared/TolerantTextPatch.js";
import { readOfficeText } from "../apps/desktop/src/CoreOffice.js";
import { renderOfficePlan } from "../apps/desktop/src/LiteFileOffice.js";
import { previewMove, previewUpdateCells, workbookRows } from "../apps/desktop/src/LiteFileWorkbook.js";
import { evaluateRowNumericCell, parseColumnSum } from "../apps/desktop/src/LiteFileWorkbookFormulas.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { setRuntimeQuiescing } from "../apps/desktop/src/RuntimeQuiesceState.js";
import { DEFAULT_PERMISSION_POLICY } from "../packages/config-store/src/StoreHelpers.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";
import { findAccess, Notification, profile, runtime } from "./LoomCoreWorkerTestHarness.js";

const { LiteAssistant } = await import("../apps/desktop/src/LiteAssistant.js");
const { resolveWorkspaceFileMtimeMs } = await import("../apps/desktop/src/LoomNotification.js");
const { syncLiteSources } = await import("../apps/desktop/src/LiteSources.js");

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const xmlEsc = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function makeStore(t: TestContext) {
  const s = new LoomLiteDb(":memory:");
  t.after(() => s.close());
  const at = Date.now() - 2 * HOUR;
  for (const [source_id, category] of [
    ["mail:work", "mail"],
    ["cli:feishu", "cli"],
  ] as const) {
    s.source({
      source_id,
      category,
      domain: "work",
      collection_state: "active",
      access_tier: "full",
      last_synced_at: at,
    });
  }
  return s;
}

function ingestMsg(
  s: LoomLiteDb,
  id: string,
  at: number,
  rawText: string,
  overrides: Partial<LiteOriginal> = {}
) {
  return s.ingest({
    original_id: id,
    source_id: "mail:work",
    external_object: id,
    version_stamp: "1",
    origin_class: "direct",
    channel_kind: "human",
    actor_id: "peer@corp.example",
    actor_name: "协作同事",
    thread_key: `th-${id}`,
    title: id,
    locator: `loc://${id}`,
    raw_text: rawText,
    occurred_at: at,
    observed_at: at,
    ...overrides,
  });
}

function makeModel(now: number, owner: string, ...responses: unknown[]): LiteIO {
  return {
    now,
    owner,
    role: "研发负责人",
    infer: async (req) => {
      assert.ok(responses.length > 0, `Unexpected LLM call (${req.stage})`);
      return JSON.stringify(responses.shift());
    },
  };
}

function insertWorkRow(
  s: LoomLiteDb,
  id: string,
  title: string,
  topic: string,
  origId: string,
  at: number,
  extra: { state?: string; counterparty?: string; thread?: string; steps?: object } = {}
) {
  const sql =
    "INSERT INTO work_items(work_id,domain,item_kind,origin,progress_state,title,topic_key,counterparty_id,thread_key,citations_json,next_steps_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)";
  s.db
    .prepare(sql)
    .run(
      id,
      "work",
      "owner_todo",
      "inferred",
      extra.state ?? "open",
      title,
      topic,
      extra.counterparty ?? "",
      extra.thread ?? "",
      JSON.stringify([{ originalId: origId }]),
      JSON.stringify(extra.steps ?? {}),
      at,
      at
    );
}

async function setupAssistantHarness(t: TestContext) {
  const { rt, selection } = await runtime(t, 143);
  const originalListProfiles = rt.configStore.listApiProfiles.bind(rt.configStore);
  const dummyWin = { webContents: { send() {} }, isDestroyed: () => false, isFocused: () => false };
  Object.assign(rt, {
    activeTurns: new Map(),
    loomiStreams: new Map(),
    liveSessions: new Map(),
    pendingPermissions: new Map(),
    pendingElicitations: new Map(),
    deferredSessionReloads: new Set(),
    apiSessionApprovedPermissions: new Map(),
    extensionConnections: new AbortController(),
    canvasRuntimeDir: join(rt.dataDir, "canvas"),
    draftsDir: join(rt.dataDir, "drafts"),
    liveSessionRevision: 0,
    activeProjectId: "demo",
    mainWindow: dummyWin,
    loomiPopup: dummyWin,
  });
  Object.assign(rt.cachedPreferences, {
    defaultProviderId: `api:${profile.id}`,
    defaultModelId: profile.defaultModel,
    notifications: {},
    quietHours: { enabled: false, start: "22:00", end: "07:30" },
  });
  Object.assign(rt.configStore, {
    listApiProfiles: async () => await originalListProfiles(),
    listSkills: async () => [],
    listPlugins: async () => [],
    listMcpServersWithAuth: async () => [],
    getPermissionPolicy: async () => DEFAULT_PERMISSION_POLICY,
  });
  Object.assign(rt.db, { getProject: (id: string) => rt.db.listProjects().find((p) => p.id === id) });
  const getAccess = () => findAccess(rt, selection, 1, true);
  const agent = new LiteAssistant(rt, getAccess, () => {});
  t.after(() => {
    setRuntimeQuiescing(rt, false);
    if (agent.store.db.isOpen) agent.close();
  });
  const initialAccess = await getAccess();
  syncLiteSources(agent.store, initialAccess);
  Object.assign(rt, { loomCore: { loomDb: agent.store.db } });
  return { rt, agent, initialAccess };
}

async function makeOfficeZip(files: Record<string, string>): Promise<Buffer> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) zip.file(name, content);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

const makeDocx = (paragraphs: readonly string[]) =>
  makeOfficeZip({
    "[Content_Types].xml":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    "_rels/.rels":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    "word/document.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs.map((p) => `<w:p><w:r><w:t xml:space="preserve">${xmlEsc(p)}</w:t></w:r></w:p>`).join("")}<w:sectPr/></w:body></w:document>`,
  });

const makePptx = (lines: readonly string[]) =>
  makeOfficeZip({
    "[Content_Types].xml":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>',
    "_rels/.rels":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>',
    "ppt/presentation.xml":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>',
    "ppt/_rels/presentation.xml.rels":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>',
    "ppt/slides/slide1.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Text"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>${lines.map((l) => `<a:p><a:r><a:t>${xmlEsc(l)}</a:t></a:r></a:p>`).join("")}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
  });

test("P1-9 & P3-4: LiteAssistant.banner forwards { urgent, turnIds } during active meetings and resolveWorkspaceFileMtimeMs blocks symlinks", async (t) => {
  const { rt, agent } = await setupAssistantHarness(t);
  const prevMode = Notification.mode;
  Notification.mode = "success";
  t.after(() => {
    Notification.mode = prevMode;
  });

  const now = Date.now();
  agent.store.source({
    source_id: "cal:busy",
    category: "calendar",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
    last_synced_at: now,
  });
  const meetMeta = {
    calendar: {
      start: new Date(now - 10 * MINUTE).toISOString(),
      end: new Date(now + 30 * MINUTE).toISOString(),
      cancelled: false,
      allDay: false,
      tentative: false,
    },
  };
  ingestMsg(agent.store, "cal-active-meet", now - 10 * MINUTE, "忙碌会议", {
    source_id: "cal:busy",
    origin_class: "system",
    title: "经营周会",
    metadata_json: JSON.stringify(meetMeta),
    ingest_status: "processed",
  });

  let delivered = 0;
  rt.openBrief = () => {
    delivered += 1;
  };
  const banner = (
    agent as unknown as {
      banner: (c: number, s: { notifications: boolean }, u?: boolean, o?: boolean, ids?: string[]) => void;
    }
  ).banner.bind(agent);
  const deskAt = (id: string) =>
    agent.store.db.prepare("SELECT desktop_at FROM agent_turns WHERE turn_id=?").get(id)?.desktop_at;

  insertTurn(agent.store.db, "turn-normal", "work", "assistant_proactive", "普通更新", now - 2000, []);
  banner(now - 2000, { notifications: true }, false, false, ["turn-normal"]);
  assert.equal(delivered, 0);
  assert.equal(deskAt("turn-normal"), null);

  insertTurn(agent.store.db, "turn-urgent", "work", "assistant_proactive", "紧急事项", now - 1000, []);
  banner(now - 1000, { notifications: true }, true, false, ["turn-urgent"]);
  assert.equal(delivered, 1);
  assert.notEqual(deskAt("turn-urgent"), null);

  insertTurn(agent.store.db, "alarm:due-1", "work", "assistant_proactive", "本人定时", now - 500, []);
  banner(now - 500, { notifications: true }, false, false, ["alarm:due-1"]);
  assert.equal(delivered, 2);

  // P3-4: symlink & path traversal isolation
  const root = isolatedRoot(t);
  const projDir = join(root, "proj");
  const outsideDir = join(root, "outside");
  mkdirSync(projDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  const regularFile = join(projDir, "budget.md");
  const outsideFile = join(outsideDir, "secret.md");
  writeFileSync(regularFile, "regular");
  writeFileSync(outsideFile, "secret");
  const blockedPaths = ["linked-dir/secret.md", "../outside/secret.md", outsideFile];
  symlinkSync(outsideDir, join(projDir, "linked-dir"), process.platform === "win32" ? "junction" : "dir");
  try {
    symlinkSync(outsideFile, join(projDir, "escape-link.md"));
    symlinkSync(regularFile, join(projDir, "internal-link.md"));
    blockedPaths.unshift("escape-link.md", "internal-link.md");
  } catch (err) {
    if (process.platform !== "win32" || (err as NodeJS.ErrnoException)?.code !== "EPERM") throw err;
  }

  const fakeRt = {
    db: {
      getProject: (id: string) => (id === "p1" ? { id: "p1", path: projDir } : undefined),
      listProjects: () => [{ id: "p1", path: projDir }],
    },
  } as unknown as MainRuntime;
  const query = (locator: string) =>
    resolveWorkspaceFileMtimeMs(fakeRt, { projectScopeId: "p1", locator, sourceId: "ws:1" });
  assert.ok(Number.isFinite(query("budget.md")));
  for (const blocked of blockedPaths) {
    assert.equal(query(blocked), undefined, `must block ${blocked}`);
  }
});

test("P1-5: LiteAssistant.run gates consolidation on unfocused runs, supports post-periodic consolidation, checks quiesce/foreground/abort, and stamps lastConsolidationAt only on work done", async (t) => {
  const { rt, agent, initialAccess } = await setupAssistantHarness(t);
  const mailSource = initialAccess.auth.bindings.find((b) => b.category === "mail")!.source;
  const now = Date.now();
  for (let i = 0; i < 18; i += 1) {
    ingestMsg(agent.store, `rp-${i}`, now - 30 * MINUTE + i * 1000, `周报 ${i}`, {
      source_id: mailSource,
      origin_class: "group_or_cc",
      metadata_json: JSON.stringify({ reviewPending: 1 }),
      ingest_status: "processed",
    });
  }

  const makeWorker = () =>
    ({
      call: async (m: string) =>
        m === "priorities"
          ? { cursor: 1, priority: new Map(), sourceEvents: [], retryEvents: [] }
          : undefined,
    }) as unknown as Parameters<typeof agent.run>[2];

  const makeSession = (remainingCalls = 4) => {
    const controller = new AbortController();
    const reply = JSON.stringify({
      foldedSummary: { narrative: "阶段性汇总：完成 6 轮周报同步。" },
      reconciledDecisions: [],
      memoryOps: [],
      workOps: [],
      workDecisions: [],
    });
    return {
      access: initialAccess,
      controller,
      token: "tok-" + Math.random().toString(36).slice(2),
      remainingCalls,
      handle: async (job: { query: { kind: string } }) =>
        job.query.kind === "infer" ? { text: reply, reported: profile.defaultModel } : {},
      close: () => controller.abort(),
    } as unknown as Parameters<typeof agent.run>[0];
  };

  let hookCalls = 0;
  let capturedReview: boolean | undefined;
  agent.sleepConsolidationHook = async (_store, io) => {
    hookCalls += 1;
    capturedReview = io.review;
  };
  const getLastAt = () => (agent as unknown as { lastConsolidationAt: number }).lastConsolidationAt;
  const setLastAt = (v: number) => {
    (agent as unknown as { lastConsolidationAt: number }).lastConsolidationAt = v;
  };

  // Focused event run must NOT trigger consolidation or stamp lastConsolidationAt
  await agent.run(makeSession(), "event", makeWorker(), [mailSource], false);
  assert.deepEqual([hookCalls, getLastAt()], [0, 0]);

  // Quiesced runtime & active foreground must skip consolidation
  setRuntimeQuiescing(rt, true);
  await agent.run(makeSession(), "periodic", makeWorker(), undefined, true);
  assert.deepEqual([hookCalls, getLastAt()], [0, 0]);
  setRuntimeQuiescing(rt, false);

  const fgSet = (agent as unknown as { foreground: Set<unknown> }).foreground;
  const dummyFg = {};
  fgSet.add(dummyFg);
  await agent.run(makeSession(), "periodic", makeWorker(), undefined, true);
  assert.deepEqual([hookCalls, getLastAt()], [0, 0]);
  fgSet.delete(dummyFg);

  // Throwing hook & 0-cluster real run must NOT stamp lastConsolidationAt
  agent.sleepConsolidationHook = async () => {
    throw new Error("transient failure");
  };
  const failedProg = await agent.run(makeSession(), "periodic", makeWorker(), undefined, true);
  assert.equal(getLastAt(), 0);
  assert.ok(failedProg.issues.some((m) => m.includes("transient failure")));

  agent.sleepConsolidationHook = undefined;
  await agent.run(makeSession(4), "periodic", makeWorker(), undefined, true);
  assert.equal(getLastAt(), 0);

  // Post-periodic with reviewPending=0: quota=0 must NOT stamp; calls>0 DOES fold & stamp
  agent.store.db.exec("UPDATE originals SET metadata_json=json_remove(metadata_json,'$.reviewPending')");
  for (let i = 0; i < 6; i += 1) {
    const origId = ingestMsg(agent.store, `ev-fold-${i}`, now - 20 * MINUTE + i * 1000, `星辰事件 ${i}`, {
      source_id: mailSource,
      origin_class: "group_or_cc",
      ingest_status: "processed",
    });
    agent.store.fact(
      {
        domain: "work",
        fact_kind: "event",
        basis_kind: "evidence",
        topic_key: "星辰计划",
        narrative: `星辰计划里程碑事件 #${i}`,
        valid_from: now - 20 * MINUTE + i * 1000,
        citations_json: JSON.stringify([{ originalId: origId }]),
      },
      now - 10 * MINUTE + i * 1000,
      { invalidate: false }
    );
  }
  await agent.run(makeSession(0), "periodic", makeWorker(), undefined, true);
  assert.equal(getLastAt(), 0);

  const prog7 = await agent.run(makeSession(4), "periodic", makeWorker(), undefined, true);
  assert.deepEqual(prog7.issues, []);
  assert.ok(getLastAt() > 0);

  // Hook runs cleanly on unfocused periodic run once cooldown resets
  setLastAt(0);
  agent.sleepConsolidationHook = async (_store, io) => {
    hookCalls += 1;
    capturedReview = io.review;
  };
  await agent.run(makeSession(4), "periodic", makeWorker(), undefined, true);
  assert.deepEqual([hookCalls, capturedReview], [1, true]);
  assert.ok(getLastAt() > 0);
});

test("P1-10: 3-strike dismiss avoids historical adoption deadlock, prevents sliceFactRow zombies, honors invalid_at, and stopPreference closes all open rows", (t) => {
  const s = makeStore(t);
  const t0 = Date.now() - 10 * DAY;
  const tuple = {
    domain: "work" as const,
    sourceId: "mail:work",
    threadOrCounterparty: "ci@corp.example",
    topicKey: "夜间构建",
  };
  const scopeTarget = notificationScopeTarget(tuple);

  const makeCard = (idx: number, at: number, state: "open" | "handled" = "open") => {
    const origId = ingestMsg(s, `ci-${idx}`, at, `构建通知 #${idx}`, {
      actor_id: "ci@corp.example",
      thread_key: "ci-th",
      ingest_status: "processed",
    });
    const workId = `w-ci-${idx}`;
    insertWorkRow(s, workId, `夜间构建 #${idx}`, "夜间构建", origId, at, {
      state: state === "handled" ? "done" : "open",
      counterparty: "ci@corp.example",
      thread: "ci-th",
    });
    const citations_json = JSON.stringify([{ originalId: origId }]);
    const cardId = s.card(
      {
        work_id: workId,
        work_revision: 1,
        domain: "work",
        dedupe_key: `dk-ci-${idx}`,
        title: `夜间构建 #${idx}`,
        prepared_summary: `构建通知 #${idx}`,
        card_state: state,
        citations_json,
      },
      at
    );
    return {
      card_id: cardId,
      work_id: workId,
      domain: "work" as const,
      title: `夜间构建 #${idx}`,
      citations_json,
    };
  };

  // Historical adoption on Day 0 must NOT deadlock future dismiss streaks
  makeCard(0, t0, "handled");
  const d1 = recordNotificationDismiss(s, makeCard(1, t0 + DAY), t0 + DAY);
  assert.deepEqual([d1.dismissCount, d1.downgraded], [1, false]);

  // Mid-streak adoption resets cleanly without trapping subsequent strikes
  makeCard(2, t0 + 2 * DAY, "handled");
  assert.equal(recordNotificationDismiss(s, makeCard(3, t0 + 3 * DAY), t0 + 3 * DAY).dismissCount, 1);
  assert.equal(recordNotificationDismiss(s, makeCard(4, t0 + 4 * DAY), t0 + 4 * DAY).dismissCount, 2);
  const dStrike3 = recordNotificationDismiss(s, makeCard(5, t0 + 5 * DAY), t0 + 5 * DAY);
  assert.deepEqual([dStrike3.dismissCount, dStrike3.downgraded], [3, true]);
  assert.equal(shouldDowngradeToDigest(s.db, tuple, t0 + 5 * DAY + 1000).downgrade, true);

  const openCount = () =>
    Number(
      s.db
        .prepare(
          "SELECT count(*) n FROM narrative_facts WHERE domain='work' AND fact_kind='preference' AND scope_target=? AND recorded_until IS NULL"
        )
        .get(scopeTarget)?.n
    );
  assert.equal(openCount(), 1, "must leave zero unclosed sliceFactRow zombie rows");

  stopPreference(s, dStrike3.factId!, t0 + 6 * DAY);
  assert.equal(shouldDowngradeToDigest(s.db, tuple, t0 + 6 * DAY + 1000).downgrade, false);
  const dAfterStop = recordNotificationDismiss(s, makeCard(6, t0 + 7 * DAY), t0 + 7 * DAY);
  assert.deepEqual([dAfterStop.dismissCount, dAfterStop.downgraded], [1, false]);

  // Expired invalid_at zombie is ignored; unexpired duplicate zombie is closed by stopPreference
  const c7 = makeCard(7, t0 + 8 * DAY);
  const zombieSql =
    "INSERT INTO narrative_facts(fact_id,domain,fact_kind,basis_kind,confidence,topic_key,scope_target,supersession_key,narrative,tags_text,valid_from,invalid_at,citations_json,created_at,recorded_until,preference_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?)";
  const insertZombie = (id: string, invalidAt: number | null, seed: string) =>
    s.db.prepare(zombieSql).run(
      id,
      "work",
      "preference",
      "inferred",
      0.75,
      "夜间构建",
      scopeTarget,
      `notify-digest:${id}`,
      "旧行",
      "",
      t0,
      invalidAt,
      c7.citations_json,
      t0 + 8 * DAY,
      JSON.stringify({
        v: 1,
        kind: "notification",
        applicability: "target",
        status: "active",
        evidenceKeys: [seed.repeat(16)],
      })
    );

  insertZombie("zombie-expired", t0 + 2 * DAY, "a");
  assert.equal(shouldDowngradeToDigest(s.db, tuple, t0 + 8 * DAY + 1000).downgrade, false);

  insertZombie("zombie-open-active", null, "b");
  assert.equal(shouldDowngradeToDigest(s.db, tuple, t0 + 8 * DAY + 1000).downgrade, true);
  stopPreference(s, dAfterStop.factId!, t0 + 9 * DAY);
  assert.equal(shouldDowngradeToDigest(s.db, tuple, t0 + 9 * DAY + 1000).downgrade, false);
  assert.equal(openCount(), 0);
});

test("P1-11: resolveViewClock never rolls wall clock backward after >12h idle so expired settling work becomes visible", (t) => {
  const s = makeStore(t);
  const friday = Date.now() - 60 * HOUR;
  const origId = ingestMsg(s, "fri-msg", friday, "周五群消息", {
    source_id: "cli:feishu",
    origin_class: "group_or_cc",
    ingest_status: "processed",
  });
  s.db.prepare("UPDATE sources_cursor SET last_synced_at=?").run(friday);
  insertWorkRow(s, "w-friday", "周五沉淀事项", "周五事项", origId, friday, {
    steps: { settling: { source: "cli:feishu", until: friday + 30 * MINUTE } },
  });
  assert.equal(visibleWork(s.db, true).length, 1);
  assert.equal(viewLoom(s.db, true).work.length, 1);

  const future = Date.now() + 30 * DAY;
  const futOrig = ingestMsg(s, "fut-msg", future, "未来测试消息", {
    source_id: "cli:feishu",
    origin_class: "group_or_cc",
    ingest_status: "processed",
  });
  insertWorkRow(s, "w-future", "未来沉淀中事项", "未来事项", futOrig, future, {
    steps: { settling: { source: "cli:feishu", until: future + 30 * MINUTE } },
  });
  const works = visibleWork(s.db, true);
  assert.equal(
    works.some((w) => w.work_id === "w-friday"),
    true
  );
  assert.equal(
    works.some((w) => w.work_id === "w-future"),
    false
  );
});

test("P1-12 & P2-10: Urgent/<=3h escalation clears settling; no-decision never fabricates notifyAt/prepareAt; findTwinActiveWork blocks conflicting topics/counterparties", async (t) => {
  const s = makeStore(t);
  const t0 = new Date(2026, 11, 20, 10, 0, 0, 0).getTime();
  const todo = (title: string, topicKey: string, quote: string, extra: Record<string, unknown> = {}) => ({
    itemKind: "owner_todo" as const,
    progressState: "open" as const,
    title,
    topicKey,
    citations: [{ originalId: "O1", quote }],
    ...extra,
  });
  const grp = (id: string, at: number, text: string, actor_id: string, thread_key: string) =>
    ingestMsg(s, id, at, text, {
      source_id: "cli:feishu",
      origin_class: "group_or_cc",
      actor_id,
      thread_key,
    });
  const workByTopic = (topic: string) =>
    s.db.prepare("SELECT * FROM work_items WHERE topic_key=?").get(topic) as unknown as Parameters<
      typeof steps
    >[0];

  const runTodo = (
    at: number,
    op: Record<string, unknown>,
    notify?: {
      when: "now" | "later" | "next_digest" | "never";
      at?: string;
      urgency?: "normal" | "urgent";
      reason?: string;
    }
  ) =>
    runLoom(
      s,
      makeModel(at, "张经理", {
        workOps: [op],
        workDecisions: notify ? [{ workIndex: 0, notify, prepare: { when: "never" } }] : [],
      })
    );

  // P2-10a: no workDecision -> no settling and no fabricated notifyAt/prepareAt
  grp("g-nodec", t0, "群里聊到一个长期背景事项。", "dev-1", "th-nodec");
  await runTodo(t0, todo("记录长期背景事项", "背景事项", "长期背景事项"));
  const stNoDec = steps(workByTopic("背景事项")) as SettlingSteps;
  assert.deepEqual(
    [stNoDec.settling, stNoDec.notifyAt, stNoDec.prepareAt],
    [undefined, undefined, undefined]
  );

  // P2-10b: prepare.when === 'never' keeps prepareAt undefined; later notifyAt preserved
  grp("g-noprep", t0 + MINUTE, "群内需要确认一下明天演示账号。", "dev-2", "th-noprep");
  await runTodo(t0 + MINUTE, todo("确认明天演示账号", "演示账号", "明天演示账号"), {
    when: "later",
    at: new Date(t0 + 4 * HOUR).toISOString(),
    reason: "下午再看",
  });
  const stNoPrep = steps(workByTopic("演示账号")) as SettlingSteps;
  assert.ok(stNoPrep.settling);
  assert.equal(stNoPrep.notifyAt, t0 + 4 * HOUR);
  assert.equal(stNoPrep.prepareAt, undefined);

  // P1-12a: Urgent group escalation breaks active settling immediately
  grp("g-urg-1", t0 + 10 * MINUTE, "灰度机器 CPU 升高，先看下监控。", "ops-1", "th-cpu");
  await runTodo(t0 + 10 * MINUTE, todo("核查灰度机器负载", "灰度负载", "CPU 升高"), {
    when: "now",
    reason: "关注负载",
  });
  const wCpu = workByTopic("灰度负载");
  assert.ok((steps(wCpu) as SettlingSteps).settling);

  grp("g-urg-2", t0 + 15 * MINUTE, "主链路已经雪崩，所有请求 502，立即回滚！", "ops-2", "th-cpu");
  const resUrg = await runTodo(
    t0 + 15 * MINUTE,
    todo("核查灰度机器负载并回滚", "灰度负载", "所有请求 502", { existingWorkId: "W1" }),
    { when: "now", urgency: "urgent", reason: "502 雪崩" }
  );
  assert.equal(resUrg.published, 1);
  assert.equal((steps(getWork(s.db, wCpu.work_id)!) as SettlingSteps).settling, undefined);

  // P1-12b: Near-deadline (<= 3h) update breaks active settling immediately
  grp("g-due-1", t0 + 20 * MINUTE, "采购审批单明天前需要过目。", "fin-1", "th-due");
  await runTodo(
    t0 + 20 * MINUTE,
    todo("复核采购审批单", "采购审批", "采购审批单", { dueAt: new Date(t0 + 24 * HOUR).toISOString() }),
    { when: "now", reason: "待复核" }
  );
  const wDue = workByTopic("采购审批");
  assert.ok((steps(wDue) as SettlingSteps).settling);

  grp("g-due-2", t0 + 25 * MINUTE, "财务通知提前截单，2 小时内必须审批完。", "fin-1", "th-due");
  const resDue = await runTodo(
    t0 + 25 * MINUTE,
    todo("复核采购审批单", "采购审批", "2 小时内必须审批完", {
      existingWorkId: "W1",
      dueAt: new Date(t0 + 25 * MINUTE + 2 * HOUR).toISOString(),
    }),
    { when: "now", reason: "2 小时内截止" }
  );
  assert.equal(resDue.published, 1);
  assert.equal((steps(getWork(s.db, wDue.work_id)!) as SettlingSteps).settling, undefined);

  // P2-10c: findTwinActiveWork blocks conflicting topics/counterparties & unbacked title-only merges
  const origA = ingestMsg(s, "twin-a", t0 + 30 * MINUTE, "A公司采购合同", {
    actor_id: "vendor-a@alpha.com",
    ingest_status: "processed",
  });
  insertWorkRow(s, "w-twin-a", "审核采购合同", "A公司采购", origA, t0 + 30 * MINUTE, {
    counterparty: "vendor-a@alpha.com",
    thread: "th-a",
  });
  const twin = (topicKey: string, counterpartyId: string) =>
    findTwinActiveWork(s.db, "work", {
      itemKind: "owner_todo",
      title: "审核采购合同",
      topicKey,
      counterpartyId,
    });
  assert.equal(twin("B公司采购", "vendor-a@alpha.com"), undefined);
  assert.equal(twin("A公司采购", "vendor-b@beta.com"), undefined);
  assert.equal(twin("", ""), undefined);
  assert.equal(twin("A公司采购", "vendor-a@alpha.com")?.work_id, "w-twin-a");
});

test("P2-5: LoomCardActions op='edit' validates Cc against resolved sourceRef primary recipient email and sender account", async (t) => {
  const s = makeStore(t);
  const now = Date.now();
  const mailOrig = ingestMsg(s, "mail-linlan", now, "请确认合同条款。", {
    actor_id: "linlan@acme.com",
    actor_name: "林岚",
    metadata_json: JSON.stringify({ mail: { account: "owner@acme.com", senderName: "林岚" } }),
    ingest_status: "processed",
  });
  const cardId = s.card(
    {
      domain: "work",
      dedupe_key: "card-cc-edit",
      title: "回复林岚",
      prepared_summary: "已拟回信",
      card_state: "open",
      citations_json: JSON.stringify([{ originalId: mailOrig }]),
      facets_json: JSON.stringify({
        replyDrafts: [
          {
            id: "d-reply",
            revision: 1,
            sourceRef: mailOrig,
            recipient: "林岚",
            subject: "Re: 合同",
            bodyText: "收到。",
            channel: "email",
          },
          {
            id: "d-standalone",
            revision: 1,
            sourceRef: "",
            recipient: "partner@client.com",
            subject: "合作",
            bodyText: "您好。",
            channel: "email",
          },
        ],
      }),
    },
    now
  );
  const io = makeModel(now, "张经理");
  const editCc = (productId: string, cc: string[]) =>
    actOnCard(s, { op: "edit", cardId, productId, revision: 1, bodyText: "收到，已确认并抄送。", cc }, io);

  await assert.rejects(editCc("d-reply", ["linlan@acme.com"]), /主收件人重复/);
  await assert.rejects(editCc("d-reply", ["owner@acme.com"]), /发件账号相同/);
  await editCc("d-reply", ["legal@acme.com", "LEGAL@acme.com"]);
  const facets = JSON.parse(
    String(s.db.prepare("SELECT facets_json FROM work_cards WHERE card_id=?").get(cardId)!.facets_json)
  ) as {
    replyDrafts: Array<{ id: string; cc?: string[] }>;
  };
  assert.deepEqual(facets.replyDrafts.find((d) => d.id === "d-reply")?.cc, ["legal@acme.com"]);
  await assert.rejects(editCc("d-standalone", ["partner@client.com"]), /主收件人重复/);
  await assert.rejects(editCc("d-standalone", ["owner@acme.com"]), /发件账号相同/);
});

test("P2-1: TolerantTextPatch never swallows mid-line whitespace and preserves CRLF line endings", () => {
  assert.equal(
    applyTolerantTextHunks("alpha\t  beta\n", [{ before: "alpha   ", after: "ALPHA" }]),
    "ALPHA\t  beta\n"
  );
  assert.equal(
    applyTolerantTextHunks("alpha   \r\nbeta", [{ before: "alpha    ", after: "ALPHA" }]),
    "ALPHA\r\nbeta"
  );

  const crlfMulti = applyTolerantTextHunks("line1\r\nline2\r\nline3", [
    { before: "line1\nline2", after: "L1\nL2" },
  ]);
  assert.equal(crlfMulti, "L1\r\nL2\r\nline3");
  assert.equal(/(?<!\r)\n/.test(crlfMulti), false);

  const crlfSplit = applyTolerantTextHunks("line1\r\nline2\r\nline3", [
    { before: "line2", after: "line2a\nline2b" },
  ]);
  assert.equal(crlfSplit, "line1\r\nline2a\r\nline2b\r\nline3");
  assert.equal(/(?<!\r)\n/.test(crlfSplit), false);
});

test("P2-2: Workbook ROUND exactness, parseColumnSum bounds/reversal, case-insensitive SUM, and move_detail into destination with bottom total row", async () => {
  const evalFormula = (f: string) => evaluateRowNumericCell({ rowRef: "r1", row: 2, values: [f] }, 0);
  for (const [f, exp] of [
    ["=ROUND(-1.5, 0)", -2],
    ["=ROUND(-2.5, 0)", -3],
    ["=ROUND(100.005, 2)", 100.01],
    ["=ROUND(-100.005, 2)", -100.01],
    ["=ROUND(1.005, 2)", 1.01],
    ["=ROUND(125, -1)", 130],
    ["=ROUND(-125, -1)", -130],
  ] as const) {
    assert.equal(evalFormula(f), exp);
  }

  const rev = parseColumnSum("=SUM($B$5:B$2)", "Sheet1");
  assert.ok(rev && rev.startRow === 2 && rev.endRow === 5 && rev.column === 1);
  for (const bad of ["=SUM(AAAA1:AAAA5)", "=SUM(XFE1:XFE5)", "=SUM(B0:B5)", "=SUM(B1:B1048577)"]) {
    assert.equal(parseColumnSum(bad, "Sheet1"), undefined);
  }

  const makeXlsx = async (sheets: Record<string, unknown[][]>) => {
    const book = new Excel.Workbook();
    for (const [name, rows] of Object.entries(sheets)) {
      const ws = book.addWorksheet(name);
      for (const r of rows) ws.addRow(r);
    }
    return Buffer.from(await book.xlsx.writeBuffer());
  };

  const ciBuf = await makeXlsx({
    Details: [
      ["Item", "Amount"],
      ["Alpha", 100],
      ["Beta", 200],
    ],
    Summary: [["Total", { formula: "SUM(details!B2:B3)", result: 300 }]],
  });
  const ciRows = await workbookRows(ciBuf, "v1");
  const ciUpdated = await previewUpdateCells(ciBuf, "v1", {
    op: "update_cells",
    sheet: "Details",
    rowRef: ciRows[0]!.rows[1]!.rowRef,
    edits: [{ columnHeader: "Amount", beforeValue: 100, afterValue: 150 }],
  });
  assert.deepEqual(
    ciUpdated.workbook.totals.map((t) => [t.before, t.remaining]),
    [[300, 350]]
  );
  const ciMoved = await previewMove(ciBuf, "v1", {
    op: "move_detail",
    rowRef: ciRows[0]!.rows[1]!.rowRef,
    destinationSheet: "Archive",
  });
  assert.deepEqual(
    ciMoved.workbook.totals.map((t) => [t.before, t.remaining, t.moved]),
    [[300, 200, 100]]
  );

  // move_detail into existing destination with bottom SUM total row + cross-sheet SUM
  const totalBuf = await makeXlsx({
    采购明细: [
      ["编号", "单价", "数量", "行金额"],
      [1, 100, 2, { formula: "B2*C2", result: 200 }],
      [2, 150, 2, { formula: "B3*C3", result: 300 }],
    ],
    二期: [
      ["编号", "单价", "数量", "行金额"],
      [10, 50, 2, { formula: "B2*C2", result: 100 }],
      ["合计", null, null, { formula: "SUM(D2:D2)", result: 100 }],
    ],
    总览: [
      ["一期", { formula: "SUM(采购明细!D2:D3)", result: 500 }],
      ["二期", { formula: "SUM(二期!D2:D2)", result: 100 }],
    ],
  });
  const beforeRows = await workbookRows(totalBuf, "v1");
  const movedIntoTotal = await previewMove(totalBuf, "v1", {
    op: "move_detail",
    rowRef: beforeRows[0]!.rows[1]!.rowRef,
    destinationSheet: "二期",
  });
  const afterRows = await workbookRows(movedIntoTotal.buffer, "v2");
  const dstAfter = afterRows.find((s) => s.name === "二期")!;
  assert.deepEqual(
    [
      dstAfter.rows.length,
      dstAfter.rows[2]!.values[3],
      dstAfter.rows[3]!.values[0],
      dstAfter.rows[3]!.values[3],
    ],
    [4, "=B3*C3", "合计", "=SUM(D2:D3)"]
  );
  const ovAfter = afterRows.find((s) => s.name === "总览")!;
  assert.deepEqual(
    [ovAfter.rows[0]!.values[1], ovAfter.rows[1]!.values[1]],
    ["=SUM(采购明细!D2:D2)", "=SUM(二期!D2:D3)"]
  );

  // Complex/ambiguous bottom total fails closed
  const complexBuf = await makeXlsx({
    采购明细: [
      ["编号", "金额"],
      [1, 200],
      [2, 300],
    ],
    二期: [
      ["编号", "金额"],
      [10, 100],
      ["含税合计", { formula: "SUBTOTAL(9,B2:B2)", result: 100 }],
    ],
  });
  const complexRows = await workbookRows(complexBuf, "v1");
  await assert.rejects(
    previewMove(complexBuf, "v1", {
      op: "move_detail",
      rowRef: complexRows[0]!.rows[1]!.rowRef,
      destinationSheet: "二期",
    }),
    /无法完整核验|合计公式/
  );
});

test("P2-3: LiteFileOffice handles deleting 2+ trailing paragraphs and two-phase chained/swapped hunks in DOCX & PPTX", async () => {
  const signal = AbortSignal.timeout(15000);
  const runHunks = async (
    name: string,
    buf: Buffer,
    hunks: Array<{ before: string; after: string }>
  ): Promise<string> => {
    const plan = await renderOfficePlan(name, buf, "v1", { op: "replace_hunks", hunks });
    return (await readOfficeText(name, plan.buffer, signal)).text;
  };

  assert.equal(
    await runHunks(
      "合同.docx",
      await makeDocx(["第一段：保留条款", "第二段：作废说明", "第三段：过期备注"]),
      [
        { before: "第二段：作废说明", after: "" },
        { before: "第三段：过期备注", after: "" },
      ]
    ),
    "第一段：保留条款"
  );
  assert.equal(
    await runHunks(
      "计划.docx",
      await makeDocx(["里程碑一：Q1 完成研发", "里程碑二：Q2 完成验收", "保留段落", "作废段落"]),
      [
        { before: "Q1", after: "Q2" },
        { before: "Q2", after: "Q3" },
        { before: "保留段落", after: "作废段落" },
        { before: "作废段落", after: "" },
      ]
    ),
    "里程碑一：Q2 完成研发\n里程碑二：Q3 完成验收\n作废段落"
  );
  assert.equal(
    await runHunks(
      "汇报.pptx",
      await makePptx(["阶段一：Q1 启动", "阶段二：Q2 交付", "临时草稿A", "临时草稿B"]),
      [
        { before: "Q1", after: "Q2" },
        { before: "Q2", after: "Q3" },
        { before: "临时草稿A", after: "" },
        { before: "临时草稿B", after: "" },
      ]
    ),
    "第 1 页\n阶段一：Q2 启动\n阶段二：Q3 交付"
  );
});
