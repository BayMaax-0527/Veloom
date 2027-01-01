import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import {
  TurnInbox,
  runApiTurn,
  type ApiToolDefinition,
  type ApiToolExecResult,
} from "../packages/acp-gateway/src/Index.js";
import { generateXlsxBuffer } from "../packages/shared/src/OfficeDeliverables.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import type {
  ApiProviderProfile,
  MessageRecord,
  SessionRecord,
  SidechatStreamEvent,
} from "../packages/shared/src/Types.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { JobRegistry, OutputRing } from "../apps/desktop/src/JobRegistry.js";
import {
  executeJobTool,
  JOB_KILL_TOOL_NAME,
  JOB_LIST_TOOL_NAME,
  JOB_OUTPUT_TOOL_NAME,
} from "../apps/desktop/src/JobTools.js";
import {
  LOAD_MCP_TOOLS_NAME,
  McpToolLoader,
  type OfferedMcpToolEntry,
} from "../apps/desktop/src/McpToolLoader.js";
import {
  DOCUMENT_CONVERT_TOOL_NAME,
  DOCUMENT_RECALCULATE_TOOL_NAME,
  DOCUMENT_RENDER_TOOL_NAME,
  executeOfficeDocumentTool,
} from "../apps/desktop/src/OfficeDocumentTools.js";
import { buildSessionTrajectory } from "../apps/desktop/src/SessionTrajectory.js";
import { SidechatService } from "../apps/desktop/src/SidechatService.js";
import { executeWorkspaceRunCommand } from "../apps/desktop/src/WorkspaceToolsCommand.js";

// Tiny valid 1x1 transparent PNG
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

function makeMockMcpEntry(
  serverId: string,
  serverName: string,
  rawName: string,
  description: string
): OfferedMcpToolEntry {
  const exposedName = `mcp__${serverId.replace(/[^a-z0-9_]/gi, "_")}__${rawName.replace(/[^a-z0-9_]/gi, "_")}`;
  return {
    serverId,
    serverName,
    rawName,
    exposedName,
    definition: {
      name: exposedName,
      kind: "other",
      description: `[MCP: ${serverName}] ${description}`,
      inputSchema: { type: "object", properties: { q: { type: "string" } } },
    },
  };
}

function makeSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

test("F08 McpToolLoader: 1-line summaries, special MCP tool names, dynamic ApiModelLoop refresh, and server refresh recovery", async () => {
  const sessionStore = new Map<string, Map<string, Set<string>>>();
  const loader = new McpToolLoader({ threshold: 2, descriptionMaxLength: 72, sessionStore });

  const entries: OfferedMcpToolEntry[] = [
    makeMockMcpEntry(
      "srv-gh",
      "GitHub",
      "github/create-issue",
      "Create a new GitHub issue with labels and assignees.\nSecond line should not appear in 1-line summary."
    ),
    makeMockMcpEntry(
      "srv-gh",
      "GitHub",
      "jira.issue:update",
      "Update an existing issue field with a very long description that definitely exceeds seventy two characters so truncation must happen cleanly"
    ),
    makeMockMcpEntry("srv-gh", "GitHub", "repo-list-v2", "List repositories in org."),
  ];

  loader.reconcile(entries);
  assert.equal(loader.shouldDefer(), true);
  assert.equal(loader.getActiveTools("sess-1").length, 0);

  const catalog = loader.buildSystemPromptCatalog("sess-1");
  assert.match(catalog, /github\/create-issue: Create a new GitHub issue with labels and assignees\./);
  assert.doesNotMatch(catalog, /Second line should not appear/);
  assert.match(catalog, /jira\.issue:update: .+\.\.\./);
  assert.match(catalog, /repo-list-v2: List repositories in org\./);

  // Load tools with hyphens, dots, colons, slashes
  const loadRes = loader.loadTools("sess-1", "GitHub", ["github/create-issue", "jira.issue:update"]);
  assert.equal(loadRes.ok, true);
  assert.equal(loadRes.definitions.length, 2);
  assert.equal(loader.getActiveTools("sess-1").length, 2);

  // Unknown tool fails cleanly without bricking session
  const badRes = loader.loadTools("sess-1", "GitHub", ["nonexistent-tool"]);
  assert.equal(badRes.ok, false);
  assert.deepEqual(badRes.unknownTools, ["nonexistent-tool"]);
  assert.equal(loader.getActiveTools("sess-1").length, 2);

  // Server refresh removes `jira.issue:update` and adds `github/close-pr` — surviving tool stays loaded!
  loader.reconcile([
    entries[0]!,
    entries[2]!,
    makeMockMcpEntry("srv-gh", "GitHub", "github/close-pr", "Close an open pull request."),
  ]);
  const afterRefresh = loader.getActiveTools("sess-1");
  assert.equal(afterRefresh.length, 1);
  assert.equal(afterRefresh[0]!.name, entries[0]!.exposedName);
  assert.deepEqual(loader.getLoadedToolNames("sess-1", "srv-gh"), ["github/create-issue"]);

  // Dynamic tool refresh inside runApiTurn / ApiModelLoop via getTools()
  const freshLoader = new McpToolLoader({ threshold: 0 });
  freshLoader.reconcile([entries[0]!, entries[2]!]);
  const liveTools: ApiToolDefinition[] = [freshLoader.getLoaderToolDefinition()];
  const seenToolNamesPerStep: string[][] = [];
  let apiCallCount = 0;

  const mockProfile: ApiProviderProfile = {
    id: "mock-f08",
    name: "Mock F08",
    protocol: "openai-compatible",
    baseUrl: "https://mock.local/v1",
    apiKey: "test-key",
    models: ["gpt-4o-mini"],
    defaultModel: "gpt-4o-mini",
    enabled: true,
  };

  const mockFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      tools?: Array<{ function?: { name?: string } }>;
    };
    seenToolNamesPerStep.push((body.tools ?? []).map((t) => t.function?.name ?? ""));
    apiCallCount += 1;

    if (apiCallCount === 1) {
      return makeSseResponse([
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_load_1",
                    type: "function",
                    function: {
                      name: LOAD_MCP_TOOLS_NAME,
                      arguments: JSON.stringify({ server: "srv-gh", tools: ["github/create-issue"] }),
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        })}\n\n`,
        "data: [DONE]\n\n",
      ]);
    }
    if (apiCallCount === 2) {
      return makeSseResponse([
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_issue_2",
                    type: "function",
                    function: {
                      name: entries[0]!.exposedName,
                      arguments: JSON.stringify({ q: "bug" }),
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        })}\n\n`,
        "data: [DONE]\n\n",
      ]);
    }
    return makeSseResponse([
      `data: ${JSON.stringify({
        choices: [
          { delta: { content: "Issue created via dynamically loaded MCP tool." }, finish_reason: "stop" },
        ],
      })}\n\n`,
      "data: [DONE]\n\n",
    ]);
  };

  let createdIssueCalled = false;
  let finalText = "";
  const turnRes = await runApiTurn({
    profile: mockProfile,
    modelId: "gpt-4o-mini",
    thoughtLevel: null,
    systemPrompt: freshLoader.buildSystemPromptCatalog("sess-loop"),
    messages: [{ role: "user", content: "Create an issue" }],
    tools: liveTools,
    getTools: () => [...liveTools],
    executeTool: async (name, args): Promise<ApiToolExecResult> => {
      if (name === LOAD_MCP_TOOLS_NAME) {
        return freshLoader.executeLoadTool("sess-loop", args, (defs) => {
          for (const d of defs) {
            if (!liveTools.some((existing) => existing.name === d.name)) liveTools.push(d);
          }
        });
      }
      if (name === entries[0]!.exposedName) {
        createdIssueCalled = true;
        return { outputText: JSON.stringify({ ok: true, issue: 42 }) };
      }
      return { isError: true, outputText: `Unexpected tool ${name}` };
    },
    callbacks: {
      onTextDelta: (chunk) => {
        finalText += chunk;
      },
    },
    fetchImpl: mockFetch,
  });

  assert.equal(turnRes.stopReason, "stop");
  assert.equal(createdIssueCalled, true);
  assert.deepEqual(seenToolNamesPerStep[0], [LOAD_MCP_TOOLS_NAME]);
  assert.equal(seenToolNamesPerStep[1]!.includes(entries[0]!.exposedName), true);
  assert.match(finalText, /dynamically loaded MCP tool/);
});

test("F09 OfficeDocumentTools: containment, symlink block, IF/VLOOKUP recalc, PNG render attachments & graceful degradation", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "veloom-phase3-office-"));
  const projectDir = join(sandbox, "workspace");
  const outsideDir = join(sandbox, "outside");
  await mkdir(projectDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  try {
    const outsideSecret = join(outsideDir, "secret.xlsx");
    await writeFile(outsideSecret, "secret");
    let symlinkCreated = false;
    try {
      await symlink(outsideSecret, join(projectDir, "escape.xlsx"));
      symlinkCreated = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) throw err;
    }

    // Create a real .xlsx workbook with IF, VLOOKUP, INDEX/MATCH formulas (simulating any user/Python workbook)
    const xlsxBuf = await generateXlsxBuffer({
      sheets: [
        {
          name: "Sheet1",
          headers: ["Key", "Value", "Tier", "Lookup"],
          rows: [
            ["Alpha", 25, '=IF(B2>10,"High","Low")', '=VLOOKUP("Alpha",A2:B3,2,FALSE)'],
            ["Beta", 5, '=IF(B3>10,"High","Low")', '=INDEX(B2:B3,MATCH("Beta",A2:A3,0))'],
          ],
        },
      ],
    });
    const workbookPath = join(projectDir, "budget.xlsx");
    await writeFile(workbookPath, xlsxBuf);

    const writtenPaths: string[] = [];
    const baseCtx = {
      projectRoot: projectDir,
      permit: async () => true,
      denied: () => ({ isError: true, outputText: "denied" }),
      onWrite: (p: string) => writtenPaths.push(p),
    };

    // 1. Traversal blocked
    const traversalRes = await executeOfficeDocumentTool(
      DOCUMENT_RENDER_TOOL_NAME,
      { path: "../outside/secret.xlsx" },
      baseCtx
    );
    assert.equal(traversalRes.isError, true);
    assert.match(traversalRes.outputText, /escapes/i);

    // 2. Symlink escape blocked
    if (symlinkCreated) {
      const symlinkRes = await executeOfficeDocumentTool(
        DOCUMENT_RECALCULATE_TOOL_NAME,
        { path: "escape.xlsx" },
        baseCtx
      );
      assert.equal(symlinkRes.isError, true);
      assert.match(symlinkRes.outputText, /symlink|escapes/i);
    }

    // 3. Graceful degradation when LibreOffice is absent
    const noLoRender = await executeOfficeDocumentTool(
      DOCUMENT_RENDER_TOOL_NAME,
      { path: "budget.xlsx", pages: [1, 2] },
      { ...baseCtx, deps: { findSoffice: async () => null } }
    );
    assert.equal(noLoRender.isError, undefined);
    const noLoPayload = JSON.parse(noLoRender.outputText) as {
      ok: boolean;
      degraded: boolean;
      reason: string;
    };
    assert.equal(noLoPayload.ok, false);
    assert.equal(noLoPayload.degraded, true);
    assert.equal(noLoPayload.reason, "libreoffice_not_installed");

    // 4. Recalculate workbook with IF/VLOOKUP/INDEX/MATCH — ZERO formula blacklist!
    const recalcRes = await executeOfficeDocumentTool(
      DOCUMENT_RECALCULATE_TOOL_NAME,
      { path: "budget.xlsx" },
      {
        ...baseCtx,
        deps: {
          findSoffice: async () => "/mock/soffice",
          convert: async ({ inputPath, outDir, convertTo }) => {
            const outPath = join(outDir, `${basename(inputPath, ".xlsx")}.${convertTo}`);
            await copyFile(inputPath, outPath);
            return { outputPath: outPath, stdout: "", stderr: "" };
          },
        },
      }
    );
    assert.equal(recalcRes.isError, undefined);
    const recalcJson = JSON.parse(recalcRes.outputText) as {
      ok: boolean;
      engine: string;
      formulaErrors: unknown[];
    };
    assert.equal(recalcJson.ok, true);
    assert.equal(recalcJson.engine, "libreoffice");
    assert.deepEqual(recalcJson.formulaErrors, []);
    assert.equal(writtenPaths.length, 1);

    // 5. Render produces real ApiMaterialImage PNG attachments
    const renderRes = await executeOfficeDocumentTool(
      DOCUMENT_RENDER_TOOL_NAME,
      { path: "budget.xlsx", pages: "1-2", dpi: 150 },
      {
        ...baseCtx,
        deps: {
          findSoffice: async () => "/mock/soffice",
          findPdftoppm: async () => "/mock/pdftoppm",
          convert: async ({ outDir }) => {
            const pdfPath = join(outDir, "budget.pdf");
            await writeFile(pdfPath, "%PDF-1.4\n%%EOF\n");
            return { outputPath: pdfPath, stdout: "", stderr: "" };
          },
          runProcess: async (_cmd, args) => {
            const prefix = args[args.length - 1]!;
            await writeFile(`${prefix}-1.png`, Buffer.from(TINY_PNG_BASE64, "base64"));
            return { exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, aborted: false };
          },
        },
      }
    );
    assert.equal(renderRes.isError, undefined);
    assert.equal(renderRes.images?.length, 2);
    assert.equal(renderRes.images![0]!.mimeType, "image/png");
    assert.equal(renderRes.images![0]!.dataBase64, TINY_PNG_BASE64);
    assert.equal(renderRes.images![0]!.page, 1);
    assert.equal(renderRes.images![1]!.page, 2);

    // 6. Convert writes output cleanly inside workspace
    const convertRes = await executeOfficeDocumentTool(
      DOCUMENT_CONVERT_TOOL_NAME,
      { path: "budget.xlsx", targetFormat: "pdf", outputPath: "out/budget.pdf" },
      {
        ...baseCtx,
        deps: {
          findSoffice: async () => "/mock/soffice",
          convert: async ({ outDir }) => {
            const pdfPath = join(outDir, "budget.pdf");
            await writeFile(pdfPath, "%PDF-1.4\n%converted\n");
            return { outputPath: pdfPath, stdout: "", stderr: "" };
          },
        },
      }
    );
    assert.equal(convertRes.isError, undefined);
    const convertJson = JSON.parse(convertRes.outputText) as { ok: boolean; relativePath: string };
    assert.equal(convertJson.ok, true);
    assert.equal(convertJson.relativePath, "out/budget.pdf");
    const writtenPdf = await readFile(join(projectDir, "out/budget.pdf"), "utf8");
    assert.match(writtenPdf, /%PDF-1\.4/);
  } finally {
    await moveToSystemTrash(sandbox).catch(() => {});
  }
});

test("F13 JobRegistry + OutputRing + JobTools: ring wrap, spill, shell kill, wait early release on steer, and wakeup cap", async () => {
  // 1. OutputRing wrap & UTF-8 safety
  const ring = new OutputRing();
  ring.append("A".repeat(100), "stdout", 128);
  ring.append("B".repeat(100), "stdout", 128);
  assert.equal(ring.total, 200);
  assert.equal(ring.earliest, 100);
  assert.equal(ring.retainedBytes, 100);
  const lossyRead = ring.readFrom(0, 500);
  assert.equal(lossyRead.lossy, true);
  assert.equal(lossyRead.text, "B".repeat(100));
  assert.equal(lossyRead.nextOffset, 200);

  // Single oversized multi-byte UTF-8 chunk preserves valid characters
  const utf8Ring = new OutputRing();
  utf8Ring.append("中文测试数据".repeat(30), "stdout", 64);
  assert.equal(utf8Ring.retainedBytes <= 64, true);
  assert.equal(utf8Ring.readFrom(0).text.includes("\ufffd"), false);

  // 2. Spill file + settled tail trim + shell job lifecycle + consuming cursor
  const spillDir = await realpath(await mkdtemp(join(tmpdir(), "veloom-phase3-jobs-")));
  const workspaceDir = join(spillDir, "proj");
  await mkdir(workspaceDir, { recursive: true });
  const inbox = new TurnInbox();
  let turnActive = true;

  const registry = new JobRegistry({
    spillDir: join(spillDir, "spills"),
    liveRingCapBytes: 512,
    settledTailCapBytes: 256,
    maxConsecutiveWakes: 5,
    getInbox: () => inbox,
    isTurnActive: () => turnActive,
  });

  try {
    // Launch a spilled task job
    const spilledSummary = registry.registerTaskJob({
      sessionId: "sess-j",
      label: "Spill writer",
      run: async ({ appendOutput }) => {
        appendOutput("L1:".padEnd(350, "x") + "\n", "stdout");
        appendOutput("L2:".padEnd(350, "y") + "\n", "stdout");
      },
    });
    await new Promise((r) => setTimeout(r, 40));
    const settledSpill = registry.getJob(spilledSummary.id, "sess-j")!;
    assert.equal(settledSpill.status, "completed");
    assert.equal(settledSpill.spilled, true);
    assert.ok(settledSpill.spillPath);
    assert.equal(settledSpill.retainedBytes <= 256, true);
    const spillDisk = await readFile(settledSpill.spillPath!, "utf8");
    assert.ok(spillDisk.length >= 600);

    // Check completion wakeup landed in TurnInbox (as inject while turn active)
    const afterFirstWake = inbox.snapshot();
    assert.equal(afterFirstWake.nextStep.length, 1);
    assert.match(afterFirstWake.nextStep[0]!.text, /<job_completed /);
    assert.equal(registry.getConsecutiveWakeCount("sess-j"), 1);
    inbox.clear();

    // 3. Test wait: true early release on TurnInbox steer!
    const longShell = registry.launchShellJob({
      sessionId: "sess-j",
      label: "Long sleep",
      command: "sleep 20",
      cwd: workspaceDir,
      shellBin: process.execPath,
      shellArgs: ["-e", "setTimeout(() => {}, 20000)"],
      env: process.env,
    });

    const waitStartedAt = Date.now();
    const waitPromise = executeJobTool(
      JOB_OUTPUT_TOOL_NAME,
      { jobId: longShell.id, wait: true, timeoutSec: 15 },
      { sessionId: "sess-j", registry }
    );
    setTimeout(() => {
      inbox.steer("Stop waiting and switch direction", "user");
    }, 80);

    const waitResult = await waitPromise;
    const elapsedMs = Date.now() - waitStartedAt;
    assert.equal(elapsedMs < 3000, true, `Expected early steer wakeup, took ${elapsedMs}ms`);
    const waitJson = JSON.parse(waitResult.outputText) as { interrupted?: boolean; done: boolean };
    assert.equal(waitJson.interrupted, true);
    assert.equal(waitJson.done, false);

    // List & kill via model tools
    const listRes = await executeJobTool(JOB_LIST_TOOL_NAME, {}, { sessionId: "sess-j", registry });
    const listJson = JSON.parse(listRes.outputText) as { count: number };
    assert.equal(listJson.count >= 2, true);

    const killRes = await executeJobTool(
      JOB_KILL_TOOL_NAME,
      { jobId: longShell.id },
      { sessionId: "sess-j", registry }
    );
    const killJson = JSON.parse(killRes.outputText) as { ok: boolean; job: { status: string } };
    assert.equal(killJson.ok, true);
    assert.equal(killJson.job.status, "killed");

    // 4. Test veloom_run_command background: true + auto-detach on timeout
    const bgCmdRes = await executeWorkspaceRunCommand({
      args: { command: "echo hello-bg", background: true },
      projectRoot: workspaceDir,
      jobs: { sessionId: "sess-j", registry },
      resolveProjectTarget: async (p) => join(workspaceDir, p),
      permit: async () => true,
      denied: () => ({ isError: true, outputText: "denied" }),
    });
    const bgCmdJson = JSON.parse(bgCmdRes.outputText) as { ok: boolean; background: boolean; jobId: string };
    assert.equal(bgCmdJson.ok, true);
    assert.equal(bgCmdJson.background, true);
    const readBg = await registry.readOutput(bgCmdJson.jobId, {
      wait: true,
      timeoutSec: 5,
      consumeCursor: true,
    });
    assert.match(readBg?.text ?? "", /hello-bg/);

    // Foreground timeout auto-detach into JobRegistry
    const detachRes = await executeWorkspaceRunCommand({
      args: {
        command: `${JSON.stringify(process.execPath)} -e "console.log('detach-ready'); setTimeout(() => {}, 10000)"`,
        timeoutSec: 1,
        autoDetachOnTimeout: true,
      },
      projectRoot: workspaceDir,
      jobs: { sessionId: "sess-j", registry },
      resolveProjectTarget: async (p) => join(workspaceDir, p),
      permit: async () => true,
      denied: () => ({ isError: true, outputText: "denied" }),
    });
    const detachJson = JSON.parse(detachRes.outputText) as { ok: boolean; detached: boolean; jobId: string };
    assert.equal(detachJson.ok, true);
    assert.equal(detachJson.detached, true);
    assert.equal(registry.killJob(detachJson.jobId, "sess-j").job?.status, "killed");

    // 5. Test wakeup loop cap (maxConsecutiveWakes = 5)
    const wakeInbox = new TurnInbox();
    turnActive = false;
    const capRegistry = new JobRegistry({
      maxConsecutiveWakes: 5,
      getInbox: () => wakeInbox,
      isTurnActive: () => turnActive,
    });
    for (let i = 0; i < 7; i += 1) {
      capRegistry.registerTaskJob({
        sessionId: "sess-cap",
        label: `Quick job ${i + 1}`,
        run: async ({ appendOutput }) => {
          appendOutput(`done-${i + 1}`, "stdout");
        },
      });
    }
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(capRegistry.getConsecutiveWakeCount("sess-cap"), 5);
    assert.equal(wakeInbox.snapshot().nextTurn.length, 5);

    // Reset wake counter on real user input restores wakeups
    capRegistry.resetWakeCounter("sess-cap");
    capRegistry.registerTaskJob({
      sessionId: "sess-cap",
      label: "Post-reset job",
      run: async ({ appendOutput }) => {
        appendOutput("after-reset", "stdout");
      },
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(wakeInbox.snapshot().nextTurn.length, 6);
    capRegistry.disposeAll();
  } finally {
    registry.disposeAll();
    await moveToSystemTrash(spillDir).catch(() => {});
  }
});

test("F14 SidechatService: parent history inheritance, multi-turn streaming, ACP fallback, stop, and close", async () => {
  const parentSessions = new Map<string, SessionRecord>([
    [
      "sess-api",
      {
        id: "sess-api",
        projectId: "proj-1",
        providerId: "api:prof-1",
        modelId: "gpt-4o",
        thoughtLevel: null,
        modeId: null,
        acpSessionId: null,
        title: "API Parent",
        groupId: null,
        pinned: false,
        archived: false,
        loomReferenceEnabled: false,
        linkedActionId: null,
        sortOrder: 0,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    [
      "sess-acp",
      {
        id: "sess-acp",
        projectId: "proj-1",
        providerId: "codex",
        modelId: "o3",
        thoughtLevel: null,
        modeId: null,
        acpSessionId: null,
        title: "ACP Parent",
        groupId: null,
        pinned: false,
        archived: false,
        loomReferenceEnabled: false,
        linkedActionId: null,
        sortOrder: 0,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  ]);

  const parentMessages: MessageRecord[] = [
    {
      id: "m1",
      sessionId: "sess-api",
      role: "user",
      content: "Explain SQLite WAL mode.",
      thought: "",
      toolCalls: [],
      providerId: "api:prof-1",
      createdAt: "2026-01-01T00:00:01.000Z",
    },
    {
      id: "m2",
      sessionId: "sess-api",
      role: "assistant",
      content: "WAL writes changes to an append-only log so readers don't block writers.",
      thought: "",
      toolCalls: [],
      providerId: "api:prof-1",
      createdAt: "2026-01-01T00:00:02.000Z",
    },
  ];

  const apiProfile: ApiProviderProfile = {
    id: "prof-1",
    name: "Test API",
    protocol: "openai-compatible",
    baseUrl: "https://mock.local/v1",
    apiKey: "key",
    models: ["gpt-4o"],
    defaultModel: "gpt-4o",
    enabled: true,
  };

  const events: SidechatStreamEvent[] = [];
  const capturedHistories: Array<Array<{ role: string; content: string }>> = [];
  let allowDirectProfiles = true;
  let acpCalls = 0;

  const service = new SidechatService({
    getSession: (id) => parentSessions.get(id),
    getProjectPath: () => "/tmp/project",
    listMessages: () => parentMessages,
    listApiProfiles: async () => (allowDirectProfiles ? [apiProfile] : []),
    onEvent: (ev) => events.push(ev),
    runDirectPrompt: async ({ messages, systemPrompt, signal, onTextDelta, onThoughtDelta }) => {
      capturedHistories.push(messages.map((m) => ({ role: m.role, content: m.content })));
      assert.match(systemPrompt, /sidechat_quote/);
      const latest = messages[messages.length - 1]!.content;
      if (latest === "HOLD_FOR_CANCEL") {
        onTextDelta("Partial ");
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 5000);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true }
          );
        });
        return { stopReason: signal.aborted ? "cancelled" : "end_turn" };
      }
      onThoughtDelta("Thinking...");
      onTextDelta(`Reply to: ${latest}`);
      return { stopReason: "end_turn" };
    },
    runAcpPrompt: async ({ promptText, onTextDelta }) => {
      acpCalls += 1;
      assert.match(promptText, /SQLite WAL/);
      onTextDelta("ACP sidechat answer");
      return { stopReason: "end_turn" };
    },
  });

  // 1. Direct API multi-turn with parent history inheritance
  const created = await service.createSidechat({
    parentSessionId: "sess-api",
    quoteText: "readers don't block writers",
    sourceMessageId: "m2",
  });
  assert.equal(created.ok, true);
  assert.ok(created.thread);
  const sideId = created.thread!.id;

  const turn1 = await service.sendMessage(sideId, "What about checkpoints?");
  assert.equal(turn1.ok, true);
  assert.equal(turn1.thread!.messages.length, 2);
  assert.equal(turn1.thread!.messages[1]!.content, "Reply to: What about checkpoints?");
  assert.equal(capturedHistories[0]!.length, 3); // 2 parent + 1 sidechat user

  const turn2 = await service.sendMessage(sideId, "And disk usage?");
  assert.equal(turn2.ok, true);
  assert.equal(turn2.thread!.messages.length, 4);
  assert.equal(capturedHistories[1]!.length, 5); // 2 parent + 2 prior sidechat + 1 new user
  assert.equal(
    events.some((e) => e.type === "text_delta"),
    true
  );
  assert.equal(
    events.some((e) => e.type === "thought_delta"),
    true
  );

  // 2. Stop active streaming generation
  const cancelTurnPromise = service.sendMessage(sideId, "HOLD_FOR_CANCEL");
  await new Promise((r) => setTimeout(r, 40));
  const stopRes = service.stopSidechat(sideId);
  assert.equal(stopRes.stopped, true);
  const cancelTurnRes = await cancelTurnPromise;
  assert.equal(cancelTurnRes.ok, true);
  assert.equal(cancelTurnRes.thread!.messages.at(-1)?.status, "cancelled");
  assert.equal(cancelTurnRes.thread!.messages.at(-1)?.content, "Partial ");

  // 3. ACP parent session with ZERO Direct API profiles falls back cleanly to ACP runner (never "unsupported")
  allowDirectProfiles = false;
  const acpCreated = await service.createSidechat({
    parentSessionId: "sess-acp",
    initialPrompt: "Explain WAL checkpoints via ACP",
  });
  assert.equal(acpCreated.ok, true);
  assert.equal(acpCalls, 1);
  assert.equal(acpCreated.thread!.messages.at(-1)?.content, "ACP sidechat answer");

  // 4. List & close
  assert.equal(service.listSidechats("sess-api").length, 1);
  const closed = service.closeSidechat(sideId);
  assert.equal(closed.closed, true);
  assert.equal(service.listSidechats("sess-api").length, 0);
  assert.equal(
    events.some((e) => e.type === "thread_closed" && e.sidechatId === sideId),
    true
  );
});

test("F16 SessionTrajectory: pure deterministic fold over SQLite messages and multi-currency usage events", async () => {
  const dbDir = await mkdtemp(join(tmpdir(), "veloom-phase3-traj-"));
  const db = new VeloomDatabase(join(dbDir, "test.sqlite"));
  try {
    const project = db.upsertProject("TrajectoryProj", dbDir);
    const session = db.createSession(project.id, "api:p1", "Trajectory Test");

    // Turn 1: 2 tools (1 completed, 1 failed) + USD cost
    const u1 = db.addMessage({
      sessionId: session.id,
      role: "user",
      content: "Run the first diagnostic check",
      providerId: "api:p1",
    });
    const a1 = db.addMessage({
      sessionId: session.id,
      role: "assistant",
      content: "First check finished with one warning.",
      blocks: [
        {
          id: "b1",
          type: "tool",
          tool: { toolCallId: "t1", title: "read_project_file", kind: "read", status: "completed" },
        },
        {
          id: "b2",
          type: "tool",
          tool: { toolCallId: "t2", title: "veloom_run_command", kind: "execute", status: "failed" },
        },
        { id: "b3", type: "text", text: "First check finished with one warning." },
      ],
      providerId: "api:p1",
    });
    db.recordUsageEvent(
      {
        sessionId: session.id,
        projectId: project.id,
        source: "chat",
        providerId: "api:p1",
        modelId: "gpt-4o",
        inputTokens: 1200,
        outputTokens: 300,
        thoughtTokens: 50,
        cachedTokens: 200,
        totalTokens: 1550,
        durationMs: 2400,
        costAmount: 0.0125,
        costCurrency: "USD",
      },
      a1.createdAt
    );

    // Wait 5ms so turn 2 has a strictly later timestamp
    await new Promise((r) => setTimeout(r, 10));

    // Turn 2: 1 tool completed + multi-currency breakdown (USD + CNY)
    const u2 = db.addMessage({
      sessionId: session.id,
      role: "user",
      content: "Generate the summary report",
      providerId: "api:p1",
    });
    const a2 = db.addMessage({
      sessionId: session.id,
      role: "assistant",
      content: "Summary report generated cleanly.",
      blocks: [
        {
          id: "b4",
          type: "tool",
          tool: { toolCallId: "t3", title: "veloom_generate_docx", kind: "edit", status: "completed" },
        },
        { id: "b5", type: "text", text: "Summary report generated cleanly." },
      ],
      providerId: "api:p1",
    });
    db.recordUsageEvent(
      {
        sessionId: session.id,
        projectId: project.id,
        source: "chat",
        providerId: "api:p1",
        modelId: "deepseek-reasoner",
        inputTokens: 800,
        outputTokens: 500,
        thoughtTokens: 100,
        cachedTokens: 100,
        totalTokens: 1400,
        durationMs: 1600,
        costsByCurrency: { USD: 0.005, CNY: 0.08 },
      },
      a2.createdAt
    );

    const messages = db.listMessages(session.id);
    const usage = db.listSessionUsageEvents(session.id);
    const trajectory = buildSessionTrajectory(session.id, messages, usage, 1700000000000);

    assert.equal(trajectory.sessionId, session.id);
    assert.equal(trajectory.turns.length, 2);

    assert.equal(trajectory.turns[0]!.turnIndex, 1);
    assert.equal(trajectory.turns[0]!.userMessageId, u1.id);
    assert.equal(trajectory.turns[0]!.assistantMessageId, a1.id);
    assert.equal(trajectory.turns[0]!.toolCount, 2);
    assert.equal(trajectory.turns[0]!.errorCount, 1);
    assert.equal(trajectory.turns[0]!.durationMs, 2400);
    assert.equal(trajectory.turns[0]!.tokens.total, 1550);
    assert.equal(trajectory.turns[0]!.costsByCurrency?.USD, 0.0125);

    assert.equal(trajectory.turns[1]!.turnIndex, 2);
    assert.equal(trajectory.turns[1]!.userMessageId, u2.id);
    assert.equal(trajectory.turns[1]!.assistantMessageId, a2.id);
    assert.equal(trajectory.turns[1]!.toolCount, 1);
    assert.equal(trajectory.turns[1]!.errorCount, 0);
    assert.equal(trajectory.turns[1]!.durationMs, 1600);
    assert.equal(trajectory.turns[1]!.costsByCurrency?.USD, 0.005);
    assert.equal(trajectory.turns[1]!.costsByCurrency?.CNY, 0.08);

    assert.equal(trajectory.stats.totalTurns, 2);
    assert.equal(trajectory.stats.totalToolCalls, 3);
    assert.equal(trajectory.stats.totalErrors, 1);
    assert.equal(trajectory.stats.totalDurationMs, 4000);
    assert.equal(trajectory.stats.avgTurnMs, 2000);
    assert.equal(trajectory.stats.totalInputTokens, 2000);
    assert.equal(trajectory.stats.totalOutputTokens, 800);
    assert.equal(trajectory.stats.totalThoughtTokens, 150);
    assert.equal(trajectory.stats.totalCachedTokens, 300);
    assert.equal(trajectory.stats.totalTokens, 2950);
    assert.equal(trajectory.stats.costsByCurrency.USD, 0.0175);
    assert.equal(trajectory.stats.costsByCurrency.CNY, 0.08);
  } finally {
    db.close();
    await moveToSystemTrash(dbDir).catch(() => {});
  }
});
