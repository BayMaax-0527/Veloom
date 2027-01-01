import assert from "node:assert/strict";
import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type { PersonalSkillReviewDraft, SkillInfo, StreamEvent } from "@veloom/shared/Types.js";
import { normalizePathForCompare } from "@veloom/shared/WinFsHelpers.js";
import { JobRegistry } from "../apps/desktop/src/JobRegistry.js";
import type { LiveSessionEntry, MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { loadSkillContext } from "../apps/desktop/src/SkillContext.js";
import { buildApiWorkspaceToolset } from "../apps/desktop/src/WorkspaceTools.js";

const hook = registerHooks({
  resolve(specifier, ctx, next) {
    if (specifier === "electron")
      return {
        shortCircuit: true,
        url:
          "data:text/javascript," +
          encodeURIComponent(
            "export const net={},app={isReady:()=>false,getLocale:()=> 'zh-CN'},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={},nativeTheme={},session={},safeStorage={},screen={},nativeImage={},protocol={},Notification={};"
          ),
      };
    return next(specifier, ctx);
  },
});
const { resolvePendingPersonalSkillReview } = await import("../apps/desktop/src/PersonalSkillTool.js");
const { createAcpHostWorkspaceToolHandler } = await import(
  "../apps/desktop/src/AcpHostWorkspaceTools.js"
).finally(() => hook.deregister());

const name = "集团 月报";
const binding = { mode: "replay", skillId: "managed" } as const;
const sections = ["inputs", "dept_pnl", "charts", "audit"];
const second = "部门汇总原文\n  + 抵销明细\n";
const draft = {
  mode: "update",
  kind: "replication",
  overwriteManagedId: binding.skillId,
  stageOnly: true,
  removeShards: ["audit"],
  shards: [{ name: "dept_pnl", title: "分部核对", contentMarkdown: second }],
};

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "VeloomSkillTools")));
  t.after(() => moveToSystemTrash(root).catch(() => {}));
  const path = join(root, "SKILL.md");
  const shadow = join(root, "Project.md");
  await writeFile(path, "RULES: monthly report");
  await writeFile(shadow, "UNRELATED PROJECT RULES");
  const selected: SkillInfo = {
    name,
    description: "每月合并",
    scope: "global",
    path,
    kind: "replication",
    managedPersonalId: binding.skillId,
    enabled: true,
    shards: sections.map((key, i) => ({
      name: key,
      title: "Section " + i,
      sizeBytes: 64,
      sha256: "a".repeat(64),
    })),
  };
  const skills: SkillInfo[] = [
    { name, scope: "project", path: shadow, description: "Project" },
    { name, scope: "plugin", path: shadow, description: "Plugin" },
    { name: "normal", scope: "project", path: shadow, description: "Normal" },
    selected,
  ];
  const reads: [string, string][] = [];
  const store = {
    listSkills: async () => skills,
    listPlugins: async () => [],
    async readPersonalSkillShard(id: string, shard: string) {
      reads.push([id, shard]);
      assert.equal(id, binding.skillId);
      assert.equal(shard, "dept_pnl");
      return second;
    },
  };
  return { root, skills, selected, store, reads };
}

test("R2 selected managed skill injects its outline and index once and never preloads shards", async (t) => {
  const { root, store, selected, reads } = await fixture(t);
  for (const native of [false, true]) {
    const options = { native, hasReadSkillTool: native, allowCommands: true };
    const selectedContext = await loadSkillContext(store, root, "/replay 集团 月报 二月", options);
    assert.deepEqual(selectedContext.replication, binding);
    assert.equal(
      selectedContext.skills.find((item) => item.name === name),
      selected
    );
    const first = selectedContext.selectedSkillPrompt!;
    assert.match(first, /RULES: monthly report/);
    assert.match(first, /<veloom_replication_reference /);
    assert.doesNotMatch(first, /<veloom_selected_skill /);
    assert.doesNotMatch(selectedContext.catalogPrompt!, /每月合并/);
    const isolated = { ...store, listSkills: async () => [selected] };
    for (const message of ["ordinary conversation", "/" + name, "/replicate"]) {
      const other = await loadSkillContext(isolated, root, message, options);
      assert.deepEqual(other.skills, []);
      assert.doesNotMatch(other.prompt ?? "", /RULES: monthly report|每月合并|dept_pnl/);
    }
    assert.match(first, /veloom_read_skill/);
    for (const key of sections) assert.ok(first.includes(key));
    assert.doesNotMatch(first, /UNRELATED PROJECT RULES|部门汇总原文/);
    const menu = await loadSkillContext(store, root, "/replay 旧名", {
      ...options,
      selectedSkillId: binding.skillId,
    });
    assert.deepEqual(menu.replication, binding);
    assert.equal(menu.selectedSkillPrompt, first);
    const resumed = await loadSkillContext(store, root, "逐笔抵销", { ...options, continuation: binding });
    assert.deepEqual(resumed.replication, binding);
    assert.match(resumed.selectedSkillPrompt!, /dept_pnl/);
    assert.doesNotMatch(resumed.selectedSkillPrompt!, /RULES: monthly report|部门汇总原文/);
    const separate = await loadSkillContext(store, root, "/normal", { ...options, continuation: binding });
    assert.equal(separate.replication, undefined);
    assert.match(separate.selectedSkillPrompt!, /UNRELATED PROJECT RULES/);
    const missing = await loadSkillContext(store, root, "说一下进度", {
      ...options,
      continuation: { ...binding, skillId: "removed" },
    });
    assert.equal(missing.replication, undefined);
    assert.doesNotMatch(missing.selectedSkillPrompt ?? "", /dept_pnl|veloom_replication/);
    const normal = await loadSkillContext(store, root, "/normal", options);
    assert.match(normal.selectedSkillPrompt!, /UNRELATED PROJECT RULES/);
    assert.doesNotMatch(normal.selectedSkillPrompt!, /dept_pnl|veloom_replication/);
  }
  assert.deepEqual(reads, []);
  selected.externallyModified = true;
  await assert.rejects(
    loadSkillContext(store, root, "/replay 集团 月报", {
      allowCommands: true,
      selectedSkillId: binding.skillId,
    })
  );
});

test("R2 direct and ACP tools read only the chosen managed shard, even with same-name catalog entries", async (t) => {
  const { root, skills, store, reads } = await fixture(t);
  const tools = await buildApiWorkspaceToolset({
    projectRoot: root,
    projectName: "Reports",
    draftsDir: root,
    skills,
    skillStore: store,
    selectedSkillId: binding.skillId,
    onDraft: async () => {},
    onWrite: () => {},
    authorize: async () => true,
    listMcpServers: async () => [],
    capabilities: { savePersonalSkill: async (args) => ({ outputText: JSON.stringify(args) }) },
  });
  t.after(() => tools.dispose());
  const schema = (tool: string) => tools.tools.find((item) => item.name === tool)!.inputSchema;
  assert.ok(Object.hasOwn(schema("veloom_read_skill").properties as object, "shard"));
  const save = schema("veloom_save_personal_skill");
  assert.ok(Object.hasOwn(save.properties as object, "referenceMarkdown"));
  assert.ok(Object.hasOwn(save.properties as object, "parametersMarkdown"));
  for (const key of Object.keys(draft)) assert.ok(Object.hasOwn(save.properties as object, key));
  assert.deepEqual(save.required ?? [], []);
  assert.deepEqual(
    JSON.parse((await tools.executeTool("veloom_save_personal_skill", draft)).outputText),
    draft
  );
  const sessionId = "pool";
  const eventId = "loomi:work";
  const entry = {
    inTurn: true,
    activeEventSessionId: eventId,
    activeTurnSkills: skills,
    activeReplication: { binding, runId: "feb" },
  } as unknown as LiveSessionEntry;
  const reviews: PersonalSkillReviewDraft[] = [];
  const runs: string[][] = [];
  const rt = {
    mainWindow: { isVisible: () => false, isDestroyed: () => false },
    loomCore: { isPopupLoomiSession: (id: string) => id === eventId },
    loomiPopup: {
      isDestroyed: () => false,
      once: () => {},
      off: () => {},
      webContents: {
        isDestroyed: () => false,
        send: (_channel: string, event: StreamEvent) => {
          if (event.type === "personal_skill_review_request") {
            reviews.push(event.draft);
            void resolvePendingPersonalSkillReview(rt, event.requestId, { approved: false });
          }
        },
      },
    },
    portableRuntimeService: {
      scratch: {
        async acquire(id: string, runId: string) {
          runs.push([id, runId]);
          return { dir: root, release() {} };
        },
      },
    },
    configStore: {
      ...store,
      readPersonalSkill: async (id: string) => {
        assert.equal(id, binding.skillId);
        return {
          skill: { name, description: "每月合并", kind: "replication" },
          body: "原始总纲",
          shards: [
            { name: "inputs", contentMarkdown: "原始输入" },
            { name: "dept_pnl", contentMarkdown: "旧版规则" },
            { name: "audit", contentMarkdown: "旧版校对" },
          ],
        };
      },
    },
    activeTurns: new Map([[eventId, new AbortController()]]),
    liveSessions: new Map([[sessionId, entry]]),
  } as unknown as MainRuntime;
  const acp = createAcpHostWorkspaceToolHandler({
    rt,
    sessionId,
    entry,
    project: { id: "loomi:main", name: "Reports", path: root },
  });
  const signal = new AbortController().signal;
  for (const read of [
    (args: Record<string, unknown>) => tools.executeTool("veloom_read_skill", args),
    (args: Record<string, unknown>) => acp("veloom_read_skill", args, signal),
  ]) {
    const before = reads.length;
    const outline = await read({ name });
    assert.ok(!outline.isError, outline.outputText);
    assert.match(outline.outputText, /RULES: monthly report/);
    assert.match(outline.outputText, /Section 1/);
    assert.doesNotMatch(outline.outputText, /部门汇总原文/);
    assert.equal(reads.length, before);
    assert.equal((await read({ name, shard: "dept_pnl" })).outputText, second);
    assert.equal((await read({ name: "normal" })).outputText, "UNRELATED PROJECT RULES");
    for (const shard of ["../evil.md", "dept_pnl.md", "missing", "", false])
      assert.equal((await read({ name, shard })).isError, true);
    assert.equal(reads.length, before + 1);
  }
  const wrong = await acp(
    "veloom_save_personal_skill",
    { ...draft, overwriteManagedId: "unrelated" },
    signal
  );
  assert.ok(wrong.isError);
  const staged = await acp("veloom_save_personal_skill", draft, signal);
  assert.ok(!staged.isError, staged.outputText);
  assert.equal(JSON.parse(staged.outputText).staged, true);
  assert.equal(reviews.length, 0);
  const submitted = await acp("veloom_save_personal_skill", {}, AbortSignal.timeout(5000));
  assert.ok(!submitted.isError, submitted.outputText);
  assert.deepEqual(runs, [
    [eventId, "feb"],
    [eventId, "feb"],
  ]);
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].body, "原始总纲");
  assert.deepEqual(reviews[0].shards, [{ name: "inputs", contentMarkdown: "原始输入" }, ...draft.shards]);
  assert.deepEqual(reviews[0].removeShards, ["audit"]);
  assert.deepEqual(reviews[0].changedShards, ["dept_pnl"]);
  entry.activeReplication = undefined;
  assert.equal((await acp("veloom_run_python", { code: "print(0)" }, signal)).isError, true);
  assert.equal((await acp("veloom_job_list", {}, signal)).isError, true);
  entry.inTurn = false;
  assert.equal((await acp("veloom_read_skill", { name, shard: "dept_pnl" }, signal)).isError, true);
  assert.equal(reads.length, 2);
});

test("R2 Loomi ACP can run Python and manage jobs only while bound to a replication task", async (t) => {
  const { root } = await fixture(t);
  const sessionId = "pool";
  const eventId = "loomi:work";
  const inputs = new Set([join(root, "SKILL.md")]);
  const entry = {
    inTurn: true,
    activeEventSessionId: eventId,
    activeReplication: { binding, paths: inputs, runId: "feb" },
  } as unknown as LiveSessionEntry;
  const registry = new JobRegistry();
  t.after(() => registry.disposeSession(eventId));
  t.after(() => registry.disposeSession(sessionId));
  const other = registry.registerTaskJob({ sessionId, label: "pool", run: async () => {} });
  const key = "portable-py:session-run:" + JSON.stringify([eventId, normalizePathForCompare(root)]);
  let executions = 0;
  const rt = {
    cachedPreferences: { projectReadOnlyMounts: {} },
    apiSessionApprovedPermissions: new Map([[eventId, new Set([key])]]),
    configStore: { getPermissionPolicy: async () => ({ rememberSessionApprovals: true }) },
    activeTurns: new Map([[eventId, new AbortController()]]),
    liveSessions: new Map([[sessionId, entry]]),
    jobRegistry: registry,
    portableRuntimeService: {
      isReady: async () => true,
      runPython: async (params: Record<string, unknown>) => {
        executions++;
        assert.equal(params.sessionId, eventId);
        assert.equal(params.runId, "feb");
        assert.equal(params.replication, true);
        assert.equal(params.rehearsal, false);
        assert.equal(params.authorizedLocalPaths, inputs);
        assert.equal(params.jobRegistry, registry);
        const job = registry.registerTaskJob({
          sessionId: eventId,
          label: "replay",
          run: async ({ signal, appendOutput }) => {
            appendOutput("月报 42");
            await new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve(), { once: true })
            );
          },
        });
        return { backgrounded: true, jobId: job.id };
      },
    },
  } as unknown as MainRuntime;
  const acp = createAcpHostWorkspaceToolHandler({
    rt,
    sessionId,
    entry,
    project: { id: "loomi:main", name: "Reports", path: root },
  });
  const invoke = (name: string, args: Record<string, unknown> = {}) =>
    acp(name, args, AbortSignal.timeout(4000));
  const run = () => invoke("veloom_run_python", { code: "print(42)" });
  entry.activeDocumentScopes = new Map([["plan.vmap", { revision: "r1", allowedNodeIds: ["n1"] }]]);
  assert.ok((await run()).isError);
  entry.activeDocumentScopes = undefined;
  const result = await run();
  assert.ok(!result.isError, result.outputText);
  const { jobId } = JSON.parse(result.outputText);
  const listed = JSON.parse((await invoke("veloom_job_list")).outputText);
  assert.deepEqual(
    listed.jobs.map((j: { id: string }) => j.id),
    [jobId]
  );
  for (const name of ["veloom_job_output", "veloom_job_kill"]) {
    assert.ok((await invoke(name, { jobId: other.id })).isError);
  }
  assert.equal(JSON.parse((await invoke("veloom_job_output", { jobId })).outputText).text, "月报 42");
  assert.equal(JSON.parse((await invoke("veloom_job_kill", { jobId })).outputText).job.status, "killed");
  entry.activeReplication = undefined;
  assert.ok((await run()).isError);
  assert.ok((await invoke("veloom_job_output", { jobId })).isError);
  assert.equal(executions, 1);
});
test("scheduled replay needs a binding and routes questions and results to the existing run", async (t) => {
  const { root, store } = await fixture(t);
  for (const native of [false, true]) {
    const options = { native, hasReadSkillTool: true, scheduled: true, allowCommands: false };
    for (const text of ["/replicate", "/replay " + name]) {
      const normal = await loadSkillContext(store, root, text, options);
      assert.equal(normal.replication, undefined);
      assert.doesNotMatch(normal.prompt ?? "", /veloom_replication/);
    }
    const selected = await loadSkillContext(store, root, "/replay", {
      ...options,
      selectedSkillId: binding.skillId,
    });
    assert.deepEqual(selected.replication, binding);
    assert.match(selected.prompt!, /RULES: monthly report/);
    assert.match(selected.prompt!, /veloom_ask_user/);
    assert.match(selected.prompt!, /veloom_present_files/);
    assert.doesNotMatch(
      selected.prompt!,
      /veloom_update_goal|veloom_save_personal_skill|UNRELATED PROJECT RULES/
    );
  }
});
