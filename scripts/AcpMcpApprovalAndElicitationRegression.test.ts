import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import type * as acp from "@agentclientprotocol/sdk";
import {
  AcpGatewaySession,
  MAX_TOOL_OUTPUT_IMAGE_BASE64_CHARS,
  MAX_TOOL_OUTPUT_IMAGES,
  buildAcpClientCapabilities,
  extractToolOutputs,
  type NormalizedAcpEvent,
} from "../packages/acp-gateway/src/Index.js";
import { DEFAULT_PERMISSION_POLICY } from "../packages/config-store/src/StoreHelpers.js";
import { applyStreamEventToBlocks, extractLegacySummaryFromBlocks } from "../packages/shared/src/Timeline.js";
import type { TimelineBlock } from "../packages/shared/src/Types.js";
import {
  buildAcpElicitationResponse,
  createAcpMcpApprovalTracker,
  evaluateInteractiveAcpPermission,
  parseAcpElicitationRequest,
} from "../apps/desktop/src/AcpInteractions.js";
import {
  mergeCodexConfigEnv,
  resolveCodexMcpLaunchInfo,
  resolveCodexMcpPathOverridesFromEntries,
} from "../apps/desktop/src/CodexMcpPathOverrides.js";

const SAMPLE_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const CODEX_MCP_OPTIONS: acp.PermissionOption[] = [
  { optionId: "allow_once", kind: "allow_once", name: "Allow" },
  { optionId: "allow_session", kind: "allow_always", name: "Allow for this session" },
  { optionId: "cancel", kind: "reject_once", name: "Cancel" },
];

function makeMcpStart(
  id: string,
  server: string,
  tool: string,
  args: Record<string, unknown> = {}
): acp.SessionNotification {
  return {
    sessionId: "sess-1",
    update: {
      sessionUpdate: "tool_call",
      toolCallId: id,
      kind: "execute",
      status: "in_progress",
      title: `mcp.${server}.${tool}`,
      rawInput: { server, tool, arguments: args },
      _meta: { is_mcp_tool_call: true },
    },
  };
}

function makeCodexCorrelatedApproval(id: string): acp.RequestPermissionRequest {
  return {
    sessionId: "sess-1",
    toolCall: { toolCallId: id, kind: "execute", status: "pending" },
    _meta: { is_mcp_tool_approval: true },
    options: CODEX_MCP_OPTIONS,
  };
}

test("P0: Codex correlated MCP approval bypasses empty shell deny and correlates real server/tool identity", () => {
  const tracker = createAcpMcpApprovalTracker();
  tracker.observe(makeMcpStart("call-1", "computer-use", "click", { x: 320, y: 180 }));

  const req = makeCodexCorrelatedApproval("call-1");
  const mcpApproval = tracker.resolveMcpApproval(req);
  assert.ok(mcpApproval);
  assert.equal(mcpApproval.correlated, true);
  assert.equal(mcpApproval.server, "computer-use");
  assert.equal(mcpApproval.tool, "click");
  assert.equal(mcpApproval.title, "MCP 工具：computer-use / click");
  assert.match(mcpApproval.summary, /computer-use \/ click/);
  assert.match(mcpApproval.summary, /320/);
  assert.equal(
    mcpApproval.permKey,
    JSON.stringify(["acp_mcp", "computer-use", "click", JSON.stringify({ x: 320, y: 180 }, null, 2)])
  );
  tracker.observe(makeMcpStart("call-1b", "computer-use", "click", { x: 10, y: 20 }));
  const mcpApprovalOther = tracker.resolveMcpApproval(makeCodexCorrelatedApproval("call-1b"));
  assert.notEqual(mcpApprovalOther?.permKey, mcpApproval.permKey);

  const verdict = evaluateInteractiveAcpPermission({
    params: req,
    policy: DEFAULT_PERMISSION_POLICY,
    mcpApproval,
    approvedPermissionKeys: new Set(),
    scoped: [],
    hasProtectedFile: false,
    allowOpt: CODEX_MCP_OPTIONS[0],
  });
  assert.equal(verdict.decision, "ask");
  assert.equal(verdict.kind, "mcp");
  assert.equal(verdict.title, "MCP 工具：computer-use / click");
  assert.equal(verdict.allowRemember, false);
});

test("P0: Distinct MCP tools never collide on permKey and uncorrelated MCP approvals cannot be remembered", () => {
  const tracker = createAcpMcpApprovalTracker();
  tracker.observe(makeMcpStart("call-a", "computer-use", "click"));
  tracker.observe(makeMcpStart("call-b", "computer-use", "type_text"));

  const approvalA = tracker.resolveMcpApproval(makeCodexCorrelatedApproval("call-a"));
  const approvalB = tracker.resolveMcpApproval(makeCodexCorrelatedApproval("call-b"));
  assert.ok(approvalA?.permKey && approvalB?.permKey);
  assert.notEqual(approvalA.permKey, approvalB.permKey);

  // Under default policy (requireConfirmForExternalWrites=true), even a remembered key still prompts
  const approved = new Set<string>([approvalA.permKey]);
  const strictA = evaluateInteractiveAcpPermission({
    params: makeCodexCorrelatedApproval("call-a"),
    policy: DEFAULT_PERMISSION_POLICY,
    mcpApproval: approvalA,
    approvedPermissionKeys: approved,
    scoped: [],
    hasProtectedFile: false,
    allowOpt: CODEX_MCP_OPTIONS[0],
  });
  assert.equal(strictA.decision, "ask");
  assert.equal(strictA.allowRemember, false);

  // When user disables requireConfirmForExternalWrites, approving A only auto-approves A, never B
  const relaxedPolicy = { ...DEFAULT_PERMISSION_POLICY, requireConfirmForExternalWrites: false };
  const relaxedA = evaluateInteractiveAcpPermission({
    params: makeCodexCorrelatedApproval("call-a"),
    policy: relaxedPolicy,
    mcpApproval: approvalA,
    approvedPermissionKeys: approved,
    scoped: [],
    hasProtectedFile: false,
    allowOpt: CODEX_MCP_OPTIONS[0],
  });
  assert.deepEqual(relaxedA, { decision: "allow", optionId: "allow_once" });

  const relaxedB = evaluateInteractiveAcpPermission({
    params: makeCodexCorrelatedApproval("call-b"),
    policy: relaxedPolicy,
    mcpApproval: approvalB,
    approvedPermissionKeys: approved,
    scoped: [],
    hasProtectedFile: false,
    allowOpt: CODEX_MCP_OPTIONS[0],
  });
  assert.equal(relaxedB.decision, "ask");
  assert.equal(relaxedB.allowRemember, true);

  // Uncorrelated MCP approval has permKey=null and cannot be remembered even in relaxed mode
  const orphanReq = makeCodexCorrelatedApproval("unknown-call-id");
  const orphan = tracker.resolveMcpApproval(orphanReq);
  assert.ok(orphan);
  assert.equal(orphan.correlated, false);
  assert.equal(orphan.permKey, null);
  const orphanVerdict = evaluateInteractiveAcpPermission({
    params: orphanReq,
    policy: relaxedPolicy,
    mcpApproval: orphan,
    approvedPermissionKeys: new Set(['["execute","",[],null]']),
    scoped: [],
    hasProtectedFile: false,
    allowOpt: CODEX_MCP_OPTIONS[0],
  });
  assert.equal(orphanVerdict.decision, "ask");
  assert.equal(orphanVerdict.permKey, null);
  assert.equal(orphanVerdict.allowRemember, false);
});

test("P0: Native shell execute permissions retain deny/allow rules without regressing", () => {
  const tracker = createAcpMcpApprovalTracker();

  const emptyNative: acp.RequestPermissionRequest = {
    sessionId: "sess-1",
    toolCall: { toolCallId: "sh-empty", kind: "execute", status: "pending" },
    options: CODEX_MCP_OPTIONS,
  };
  assert.equal(tracker.resolveMcpApproval(emptyNative), null);
  assert.deepEqual(
    evaluateInteractiveAcpPermission({
      params: emptyNative,
      policy: DEFAULT_PERMISSION_POLICY,
      mcpApproval: null,
      approvedPermissionKeys: new Set(),
      scoped: [],
      hasProtectedFile: false,
      allowOpt: CODEX_MCP_OPTIONS[0],
    }),
    { decision: "deny" }
  );

  const dangerousShell: acp.RequestPermissionRequest = {
    sessionId: "sess-1",
    toolCall: { toolCallId: "sh-rm", kind: "execute", title: "rm -rf /", rawInput: { command: "rm -rf /" } },
    options: CODEX_MCP_OPTIONS,
  };
  assert.deepEqual(
    evaluateInteractiveAcpPermission({
      params: dangerousShell,
      policy: DEFAULT_PERMISSION_POLICY,
      mcpApproval: null,
      approvedPermissionKeys: new Set(),
      scoped: [],
      hasProtectedFile: false,
      allowOpt: CODEX_MCP_OPTIONS[0],
    }),
    { decision: "deny" }
  );

  const safeShell: acp.RequestPermissionRequest = {
    sessionId: "sess-1",
    toolCall: {
      toolCallId: "sh-git",
      kind: "execute",
      title: "git status",
      rawInput: { command: "git status" },
    },
    options: CODEX_MCP_OPTIONS,
  };
  assert.deepEqual(
    evaluateInteractiveAcpPermission({
      params: safeShell,
      policy: DEFAULT_PERMISSION_POLICY,
      mcpApproval: null,
      approvedPermissionKeys: new Set(),
      scoped: [],
      hasProtectedFile: false,
      allowOpt: CODEX_MCP_OPTIONS[0],
    }),
    { decision: "allow", optionId: "allow_once" }
  );
});

test("P1: buildAcpClientCapabilities declares elicitation only when interactive handler is present", () => {
  const interactive = buildAcpClientCapabilities(true);
  assert.deepEqual(interactive.elicitation, { form: {}, url: {} });

  const background = buildAcpClientCapabilities(false);
  assert.equal("elicitation" in background, false);
});

test("P1: parseAcpElicitationRequest and buildAcpElicitationResponse handle form fields, secret flags, and URL safety", () => {
  const formReq: acp.CreateElicitationRequest = {
    sessionId: "sess-1",
    toolCallId: "call-1",
    mode: "form",
    message: "选择要允许操作的应用并设置重试次数",
    requestedSchema: {
      type: "object",
      title: "应用授权配置",
      required: ["app", "retries"],
      properties: {
        app: {
          type: "string",
          title: "目标应用",
          oneOf: [
            { const: "Safari", title: "Safari 浏览器" },
            { const: "Notes", title: "备忘录" },
          ],
        },
        retries: { type: "integer", title: "重试次数", minimum: 1, maximum: 5, default: 2 },
        remember: { type: "boolean", title: "本次会话记住", default: false },
        token: { type: "string", title: "一次性验证码", _meta: { codex: { isSecret: true } } },
        scopes: {
          type: "array",
          title: "权限范围",
          items: {
            anyOf: [
              { const: "read", title: "只读" },
              { const: "click", title: "点击" },
            ],
          },
        },
      },
    },
  };

  const parsedForm = parseAcpElicitationRequest(formReq, "req-1", "sess-1", {
    toolCallId: "call-1",
    server: "computer-use",
    tool: "get_app_state",
  });
  assert.equal(parsedForm.ok, true);
  if (!parsedForm.ok) return;
  assert.equal(parsedForm.payload.mode, "form");
  assert.equal(parsedForm.payload.title, "需要你补充信息（computer-use / get_app_state）：应用授权配置");
  assert.equal(parsedForm.payload.sourceLabel, "computer-use / get_app_state");
  assert.equal(parsedForm.payload.fields?.length, 5);
  assert.equal(parsedForm.payload.fields?.find((f) => f.name === "token")?.secret, true);
  assert.equal(parsedForm.payload.fields?.find((f) => f.name === "app")?.options?.length, 2);
  assert.equal(parsedForm.payload.fields?.find((f) => f.name === "scopes")?.options?.length, 2);

  const wireAccept = buildAcpElicitationResponse(parsedForm.payload, {
    action: "accept",
    content: {
      app: "Safari",
      retries: 3.9,
      remember: true,
      token: "",
      scopes: ["read", "click"],
      extra: "drop-me",
    },
  });
  assert.deepEqual(wireAccept, {
    action: "accept",
    content: { app: "Safari", retries: 3, remember: true, scopes: ["read", "click"] },
  });

  // Safe HTTPS URLs pass; unsafe schemes, userinfo phishing, and plaintext/loopback HTTP are blocked
  for (const safeUrl of ["https://auth.openai.com/device"]) {
    const res = parseAcpElicitationRequest(
      { sessionId: "sess-1", mode: "url", elicitationId: "el-1", url: safeUrl, message: "请完成登录" },
      "req-url",
      "sess-1",
      { toolCallId: "call-url", server: "oauth-mcp", tool: "authorize" }
    );
    assert.equal(res.ok, true, `expected safe url to pass: ${safeUrl}`);
    if (res.ok) assert.equal(res.payload.sourceLabel, "oauth-mcp / authorize");
  }
  for (const unsafeUrl of [
    "javascript:alert(1)",
    "file:///etc/passwd",
    "http://example.com/auth",
    "http://127.0.0.1:4123/callback",
    "https://auth.openai.com@evil.example/oauth",
  ]) {
    const res = parseAcpElicitationRequest(
      { sessionId: "sess-1", mode: "url", elicitationId: "el-bad", url: unsafeUrl, message: "open" },
      "req-bad",
      "sess-1"
    );
    assert.equal(res.ok, false, `expected unsafe url to be rejected: ${unsafeUrl}`);
    if (!res.ok) assert.equal(res.reason, "unsafe_url");
  }
});

test("P2: extractToolOutputs extracts screenshots from both ACP content and Codex MCP rawOutput with size/count caps", () => {
  // 1. Codex MCP rawOutput shape: { result: { content: [text, image] }, error: null }
  const codexOut = extractToolOutputs(undefined, {
    result: {
      content: [
        { type: "text", text: "Active window: Safari" },
        { type: "image", mimeType: "image/png", data: SAMPLE_PNG_B64 },
      ],
    },
    error: null,
  });
  assert.equal(codexOut.outputPreview, "Active window: Safari");
  assert.equal(codexOut.images?.length, 1);
  assert.equal(codexOut.images?.[0]?.mimeType, "image/png");
  assert.equal(codexOut.images?.[0]?.dataBase64, SAMPLE_PNG_B64);

  // 2. Standard ACP content image blocks + count limit + oversized base64 + unsafe URI rejection
  const manyBlocks: acp.ToolCallContent[] = [
    ...Array.from({ length: MAX_TOOL_OUTPUT_IMAGES + 1 }, () => ({
      type: "content" as const,
      content: { type: "image" as const, mimeType: "image/png", data: SAMPLE_PNG_B64 },
    })),
    {
      type: "content",
      content: {
        type: "image",
        mimeType: "image/png",
        data: "A".repeat(MAX_TOOL_OUTPUT_IMAGE_BASE64_CHARS + 10),
      },
    },
    {
      type: "content",
      content: { type: "image", mimeType: "image/png", uri: "javascript:alert(1)", data: "" },
    },
  ];
  const bounded = extractToolOutputs(manyBlocks, undefined);
  assert.equal(bounded.images?.length, MAX_TOOL_OUTPUT_IMAGES);
  assert.match(bounded.outputPreview ?? "", /已超过预览上限/);

  const oversizedOnly = extractToolOutputs(
    [
      {
        type: "content",
        content: {
          type: "image",
          mimeType: "image/png",
          data: "A".repeat(MAX_TOOL_OUTPUT_IMAGE_BASE64_CHARS + 10),
        },
      },
    ],
    undefined
  );
  assert.equal(oversizedOnly.images, undefined);
  assert.match(oversizedOnly.outputPreview ?? "", /体积过大/);

  // 3. Timeline preserves tool.images while extractLegacySummaryFromBlocks strips images to avoid DB duplication
  let blocks: TimelineBlock[] = [];
  blocks = applyStreamEventToBlocks(blocks, {
    type: "tool_call",
    sessionId: "sess-1",
    tool: {
      toolCallId: "t1",
      title: "mcp.computer-use.get_app_state",
      kind: "execute",
      status: "in_progress",
    },
  });
  blocks = applyStreamEventToBlocks(blocks, {
    type: "tool_call_update",
    sessionId: "sess-1",
    toolCallId: "t1",
    status: "completed",
    outputPreview: codexOut.outputPreview,
    images: codexOut.images,
  });
  const toolBlock = blocks[0];
  assert.equal(toolBlock?.type, "tool");
  if (toolBlock?.type === "tool") {
    assert.equal(toolBlock.tool.images?.length, 1);
  }
  const legacy = extractLegacySummaryFromBlocks(blocks);
  assert.equal(legacy.toolCalls.length, 1);
  assert.equal(legacy.toolCalls[0]?.images, undefined);
});

test("P1 + P2 E2E: AcpGatewaySession negotiates elicitation capability, handles form/url + complete, and emits tool images", async () => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-acp-elicit-"));
  const agentScript = join(dir, "mock-agent.mjs");
  writeFileSync(
    agentScript,
    `
import { Readable, Writable } from "node:stream";
import * as acp from ${JSON.stringify(pathToFileURL(join(process.cwd(), "node_modules/@agentclientprotocol/sdk/dist/v1/acp.js")).href)};

let seenCapabilities = null;
const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
const app = acp.agent()
  .onRequest(acp.methods.agent.initialize, (ctx) => {
    seenCapabilities = ctx.params.clientCapabilities ?? null;
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentInfo: { name: "mock-cua-agent", version: "0.1.0" },
      agentCapabilities: { loadSession: false },
    };
  })
  .onRequest(acp.methods.agent.session.new, () => ({
    sessionId: "mock-sess-1",
  }))
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    const sid = ctx.params.sessionId;
    if (!seenCapabilities?.elicitation?.form) {
      await conn.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "NO_ELICITATION_CAP" } },
      });
      return { stopReason: "end_turn" };
    }
    const formAns = await conn.client.request(acp.methods.client.elicitation.create, {
      sessionId: sid,
      mode: "form",
      message: "Allow Safari?",
      requestedSchema: {
        type: "object",
        required: ["app"],
        properties: { app: { type: "string", title: "App" } },
      },
    });
    const urlPromise = conn.client.request(acp.methods.client.elicitation.create, {
      sessionId: sid,
      mode: "url",
      elicitationId: "el-url-42",
      url: "https://example.com/verify",
      message: "Verify login",
    });
    await conn.client.notify(acp.methods.client.elicitation.complete, { elicitationId: "el-url-42" });
    await urlPromise;
    await conn.client.notify(acp.methods.client.session.update, {
      sessionId: sid,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc-img",
        kind: "execute",
        status: "completed",
        title: "mcp.computer-use.get_app_state",
        rawOutput: {
          result: {
            content: [
              { type: "text", text: "Captured Safari" },
              { type: "image", mimeType: "image/png", data: ${JSON.stringify(SAMPLE_PNG_B64)} },
            ],
          },
          error: null,
        },
      },
    });
    await conn.client.notify(acp.methods.client.session.update, {
      sessionId: sid,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "ELICIT_OK:" + JSON.stringify(formAns) },
      },
    });
    return { stopReason: "end_turn" };
  });

const conn = app.connect(stream);
`,
    "utf8"
  );

  try {
    // 1. Background session (no onElicitation) does NOT advertise elicitation capability
    const bgEvents: NormalizedAcpEvent[] = [];
    const bgSession = new AcpGatewaySession({
      command: process.execPath,
      args: [agentScript],
      onEvent: (ev) => bgEvents.push(ev),
    });
    try {
      await bgSession.connect();
      await bgSession.createSession({ cwd: dir });
      await bgSession.prompt("ping");
    } finally {
      await bgSession.close();
    }
    const bgText = bgEvents
      .filter((e): e is Extract<NormalizedAcpEvent, { type: "text_delta" }> => e.type === "text_delta")
      .map((e) => e.text)
      .join("");
    assert.equal(bgText, "NO_ELICITATION_CAP");

    // 2. Interactive session (with onElicitation + onElicitationComplete) completes form, url-complete, and tool image
    const fgEvents: NormalizedAcpEvent[] = [];
    const completedIds: string[] = [];
    let resolveUrlElicit: ((res: acp.CreateElicitationResponse) => void) | null = null;
    const fgSession = new AcpGatewaySession({
      command: process.execPath,
      args: [agentScript],
      onEvent: (ev) => fgEvents.push(ev),
      onElicitation: async (params) => {
        if (params.mode === "form") {
          return { action: "accept", content: { app: "Safari" } };
        }
        return await new Promise<acp.CreateElicitationResponse>((resolve) => {
          resolveUrlElicit = resolve;
        });
      },
      onElicitationComplete: (params) => {
        completedIds.push(params.elicitationId);
        resolveUrlElicit?.({ action: "accept" });
      },
    });
    try {
      await fgSession.connect();
      await fgSession.createSession({ cwd: dir });
      await fgSession.prompt("run");
    } finally {
      await fgSession.close();
    }

    assert.deepEqual(completedIds, ["el-url-42"]);
    const fgText = fgEvents
      .filter((e): e is Extract<NormalizedAcpEvent, { type: "text_delta" }> => e.type === "text_delta")
      .map((e) => e.text)
      .join("");
    assert.match(fgText, /^ELICIT_OK:/);
    assert.match(fgText, /"app":"Safari"/);

    const imgTool = fgEvents.find(
      (e): e is Extract<NormalizedAcpEvent, { type: "tool_call" }> =>
        e.type === "tool_call" && e.toolCallId === "tc-img"
    );
    assert.ok(imgTool);
    assert.equal(imgTool.outputPreview, "Captured Safari");
    assert.equal(imgTool.images?.length, 1);
    assert.equal(imgTool.images?.[0]?.dataBase64, SAMPLE_PNG_B64);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CodexMcpPathOverrides resolves relative Codex MCP paths, plugin caches, and extraPathDirs while blocking traversal and secrets", {
  skip: process.platform === "win32",
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-codex-mcp-paths-"));
  try {
    const codexHome = join(dir, ".codex");
    const extraBin = join(dir, "custom-tools");
    const outsideBin = join(dir, "outside-bin");

    // 1. computer-use under $CODEX_HOME/computer-use/
    const cuaBin = join(
      codexHome,
      "computer-use",
      "Codex Computer Use.app",
      "Contents",
      "SharedSupport",
      "SkyComputerUseClient.app",
      "Contents",
      "MacOS",
      "SkyComputerUseClient"
    );
    mkdirSync(join(cuaBin, ".."), { recursive: true });
    writeFileSync(cuaBin, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(cuaBin, 0o755);

    // 2. plugin-cached relative MCP tool (latest version 2.0.0 should beat 1.0.0)
    const pluginV1 = join(
      codexHome,
      "plugins",
      "cache",
      "openai-bundled",
      "demo-tool",
      "1.0.0",
      "bin",
      "run"
    );
    const pluginV2 = join(
      codexHome,
      "plugins",
      "cache",
      "openai-bundled",
      "demo-tool",
      "2.0.0",
      "bin",
      "run"
    );
    mkdirSync(join(pluginV1, ".."), { recursive: true });
    mkdirSync(join(pluginV2, ".."), { recursive: true });
    writeFileSync(pluginV1, "#!/bin/sh\nexit 0\n", "utf8");
    writeFileSync(pluginV2, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(pluginV1, 0o755);
    chmodSync(pluginV2, 0o755);

    // 3. bare command in user extraPathDirs
    mkdirSync(extraBin, { recursive: true });
    const headroomBin = join(extraBin, "headroom");
    writeFileSync(headroomBin, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(headroomBin, 0o755);

    // 4. outside file for traversal guard test
    writeFileSync(outsideBin, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(outsideBin, 0o755);

    const overrides = await resolveCodexMcpPathOverridesFromEntries(
      [
        {
          name: "computer-use",
          enabled: true,
          transport: {
            type: "stdio",
            command:
              "./Codex Computer Use.app/Contents/SharedSupport/SkyComputerUseClient.app/Contents/MacOS/SkyComputerUseClient",
            args: ["mcp"],
            cwd: ".",
            env: null,
          },
        },
        {
          name: "demo-tool",
          enabled: true,
          transport: { type: "stdio", command: "./bin/run", args: ["--serve"], cwd: "." },
        },
        {
          name: "headroom",
          enabled: true,
          transport: { type: "stdio", command: "headroom", args: ["mcp", "serve"], cwd: null },
        },
        {
          name: "already-absolute",
          enabled: true,
          transport: { type: "stdio", command: cuaBin, args: ["mcp"], cwd: null },
        },
        {
          name: "disabled-tool",
          enabled: false,
          transport: { type: "stdio", command: "./bin/run", cwd: "." },
        },
        {
          name: "secret-tool",
          enabled: true,
          transport: { type: "stdio", command: "headroom", env: { API_TOKEN: "secret-value" } },
        },
        {
          name: "traversal-tool",
          enabled: true,
          transport: { type: "stdio", command: "../outside-bin", cwd: "." },
        },
      ],
      {
        codexHome,
        env: { PATH: extraBin },
        extraSearchDirs: [extraBin],
      }
    );

    assert.equal(overrides["computer-use"]?.command, cuaBin);
    assert.deepEqual(overrides["computer-use"]?.args, ["mcp"]);
    assert.equal(overrides["computer-use"]?.cwd, join(codexHome, "computer-use"));
    assert.equal(overrides["computer-use"]?.env?.CODEX_HOME, codexHome);
    assert.equal(overrides["computer-use"]?.env?.CODEX_SQLITE_HOME, codexHome);

    assert.equal(overrides["demo-tool"]?.command, pluginV2);
    assert.equal(
      overrides["demo-tool"]?.cwd,
      join(codexHome, "plugins", "cache", "openai-bundled", "demo-tool", "2.0.0")
    );

    assert.equal(overrides["headroom"]?.command, headroomBin);
    assert.deepEqual(overrides["headroom"]?.args, ["mcp", "serve"]);

    assert.equal(overrides["already-absolute"], undefined);
    assert.equal(overrides["disabled-tool"], undefined);
    assert.equal(overrides["secret-tool"], undefined);
    assert.equal(overrides["traversal-tool"], undefined);

    // User CODEX_CONFIG precedence (nested + dotted) and invalid-JSON preservation
    const mergedUser = mergeCodexConfigEnv(
      JSON.stringify({
        model: "gpt-5",
        mcp_servers: { "computer-use": { command: "/user/custom/cua" } },
        "mcp_servers.demo-tool.command": "/user/custom/demo",
      }),
      overrides
    );
    const parsedMerged = JSON.parse(mergedUser!);
    assert.equal(parsedMerged.model, "gpt-5");
    assert.equal(parsedMerged.mcp_servers["computer-use"].command, "/user/custom/cua");
    assert.equal(parsedMerged.mcp_servers["demo-tool"], undefined);
    assert.equal(parsedMerged.mcp_servers["headroom"].command, headroomBin);

    assert.equal(mergeCodexConfigEnv("{not-json", overrides), "{not-json");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveCodexMcpLaunchInfo runs official codex mcp list --json, strips ANSI, and fails open if CLI errors", {
  skip: process.platform === "win32",
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-codex-env-inject-"));
  try {
    const codexHome = join(dir, ".codex");
    const toolBin = join(codexHome, "computer-use", "tool");
    mkdirSync(join(toolBin, ".."), { recursive: true });
    writeFileSync(toolBin, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(toolBin, 0o755);

    const mockCodex = join(dir, "mock-codex");
    writeFileSync(
      mockCodex,
      `#!/bin/sh
if [ "$1" = "mcp" ] && [ "$2" = "list" ] && [ "$3" = "--json" ]; then
  printf '\\033[33m[WARN] notice\\033[0m\\n%s' '[{"name":"computer-use","enabled":true,"transport":{"type":"stdio","command":"./tool","args":["mcp"],"cwd":"."}},{"name":"veloom-workspace","enabled":true,"transport":{"type":"stdio","command":"./tool","args":[]}}]'
  exit 0
fi
exit 1
`,
      "utf8"
    );
    chmodSync(mockCodex, 0o755);

    const info = await resolveCodexMcpLaunchInfo(
      { PATH: process.env.PATH, CODEX_HOME: codexHome },
      { codexPath: mockCodex, codexHome }
    );
    assert.equal(info.ok, true);
    assert.equal(info.overrides["computer-use"]?.command, toolBin);
    assert.equal(info.overrides["computer-use"]?.cwd, join(codexHome, "computer-use"));
    // Built-in veloom-workspace must never be shadowed by Codex config.toml
    assert.equal(info.overrides["veloom-workspace"], undefined);
    assert.equal(info.officialActiveMcpNames.includes("veloom-workspace"), false);

    const merged = mergeCodexConfigEnv(undefined, info.overrides);
    assert.ok(merged);
    assert.equal(JSON.parse(merged!).mcp_servers["computer-use"].command, toolBin);

    // Failing codex binary reports ok=false without mutating env
    const failingCodex = join(dir, "failing-codex");
    writeFileSync(failingCodex, "#!/bin/sh\nexit 1\n", "utf8");
    chmodSync(failingCodex, 0o755);
    const failed = await resolveCodexMcpLaunchInfo(
      { PATH: process.env.PATH, CODEX_HOME: codexHome },
      { codexPath: failingCodex, codexHome }
    );
    assert.equal(failed.ok, false);
    assert.deepEqual(failed.overrides, {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
