import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { Document, Packer, Paragraph } from "docx";
import {
  buildOpenCodeV1PermissionObject,
  buildOpenCodeV2PermissionRules,
} from "../apps/desktop/src/ProviderScopeAdapter.js";
import { SessionWorkflowManager } from "../apps/desktop/src/SessionWorkflowState.js";
import { loadSkillContext } from "../apps/desktop/src/SkillContext.js";
import { buildSubagentSystemPrompt } from "../apps/desktop/src/SubagentHelpers.js";
import { scheduledAcpPermission, taskPermissions } from "../apps/desktop/src/TaskPermissions.js";
import { buildApiWorkspaceToolset } from "../apps/desktop/src/WorkspaceTools.js";
import type { ScheduledTaskRecord } from "../packages/shared/src/Types.js";

const electronMockUrl =
  "data:text/javascript," +
  encodeURIComponent(
    "export const net={},app={isReady:()=>false,getPath:()=>'/tmp',getLocale:()=>'zh-CN'},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
      "nativeTheme={},Notification={},session={},safeStorage={},screen={},nativeImage={},protocol={};"
  );
const electronHook = registerHooks({
  resolve(name, context, next) {
    return name === "electron" ? { shortCircuit: true, url: electronMockUrl } : next(name, context);
  },
});
const { resolveAcpWorkspaceHostTools } = await import(
  "../apps/desktop/src/MainAcpWorkspaceBridge.js"
).finally(() => electronHook.deregister());

test("P2-R1-A-P0-1: Loomi defaultOfficeDraftMode='apply' edits on omitted mode while explicit propose fails closed", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vl-w3a-p01-"));
  t.after(() => moveToSystemTrash(root).catch(() => {}));
  const docPath = join(root, "report.docx");
  const base = await Packer.toBuffer(
    new Document({ sections: [{ children: [new Paragraph("Amount 10")] }] })
  );
  await writeFile(docPath, base);
  let approvals = 0;
  const toolset = await buildApiWorkspaceToolset({
    projectRoot: root,
    projectName: "Loomi",
    draftsDir: "",
    defaultOfficeDraftMode: "apply",
    listMcpServers: async () => [],
    authorize: async () => {
      approvals += 1;
      return true;
    },
    onDraft: async () => {},
    onWrite: () => {},
  });
  t.after(() => toolset.dispose());

  const ops = [{ op: "replace_text", find: "10", replace: "20" }];
  const proposeOut = await toolset.executeTool("veloom_edit_docx", {
    path: docPath,
    ops,
    mode: "propose",
  });
  assert.equal(proposeOut.isError, true);
  assert.equal(approvals, 0);
  assert.deepEqual(await readFile(docPath), base);

  const applyOut = await toolset.executeTool("veloom_edit_docx", { path: docPath, ops });
  assert.ok(!applyOut.isError, applyOut.outputText);
  assert.equal(approvals, 1);
});

test("P2-R1-A-P0-3: ProviderScopeAdapter carves out plugin-cli-runtime read-only and re-denies dsh-cua", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "vl-w3a-p03-"));
  t.after(() => moveToSystemTrash(base).catch(() => {}));
  const dataDir = join(base, "veloom-data-test");
  const projDir = join(base, "proj");
  await mkdir(dataDir, { recursive: true });
  await mkdir(projDir, { recursive: true });
  const { realpath } = await import("node:fs/promises");
  const realDataDir = (await realpath(dataDir)).replaceAll("\\", "/");
  const cliDir = `${realDataDir}/plugin-cli-runtime`;
  const cuaDir = `${cliDir}/dsh-cua`;
  const v2 = buildOpenCodeV2PermissionRules({ dataDir: realDataDir, projectPath: await realpath(projDir) });
  const lastMatch = (action: string, resource: string) =>
    [...v2].reverse().find((r) => (r.action === action || r.action === "*") && r.resource === resource)
      ?.effect;
  assert.equal(lastMatch("read", `${cliDir}/**`), "allow");
  assert.equal(lastMatch("read", `${cuaDir}/**`), "deny");
  assert.equal(lastMatch("edit", `${cliDir}/**`), undefined);
  assert.equal(lastMatch("edit", `${realDataDir}/**`), "deny");
  assert.equal(lastMatch("read", `${realDataDir}/**`), "deny");

  const v1 = buildOpenCodeV1PermissionObject({
    dataDir: realDataDir,
    projectPath: await realpath(projDir),
  }) as {
    read: Record<string, string>;
    edit: Record<string, string>;
  };
  assert.equal(v1.read[`${cliDir}/**`], "allow");
  assert.equal(v1.read[`${cuaDir}/**`], "deny");
  assert.equal(v1.edit[`${cliDir}/**`], undefined);
  assert.equal(v1.edit[`${realDataDir}/**`], "deny");
  assert.equal(v1.read[`${realDataDir}/**`], "deny");
});

test("P2-R1-A-P0-3 / P2-1: SkillContext parses JSON selectedGroups and supports hideSavePersonalSkill", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vl-w3a-skill-"));
  t.after(() => moveToSystemTrash(root).catch(() => {}));
  await mkdir(root, { recursive: true });
  const skillPath = join(root, "SKILL.md");
  await writeFile(skillPath, "# Test Skill\nBody");
  const ctx = await loadSkillContext(
    {
      listSkills: async () => [
        {
          name: "sample-skill",
          description: "Sample skill",
          scope: "project",
          path: skillPath,
          enabled: true,
        },
      ],
      listPlugins: async () => [
        {
          id: "dingtalk",
          name: "DingTalk",
          version: "1.0.0",
          description: "DingTalk CLI",
          enabled: true,
          installPath: root,
          mcpServersCount: 0,
          skillsCount: 0,
          cli: { command: "dws" },
          settings: {
            selectedGroups: JSON.stringify([{ id: "cid123", label: "Core Team" }]),
          },
        } as never,
      ],
    },
    root,
    "hello",
    { allowCommands: true, hideSavePersonalSkill: true }
  );
  assert.ok(ctx.prompt?.includes("Core Team (cid123)"), ctx.prompt ?? "");
  assert.equal(ctx.prompt?.includes("veloom_save_personal_skill"), false);
});

test("P2-R1-A-P1-1 / P1-3 / P2-1 / P2-2: Plan Mode exposed tools, boundWorkspaceTools, ACP subagent prompt, scheduled webSearch", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vl-w3a-plan-"));
  t.after(() => moveToSystemTrash(root).catch(() => {}));
  let planMode = true;
  const manager = new SessionWorkflowManager({
    getPlanMode: () => planMode,
    setPlanMode: (_sid, enabled) => {
      planMode = enabled;
    },
    isTurnActive: () => true,
    deliverLateAnswer: () => {},
    onWorkflowUpdated: () => {},
    onSessionStatusesUpdated: () => {},
  });
  const toolset = await buildApiWorkspaceToolset({
    projectRoot: root,
    projectName: "PlanTest",
    draftsDir: join(root, "drafts"),
    workflow: { sessionId: "s1", manager },
    listMcpServers: async () => [],
    onDraft: async () => {},
    onWrite: () => {},
  });
  t.after(() => toolset.dispose());
  const exposedNames = new Set(toolset.tools.map((tool) => tool.name));
  assert.equal(exposedNames.has("write_project_file"), false);
  assert.equal(exposedNames.has("veloom_run_command"), false);
  assert.equal(exposedNames.has("veloom_exit_plan_mode"), true);

  const chatHost = resolveAcpWorkspaceHostTools(false);
  for (const required of [
    "veloom_read_document",
    "veloom_get_canvas_selection",
    "veloom_propose_edit",
    "veloom_propose_mindmap_edit",
  ]) {
    assert.ok(chatHost.boundWorkspaceTools.includes(required), `missing ${required}`);
  }
  assert.ok(chatHost.hostTools.includes("plan_exit"));
  assert.equal(resolveAcpWorkspaceHostTools(true).hostTools.includes("plan_exit"), false);

  const acpSubPrompt = buildSubagentSystemPrompt({
    name: "reader",
    role: "review",
    depth: 1,
    maxDepth: 2,
    providerKind: "acp",
  });
  assert.equal(acpSubPrompt.includes("make requested edits"), false);

  const baseTask = {
    id: "t1",
    name: "Search",
    projectId: "p1",
    providerId: "codex" as const,
    prompt: "search",
    scheduleKind: "daily" as const,
    cron: "0 9 * * *",
    enabled: true,
    docPaths: [],
    externalPaths: [],
    permissions: taskPermissions({ nativeAgent: true, webSearch: true }),
    createdAt: 0,
    updatedAt: 0,
  } as unknown as ScheduledTaskRecord;
  const allowSearch = await scheduledAcpPermission(baseTask, root, {
    sessionId: "run1",
    options: [{ optionId: "yes", kind: "allow_once", name: "allow" }],
    toolCall: { toolCallId: "s1", kind: "search", title: "web search" },
  });
  assert.equal(allowSearch.outcome.outcome, "selected");

  const denySearch = await scheduledAcpPermission(
    { ...baseTask, permissions: taskPermissions({ nativeAgent: true, webSearch: false }) },
    root,
    {
      sessionId: "run1",
      options: [{ optionId: "yes", kind: "allow_once", name: "allow" }],
      toolCall: { toolCallId: "s2", kind: "fetch", title: "fetch url" },
    }
  );
  assert.equal(denySearch.outcome.outcome, "cancelled");
});
