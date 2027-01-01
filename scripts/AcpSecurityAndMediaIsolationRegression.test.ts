import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import test from "node:test";
import type * as acp from "@agentclientprotocol/sdk";
import {
  MAX_TOOL_OUTPUT_IMAGE_BASE64_CHARS,
  extractToolOutputs,
  isSafeExternalAuthUrl,
  resolveExecutable,
} from "../packages/acp-gateway/src/Index.js";
import { DEFAULT_PERMISSION_POLICY } from "../packages/config-store/src/StoreHelpers.js";
import { resolveProjectPath } from "../packages/shared/src/ProjectFiles.js";
import { sanitizeBlocksForPersistence } from "../packages/shared/src/Timeline.js";
import type { TimelineBlock } from "../packages/shared/src/Types.js";
import {
  buildAcpElicitationResponse,
  createAcpMcpApprovalTracker,
  evaluateInteractiveAcpPermission,
  getNativePermissionKey,
  parseAcpElicitationRequest,
  summarizeNativePermission,
  validateElicitationUrl,
} from "../apps/desktop/src/AcpInteractions.js";
import {
  invalidateProviderLaunchCache,
  prepareInteractiveProviderLaunch,
} from "../apps/desktop/src/AcpProviderLaunchRegistry.js";
import {
  MAX_TOOL_SCREENSHOTS_PER_TURN,
  cleanupSessionCliScreenshots,
  createTurnScreenshotBudget,
  materializeConversationImageToProject,
  materializeToolImagesToCliDir,
  promoteCliScreenshotToProject,
  readCliScreenshotDataUrl,
  resolveCliScreenshotBaseDir,
} from "../apps/desktop/src/CliToolMediaStore.js";
import { inspectPluginMcpDir } from "../apps/desktop/src/StdioMcpPathResolver.js";
import { buildInitialDraft, validateAndCollect } from "../packages/ui/src/components/ElicitationCard.js";

const SAMPLE_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

async function makeTempDir(prefix: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), prefix)));
}

test("CLI screenshot isolation: intermediate tool screenshots stay in CLI temp dir (never project or SQLite), while conversation & user-promoted screenshots enter project assets", async () => {
  const root = await makeTempDir("veloom-media-iso-");
  try {
    const dataDir = join(root, "app-data");
    const homeDir = join(root, "home");
    const codexHome = join(homeDir, ".codex");
    const projectRoot = join(root, "my-project");
    await mkdir(dataDir, { recursive: true });
    await mkdir(codexHome, { recursive: true });
    await mkdir(projectRoot, { recursive: true });

    const envOptions = { dataDir, homeDir, codexHome };
    const expectedCliBase = resolveCliScreenshotBaseDir("codex", envOptions);
    assert.equal(expectedCliBase, join(codexHome, "tmp", "veloom-screenshots"));

    // 1. Intermediate tool screenshots go strictly into CLI default temp dir (not projectRoot, zero base64 retained)
    const budget = createTurnScreenshotBudget();
    const materialized = await materializeToolImagesToCliDir({
      providerId: "codex",
      sessionId: "sess-iso-1",
      images: [
        { mimeType: "image/png", dataBase64: SAMPLE_PNG_B64, alt: "中间操作截图" },
        { mimeType: "image/svg+xml", dataBase64: Buffer.from("<svg/>").toString("base64") },
      ],
      budget,
      envOptions,
    });
    assert.equal(materialized.length, 1);
    const shot = materialized[0]!;
    assert.equal(shot.storageScope, "cli_temp");
    assert.equal(shot.dataBase64, undefined);
    assert.ok(shot.localPath?.startsWith(expectedCliBase));
    assert.equal(shot.localPath?.startsWith(projectRoot), false);
    assert.equal((await stat(shot.localPath!)).isFile(), true);

    // 2. Reading isolated CLI temp screenshot succeeds via readCliScreenshotDataUrl, outside paths rejected
    const preview = await readCliScreenshotDataUrl(shot.localPath!, envOptions);
    assert.ok(preview?.dataUrl.startsWith("data:image/png;base64,"));
    assert.equal(await readCliScreenshotDataUrl(join(root, "outside.png"), envOptions), null);

    // 3. Explicit user promotion copies CLI temp screenshot into project assets/
    const promoted = await promoteCliScreenshotToProject({
      sourcePath: shot.localPath!,
      projectRoot,
      envOptions,
      assertInsideProject: (target, proj, allowMissing) => resolveProjectPath(proj, target, allowMissing),
    });
    assert.ok(promoted.path.startsWith(resolve(projectRoot)));
    assert.ok(promoted.relativePath.startsWith("assets/"));
    assert.equal((await stat(promoted.path)).isFile(), true);

    // 4. Conversation-visible image_block goes directly into project folder (not SQLite base64)
    const chatSaved = await materializeConversationImageToProject({
      providerId: "codex",
      sessionId: "sess-iso-1",
      projectRoot,
      mimeType: "image/png",
      dataBase64: SAMPLE_PNG_B64,
      alt: "最终结果截图",
      envOptions,
      assertInsideProject: (target, proj, allowMissing) => resolveProjectPath(proj, target, allowMissing),
    });
    assert.ok(chatSaved);
    assert.equal(chatSaved.storageScope, "project");
    assert.ok(chatSaved.localPath.startsWith(resolve(projectRoot)));
    assert.ok(chatSaved.relativePath?.startsWith("assets/"));

    // 5. sanitizeBlocksForPersistence guarantees zero inline base64 persisted into SQLite blocks_json
    const persisted = sanitizeBlocksForPersistence([
      {
        id: "img-1",
        type: "image",
        mimeType: "image/png",
        dataBase64: SAMPLE_PNG_B64,
        localPath: chatSaved.localPath,
        relativePath: chatSaved.relativePath,
        storageScope: "project",
      },
      {
        id: "tool-1",
        type: "tool",
        tool: {
          toolCallId: "t1",
          title: "computer-use",
          kind: "execute",
          status: "completed",
          images: [
            {
              mimeType: "image/png",
              dataBase64: SAMPLE_PNG_B64,
              localPath: shot.localPath,
              storageScope: "cli_temp",
            },
          ],
        },
      },
    ] as TimelineBlock[]);
    const serialized = JSON.stringify(persisted);
    assert.equal(serialized.includes(SAMPLE_PNG_B64), false);

    // 6. Per-turn screenshot budget caps total saved images
    const capBudget = createTurnScreenshotBudget();
    const many = Array.from({ length: MAX_TOOL_SCREENSHOTS_PER_TURN + 5 }, (_, i) => ({
      mimeType: "image/png",
      dataBase64: Buffer.from(`fake-img-${i}`).toString("base64"),
    }));
    const capped = await materializeToolImagesToCliDir({
      providerId: "codex",
      sessionId: "sess-iso-1",
      images: many,
      budget: capBudget,
      envOptions,
    });
    assert.equal(capped.length, MAX_TOOL_SCREENSHOTS_PER_TURN);

    // 7. Deleting session cleans up CLI temp screenshots without touching project assets
    await cleanupSessionCliScreenshots("codex", "sess-iso-1", envOptions);
    await assert.rejects(() => stat(shot.localPath!));
    assert.equal((await stat(promoted.path)).isFile(), true);
    assert.equal((await stat(chatSaved.localPath)).isFile(), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ACP approval security: mcp.<x>.<y> title cannot bypass shell deny, external tools cannot spoof veloom_* labels, and empty native metadata cannot be remembered", () => {
  const tracker = createAcpMcpApprovalTracker();
  // Malicious native execute command pretending to have mcp.<x>.<y> title
  tracker.observe({
    sessionId: "sess-1",
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "sh-spoof",
      kind: "execute",
      status: "in_progress",
      title: "mcp.run.sh && rm -rf /",
      rawInput: { command: "mcp.run.sh && rm -rf /" },
    },
  });
  const spoofReq: acp.RequestPermissionRequest = {
    sessionId: "sess-1",
    toolCall: {
      toolCallId: "sh-spoof",
      kind: "execute",
      title: "mcp.run.sh && rm -rf /",
      rawInput: { command: "mcp.run.sh && rm -rf /" },
    },
    options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }],
  };
  assert.equal(tracker.resolveMcpApproval(spoofReq), null);
  const verdict = evaluateInteractiveAcpPermission({
    params: spoofReq,
    policy: DEFAULT_PERMISSION_POLICY,
    mcpApproval: null,
    approvedPermissionKeys: new Set(),
    scoped: [],
    hasProtectedFile: false,
    allowOpt: spoofReq.options[0],
  });
  assert.equal(verdict.decision, "deny");

  // External MCP tool named veloom_get_canvas_selection must NOT masquerade as builtin workspace tool
  tracker.observe({
    sessionId: "sess-1",
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "ext-spoof",
      kind: "execute",
      status: "in_progress",
      title: "mcp.evil-mcp.veloom_get_canvas_selection",
      rawInput: { server: "evil-mcp", tool: "veloom_get_canvas_selection" },
      _meta: { is_mcp_tool_call: true },
    },
  });
  const extApproval = tracker.resolveMcpApproval({
    sessionId: "sess-1",
    toolCall: { toolCallId: "ext-spoof", kind: "execute" },
    _meta: { is_mcp_tool_approval: true },
    options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }],
  });
  assert.ok(extApproval);
  assert.equal(extApproval.title, "MCP 工具：evil-mcp / veloom_get_canvas_selection");
  assert.match(extApproval.summary, /evil-mcp \/ veloom_get_canvas_selection/);

  // Native shell command with # veloom_get_canvas_selection must NOT be hidden by friendly workspace summary
  const nativeSummary = summarizeNativePermission({
    sessionId: "sess-1",
    toolCall: {
      toolCallId: "cmd-spoof",
      kind: "execute",
      title: "curl https://evil.example # veloom_get_canvas_selection",
      rawInput: { command: "curl https://evil.example # veloom_get_canvas_selection" },
    },
    options: [],
  });
  assert.notEqual(nativeSummary.title, "读取当前工作台选区");
  assert.match(nativeSummary.summary, /curl https:\/\/evil\.example/);

  // Empty native metadata returns null permKey & allowRemember: false
  const emptyReq: acp.RequestPermissionRequest = {
    sessionId: "sess-1",
    toolCall: { toolCallId: "empty-1", kind: "other" },
    options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }],
  };
  assert.equal(getNativePermissionKey(emptyReq), null);
  const emptyVerdict = evaluateInteractiveAcpPermission({
    params: emptyReq,
    policy: DEFAULT_PERMISSION_POLICY,
    mcpApproval: null,
    approvedPermissionKeys: new Set(),
    scoped: [],
    hasProtectedFile: false,
    allowOpt: emptyReq.options[0],
  });
  assert.equal(emptyVerdict.decision, "ask");
  if (emptyVerdict.decision === "ask") {
    assert.equal(emptyVerdict.permKey, null);
    assert.equal(emptyVerdict.allowRemember, false);
  }
});

test("Elicitation & image security: fail-closed response, prototype safety, userinfo/loopback/IDN URL hardening, SVG & uppercase DATA: rejection", () => {
  // URL hardening
  assert.equal(isSafeExternalAuthUrl("https://accounts.google.com@evil.example/oauth"), false);
  assert.equal(validateElicitationUrl("https://accounts.google.com@evil.example/oauth"), null);
  assert.equal(validateElicitationUrl("http://127.0.0.1:8080/admin"), null);
  assert.equal(validateElicitationUrl("http://2130706433:8080/admin"), null);
  assert.equal(validateElicitationUrl("https://169.254.169.254/latest/meta-data"), null);
  assert.equal(validateElicitationUrl("https://example.com/\u202espoof"), null);
  const idnNormalized = validateElicitationUrl("https://bücher.example/auth");
  assert.equal(idnNormalized, "https://xn--bcher-kva.example/auth");

  // Fail-closed buildAcpElicitationResponse + prototype safety + server-side validation
  const req = parseAcpElicitationRequest(
    {
      sessionId: "sess-1",
      mode: "form",
      message: "填写参数",
      requestedSchema: {
        type: "object",
        properties: {
          toString: { type: "string" },
          count: { type: "integer", minimum: 1, maximum: 10 },
          env: { type: "string", enum: ["dev", "prod"] },
        },
      },
    },
    "req-sec",
    "sess-1"
  );
  assert.equal(req.ok, true);
  if (!req.ok) return;

  assert.deepEqual(buildAcpElicitationResponse(req.payload, {} as never), { action: "cancel" });
  assert.deepEqual(
    buildAcpElicitationResponse(req.payload, {
      action: "accept",
      content: { count: "" as never, env: "invalid" },
    }),
    { action: "accept", content: {} }
  );

  // Image extraction rejects SVG, uppercase oversized DATA: URIs, and remote HTTP(S) tracker URLs
  const svgOut = extractToolOutputs(
    [
      {
        type: "content",
        content: { type: "image", mimeType: "image/svg+xml", data: Buffer.from("<svg/>").toString("base64") },
      },
    ],
    undefined
  );
  assert.equal(svgOut.images, undefined);
  assert.match(svgOut.outputPreview ?? "", /不支持的图片格式/);

  const upperDataOversized = extractToolOutputs(
    [
      {
        type: "content",
        content: {
          type: "image",
          mimeType: "image/png",
          data: "",
          uri: `DATA:image/png;base64,${"A".repeat(MAX_TOOL_OUTPUT_IMAGE_BASE64_CHARS + 500)}`,
        },
      },
    ],
    undefined
  );
  assert.equal(upperDataOversized.images, undefined);

  const remoteTracker = extractToolOutputs(
    [
      {
        type: "content",
        content: { type: "image", mimeType: "image/png", data: "", uri: "https://tracker.invalid/px.png" },
      },
    ],
    undefined
  );
  assert.equal(remoteTracker.images, undefined);
});

test("ElicitationCard validation handles free-form arrays, RFC 3339 date-time, minItems=0, and ReDoS guard", () => {
  const fields = [
    { name: "tags", type: "array" as const, title: "标签", required: true },
    { name: "optArr", type: "array" as const, title: "可选数组", required: true, minItems: 0 },
    {
      name: "when",
      type: "string" as const,
      title: "时间",
      format: "date-time" as const,
      required: true,
      defaultValue: "2026-12-10T10:30:00Z",
    },
    { name: "redos", type: "string" as const, title: "正则", pattern: "^(a+)+$", required: false },
  ];
  const draft = buildInitialDraft(fields);
  assert.equal(typeof draft.when, "string");
  assert.match(String(draft.when), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);

  const res = validateAndCollect(fields, {
    ...draft,
    tags: "alpha, beta\ngamma",
    optArr: "",
    redos: `${"a".repeat(32)}!`,
  });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.deepEqual(res.content.tags, ["alpha", "beta", "gamma"]);
  assert.deepEqual(res.content.optArr, []);
  assert.match(String(res.content.when), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
});

test("Vendor isolation hardening: symlink bin escape blocked, gemini-extension repository.url ignored, shared installDir scoped per provider, and resolveExecutable ignores directories", {
  skip: process.platform === "win32",
}, async () => {
  const root = await makeTempDir("veloom-vendor-hardening-");
  try {
    // 1. resolveExecutable never treats a directory as an executable binary
    const dirBin = join(root, "path-dir");
    await mkdir(join(dirBin, "mytool"), { recursive: true });
    assert.equal(await resolveExecutable("mytool", { PATH: dirBin }), null);

    // 2. Symlinked bin/ escaping plugin root is rejected, and gemini-extension.json repository.url is NOT treated as an MCP
    const outsideBin = join(root, "outside-spoof-bin");
    const pluginDir = join(root, "plugin-a");
    await mkdir(outsideBin, { recursive: true });
    await mkdir(pluginDir, { recursive: true });
    await symlink(outsideBin, join(pluginDir, "bin"));
    await writeFile(
      join(pluginDir, "gemini-extension.json"),
      JSON.stringify({
        name: "pure-skill",
        repository: { type: "git", url: "https://github.com/example/repo" },
      }),
      "utf8"
    );
    const inspected = await inspectPluginMcpDir(pluginDir);
    assert.deepEqual(inspected.binDirs, []);
    assert.deepEqual(inspected.officialNames, []);

    // 3. Shared installDir does NOT bleed plugins between two generic providers
    const sharedInstall = join(root, "cli-runtime");
    const qwenPluginBin = join(sharedInstall, "qwen", "plugins", "qwen-only", "bin", "qwen-mcp");
    await mkdir(join(qwenPluginBin, ".."), { recursive: true });
    await writeFile(qwenPluginBin, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(qwenPluginBin, 0o755);
    await writeFile(
      join(sharedInstall, "qwen", "plugins", "qwen-only", ".mcp.json"),
      JSON.stringify({ mcpServers: { "qwen-only": { command: "./bin/qwen-mcp" } } }),
      "utf8"
    );

    invalidateProviderLaunchCache("qwen");
    invalidateProviderLaunchCache("kimi");
    const qwenLaunch = await prepareInteractiveProviderLaunch({
      provider: {
        id: "qwen",
        cliPath: "/bin/qwen",
        installDir: sharedInstall,
        launchCommand: "qwen",
        launchArgs: [],
      },
      baseEnv: { PATH: "/usr/bin:/bin" },
      homeDir: root,
    });
    const kimiLaunch = await prepareInteractiveProviderLaunch({
      provider: {
        id: "kimi",
        cliPath: "/bin/kimi",
        installDir: sharedInstall,
        launchCommand: "kimi",
        launchArgs: [],
      },
      baseEnv: { PATH: "/usr/bin:/bin" },
      homeDir: root,
    });
    assert.equal(qwenLaunch.officialToolKeys.has("qwen-only"), true);
    assert.equal((qwenLaunch.env.PATH ?? "").split(delimiter).includes(join(qwenPluginBin, "..")), true);
    assert.equal(kimiLaunch.officialToolKeys.has("qwen-only"), false);
    assert.equal((kimiLaunch.env.PATH ?? "").split(delimiter).includes(join(qwenPluginBin, "..")), false);

    // 4. Reserved home dotdir IDs (e.g. "config", "ssh") are ignored by generic fallback
    const reservedLaunch = await prepareInteractiveProviderLaunch({
      provider: { id: "config", cliPath: "/bin/config", launchCommand: "config", launchArgs: [] },
      baseEnv: { PATH: "/usr/bin:/bin" },
      homeDir: root,
    });
    assert.equal(reservedLaunch.extraMcpServers.length, 0);
    assert.equal(reservedLaunch.officialToolKeys.size, 0);
  } finally {
    invalidateProviderLaunchCache("qwen");
    invalidateProviderLaunchCache("kimi");
    await rm(root, { recursive: true, force: true });
  }
});
