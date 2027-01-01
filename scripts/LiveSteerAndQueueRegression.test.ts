import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { AGENT_IPC_SCHEMAS } from "../apps/desktop/src/IpcAgentSchemas.js";
import {
  acpSteerStrategyToUiMode,
  detectAcpSteerStrategy,
  parseAcpExtensionSteerOutcome,
  runApiTurn,
  TurnInbox,
} from "../packages/acp-gateway/src/Index.js";
import { MutableTimelineAccumulator } from "../packages/shared/src/Timeline.js";
import {
  type ApiProviderProfile,
  inferDefaultSteerMode,
  type StreamEvent,
  USER_STEER_MESSAGE_BLOCK_ID,
} from "../packages/shared/src/Types.js";
import { executeChatTurn, setup, transport } from "./fixtures/DialogHarness.js";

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

const [
  { createAcpActiveSteerHandler, createConcurrentPromptTracker },
  { createDirectSteerHandlers },
  { handleTurnSettledAutomation },
] = await Promise.all([
  import("../apps/desktop/src/AcpTurnSteer.js"),
  import("../apps/desktop/src/DirectTurnSteer.js"),
  import("../apps/desktop/src/MainTurnHelpers.js"),
]).finally(() => electronHook.deregister());

function makeProfile(id = "p-steer"): ApiProviderProfile {
  return {
    id,
    name: "Steer Test",
    protocol: "openai-compatible",
    baseUrl: "https://api.example.com/v1",
    apiKey: "test-key",
    models: ["gpt-test"],
    defaultModel: "gpt-test",
    enabled: true,
  };
}

function makeControlledSseResponse(
  signal: AbortSignal | undefined,
  onStart: (controller: ReadableStreamDefaultController<Uint8Array>, enc: TextEncoder) => void
): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      signal?.addEventListener(
        "abort",
        () => {
          try {
            controller.error(signal.reason ?? new Error("aborted"));
          } catch {
            // already closed
          }
        },
        { once: true }
      );
      onStart(controller, enc);
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

test("TurnInbox supports attachments, inline replace, and promoteToSteer", () => {
  const snapshots: Array<{ step: number; turn: number }> = [];
  const inbox = new TurnInbox((snap) =>
    snapshots.push({ step: snap.nextStep.length, turn: snap.nextTurn.length })
  );

  const f1 = inbox.followup("Check lint", "user", [{ id: "att-1", kind: "file", name: "App.tsx" }]);
  assert.equal(f1.attachments?.length, 1);
  assert.equal(inbox.hasNextTurn, true);
  assert.equal(inbox.hasUserSteer, false);

  const edited = inbox.replace(f1.id, "Check lint and format");
  assert.equal(edited?.text, "Check lint and format");
  assert.equal(edited?.attachments?.length, 1);

  const promoted = inbox.promoteToSteer(f1.id);
  assert.equal(promoted?.kind, "steer");
  assert.equal(promoted?.text, "Check lint and format");
  assert.equal(promoted?.attachments?.length, 1);
  assert.equal(inbox.hasNextTurn, false);
  assert.equal(inbox.hasUserSteer, true);

  // Attachment-only steer is allowed without text
  const attOnly = inbox.steer("", "user", [{ id: "img-1", kind: "image", name: "shot.png" }]);
  assert.equal(attOnly.text, "");
  assert.equal(attOnly.attachments?.length, 1);
  assert.ok(snapshots.length >= 4);
});

test("AGENT_IPC_SCHEMAS validates 2-arg and 3-arg steer/queueFollowup plus editQueued and promoteQueued", () => {
  const att = { id: "a1", kind: "file" as const, name: "index.ts", path: "/tmp/index.ts" };
  assert.equal(AGENT_IPC_SCHEMAS["veloom:agent:steer"].safeParse(["s1", "hello"]).success, true);
  assert.equal(AGENT_IPC_SCHEMAS["veloom:agent:steer"].safeParse(["s1", "", [att]]).success, true);
  assert.equal(AGENT_IPC_SCHEMAS["veloom:agent:steer"].safeParse(["s1", "   ", []]).success, false);
  assert.equal(AGENT_IPC_SCHEMAS["veloom:agent:queueFollowup"].safeParse(["s1", "next"]).success, true);
  assert.equal(
    AGENT_IPC_SCHEMAS["veloom:agent:queueFollowup"].safeParse(["s1", "next", [att]]).success,
    true
  );
  assert.equal(
    AGENT_IPC_SCHEMAS["veloom:agent:editQueued"].safeParse(["s1", "item-1", "updated"]).success,
    true
  );
  assert.equal(AGENT_IPC_SCHEMAS["veloom:agent:promoteQueued"].safeParse(["s1", "item-1"]).success, true);
});

test("Direct API abortOnMidStreamSteer cuts in immediately during prose streaming and persists both messages", async () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "veloom-steer-direct-")));
  const db = new VeloomDatabase(join(dir, "test.sqlite"));
  const proj = db.upsertProject("SteerProj", dir);
  const sess = db.createSession(proj.id, "api:p-steer", "gpt-test");
  const events: StreamEvent[] = [];
  const accumulator = new MutableTimelineAccumulator();
  const inbox = new TurnInbox();
  let callIndex = 0;
  const seenUserMessages: string[][] = [];

  const rtEvents: string[] = [];
  const rtStub = {
    db,
    events: rtEvents,
    dataDir: join(dir, "state"),
    configStore: { getPermissionPolicy: async () => ({ protectedFilePatterns: [] }) },
    mainWindow: null,
    loomiStreams: new Map(),
  } as unknown as import("../apps/desktop/src/MainRuntime.js").MainRuntime;

  const handlers = createDirectSteerHandlers({
    rt: rtStub,
    sessionId: sess.id,
    projectId: proj.id,
    projectRoot: dir,
    providerId: "api:p-steer",
    modelId: "gpt-test",
    loomReferenceEnabled: false,
    brief: false,
    signal: new AbortController().signal,
    blockAccumulator: accumulator,
    consumeHandoffNotice: () => {},
    imageAccess: {
      projectRoot: dir,
      signal: new AbortController().signal,
      dataDir: dir,
      authorizedLocalPaths: new Set(),
      assertInsideProject: async (p) => p,
    },
    resolveMentions: async (atts) => atts,
    sessionAuthorizedPaths: new Set(),
    onUserMessageSaved: () => {},
  });

  const result = await runApiTurn({
    profile: makeProfile(),
    modelId: "gpt-test",
    thoughtLevel: null,
    systemPrompt: "Be concise.",
    messages: [{ role: "user", content: "Write a long essay." }],
    inbox,
    abortOnMidStreamSteer: true,
    onInboxClaimed: (items) => {
      handlers.onInboxClaimed(items);
    },
    fetchImpl: (async (_url, init) => {
      callIndex += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: Array<{ role: string; content: string }>;
      };
      seenUserMessages.push(
        (body.messages ?? []).map((m) => `${m.role}:${typeof m.content === "string" ? m.content : ""}`)
      );
      if (callIndex === 1) {
        return makeControlledSseResponse(init?.signal ?? undefined, (controller, enc) => {
          controller.enqueue(
            enc.encode('data: {"choices":[{"delta":{"content":"First draft partial..."}}]}\n\n')
          );
          // Steer arrives while the first stream is still open (never sends [DONE])
          setTimeout(() => {
            inbox.steer("Actually switch to 3 bullet points.", "user");
          }, 15);
        });
      }
      return new Response(
        'data: {"choices":[{"delta":{"content":"- Bullet A\\n- Bullet B"}}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } }
      );
    }) as typeof fetch,
    callbacks: {
      onTextDelta: (text) => {
        const ev: StreamEvent = { type: "text_delta", sessionId: sess.id, text };
        accumulator.apply(ev);
        events.push(ev);
      },
    },
  });

  assert.equal(result.stopReason, "end_turn");
  assert.equal(callIndex, 2);
  // Second request must carry the partial streamed assistant text + steered user guidance
  assert.ok(seenUserMessages[1]!.some((entry) => entry.includes("assistant:First draft partial...")));
  assert.ok(seenUserMessages[1]!.some((entry) => entry.includes("Actually switch to 3 bullet points.")));

  // SQLite must contain BOTH the flushed pre-steer assistant reply AND the formal steered user message
  const persisted = db.listMessages(sess.id);
  assert.equal(persisted.length, 2);
  assert.equal(persisted[0]!.role, "assistant");
  assert.equal(persisted[0]!.content, "First draft partial...");
  assert.equal(persisted[1]!.role, "user");
  assert.equal(persisted[1]!.content, "Actually switch to 3 bullet points.");
  assert.ok(persisted[1]!.blocks?.some((b) => b.id === USER_STEER_MESSAGE_BLOCK_ID));
  assert.ok(rtEvents.includes("turn_steer_committed"), "must emit turn_steer_committed event");
  // Post-steer accumulator only contains the steered reply (not duplicated partial)
  assert.equal(
    accumulator
      .getBlocks()
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join(""),
    "- Bullet A\n- Bullet B"
  );
  db.close();
});

test("Direct API does NOT kill in-flight write tool during steer; injects steer after tool completes", async () => {
  const inbox = new TurnInbox();
  let toolCompleted = false;
  let callIndex = 0;

  const result = await runApiTurn({
    profile: makeProfile(),
    modelId: "gpt-test",
    thoughtLevel: null,
    systemPrompt: "",
    messages: [{ role: "user", content: "Edit file" }],
    tools: [{ name: "write_file", description: "write", inputSchema: { type: "object" }, kind: "edit" }],
    executeTool: async (_name, _args, toolSignal) => {
      // Steer arrives while the write tool is actively executing
      inbox.steer("Also update changelog", "user");
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(toolSignal?.aborted, false, "write tool must NOT be aborted by user steer");
      toolCompleted = true;
      return { outputText: "written" };
    },
    inbox,
    abortOnMidStreamSteer: true,
    fetchImpl: (async (_url, init) => {
      callIndex += 1;
      if (callIndex === 1) {
        return new Response(
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"write_file","arguments":"{}"}}]}}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } }
        );
      }
      const bodyText = String(init?.body ?? "");
      assert.ok(bodyText.includes("Also update changelog"), "steer must be injected into post-tool step");
      return new Response(
        'data: {"choices":[{"delta":{"content":"Done + changelog"}}]}\n\ndata: [DONE]\n\n',
        {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }
      );
    }) as typeof fetch,
  });

  assert.equal(toolCompleted, true);
  assert.equal(callIndex, 2);
  assert.equal(result.stopReason, "end_turn");
});

test("ACP 3-tier steering strategy detection, extension RPC, and concurrent_prompt handler", async () => {
  const tier1 = detectAcpSteerStrategy("codex", {
    protocolVersion: 1,
    _meta: { steering: { supported: true } },
  } as unknown as import("@agentclientprotocol/sdk").InitializeResponse);
  assert.equal(tier1, "extension");
  assert.equal(acpSteerStrategyToUiMode(tier1), "inject");

  const tier2 = detectAcpSteerStrategy("antigravity", { protocolVersion: 1 } as never);
  assert.equal(tier2, "concurrent_prompt");
  assert.equal(acpSteerStrategyToUiMode(tier2), "inject");

  const tier3 = detectAcpSteerStrategy("codex", { protocolVersion: 1 } as never);
  assert.equal(tier3, "interrupt_restart");
  assert.equal(acpSteerStrategyToUiMode(tier3), "interrupt_restart");

  assert.equal(inferDefaultSteerMode("api:openai"), "inject");
  assert.equal(inferDefaultSteerMode("antigravity"), "inject");
  assert.equal(inferDefaultSteerMode("codex"), "interrupt_restart");

  assert.equal(parseAcpExtensionSteerOutcome({ outcome: "injected" }), "injected");
  assert.equal(parseAcpExtensionSteerOutcome({ outcome: "promptRequired" }), "promptRequired");
  assert.equal(parseAcpExtensionSteerOutcome({ status: "unsupported" }), "unsupported");
  assert.equal(parseAcpExtensionSteerOutcome({ status: "error" }), "failed");

  // Exercise Tier 1 extension handler + unsupported downgrade + Tier 2 concurrent_prompt handler
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "veloom-steer-acp-")));
  const db = new VeloomDatabase(join(dir, "test.sqlite"));
  const proj = db.upsertProject("AcpProj", dir);
  const sess = db.createSession(proj.id, "antigravity", "agy-1");
  const inbox = new TurnInbox();
  const rtEvents: string[] = [];
  const rtStub = {
    db,
    events: rtEvents,
    dataDir: join(dir, "state"),
    configStore: { getPermissionPolicy: async () => ({ protectedFilePatterns: [] }) },
    mainWindow: null,
    loomiStreams: new Map(),
    turnInboxes: new Map([[sess.id, inbox]]),
    liveSessions: new Map(),
  } as unknown as import("../apps/desktop/src/MainRuntime.js").MainRuntime;

  const tracker = createConcurrentPromptTracker();
  let extensionReply: "injected" | "unsupported" = "injected";
  let concurrentCalled = 0;
  let concurrentBlocks = "";
  const entry = {
    providerId: "antigravity" as const,
    steerStrategy: "extension" as "extension" | "concurrent_prompt" | "interrupt_restart",
    inTurn: true,
    currentBlocks: [{ id: "b1", type: "text" as const, text: "Pre-steer ACP partial" }],
    configState: { currentModelId: "agy-1" },
    client: {
      steerExtension: async () => extensionReply,
      promptConcurrent: async (blocks: unknown) => {
        concurrentBlocks = JSON.stringify(blocks);
        concurrentCalled += 1;
        return { stopReason: "end_turn" as const };
      },
    },
  } as unknown as import("../apps/desktop/src/MainRuntime.js").LiveSessionEntry;

  const handler = createAcpActiveSteerHandler({
    rt: rtStub,
    sessionId: sess.id,
    projectId: proj.id,
    projectRoot: dir,
    entry,
    loomReferenceEnabled: false,
    isRetry: false,
    signal: new AbortController().signal,
    consumeHandoffNotice: () => {},
    imageAccess: {
      projectRoot: dir,
      signal: new AbortController().signal,
      dataDir: dir,
      authorizedLocalPaths: new Set(),
      assertInsideProject: async (p) => p,
    },
    resolveMentions: async (atts) => atts,
    sessionAuthorizedPaths: new Set(),
    onUserMessageSaved: () => {},
    concurrentTracker: tracker,
    strictProjectFiles: true,
  });

  // Tier 1 injected commits pre-steer assistant + formal user steer and clears currentBlocks
  const item1 = inbox.steer("Tier 1 steer", "user");
  assert.equal(await handler(item1), "handled");
  assert.equal(entry.currentBlocks.length, 0);
  assert.equal(inbox.hasUserSteer, false);
  const msgsAfterTier1 = db.listMessages(sess.id);
  assert.equal(msgsAfterTier1.length, 2);
  assert.equal(msgsAfterTier1[0]!.content, "Pre-steer ACP partial");
  assert.equal(msgsAfterTier1[1]!.content, "Tier 1 steer");
  assert.ok(msgsAfterTier1[1]!.blocks?.some((b) => b.id === USER_STEER_MESSAGE_BLOCK_ID));
  assert.ok(rtEvents.includes("turn_steer_committed"), "Tier 1 must emit turn_steer_committed");

  // Tier 1 unsupported downgrades strategy to interrupt_restart and returns fallback_interrupt
  extensionReply = "unsupported";
  const item2 = inbox.steer("Fallback steer", "user");
  assert.equal(await handler(item2), "fallback_interrupt");
  assert.equal(entry.steerStrategy, "interrupt_restart");
  inbox.remove(item2.id);

  // Tier 2 concurrent_prompt launches promptConcurrent and registers in tracker
  entry.steerStrategy = "concurrent_prompt";
  const { prepareReplicationTurn } = await import("../apps/desktop/src/ReplicationTurn.js");
  const more = join(dir, "more.csv");
  writeFileSync(more, "period,amount\n3,1");
  entry.activeReplication = await prepareReplicationTurn(
    rtStub,
    sess.id,
    dir,
    "/replicate",
    { mode: "replicate" },
    () => new Map(),
    [],
    new AbortController().signal
  );
  const item3 = inbox.steer("Tier 2 concurrent steer", "user", [
    { id: "more", name: "more.csv", kind: "file", path: more },
  ]);
  let resolveInitial!: (v: { stopReason: "cancelled" }) => void;
  const initialP = new Promise<{ stopReason: "cancelled" }>((r) => {
    resolveInitial = r;
  });
  const awaited = tracker.awaitLatest(initialP, new AbortController().signal);
  assert.equal(await handler(item3), "handled");
  assert.equal(concurrentCalled, 1);
  assert.ok(entry.activeReplication.paths.has(more));
  assert.match(concurrentBlocks, /more\.csv/);
  assert.match(concurrentBlocks, /Tier 2 concurrent steer/);
  resolveInitial({ stopReason: "cancelled" });
  const finalRes = await awaited;
  assert.equal(finalRes.stopReason, "end_turn");
  db.close();
});

test("Tier 3 ACP steer interrupt preserves warm live ACP session and auto-drains nextStep as formal steer message", async (t) => {
  const h = setup(t, true, "codex-1");
  const sess = h.session;
  const inbox = new TurnInbox();
  const runtime = h.runtime as unknown as import("../apps/desktop/src/MainRuntime.js").MainRuntime & {
    launch: () => unknown;
    steerInterruptSessions?: Set<string>;
  };
  runtime.turnInboxes.set(sess.id, inbox);
  runtime.steerInterruptSessions = new Set();

  let launchCount = 0;
  let closeCount = 0;
  transport.afterClose = () => {
    closeCount += 1;
  };
  let promptCall = 0;
  const promptsReceived: string[] = [];
  let cachedEntry: import("../apps/desktop/src/MainRuntime.js").LiveSessionEntry | null = null;
  runtime.launch = () => {
    if (cachedEntry && runtime.liveSessions.get(sess.id) === cachedEntry) {
      return cachedEntry;
    }
    launchCount += 1;
    cachedEntry = {
      ...h.entry,
      steerStrategy: "interrupt_restart",
      inTurn: false,
      loomInjected: false,
      handoffInjected: false,
      customInstructionsInjected: false,
      approvedPermissionKeys: new Set(),
      currentBlocks: [],
      turnScreenshotBudget: { remaining: 5 },
      lastStageKey: null,
      lastTurnUsage: null,
      client: {
        sessionId: "acp-warm-1",
        isConnected: true,
        cancelTimedOut: false,
        prompt: async (blocks: Array<{ type: string; text?: string }>, sig?: AbortSignal) => {
          promptCall += 1;
          const text = blocks.map((b) => b.text ?? "").join("");
          promptsReceived.push(text);
          if (promptCall === 1) {
            return await new Promise((resolve) => {
              sig?.addEventListener("abort", () => resolve({ stopReason: "cancelled" }), { once: true });
              setTimeout(() => {
                inbox.steer("Use bun instead", "user");
                runtime.steerInterruptSessions!.add(sess.id);
                runtime.activeTurns.get(sess.id)?.abort(new Error("steer_interrupt"));
              }, 15);
            });
          }
          return { stopReason: "end_turn" };
        },
        close: async () => {},
      },
    } as unknown as import("../apps/desktop/src/MainRuntime.js").LiveSessionEntry;
    return cachedEntry;
  };

  const res1 = await executeChatTurn(runtime, sess.id, "Initial task");
  assert.equal(res1.ok, true);

  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && (promptCall < 2 || runtime.activeTurns.has(sess.id))) {
    await new Promise((r) => setTimeout(r, 15));
  }

  assert.equal(promptCall, 2, "Steer interrupt must auto-drain into second prompt immediately");
  assert.equal(closeCount, 0, "Warm live ACP session must NOT be closed on clean steer interrupt");
  assert.equal(launchCount, 1, "Second turn must reuse existing warm ACP session");
  assert.ok(promptsReceived[1]!.includes("Use bun instead"));

  const msgs = h.db.listMessages(sess.id);
  const steerMsg = msgs.find((m) => m.role === "user" && m.content === "Use bun instead");
  assert.ok(steerMsg, "Steered user message must be persisted");
  assert.ok(steerMsg!.blocks?.some((b) => b.id === USER_STEER_MESSAGE_BLOCK_ID));

  // Manual cancel (isSteerInterrupt = false) must still pause queued nextTurn follow-ups
  inbox.followup("Should wait after manual stop", "user");
  let manualDrained = false;
  const didDrain = handleTurnSettledAutomation(
    runtime,
    sess.id,
    "cancelled",
    true,
    async () => {
      manualDrained = true;
      return { ok: true };
    },
    { isSteerInterrupt: false }
  );
  assert.equal(didDrain, false);
  assert.equal(manualDrained, false);
});
