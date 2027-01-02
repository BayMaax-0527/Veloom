import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TurnInbox } from "@veloom/acp-gateway";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type { ApiProviderProfile, ProviderId, SessionRecord } from "@veloom/shared/Types.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { JobRegistry } from "../apps/desktop/src/JobRegistry.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { SessionWorkflowManager } from "../apps/desktop/src/SessionWorkflowState.js";
import { SidechatService } from "../apps/desktop/src/SidechatService.js";
import { SubagentService } from "../apps/desktop/src/SubagentService.js";
import {
  executeSubagentTool,
  SUBAGENT_INTERRUPT_TOOL_NAME,
  SUBAGENT_SEND_MESSAGE_TOOL_NAME,
  SUBAGENT_SPAWN_TOOL_NAME,
} from "../apps/desktop/src/SubagentTools.js";

const electronStubUrl =
  "data:text/javascript," +
  encodeURIComponent(
    "export const net={},app={getPath:()=>'/tmp'},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={},nativeTheme={},session={},safeStorage={},screen={},nativeImage={},protocol={},Notification={isSupported:()=>false};"
  );
const electronHook = registerHooks({
  resolve(specifier, context, next) {
    return specifier === "electron" ? { shortCircuit: true, url: electronStubUrl } : next(specifier, context);
  },
});
const [{ formatTurnInboxItemsForStandaloneTurn, scheduleQueuedFollowupTurn }, { executeChatTurn }] =
  await Promise.all([
    import("../apps/desktop/src/MainTurnHelpers.js"),
    import("../apps/desktop/src/MainTurnExecution.js"),
  ]).finally(() => electronHook.deregister());

const TEST_API_PROFILE: ApiProviderProfile = {
  id: "p1",
  name: "P1",
  protocol: "openai-compatible",
  baseUrl: "https://example.test/v1",
  apiKey: "k",
  enabled: true,
  defaultModel: "gpt-5",
  models: ["gpt-5"],
};

test("BE2-P1-8 & BE2-P1-9 & BE2-P2-12: Sidechat/Subagent TOCTOU & teardown, ACP providerId/modelId separation, and ownership validation", async () => {
  const sessionA: SessionRecord = {
    id: "sess-A",
    projectId: "proj-1",
    providerId: "api:p1",
    modelId: "gpt-5",
    thoughtLevel: null,
    modeId: null,
    acpSessionId: null,
    groupId: null,
    pinned: false,
    archived: false,
    sortOrder: 0,
    title: "A",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const sessionB: SessionRecord = { ...sessionA, id: "sess-B", title: "B" };

  // 1) Sidechat TOCTOU: concurrent send blocked during async resolveRunner, close cancels cleanly, disposeAll awaits teardown
  let releaseProfiles!: () => void;
  const profilesGate = new Promise<void>((resolve) => {
    releaseProfiles = resolve;
  });
  let runnerCalls = 0;
  let releaseRun!: () => void;
  const sidechat = new SidechatService({
    getSession: (sid) => (sid === "sess-A" ? sessionA : null),
    getProjectPath: () => process.cwd(),
    listMessages: () => [],
    listApiProfiles: async () => {
      await profilesGate;
      return [TEST_API_PROFILE];
    },
    runDirectPrompt: async ({ signal }) => {
      runnerCalls += 1;
      await new Promise<void>((resolve) => {
        releaseRun = resolve;
        signal.addEventListener("abort", () => setTimeout(resolve, 20), { once: true });
      });
      return { stopReason: "end_turn" };
    },
  });

  const created = await sidechat.createSidechat({ parentSessionId: "sess-A" });
  assert.equal(created.ok, true);
  const tid = created.thread!.id;

  const firstSend = sidechat.sendMessage(tid, "first");
  const concurrentSend = await sidechat.sendMessage(tid, "second");
  assert.equal(concurrentSend.ok, false);
  assert.match(concurrentSend.error ?? "", /already generating/i);

  // Close thread while resolveRunner is still pending -> runner must NEVER launch
  sidechat.closeSidechat(tid);
  releaseProfiles();
  const firstRes = await firstSend;
  assert.equal(firstRes.ok, false);
  assert.equal(runnerCalls, 0);

  // disposeAll waits for active execution teardown
  const created2 = await sidechat.createSidechat({ parentSessionId: "sess-A" });
  const runningSend = sidechat.sendMessage(created2.thread!.id, "run");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(runnerCalls, 1);
  let settledBeforeDispose = false;
  void runningSend.then(() => {
    settledBeforeDispose = true;
  });
  await sidechat.disposeAll();
  assert.equal(settledBeforeDispose, true);
  releaseRun?.();

  // 2) Subagent ACP providerId vs modelId separation + TOCTOU on disposeSession + ownership checks
  const acpCalls: Array<{ providerId?: ProviderId; modelId?: string }> = [];
  let releaseSubProfiles!: () => void;
  const subProfilesGate = new Promise<void>((resolve) => {
    releaseSubProfiles = resolve;
  });
  let subDone = false;
  const subagents = new SubagentService({
    getSession: (sid) => (sid === "sess-A" ? sessionA : sid === "sess-B" ? sessionB : null),
    getProject: () => ({ id: "proj-1", name: "P", path: process.cwd() }),
    listMessages: () => [],
    listApiProfiles: async () => {
      await subProfilesGate;
      return [TEST_API_PROFILE];
    },
    runAcpSubagent: async (params) => {
      acpCalls.push({ providerId: params.providerId, modelId: params.modelId });
      await new Promise<void>((resolve) => {
        if (params.signal.aborted) return resolve();
        params.signal.addEventListener(
          "abort",
          () =>
            setTimeout(() => {
              subDone = true;
              resolve();
            }, 20),
          { once: true }
        );
      });
      return { text: "ok", stopReason: "cancelled", modelId: params.modelId };
    },
  });

  // Case A: explicit providerId + modelId
  const acp1 = await executeSubagentTool(
    SUBAGENT_SPAWN_TOOL_NAME,
    { prompt: "task 1", providerKind: "acp", providerId: "codex", modelId: "gpt-5" },
    { sessionId: "sess-A", depth: 0, service: subagents }
  );
  assert.equal(acp1.isError, undefined);
  const acp1Id = JSON.parse(acp1.outputText).id as string;

  // Case B: modelId only ("gpt-5") must NOT overwrite providerId with "gpt-5"
  const acp2 = await executeSubagentTool(
    SUBAGENT_SPAWN_TOOL_NAME,
    { prompt: "task 2", providerKind: "acp", modelId: "gpt-5" },
    { sessionId: "sess-A", depth: 0, service: subagents }
  );
  assert.equal(acp2.isError, undefined);

  // Case C: legacy shorthand modelId="codex" selects providerId="codex" without passing "codex" as modelId
  const acp3 = await executeSubagentTool(
    SUBAGENT_SPAWN_TOOL_NAME,
    { prompt: "task 3", providerKind: "acp", modelId: "codex" },
    { sessionId: "sess-A", depth: 0, service: subagents }
  );
  assert.equal(acp3.isError, undefined);

  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(acpCalls, [
    { providerId: "codex", modelId: "gpt-5" },
    { providerId: undefined, modelId: "gpt-5" },
    { providerId: "codex", modelId: undefined },
  ]);

  // BE2-P2-12: Ownership validation on send_agent_message & interrupt_agent
  const foreignSend = await executeSubagentTool(
    SUBAGENT_SEND_MESSAGE_TOOL_NAME,
    { agentId: acp1Id, message: "hijack" },
    { sessionId: "sess-B", depth: 0, service: subagents }
  );
  assert.equal(foreignSend.isError, true);
  const foreignInterrupt = await executeSubagentTool(
    SUBAGENT_INTERRUPT_TOOL_NAME,
    { agentId: acp1Id },
    { sessionId: "sess-B", depth: 0, service: subagents }
  );
  assert.equal(foreignInterrupt.isError, true);

  // TOCTOU: disposeSession during pending direct launch rejects without registering orphan
  const pendingLaunch = subagents.launchSubagent({ parentSessionId: "sess-B", prompt: "direct task" });
  subagents.disposeSession("sess-B");
  releaseSubProfiles();
  const launchRes = await pendingLaunch;
  assert.equal(launchRes.ok, false);
  assert.equal(subagents.listSubagents("sess-B").length, 0);

  // disposeAll awaits ACP runner cleanup
  await subagents.disposeAll();
  assert.equal(subDone, true);
});

test("BE2-P1-10: scheduleQueuedFollowupTurn avoids <system_reminder> wrappers and drains queue after /plan slash command", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "veloom-be2-p1-10-")));
  const db = new VeloomDatabase(join(root, "test.sqlite"));
  try {
    const proj = db.upsertProject("ProjSlash", root);
    const sess = db.createSession(proj.id, "api:p1", "Slash Session");
    const inbox = new TurnInbox();
    inbox.inject('<job_completed id="j1">done</job_completed>', "job-completed");

    const standalone = formatTurnInboxItemsForStandaloneTurn(inbox.snapshot().nextStep);
    assert.equal(standalone.includes("<system_reminder>"), false);
    assert.equal(standalone, '<job_completed id="j1">done</job_completed>');

    const delivered: string[] = [];
    const planChanges: boolean[] = [];
    const rt = {
      db,
      isQuitting: false,
      activeTurns: new Map(),
      turnInboxes: new Map([[sess.id, inbox]]),
      liveSessions: new Map(),
      sessionWorkflows: new SessionWorkflowManager({
        getPlanMode: (sid) => db.getSessionPlanMode(sid),
        setPlanMode: (sid, enabled) => {
          planChanges.push(enabled);
          db.setSessionPlanMode(sid, enabled);
        },
        isTurnActive: () => false,
        deliverLateAnswer: () => {},
      }),
      mainWindow: null,
    } as unknown as MainRuntime;

    assert.equal(
      scheduleQueuedFollowupTurn(rt, sess.id, async (txt) => {
        delivered.push(txt);
        return { ok: true };
      }),
      true
    );
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(delivered, ['<job_completed id="j1">done</job_completed>']);

    inbox.followup("/plan off", "user");
    const res = await executeChatTurn(rt, sess.id, "/plan");
    assert.equal(res.ok, true);
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(planChanges, [true, false]);
    assert.equal(db.getSessionPlanMode(sess.id), false);
    assert.equal(inbox.snapshot().nextTurn.length, 0);
  } finally {
    db.close();
    await moveToSystemTrash(root).catch(() => {});
  }
});

test("BE2-P2-11, BE2-P2-13, BE2-P2-14: JobRegistry awaits spill close & sweeps stale logs; desktop runner/office hygiene verified", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "veloom-be2-p2-")));
  const spillDir = join(root, "job-spills");
  try {
    mkdirSync(spillDir, { recursive: true });
    const staleLog = join(spillDir, "job_stale123456.log");
    writeFileSync(staleLog, "leftover crash spill", "utf8");

    const registry = new JobRegistry({ spillDir, liveRingCapBytes: 256, settledTailCapBytes: 128 });
    const swept = await registry.sweepStaleSpillFiles();
    assert.equal(swept, 1);
    assert.equal(existsSync(staleLog), false);

    // Trigger a live spill and verify disposeAll waits for stream close & trashes spill file cleanly
    let spillPath = "";
    const job = registry.registerTaskJob({
      sessionId: "sess-job",
      label: "noisy",
      run: async ({ appendOutput }) => {
        appendOutput("x".repeat(600), "stdout");
      },
    });
    await new Promise((r) => setTimeout(r, 25));
    const snap = registry.getJob(job.id);
    assert.equal(snap?.spilled, true);
    spillPath = snap?.spillPath ?? "";
    assert.equal(Boolean(spillPath && existsSync(spillPath)), true);

    await registry.disposeAll();
    assert.equal(
      existsSync(spillPath),
      false,
      "disposeAll must await spill stream close and trash spill file"
    );

    // Verify BE2-P2-11 & BE2-P2-13 source invariants
    const subRunnerSrc = readFileSync("apps/desktop/src/SubagentDesktopRunner.ts", "utf8");
    assert.equal(subRunnerSrc.includes("autoApproveProjectReads !== false"), false);
    const officeSrc = readFileSync("apps/desktop/src/OfficeDocumentTools.ts", "utf8");
    assert.match(officeSrc, /randomUUID\(\)\.slice\(0, 8\)/);
    assert.match(officeSrc, /moveToSystemTrash\(stagePath\)/);
  } finally {
    await moveToSystemTrash(root).catch(() => {});
  }
});
