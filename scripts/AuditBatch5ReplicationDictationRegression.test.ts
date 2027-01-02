import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import ExcelJS from "exceljs";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { GoalDriver } from "../apps/desktop/src/GoalDriver.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { createReversiblePiiShield } from "../packages/shared/src/ReversiblePiiShield.js";
import type { ApiProviderProfile, MessageRecord, PromptAttachment } from "../packages/shared/src/Types.js";

const electronStub =
  "data:text/javascript," +
  encodeURIComponent(
    "export const net={},app={},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
      "nativeTheme={},session={},safeStorage={},screen={},nativeImage={},protocol={},systemPreferences={};" +
      "export class Notification { static isSupported() { return false; } }"
  );
const hook = registerHooks({
  resolve(name, context, next) {
    return name === "electron" ? { shortCircuit: true, url: electronStub } : next(name, context);
  },
});

const [
  { prepareHandoff },
  { rehydratePersistedSessionLocalPaths, collectSessionAuthorizedPaths },
  { cleanGeneration },
  { writeRehearsalSelection },
  { moveProjectItems },
  { transcribeWorkspaceMediaToMarkdown },
  { SessionWorkflowManager },
  { controlLoomiReplication },
] = await Promise.all([
  import("../apps/desktop/src/ChatHandoff.js"),
  import("../apps/desktop/src/MainTurnHelpers.js"),
  import("../apps/desktop/src/RehearsalContext.js"),
  import("../apps/desktop/src/RehearsalSelection.js"),
  import("../apps/desktop/src/ProjectMoves.js"),
  import("../apps/desktop/src/MediaTranscriptIngest.js"),
  import("../apps/desktop/src/SessionWorkflowState.js"),
  import("../apps/desktop/src/LoomiReplication.js"),
]);
hook.deregister();

async function makeTempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(async () => {
    await moveToSystemTrash(dir).catch(() => {});
  });
  return dir;
}

test("AUD-13: ChatHandoff marks workspace & safe local file attachments selectable and preserves selected files in full mode", async (t) => {
  const root = await makeTempDir(t, "vl-aud13-");
  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  const project = db.upsertProject("proj", root);
  const sess = db.createSession(project.id, "api:p1", "Replication Handoff");
  const srcPath = join(root, "source.xlsx");
  const dstPath = join(root, "target.xlsx");
  await writeFile(srcPath, "src");
  await writeFile(dstPath, "dst");

  const attachments: PromptAttachment[] = [
    {
      id: "a1",
      kind: "file",
      name: "source.xlsx",
      path: srcPath,
      relativePath: "source.xlsx",
      replicationRole: "source",
    },
    {
      id: "a2",
      kind: "file",
      name: "target.xlsx",
      path: dstPath,
      relativePath: "target.xlsx",
      replicationRole: "target",
    },
  ];
  const m1 = db.addMessage({
    sessionId: sess.id,
    role: "user",
    content: "/replicate",
    attachments,
    providerId: "api:p1",
  });
  db.addMessage({
    sessionId: sess.id,
    role: "assistant",
    content: "Ready",
    providerId: "api:p1",
  });

  const switched = db.updateSessionConfig(sess.id, { providerId: "api:p2", modelId: "gpt-4.1" });
  const profile2: ApiProviderProfile = {
    id: "p2",
    name: "Second API",
    protocol: "openai-compatible",
    baseUrl: "https://api.example.com/v1",
    apiKey: "k2",
    enabled: true,
    defaultModel: "gpt-4.1",
    models: ["gpt-4.1"],
  };

  let previewMaterials: Array<{ id: string; name: string; selectable: boolean }> = [];
  const pendingPermissions = new Map<string, { sessionId: string; resolve: (v: string | null) => void }>();
  const rt = {
    dataDir: join(root, ".data"),
    db,
    cachedPreferences: {},
    pendingPermissions,
    mainWindow: {
      isDestroyed: () => false,
      isFocused: () => true,
      isMinimized: () => false,
      webContents: {
        send: (
          _ch: string,
          ev: { type?: string; requestId?: string; materials?: typeof previewMaterials }
        ) => {
          if (ev?.type === "history_preview" && ev.requestId && ev.materials) {
            previewMaterials = ev.materials;
            const selected = ev.materials.filter((m) => m.selectable).map((m) => m.id);
            pendingPermissions.get(ev.requestId)?.resolve(JSON.stringify({ mode: "full", selected }));
          }
        },
      },
    },
  } as unknown as MainRuntime;

  const raw = db.listMessages(sess.id);
  const handoff = await prepareHandoff(
    rt,
    switched,
    profile2,
    raw,
    [],
    "continue replication",
    new AbortController().signal,
    false
  );
  handoff.commit();

  assert.equal(previewMaterials.length, 2);
  assert.equal(
    previewMaterials.every((m) => m.selectable),
    true
  );
  assert.equal(handoff.prior[0]?.attachments?.length, 2);
  assert.equal(handoff.attachments(m1)?.length, 2);
  assert.equal(db.historyScope(sess.id)?.materials[m1.id], undefined);
});

test("AUD-14: GoalDriver rollbackGoalsForRetry retires discarded goals, prevents suspended resurrection, and rebinds retried replication message IDs", (t) => {
  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  const proj = db.upsertProject("p", process.cwd());
  const sess = db.createSession(proj.id, "api:p1", "Rollback");
  const retiredRuns: string[] = [];
  const driver = new GoalDriver({
    getPersistedGoal: (id) => db.getSessionActiveGoal(id),
    setPersistedGoal: (id, g) => db.setSessionActiveGoal(id, g),
    onGoalRetired: (_sid, runId) => retiredRuns.push(runId),
  });

  const msg1 = db.addMessage({ sessionId: sess.id, role: "user", content: "Hello" });
  db.addMessage({ sessionId: sess.id, role: "assistant", content: "Hi" });
  const msg2 = db.addMessage({ sessionId: sess.id, role: "user", content: "/replicate" });
  db.addMessage({ sessionId: sess.id, role: "assistant", content: "Need info" });

  // Start replication goal anchored on msg2 and move to waiting_user
  const created = driver.createGoal(sess.id, "Replicate monthly report", 10, {
    replication: { mode: "replicate", inputMessageId: msg2.id },
  });
  assert.equal(created.ok, true);
  const oldRunId = created.goal!.id;
  driver.updateGoal(sess.id, { status: "waiting_user", expectedRevision: created.goal!.revision });
  assert.equal(driver.getGoal(sess.id)?.status, "waiting_user");

  // 1) Retrying msg2 itself rolls back old waiting_user goal, allows fresh active armed goal, and rebinds UUID
  const allMsgs = db.listMessages(sess.id);
  const rb1 = driver.rollbackGoalsForRetry(sess.id, allMsgs.slice(2), 2);
  assert.equal(driver.getGoal(sess.id), null);

  const recreated = driver.createGoal(sess.id, "Replicate monthly report", 10, {
    replication: { mode: "replicate", inputMessageId: msg2.id },
  });
  assert.equal(recreated.ok, true);
  assert.notEqual(recreated.goal!.id, oldRunId);
  assert.equal(recreated.goal!.status, "active");
  assert.equal(driver.hasArmedGoal(sess.id), true);

  let replacedPair: { oldId: string; newId: string } | null = null;
  db.replaceTurnFrom({
    expectedIds: allMsgs.map((m) => m.id),
    fromIndex: 2,
    user: { sessionId: sess.id, role: "user", content: "/replicate", providerId: "api:p1" },
    assistant: { sessionId: sess.id, role: "assistant", content: "Done step 1", providerId: "api:p1" },
    onUserMessageReplaced: (oldId, newId) => {
      replacedPair = { oldId, newId };
      driver.rebindReplicationMessageId(sess.id, oldId, newId);
    },
  });
  rb1.commit();

  assert.deepEqual(retiredRuns, [oldRunId]);
  assert.ok(replacedPair);
  assert.equal(
    driver.getGoal(sess.id)?.replication?.inputMessageId,
    (replacedPair as { newId: string }).newId
  );

  // Completing the new goal must NOT resurrect the discarded old goal from suspended stack
  driver.updateGoal(sess.id, { status: "complete" });
  assert.equal(driver.getGoal(sess.id)?.status, "complete");
  assert.equal(driver.getGoal(sess.id)?.id, recreated.goal!.id);

  // 2) Rolling back to msg1 (before /replicate) clears replication goal; restore() recovers if retry cancels
  const afterRetryMsgs = db.listMessages(sess.id);
  const newAnchorId = afterRetryMsgs[2]!.id;
  const g3 = driver.createGoal(sess.id, "Replicate Q2", 10, {
    replication: { mode: "replicate", inputMessageId: newAnchorId },
  }).goal!;
  driver.updateGoal(sess.id, { status: "waiting_user", expectedRevision: g3.revision });

  const rbCancel = driver.rollbackGoalsForRetry(sess.id, afterRetryMsgs.slice(0), 0);
  assert.equal(driver.getGoal(sess.id), null);
  rbCancel.restore();
  assert.equal(driver.getGoal(sess.id)?.id, g3.id);
  assert.equal(driver.getGoal(sess.id)?.status, "waiting_user");

  const rbCommit = driver.rollbackGoalsForRetry(sess.id, afterRetryMsgs.slice(0), 0);
  rbCommit.commit();
  assert.equal(driver.getGoal(sess.id), null);
  assert.ok(retiredRuns.includes(g3.id));
  assert.ok(msg1.id);
});

test("AUD-25: rehydratePersistedSessionLocalPaths restores external persisted attachments after restart while blocking sensitive paths", async (t) => {
  const projDir = await makeTempDir(t, "vl-aud25-proj-");
  const extDir = await makeTempDir(t, "vl-aud25-ext-");
  const dataDir = await makeTempDir(t, "vl-aud25-data-");
  const allowedExtFile = join(extDir, "contract.pdf");
  const secretDataFile = join(dataDir, "config.json");
  await writeFile(allowedExtFile, "%PDF-1.4");
  await writeFile(secretDataFile, "{}");

  const prior: MessageRecord[] = [
    {
      id: "m1",
      sessionId: "s1",
      role: "user",
      content: "Analyze this",
      thought: "",
      toolCalls: [],
      providerId: null,
      createdAt: new Date().toISOString(),
      attachments: [
        { id: "att1", kind: "file", name: "contract.pdf", path: allowedExtFile, isExternal: true },
        { id: "att2", kind: "file", name: "config.json", path: secretDataFile, isExternal: true },
      ],
    },
  ];
  const rt = {
    dataDir,
    authorizedChatLocalPaths: new Set<string>(), // cold start after restart!
  } as unknown as MainRuntime;

  const rehydrated = rehydratePersistedSessionLocalPaths({
    rt,
    prior,
    getAttachments: (m) => m.attachments,
    projectRoot: projDir,
  });
  assert.equal(rehydrated.has(allowedExtFile), true);
  assert.equal(rehydrated.has(secretDataFile), false);

  const authorized = collectSessionAuthorizedPaths(
    rt,
    [],
    prior,
    (m) => m.attachments,
    undefined,
    rehydrated
  );
  assert.equal(authorized.has(allowedExtFile), true);
  assert.equal(authorized.has(secretDataFile), false);
});

test("AUD-26: cleanGeneration unmasks PII filenames, writeRehearsalSelection excludes target sheets on mixed workbooks, cancel clears pendingQuestion, and Loomi waiting_user updates model route", async (t) => {
  const dir = await makeTempDir(t, "vl-aud26-");

  // 1) cleanGeneration unmasks PII placeholders in tool args before execution
  const shield = createReversiblePiiShield();
  const maskedPrompt = shield.mask("inputs/payroll alice@example.com.xlsx");
  assert.notEqual(maskedPrompt.text, "inputs/payroll alice@example.com.xlsx");

  let receivedPath = "";
  const wrapped = cleanGeneration(
    {
      rt: {} as MainRuntime,
      model: { providerId: "api:p", modelId: "m", thoughtLevel: null },
      sessionId: "s1",
      dir,
      prompt: "Read inputs/payroll alice@example.com.xlsx",
      tools: [],
      signal: new AbortController().signal,
      execute: async (_name, args) => {
        receivedPath = String(args.path ?? "");
        return {
          outputText: "Found email alice@example.com",
          images: [{ mimeType: "image/png", dataBase64: "AAA" }],
        };
      },
    },
    shield,
    true
  );
  assert.ok(!wrapped.prompt.includes("alice@example.com"));
  const execRes = await wrapped.execute("veloom_run_python", { path: maskedPrompt.text });
  assert.equal(receivedPath, "inputs/payroll alice@example.com.xlsx");
  assert.ok(!execRes.outputText.includes("alice@example.com"));
  assert.deepEqual(execRes.images, []);

  // 2) Mixed workbook: whole workbook as source + "Summary" sheet as target -> target sheet excluded from trial workbook
  const srcWb = new ExcelJS.Workbook();
  const rawSheet = srcWb.addWorksheet("RawData");
  rawSheet.getCell("A1").value = "Revenue";
  rawSheet.getCell("B1").value = 4200;
  const targetSheet = srcWb.addWorksheet("Summary");
  targetSheet.getCell("A1").value = "SECRET_ANSWER";
  const mixedPath = join(dir, "report.xlsm");
  const projectedPath = join(dir, "projected.xlsx");
  await srcWb.xlsx.writeFile(mixedPath);

  await writeRehearsalSelection(
    mixedPath,
    projectedPath,
    [
      { path: mixedPath, identity: "id1", role: "source", manual: true },
      {
        path: mixedPath,
        identity: "id1",
        role: "target",
        manual: true,
        docScope: { kind: "spreadsheet", sheet: "Summary", label: "Summary" },
      },
    ],
    true,
    new AbortController().signal
  );

  const outWb = new ExcelJS.Workbook();
  await outWb.xlsx.readFile(projectedPath);
  assert.ok(outWb.getWorksheet("RawData"));
  assert.equal(outWb.getWorksheet("RawData")?.getCell("B1").value, 4200);
  assert.equal(outWb.getWorksheet("Summary"), undefined);

  // 3) Pausing waiting_user goal + syncReplicationQuestion clears pendingQuestion
  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  const proj = db.upsertProject("p", dir);
  const sess = db.createSession(proj.id, "api:p1", "AskCancel");
  const driver = new GoalDriver({
    getPersistedGoal: (id) => db.getSessionActiveGoal(id),
    setPersistedGoal: (id, g) => db.setSessionActiveGoal(id, g),
  });
  const noopWfDeps = {
    getPlanMode: () => false,
    setPlanMode: () => {},
    isTurnActive: () => false,
    deliverLateAnswer: () => {},
  };
  const wf = new SessionWorkflowManager({
    ...noopWfDeps,
    getReplicationQuestion: (sid) => {
      const g = driver.getGoal(sid);
      return g?.replication && g.status === "waiting_user" ? g.question : undefined;
    },
    saveReplicationQuestion: (sid, q, ans) => driver.rememberReplicationQuestion(sid, q, ans),
  });
  const g = driver.createGoal(sess.id, "Replicate", 10, {
    replication: { mode: "replicate", inputMessageId: "m1" },
  }).goal!;
  driver.updateGoal(sess.id, { status: "waiting_user", expectedRevision: g.revision });
  const askPromise = wf.askUser(sess.id, { mode: "blocking", question: "Which currency?" });
  assert.ok(wf.getSnapshot(sess.id).pendingQuestion);
  driver.pauseGoal(sess.id);
  wf.syncReplicationQuestion(sess.id);
  assert.equal((await askPromise).kind, "skipped");
  assert.equal(wf.getSnapshot(sess.id).pendingQuestion, null);

  // 4) Loomi waiting_user model switch updates saved route
  const { LoomLiteDb } = await import("../packages/context-loom/src/lite/LoomLiteDb.js");
  const { insertTurn } = await import("../packages/context-loom/src/lite/LoomWork.js");
  const loomDb = new LoomLiteDb(join(dir, "loom.sqlite"));
  t.after(() => loomDb.close());
  const loomiScope = { projectId: "demo", domain: "work" as const };
  const { loomiReplicationId } = await import("../apps/desktop/src/LoomiReplication.js");
  const loomiSid = loomiReplicationId(loomiScope);
  insertTurn(loomDb.db, "turn-anchor-1", "work", "user", "/replicate", Date.now(), []);
  loomDb.db.prepare("UPDATE agent_turns SET execution_json=? WHERE turn_id=?").run(
    JSON.stringify({
      route: {
        op: "chat",
        projectId: "demo",
        domain: "work",
        providerId: "api:old",
        modelId: "old-model",
        access: { preset: "full", providerId: "api:old", modelId: "old-model" },
      },
    }),
    "turn-anchor-1"
  );
  const loomiDriver = new GoalDriver({
    getPersistedGoal: (sid) => {
      const row = loomDb.db
        .prepare(
          "SELECT json_extract(execution_json,'$.activeGoal') g FROM agent_turns WHERE turn_id='turn-anchor-1'"
        )
        .get() as { g?: string } | undefined;
      return row?.g && sid === loomiSid ? JSON.parse(row.g) : null;
    },
    setPersistedGoal: (_sid, goalObj) => {
      loomDb.db
        .prepare(
          "UPDATE agent_turns SET execution_json=json_set(execution_json,'$.activeGoal',json(?)) WHERE turn_id='turn-anchor-1'"
        )
        .run(JSON.stringify(goalObj));
    },
  });
  const lg = loomiDriver.createGoal(loomiSid, "Loomi replicate", 10, {
    replication: { mode: "replicate", inputMessageId: "turn-anchor-1" },
  }).goal!;
  loomiDriver.updateGoal(loomiSid, { status: "waiting_user", expectedRevision: lg.revision });

  const dispatchedRequests: Array<Record<string, unknown>> = [];
  const loomiRt = {
    activeTurns: new Map(),
    goalDriver: loomiDriver,
    sessionWorkflows: new SessionWorkflowManager(noopWfDeps),
    loomCore: {
      loomDb: loomDb.db,
      lite: async (req: Record<string, unknown>) => {
        dispatchedRequests.push(req);
        return { turns: [], cards: [], work: [], gaps: [] };
      },
    },
  } as unknown as MainRuntime;

  const ctrlRes = await controlLoomiReplication(
    loomiRt,
    loomiSid,
    { text: "Use USD", providerId: "api:new", modelId: "new-model" },
    false
  );
  assert.equal(ctrlRes.ok, true);
  assert.equal(dispatchedRequests.length, 1);
  assert.equal(dispatchedRequests[0]?.providerId, "api:new");
  assert.equal(dispatchedRequests[0]?.modelId, "new-model");
  assert.equal((dispatchedRequests[0]?.access as { preset?: string } | undefined)?.preset, "ask");
});

test("AUD-31 & AUD-72: moveProjectItems migrates/copies sibling .assets/ files, and pure doc media transcription notifies workspace changes", async (t) => {
  const root = await makeTempDir(t, "vl-aud31-72-");
  const inboxDir = join(root, "inbox");
  const archiveDir = join(root, "archive");
  await mkdir(join(inboxDir, ".assets"), { recursive: true });
  await mkdir(archiveDir, { recursive: true });

  const soloAudio = join(inboxDir, ".assets", "note_rec.wav");
  const sharedImg = join(inboxDir, ".assets", "diagram.png");
  await writeFile(soloAudio, "RIFF-audio");
  await writeFile(sharedImg, "PNG-image");

  const md1 = join(inboxDir, "note.md");
  const md2 = join(inboxDir, "other.md");
  await writeFile(md1, "<!-- veloom-audio: .assets/note_rec.wav -->\n\n# Note\n![d](.assets/diagram.png)\n");
  await writeFile(md2, "# Other\n![d](.assets/diagram.png)\n");

  const moveRes = await moveProjectItems(root, [md1], archiveDir);
  assert.equal(moveRes.error, undefined);
  assert.equal(moveRes.moved.length, 1);
  // Exclusive asset moved out of inbox/.assets into archive/.assets
  assert.equal(existsSync(soloAudio), false);
  assert.equal(existsSync(join(archiveDir, ".assets", "note_rec.wav")), true);
  // Shared asset copied into archive/.assets while remaining intact for other.md
  assert.equal(existsSync(sharedImg), true);
  assert.equal(existsSync(join(archiveDir, ".assets", "diagram.png")), true);

  // AUD-72: pure doc transcription (ingestToLoomi: false) calls notifyWorkspaceChanged when project is authorized
  const mediaFile = join(archiveDir, "meeting.wav");
  await writeFile(mediaFile, "RIFF-fake");
  const notified: Array<{ projectId: string; filePath: string }> = [];
  const txRes = await transcribeWorkspaceMediaToMarkdown(
    {
      dataDir: join(root, ".data"),
      resolveProjectFile: async (_pr, fp) => ({ verifiedRoot: root, safePath: fp }),
      getProtectedFilePatterns: async () => [],
      listProjects: () => [{ id: "proj-1", path: root, name: "Root" }],
      transcribeAudioFile: async () => ({
        ok: true,
        text: "Hello world",
        durationSec: 3,
        segments: [{ startSec: 0, endSec: 3, text: "Hello world" }],
      }),
      getLoomOverview: async () => ({
        enabled: true,
        options: {
          sources: [{ category: "workspace", account: "proj-1", enabled: true }],
        },
      }),
      isCloudSpeechEngine: () => false,
      isProjectLocalOnly: async () => false,
      notifyWorkspaceChanged: async (projectId, filePath) => {
        notified.push({ projectId, filePath });
      },
      notifyCaptureSaved: () => {},
    },
    {
      projectRoot: root,
      projectId: "proj-1",
      filePath: mediaFile,
      ingestToLoomi: false,
    }
  );
  assert.equal(txRes.ok, true);
  assert.equal(notified.length, 1);
  assert.equal(notified[0]?.projectId, "proj-1");
  assert.equal(notified[0]?.filePath, txRes.markdownPath);
  const mdText = await readFile(txRes.markdownPath!, "utf8");
  assert.ok(mdText.includes("<!-- veloom-audio: meeting.wav -->"));
});
