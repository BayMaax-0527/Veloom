import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EndpointCircuitBreaker, withToolTimeout } from "@veloom/acp-gateway";
import { parseCitationAnchor } from "@veloom/shared/CitationAnchor.js";
import { convertClipboardHtmlToMarkdown } from "@veloom/shared/HtmlToMarkdownPaste.js";
import { formatNumberedFileSlice, windowCommandOutput } from "@veloom/shared/OutputWindowing.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { AgentTeamBoard } from "../apps/desktop/src/AgentTeamBoard.js";
import { ApprovalSuggestionTracker } from "../apps/desktop/src/ApprovalRuleSuggestions.js";
import { checkArtifactStaleness, recordArtifactLineage } from "../apps/desktop/src/ArtifactLineageService.js";
import { isBlockedBrowserSubresourceUrl } from "../apps/desktop/src/BrowserDownloadGuard.js";
import {
  classifyBuiltinToolSuite,
  detectAutoActivatedSuites,
} from "../apps/desktop/src/BuiltinToolCatalog.js";
import { buildApiChatHistory } from "../apps/desktop/src/ChatImageHistory.js";
import { parseWindowsAttribPlaceholder } from "../apps/desktop/src/CloudPlaceholderGuard.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { prepareTurnEgressContext } from "../apps/desktop/src/EgressLedgerService.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import {
  runWithSamePrivacyFailover,
  type FailoverCandidate,
} from "../apps/desktop/src/ModelFailoverRouter.js";
import {
  buildBwrapMountArgs,
  buildBwrapMountSpecs,
  buildWindowsJobWrapperScript,
  prepareSandboxedCommand,
  scrubSandboxEnv,
} from "../apps/desktop/src/OsSandboxRunner.js";
import {
  PORTABLE_CORE_PACKAGES,
  resolvePortableRuntimePaths,
} from "../apps/desktop/src/PortableRuntimeManifest.js";
import { PortableRuntimeService } from "../apps/desktop/src/PortableRuntimeService.js";
import { externalizeLargeImagePayloads, hydrateImagePayloads } from "../apps/desktop/src/StorageHygiene.js";
import { SubagentService } from "../apps/desktop/src/SubagentService.js";
import {
  createTurnCheckpointRecorder,
  listTurnCheckpoints,
} from "../apps/desktop/src/TurnCheckpointService.js";
import { applyTaintGateToPermission, TurnTaintGuard } from "../apps/desktop/src/TurnTaintGuard.js";
import { WorkspaceCatalogDb } from "../apps/desktop/src/WorkspaceCatalogDb.js";
import { applyTolerantTextEdit } from "../apps/desktop/src/WorkspaceFileEdit.js";

const electronStubUrl =
  "data:text/javascript," +
  encodeURIComponent(
    "export const net={},app={isReady:()=>false},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
      "nativeTheme={},session={},safeStorage={},screen={},nativeImage={},protocol={};" +
      "export class Notification { static isSupported() { return false; } }"
  );
const electronHook = registerHooks({
  resolve(name, context, next) {
    return name === "electron" ? { shortCircuit: true, url: electronStubUrl } : next(name, context);
  },
});
const { buildStructuredContinuationHandoff, createContinuationSession, inferModelVendorFamily } =
  await import("../apps/desktop/src/ChatHandoff.js");
const { buildInterruptedErrorBlocks } = await import("../apps/desktop/src/MainTurnHelpers.js");
test.after(() => {
  electronHook.deregister();
});

test("Batch 1: circuit breaker reset, Windows attrib placeholders, sandbox proxy scrub & PS 5.1 args, partial error blocks, image magic bytes", async () => {
  const breaker = new EndpointCircuitBreaker({ failureThreshold: 2, cooldownMs: 60_000 });
  breaker.recordFailure("https://api.example.com/v1");
  breaker.recordFailure("https://api.example.com/v1");
  assert.equal(breaker.getState("https://api.example.com/v1").status, "open");
  breaker.reset("https://api.example.com/v1");
  assert.equal(breaker.getState("https://api.example.com/v1").status, "closed");

  assert.equal(
    parseWindowsAttribPlaceholder(
      "A    O       C:\\Users\\demo\\OneDrive\\report.xlsx",
      "C:\\Users\\demo\\OneDrive\\report.xlsx"
    ),
    true
  );
  assert.equal(
    parseWindowsAttribPlaceholder(
      "A       U    C:\\Users\\demo\\OneDrive\\doc.docx",
      "C:\\Users\\demo\\OneDrive\\doc.docx"
    ),
    true
  );
  assert.equal(
    parseWindowsAttribPlaceholder(
      "A   P        C:\\Users\\demo\\OneDrive\\pinned.xlsx",
      "C:\\Users\\demo\\OneDrive\\pinned.xlsx"
    ),
    false
  );

  const scrubbed = scrubSandboxEnv({
    PATH: "/usr/bin",
    OPENAI_API_KEY: "sk-secret",
  });
  assert.equal(scrubbed.OPENAI_API_KEY, undefined);
  const noNetPrepared = prepareSandboxedCommand({
    command: "node",
    args: ["-v"],
    cwd: tmpdir(),
    projectRoot: tmpdir(),
    env: {
      PATH: "/usr/bin",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      all_proxy: "socks5://127.0.0.1:1080",
      OPENAI_API_KEY: "sk-secret",
    },
    allowNetwork: false,
  });
  assert.equal(noNetPrepared.env.HTTPS_PROXY, undefined);
  assert.equal(noNetPrepared.env.all_proxy, undefined);
  assert.equal(noNetPrepared.env.OPENAI_API_KEY, undefined);

  const psScript = buildWindowsJobWrapperScript("node", ["-e", 'console.log("hi")']);
  assert.match(psScript, /CreateProcessW/);
  assert.match(psScript, /0x00000004/);
  assert.match(psScript, /AssignProcessToJobObject/);
  assert.doesNotMatch(psScript, /ArgumentList\.Add/);

  const preserved = buildInterruptedErrorBlocks(
    [{ id: "b1", type: "text", text: "partial answer" }],
    "network dropped"
  );
  assert.equal(preserved.length, 2);
  assert.equal(preserved[0]?.type, "text");
  assert.equal(preserved[1]?.type, "notice");

  const tempDir = mkdtempSync(join(tmpdir(), "veloom-remed-b1-"));
  try {
    // Minimal PNG header padded above threshold
    const pngBytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(2048, 0x41),
    ]);
    const b64 = pngBytes.toString("base64");
    const rawJson = JSON.stringify([{ name: "img.png", mimeType: "image/jpeg", dataBase64: b64 }]);
    const extJson = externalizeLargeImagePayloads(tempDir, rawJson, 512);
    assert.ok(extJson && extJson.includes("externalMediaPath") && extJson.includes(".png"));
    const hydratedJson = hydrateImagePayloads(tempDir, extJson);
    const hydrated = JSON.parse(hydratedJson ?? "[]") as Array<{ dataBase64?: string }>;
    assert.equal(hydrated[0]?.dataBase64, b64);
  } finally {
    await moveToSystemTrash(tempDir).catch(() => {});
  }
});

test("Batch 2: PII shield history+thought+unmaskArgs, taint guard requireLiveConfirm, builtin catalog, output windowing, SSRF, timeout abort", async () => {
  const history = [
    { role: "user" as const, content: "Contact alice@example.com or 手机 13800138000" },
    { role: "assistant" as const, content: "Noted alice@example.com" },
  ];
  const ctx = prepareTurnEgressContext({
    db: null,
    enabledPiiShield: true,
    sessionId: "s-pii",
    turnId: "t-pii",
    providerId: "api:openai",
    modelId: "gpt-4o",
    baseUrl: "https://api.openai.com/v1",
    attachedPaths: [],
    outboundText: "Send to alice@example.com",
    messages: history,
  });
  assert.ok(!history[0]!.content.includes("alice@example.com"));
  assert.ok(!history[0]!.content.includes("13800138000"));
  const emailPlaceholder = /\[\[VPII_[0-9a-f]{8}_EMAIL_\d+\]\]/.exec(history[0]!.content)?.[0];
  assert.ok(emailPlaceholder);
  const unmaskedArgs = ctx.unmaskArgs({ to: emailPlaceholder, nested: [emailPlaceholder] }) as {
    to: string;
    nested: string[];
  };
  assert.equal(unmaskedArgs.to, "alice@example.com");
  assert.equal(unmaskedArgs.nested[0], "alice@example.com");
  let flushedThought = "";
  const thoughtPiece = ctx.thoughtUnmasker?.push(`checking ${emailPlaceholder}`) ?? "";
  ctx.flushAll(undefined, (tail) => {
    flushedThought += tail;
  });
  const thoughtOut = thoughtPiece + flushedThought;
  assert.ok(thoughtOut.includes("alice@example.com"));

  const taint = new TurnTaintGuard();
  taint.markTainted("web_fetch");
  const gated = applyTaintGateToPermission(
    taint,
    "veloom_session_send_message",
    {
      kind: "execute",
      title: "Cross-session message",
      summary: "send",
      permKey: "cross::1",
    },
    false
  );
  assert.equal(gated.onceOnly, true);
  assert.equal(gated.requireLiveConfirm, true);

  assert.equal(classifyBuiltinToolSuite("veloom_edit_xlsx"), "office");
  assert.equal(classifyBuiltinToolSuite("veloom_edit_docx"), "office");
  assert.equal(classifyBuiltinToolSuite("veloom_edit_pptx"), "office");
  assert.equal(classifyBuiltinToolSuite("veloom_generate_mindmap"), "office");
  assert.equal(classifyBuiltinToolSuite("veloom_subagent_launch"), "collab");
  assert.ok(detectAutoActivatedSuites({ text: "open roadmap.vmap" }).has("office"));

  const outOfRange = formatNumberedFileSlice("a\nb\nc", { startLine: 99 });
  assert.match(outOfRange.text, /exceeds totalLines/);
  const capped = formatNumberedFileSlice(Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join("\n"), {
    startLine: 1,
    endLine: 50,
    maxLines: 10,
  });
  assert.equal(capped.endLine, 10);
  assert.equal(capped.truncated, true);

  const windowed = windowCommandOutput("\x1b[31mhello\x1b[0m", { maxChars: 100 });
  assert.equal(windowed.text, "hello");

  const unicodeEdit = applyTolerantTextEdit("标题：项目预算\n结论：通过", "标题：项目预算", "标题：Q2预算");
  assert.equal(unicodeEdit.ok, true);
  assert.ok(unicodeEdit.nextContent?.includes("Q2预算"));

  assert.equal(isBlockedBrowserSubresourceUrl("http://192.168.1.10/admin"), true);
  assert.equal(isBlockedBrowserSubresourceUrl("http://100.64.0.5/internal"), true);
  assert.equal(isBlockedBrowserSubresourceUrl("http://[fc00::1]/secret"), true);
  assert.equal(isBlockedBrowserSubresourceUrl("https://example.com/report.pdf"), false);

  const ac = new AbortController();
  ac.abort(new Error("cancelled-early"));
  await assert.rejects(() => withToolTimeout(ac.signal, 0, async () => ({ outputText: "never" })));
});

test("Batch 3: catalog prune, DB session cascade delete, latest-turn lineage staleness, team/subagent hydration, citation anchors", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "veloom-remed-b3-"));
  try {
    const projectDir = join(tempDir, "proj");
    mkdirSync(projectDir, { recursive: true });
    const srcA = join(projectDir, "srcA.md");
    const srcB = join(projectDir, "srcB.md");
    const outReport = join(projectDir, "report.md");
    writeFileSync(srcA, "alpha v1\n", "utf8");
    writeFileSync(srcB, "beta v1\n", "utf8");
    writeFileSync(outReport, "report v1\n", "utf8");

    const catalog = new WorkspaceCatalogDb(join(tempDir, "catalog.sqlite"));
    const first = await catalog.indexProjectFiles(projectDir);
    assert.ok(first.indexed >= 3);
    await moveToSystemTrash(srcA);
    const second = await catalog.indexProjectFiles(projectDir);
    assert.equal(second.pruned, 1);
    catalog.close();

    // Recreate srcA for lineage test
    writeFileSync(srcA, "alpha v1\n", "utf8");
    const db = new VeloomDatabase(join(tempDir, "veloom.sqlite"));
    const proj = db.upsertProject("TestProj", projectDir);
    const sess = db.createSession(proj.id, "api:test", "Session 1");
    const rawDb = db.getRawDatabase();

    // Turn 1 used srcA; Turn 2 regenerated outReport using only srcB
    recordArtifactLineage(rawDb, {
      sessionId: sess.id,
      turnId: "turn-1",
      outputPath: outReport,
      sources: [{ path: srcA, revision: "old-rev-a" }],
    });
    recordArtifactLineage(rawDb, {
      sessionId: sess.id,
      turnId: "turn-2",
      outputPath: outReport,
      sources: [{ path: srcB, revision: null }],
    });
    // Modifying superseded srcA must NOT falsely mark outReport stale (only latest turn-2 sources count)
    writeFileSync(srcA, "alpha v2 changed\n", "utf8");
    const staleness = await checkArtifactStaleness(rawDb, outReport);
    assert.equal(staleness.stale, false);
    assert.equal(staleness.sources.length, 1);
    assert.equal(staleness.sources[0]?.sourcePath, srcB);

    const cpRecorder = createTurnCheckpointRecorder({
      db: rawDb,
      dataDir: tempDir,
      sessionId: sess.id,
      turnId: "turn-2",
      anchorMessageId: "m-1",
    });
    await cpRecorder.captureBeforeWrite(outReport);
    cpRecorder.recordEffectReceipt({ toolName: "veloom_run_command", status: "succeeded", summary: "ok" });
    assert.equal(listTurnCheckpoints(rawDb, sess.id).length, 1);

    db.deleteSession(sess.id);
    assert.equal(listTurnCheckpoints(rawDb, sess.id).length, 0);
    db.close();

    const board = new AgentTeamBoard();
    board.hydrateFromSnapshot([
      { sessionId: "s-1", tasks: [{ id: "t-1", title: "Audit", status: "in_progress", owner: "worker-1" }] },
    ]);
    assert.equal(board.isTeamModeEnabled("s-1"), true);
    assert.equal(board.listTasks("s-1").length, 1);

    const subagents = new SubagentService({
      getSession: () => null,
      getProject: () => null,
      listMessages: () => [],
      listApiProfiles: async () => [],
    });
    subagents.hydrateFromSnapshot([
      {
        id: "sa-1",
        parentSessionId: "s-1",
        label: "Researcher",
        status: "running",
        summary: "Found 3 items",
        updatedAt: Date.now(),
      },
    ]);
    const restored = subagents.listSubagents("s-1");
    assert.equal(restored.length, 1);
    assert.equal(restored[0]?.status, "interrupted");

    const sheetAnchor = parseCitationAnchor("budget.xlsx#sheet=Q2&cell=AA12:AB20");
    assert.deepEqual(sheetAnchor, {
      kind: "spreadsheet",
      filePath: "budget.xlsx",
      sheet: "Q2",
      cellRange: "AA12:AB20",
    });
    const audioAnchor = parseCitationAnchor("meeting.md#t=02:05");
    assert.deepEqual(audioAnchor, { kind: "audio", filePath: "meeting.md", seconds: 125 });
  } finally {
    await moveToSystemTrash(tempDir).catch(() => {});
  }
});

test("Batch 4: vendor family inference, continuation session, non-vision image skip, paste $& safety, failover mutation guard, approval suggestions", async () => {
  assert.equal(inferModelVendorFamily("openai/gpt-4o"), "openai");
  assert.equal(inferModelVendorFamily("google/gemini-2.5-pro"), "google");
  assert.equal(inferModelVendorFamily("deepseek-reasoner"), "deepseek");
  assert.equal(inferModelVendorFamily("gpt-4.1-mini"), "openai");

  const tempDir = mkdtempSync(join(tmpdir(), "veloom-remed-b4-"));
  try {
    const db = new VeloomDatabase(join(tempDir, "veloom.sqlite"));
    const proj = db.upsertProject("ContProj", tempDir);
    const sess = db.createSession(proj.id, "api:p1", "Planning");
    db.addMessage({ sessionId: sess.id, role: "user", content: "Prepare Q3 budget" });
    db.addMessage({ sessionId: sess.id, role: "assistant", content: "Drafted Q3 budget with 3 scenarios." });

    const handoff = buildStructuredContinuationHandoff(db.listMessages(sess.id));
    assert.match(handoff, /## Goals/);
    assert.match(handoff, /Prepare Q3 budget/);

    const cont = createContinuationSession({ db } as unknown as MainRuntime, { sessionId: sess.id });
    assert.equal(cont.ok, true);
    assert.ok(cont.session && cont.session.id !== sess.id);
    const contMsgs = db.listMessages(cont.session!.id);
    assert.equal(contMsgs.length, 1);
    assert.equal(contMsgs[0]?.role, "system");
    db.close();
  } finally {
    await moveToSystemTrash(tempDir).catch(() => {});
  }

  // Non-vision model skips base64 disk reads / image attachment in history
  const hist = await buildApiChatHistory(
    [
      {
        id: "m1",
        sessionId: "s1",
        role: "user",
        content: "Look at this chart",
        thought: "",
        toolCalls: [],
        providerId: null,
        attachments: [
          { id: "a1", kind: "image", name: "chart.png", dataBase64: "AAAA", mimeType: "image/png" },
        ],
        createdAt: new Date().toISOString(),
      },
    ],
    (m) => m.attachments ?? [],
    { projectRoot: tempDir, authorizedLocalPaths: new Set(), assertInsideProject: async (p) => p },
    undefined,
    { modelId: "deepseek-chat" }
  );
  assert.equal(hist[0]?.images, undefined);
  assert.match(hist[0]?.content ?? "", /历史图片附件已省略/);

  // HtmlToMarkdownPaste preserves $& / $1 / $$ inside code blocks
  const md = convertClipboardHtmlToMarkdown(
    "<pre><code>const x = s.replace(/a/, '$&amp;$1$$');</code></pre>"
  );
  assert.ok(md?.includes("'$&$1$$'"));

  // ModelFailoverRouter refuses mid-turn failover once mutation happened
  const fakeCandidates: FailoverCandidate[] = [
    {
      profile: {
        id: "p1",
        name: "P1",
        protocol: "openai-compatible",
        baseUrl: "https://api.example.com/v1",
        apiKey: "k1",
        models: ["m1"],
        defaultModel: "m1",
        enabled: true,
      },
      modelId: "m1",
      tier: "cloud",
    },
    {
      profile: {
        id: "p2",
        name: "P2",
        protocol: "openai-compatible",
        baseUrl: "https://api2.example.com/v1",
        apiKey: "k2",
        models: ["m2"],
        defaultModel: "m2",
        enabled: true,
      },
      modelId: "m2",
      tier: "cloud",
    },
  ];
  let attempts = 0;
  let mutated = false;
  await assert.rejects(() =>
    runWithSamePrivacyFailover(
      fakeCandidates,
      async () => {
        attempts += 1;
        mutated = true;
        throw Object.assign(new Error("503 overloaded"), { status: 503 });
      },
      { canFailover: () => !mutated }
    )
  );
  assert.equal(attempts, 1);

  const tracker = new ApprovalSuggestionTracker(3);
  assert.equal(
    tracker.recordManualApproval("s1", { kind: "read", permKey: "k", title: "Read", isReadOnly: true }),
    null
  );
  assert.equal(
    tracker.recordManualApproval("s1", { kind: "read", permKey: "k", title: "Read", isReadOnly: true }),
    null
  );
  const third = tracker.recordManualApproval("s1", {
    kind: "read",
    permKey: "k",
    title: "Read",
    isReadOnly: true,
  });
  assert.equal(third?.suggestRemember, true);
  assert.equal(
    tracker.recordManualApproval("s1", { kind: "edit", permKey: "w", title: "Write", isReadOnly: false }),
    null
  );
});

test("OsSandboxRunner bwrap mount ordering & PortableRuntimeService dataDir isolation", async () => {
  // 1. Linux bwrap: parent-before-child ordering ensures --tmpfs <dataDir> never wipes out
  //    carved-out --ro-bind <dataDir>/runtime/portable-py, while $HOME/.ssh always stays masked.
  const specs = buildBwrapMountSpecs({
    extraReadDirs: ["/tmp/veloom-test/data/runtime/portable-py", "/home/alice", "/home/alice/.ssh/keys"],
    baseWriteRoots: [
      "/",
      "/tmp",
      "/tmp/veloom-test/proj",
      "/tmp/veloom-test/data/ambient-tmp",
      "/home/alice/.ssh/sub",
    ],
    explicitWriteDirs: ["/tmp/veloom-test/data/runtime/portable-py/scripts-tmp"],
    dataDenyDirs: ["/tmp/veloom-test/data"],
    sensitiveDirs: ["/home/alice/.ssh"],
  });

  const idxOf = (p: string) => specs.findIndex((s) => s.path === p);
  assert.equal(idxOf("/"), -1);
  assert.equal(idxOf("/tmp"), -1);
  assert.equal(idxOf("/home/alice/.ssh/keys"), -1, "sensitive dirs cannot be pierced by extraReadDirs");
  assert.equal(idxOf("/home/alice/.ssh/sub"), -1, "sensitive dirs cannot be pierced by baseWriteRoots");
  assert.equal(
    idxOf("/tmp/veloom-test/data/ambient-tmp"),
    -1,
    "ambient baseWriteRoots cannot pierce dataDenyDirs"
  );

  assert.equal(specs[idxOf("/home/alice")]?.kind, "ro-bind");
  assert.equal(specs[idxOf("/home/alice/.ssh")]?.kind, "tmpfs");
  assert.ok(
    idxOf("/home/alice") < idxOf("/home/alice/.ssh"),
    "broad parent mount must precede narrower sensitive --tmpfs denial"
  );

  assert.equal(specs[idxOf("/tmp/veloom-test/data")]?.kind, "tmpfs");
  assert.equal(specs[idxOf("/tmp/veloom-test/data/runtime/portable-py")]?.kind, "ro-bind");
  assert.equal(specs[idxOf("/tmp/veloom-test/data/runtime/portable-py/scripts-tmp")]?.kind, "bind");
  assert.ok(
    idxOf("/tmp/veloom-test/data") < idxOf("/tmp/veloom-test/data/runtime/portable-py"),
    "--tmpfs <dataDir> must precede --ro-bind <dataDir>/runtime/portable-py"
  );
  assert.ok(
    idxOf("/tmp/veloom-test/data/runtime/portable-py") <
      idxOf("/tmp/veloom-test/data/runtime/portable-py/scripts-tmp"),
    "--ro-bind <portable-py> must precede narrower --bind <scripts-tmp>"
  );

  const flatArgs = buildBwrapMountArgs({
    extraReadDirs: ["/tmp/veloom-test/data/runtime/portable-py"],
    baseWriteRoots: ["/tmp/veloom-test/proj"],
    explicitWriteDirs: [],
    dataDenyDirs: ["/tmp/veloom-test/data"],
    sensitiveDirs: [],
  });
  const tmpfsIdx = flatArgs.indexOf("--tmpfs");
  const roBindIdx = flatArgs.indexOf("--ro-bind");
  assert.ok(tmpfsIdx >= 0 && roBindIdx > tmpfsIdx, `unexpected bwrap args: ${flatArgs.join(" ")}`);

  // 2. End-to-end PortableRuntimeService sandbox: Python executes from portable-py while dataDir secrets stay blocked
  if (process.platform === "darwin" || process.platform === "linux") {
    const workDir = mkdtempSync(join(tmpdir(), "veloom-py-sandbox-"));
    try {
      const dataDir = join(workDir, "data");
      const projDir = join(workDir, "proj");
      const paths = resolvePortableRuntimePaths(dataDir);
      mkdirSync(paths.venvBinDir, { recursive: true });
      mkdirSync(paths.uvBinDir, { recursive: true });
      mkdirSync(projDir, { recursive: true });
      const secretPath = join(dataDir, "secret.txt");
      writeFileSync(secretPath, "TOP_SECRET_DATA_DIR_TOKEN", "utf8");
      writeFileSync(paths.uvBinaryPath, "#!/bin/sh\necho uv\n", { mode: 0o755 });
      writeFileSync(
        paths.venvPythonPath,
        [
          "#!/bin/sh",
          `exec "${process.execPath}" -e 'const fs=require("fs");const f=process.argv[1];const secret=process.argv[2];let readRes="BLOCKED";try{readRes="LEAK:"+fs.readFileSync(secret,"utf8");}catch(e){readRes="BLOCKED:"+e.code;}console.log("SANDBOX_OK:"+fs.readFileSync(f,"utf8").trim()+":"+readRes);' -- "$2" "$3"`,
        ].join("\n"),
        { mode: 0o755 }
      );
      writeFileSync(
        paths.manifestPath,
        JSON.stringify({
          version: 1,
          status: "ready",
          uvVersion: "0.7.12",
          pythonVersion: "3.12",
          sourceLabel: "test",
          packages: [...PORTABLE_CORE_PACKAGES],
          installedAt: new Date().toISOString(),
        }),
        "utf8"
      );

      const service = new PortableRuntimeService({
        dataDir,
        fetchImpl: fetch,
        emitInstallProgress: () => {},
      });
      const res = await service.runPython({
        projectRoot: projDir,
        code: "HELLO_PY",
        args: [secretPath],
      });
      assert.equal(res.ok, true, res.error || res.stderr);
      assert.ok(res.stdout?.includes("SANDBOX_OK:HELLO_PY:"), `unexpected stdout: ${res.stdout}`);
      const probe = prepareSandboxedCommand({
        command: "/bin/true",
        args: [],
        cwd: projDir,
        projectRoot: projDir,
        dataDir,
        env: { PATH: "/usr/bin" },
      });
      if (probe.mode === "seatbelt" || probe.mode === "bwrap") {
        assert.ok(
          res.stdout?.includes("BLOCKED:") && !res.stdout?.includes("TOP_SECRET_DATA_DIR_TOKEN"),
          `expected OS sandbox (${probe.mode}) to block dataDir secret read, got: ${res.stdout}`
        );
      }
    } finally {
      await moveToSystemTrash(workDir).catch(() => {});
    }
  }
});
