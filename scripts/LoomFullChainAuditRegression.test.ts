import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import test, { type TestContext } from "node:test";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { extractStructuredJson } from "../packages/shared/src/LlmResilience.js";
import { geminiThinkingConfig } from "../packages/acp-gateway/src/GeminiThinking.js";
import {
  emptySelection,
  hash,
  iso,
  matchesReportedModel,
  type Request,
} from "../packages/context-loom/src/core/Contracts.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import {
  controlPulse,
  pulseCursor,
  resetPulse,
  settlePulse,
  type PulseHost,
} from "../packages/context-loom/src/core/Pulse.js";
import { LoomLiteDb } from "../packages/context-loom/src/lite/LoomLiteDb.js";
import { runLoom } from "../packages/context-loom/src/lite/LoomUnderstand.js";
import { coreApiTarget, isTrustedLocalOrLanHttpHost } from "../apps/desktop/src/CoreEngineEndpoint.js";
import {
  coreCompletion,
  coreEngineCompletion,
  resetCoreModelCircuitBreaker,
} from "../apps/desktop/src/CoreModel.js";
import { mailBinding, readMailbox } from "../apps/desktop/src/CoreMail.js";
import { coreProvider, coreRoute } from "../apps/desktop/src/CoreProvider.js";
import { projectBinding, readProject, workspaceFileStamp } from "../apps/desktop/src/CoreSources.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { LiteStateHost } from "../apps/desktop/src/LiteStateHost.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import type { ApiProviderProfile, UsageBudgetConfig } from "../packages/shared/src/CoreTypes.js";
import type { CoreProgress } from "../packages/shared/src/LoomCoreTypes.js";
import type { MailAccountConfig } from "../packages/shared/src/OfficeConnectorTypes.js";
import { shouldAutoContinueBacklog } from "../packages/ui/src/components/CoreOverview.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { capture, noon, owner, workspace } from "./fixtures/CoreSamples.js";

const HTTP_SCHEME = "http://";
const HTTPS_SCHEME = "https://";

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(async () => {
    await moveToSystemTrash(dir).catch(() => {});
  });
  return dir;
}

function makeReq(stage: Request["stage"] = "S1", input = '{"blocks":[]}'): Request {
  return {
    stage,
    system: "return json only",
    input,
    hash: hash(stage, "return json only", input),
  };
}

function createInMemorySocketPair(): [net.Socket, Duplex] {
  let peerA!: Duplex;
  let peerB!: Duplex;
  peerA = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      queueMicrotask(() => {
        if (!peerB.destroyed) peerB.push(chunk);
      });
      cb();
    },
    final(cb) {
      queueMicrotask(() => {
        if (!peerB.destroyed) peerB.push(null);
      });
      cb();
    },
  });
  peerB = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      queueMicrotask(() => {
        if (!peerA.destroyed) peerA.push(chunk);
      });
      cb();
    },
    final(cb) {
      queueMicrotask(() => {
        if (!peerA.destroyed) peerA.push(null);
      });
      cb();
    },
  });
  (peerA as unknown as { setTimeout: () => Duplex }).setTimeout = () => peerA;
  (peerA as unknown as { setNoDelay: () => Duplex }).setNoDelay = () => peerA;
  return [peerA as unknown as net.Socket, peerB];
}

test("1. Zero-whitelist model verification accepts custom endpoint IDs, aliases & arbitrary suffixes while blocking downgrades, and structured JSON parser handles prose-wrapped JSON", async (t) => {
  assert.equal(matchesReportedModel("ep-20260315120000-abcde", "doubao-seed-1-6-250615"), true);
  assert.equal(matchesReportedModel("ep-m-20260501-xyz987", "deepseek-v3-250324"), true);
  assert.equal(matchesReportedModel("deployment:prod-reasoning", "o4-mini-2025-04-16"), true);
  assert.equal(matchesReportedModel("ep-20260315120000-abcde", "unknown"), false);
  assert.equal(matchesReportedModel("ep-20260315120000-abcde", "claude:unreported"), false);

  assert.equal(matchesReportedModel("claude-sonnet-4-5", "claude-4-5-sonnet-20250929"), false);
  assert.equal(matchesReportedModel("claude-sonnet-4", "claude-sonnet-4-20250514"), false);
  assert.equal(matchesReportedModel("default", "claude-sonnet-4-20250514"), false);
  assert.equal(matchesReportedModel("deepseek-v3", "deepseek-chat"), true);
  assert.equal(matchesReportedModel("deepseek-r1", "deepseek-reasoner"), true);

  assert.equal(matchesReportedModel("qwen3-235b-a22b", "Qwen/Qwen3-235B-A22B-Instruct-2507-FP8"), true);
  assert.equal(matchesReportedModel("kimi-k2", "moonshotai/kimi-k2-chat-latest"), true);
  assert.equal(matchesReportedModel("llama-4-maverick", "llama-4-maverick:q4_k_m"), true);

  assert.equal(matchesReportedModel("gpt-4o", "gpt-4o-mini"), false);
  assert.equal(matchesReportedModel("gpt-4.1", "gpt-4.1-nano"), false);
  assert.equal(matchesReportedModel("deepseek-r1", "deepseek-r1-distill-qwen-7b"), false);
  assert.equal(matchesReportedModel("claude-3-7-sonnet", "claude-3-5-haiku-20241022"), false);
  assert.equal(matchesReportedModel("gemini-2.5-pro", "gemini-2.5-pro-flash"), false);

  const proseWrapped =
    "好的，以下是为您提取的结构化 JSON 结果：\n```json\n" + '{"workOps":[],"facts":[], }\n```\n已完成提取。';
  const extracted = extractStructuredJson<{ workOps: unknown[]; facts: unknown[] }>(proseWrapped);
  assert.equal(extracted.ok, true);
  if (extracted.ok) {
    assert.deepEqual(extracted.value, { workOps: [], facts: [] });
    assert.equal(extracted.repaired, true);
  }

  const store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  const now = Date.parse(noon);
  store.source({
    source_id: workspace.source,
    category: workspace.category,
    domain: workspace.domain,
    collection_state: "active",
    access_tier: "full",
    last_synced_at: now,
  });
  store.ingest({
    original_id: "orig-budget",
    source_id: workspace.source,
    domain: workspace.domain,
    external_object: "budget.md",
    version_stamp: "rev-budget",
    origin_class: "direct",
    title: "budget.md",
    locator: "budget.md",
    raw_text: owner.name + "，请周五前确认城市花园120万元预算方案。",
    occurred_at: now - 3600_000,
    observed_at: now,
  });
  const outcome = await runLoom(store, {
    now,
    owner: owner.name,
    role: owner.role,
    rules: owner.rules,
    infer: async () =>
      "好的，以下是为您提取的结构化 JSON 结果：\n```json\n" +
      '{"memoryOps":[{"op":"add","factKind":"event","basisKind":"evidence","topicKey":"城市花园","narrative":"请周五前确认城市花园120万元预算方案","citations":[{"originalId":"O1",}],}],}\n```\n已完成提取。',
  });
  assert.deepEqual(outcome.issues, []);
  assert.equal(
    store.db.prepare("SELECT ingest_status FROM originals WHERE original_id='orig-budget'").get()
      ?.ingest_status,
    "processed"
  );
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM narrative_facts").get()?.n, 1);
});

test("2. Reactive OpenAI max_tokens unlock, SSE stream aggregation & 504 stream fallback, Gemini unknown model thinking fallback, and LAN HTTP allowlist", async () => {
  resetCoreModelCircuitBreaker();

  const openAiProfile: ApiProviderProfile = {
    id: "vllm-proxy",
    name: "vLLM Proxy",
    protocol: "openai-compatible",
    baseUrl: HTTP_SCHEME + "192.168.10.25:8000/v1",
    apiKey: "sk-lan",
    models: ["qwen3-coder-custom"],
    defaultModel: "qwen3-coder-custom",
    enabled: true,
  };
  const plan = coreProvider(
    { defaultProviderId: "api:vllm-proxy", defaultModelId: "qwen3-coder-custom", defaultThoughtLevel: null },
    [openAiProfile]
  );
  assert.equal(plan.unavailable, undefined);
  const route = coreRoute(plan, "S2");

  const seenMaxTokens: Array<number | undefined> = [];
  const usageReceipts: number[] = [];
  const unlocked = await coreEngineCompletion(
    route,
    makeReq("S2"),
    new AbortController().signal,
    async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { max_tokens?: number };
      seenMaxTokens.push(body.max_tokens);
      if (body.max_tokens === undefined) {
        return Response.json({
          model: "qwen3-coder-custom",
          choices: [
            {
              finish_reason: "length",
              message: { role: "assistant", content: '{"partial":"' + "x".repeat(900) },
            },
          ],
          usage: { prompt_tokens: 200, completion_tokens: 4096, total_tokens: 4296 },
        });
      }
      if (body.max_tokens === 32768) {
        return new Response(
          '{"error":{"message":"Invalid max_tokens: Range of max_tokens should be [1, 16384]"}}',
          { status: 400 }
        );
      }
      return Response.json({
        model: "qwen3-coder-custom",
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: '{"ok":true}' } }],
        usage: { prompt_tokens: 200, completion_tokens: 6200, total_tokens: 6400 },
      });
    },
    (res) => usageReceipts.push(res.outputTokens ?? 0)
  );
  assert.equal(unlocked.text, '{"ok":true}');
  assert.equal(unlocked.rejected, undefined);
  assert.deepEqual(seenMaxTokens, [undefined, 32768, 16384]);
  assert.deepEqual(usageReceipts, [4096, 6200]);

  seenMaxTokens.length = 0;
  await coreEngineCompletion(route, makeReq("S2"), new AbortController().signal, async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { max_tokens?: number };
    seenMaxTokens.push(body.max_tokens);
    return Response.json({
      model: "qwen3-coder-custom",
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: '{"cachedCap":true}' } }],
      usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
    });
  });
  assert.deepEqual(seenMaxTokens, [16384]);

  resetCoreModelCircuitBreaker();
  const seenStreams: boolean[] = [];
  const streamedReply = await coreEngineCompletion(
    route,
    makeReq("S3"),
    new AbortController().signal,
    async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { stream?: boolean };
      seenStreams.push(Boolean(body.stream));
      if (!body.stream) {
        return new Response("Gateway Timeout", { status: 504 });
      }
      const ssePayload = [
        "data: " +
          JSON.stringify({
            model: "qwen3-coder-custom",
            choices: [{ delta: { role: "assistant", content: '{"streamed":' } }],
          }),
        "data: " +
          JSON.stringify({
            model: "qwen3-coder-custom",
            choices: [{ delta: { content: "true}" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 30, completion_tokens: 15, total_tokens: 45 },
          }),
        "data: [DONE]",
        "",
      ].join("\n\n");
      return new Response(ssePayload, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      });
    },
    undefined,
    undefined,
    undefined,
    undefined,
    { maxRetries: 1, sleep: async () => {}, allowStreamFallback: true, unlockTruncatedOutput: true }
  );
  assert.deepEqual(seenStreams, [false, false, true]);
  assert.equal(streamedReply.text, '{"streamed":true}');
  assert.equal(streamedReply.tokens, 45);

  assert.deepEqual(geminiThinkingConfig("gemini-5-ultra-exp", "high"), { thinkingLevel: "HIGH" });
  const geminiProfile: ApiProviderProfile = {
    id: "gem",
    name: "Gemini",
    protocol: "gemini",
    baseUrl: HTTPS_SCHEME + "gemini-fixture.invalid/v1beta",
    apiKey: "gm-key",
    models: ["gemini-5-lite-no-thinking"],
    defaultModel: "gemini-5-lite-no-thinking",
    enabled: true,
  };
  const seenThinkingConfigs: unknown[] = [];
  const gemRes = await coreCompletion(
    geminiProfile,
    "gemini-5-lite-no-thinking",
    makeReq("S1"),
    new AbortController().signal,
    async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { generationConfig?: { thinkingConfig?: unknown } };
      seenThinkingConfigs.push(body.generationConfig?.thinkingConfig);
      if (body.generationConfig?.thinkingConfig) {
        return new Response('{"error":{"message":"thinkingConfig is not supported by this model"}}', {
          status: 400,
        });
      }
      return Response.json({
        modelVersion: "gemini-5-lite-no-thinking",
        candidates: [{ finishReason: "STOP", content: { parts: [{ text: '{"ok":true}' }] } }],
      });
    },
    undefined,
    "medium"
  );
  assert.equal(gemRes.text, '{"ok":true}');
  assert.equal(seenThinkingConfigs.length, 2);
  assert.deepEqual(seenThinkingConfigs[0], { thinkingLevel: "MEDIUM" });
  assert.equal(seenThinkingConfigs[1], undefined);

  for (const okHost of [
    "localhost",
    "127.0.0.1",
    "[::1]",
    "192.168.1.50",
    "10.0.4.12",
    "172.16.0.9",
    "172.31.255.254",
    "100.88.12.3",
    "mac-studio.local",
    "[fd12:3456::1]",
  ]) {
    assert.equal(isTrustedLocalOrLanHttpHost(okHost), true, okHost);
  }
  for (const badHost of [
    "8.8.8.8",
    "172.32.0.1",
    "100.128.0.1",
    "169.254.169.254",
    "[fe80::1]",
    "remote-host.invalid",
    ".local",
  ]) {
    assert.equal(isTrustedLocalOrLanHttpHost(badHost), false, badHost);
  }
  assert.doesNotThrow(() =>
    coreApiTarget({ ...openAiProfile, baseUrl: HTTP_SCHEME + "mac-studio.local:11434/v1" }, "qwen3")
  );
  assert.throws(
    () => coreApiTarget({ ...openAiProfile, baseUrl: HTTP_SCHEME + "remote-host.invalid/v1" }, "qwen3"),
    /HTTPS|本机|局域网/
  );
});

test("3. allowUnpricedBackground unblocks unpriced automatic Loom runs while keeping USD cap enforcement intact", async (t) => {
  const { registerHooks } = await import("node:module");
  const stub =
    "data:text/javascript," +
    encodeURIComponent(
      "export const net={},app={},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
        "nativeTheme={},Notification={},session={},safeStorage={},screen={},nativeImage={},protocol={};"
    );
  const hook = registerHooks({
    resolve(name, ctx, next) {
      return name === "electron" ? { shortCircuit: true, url: stub } : next(name, ctx);
    },
  });
  try {
    const { budget } = await import("../apps/desktop/src/CoreAccess.js");
    const { computeBudgetStatus } = await import("../apps/desktop/src/SettingsSystemIpc.js");
    const db = new VeloomDatabase(":memory:");
    t.after(() => db.close());
    db.recordUsageEvent({ providerId: "codex", modelId: "default", source: "loom_auto", totalTokens: 500 });
    const guard: UsageBudgetConfig = {
      dailyLimitUsd: 5,
      monthlyLimitUsd: null,
      pauseBackgroundOnLimit: true,
      allowUnpricedBackground: false,
    };
    const rt = { cachedPreferences: { budget: guard }, db } as unknown as MainRuntime;

    assert.equal(computeBudgetStatus(rt).loomBudgetGap, "daily");
    assert.throws(() => budget(rt, true), /剩余限额/);

    guard.allowUnpricedBackground = true;
    assert.equal(computeBudgetStatus(rt).loomBudgetGap, undefined);
    assert.doesNotThrow(() => budget(rt, true));

    db.recordUsageEvent({
      providerId: "api:paid",
      modelId: "gpt-4.1",
      source: "loom_auto",
      costAmount: 5.5,
      costCurrency: "USD",
    });
    assert.equal(computeBudgetStatus(rt).dailyExceeded, true);
    assert.throws(() => budget(rt, true), /预算上限/);
  } finally {
    hook.deregister();
  }
});

test("4. Pulse background backlog continuation + strict Sent/256KB/LiteStateHost backup-restore fail-closed contracts", async (t) => {
  const root = makeTempDir(t, "veloom-soft-lease-");
  const db = new CoreDatabase(root);
  t.after(() => db.close());
  let clock = Date.parse(noon);
  const pulseHost: PulseHost = { db, now: () => clock };
  const automatic = { events: true, notifications: false, independent: true, cadence: "manual" as const };
  const auth = db.tx(() => {
    const old = db.auth;
    const next = {
      bindings: [capture],
      engine: fixtureModel,
      automaticEngine: fixtureModel,
      revision: old.revision + 1,
      selection: { ...emptySelection, ...owner, captures: true, automation: automatic },
    };
    db.set("auth", next);
    resetPulse(db, clock, old);
    return db.auth;
  });

  controlPulse(pulseHost, {
    revision: auth.revision,
    op: "note",
    source: capture.source,
    reason: "capture",
    object: "cap-1",
    version: "rev-a",
  });
  clock += 21_000;
  const cursor = pulseCursor(db);
  const firstWake = controlPulse(pulseHost, { op: "view", revision: auth.revision });
  assert.deepEqual(firstWake.batch, { trigger: "capture", targets: [capture.source] });

  const progress: CoreProgress = {
    runId: "run-soft-lease",
    stage: "S1",
    status: "partial",
    trigger: "capture",
    scopeRevision: auth.revision,
    startedAt: iso(clock),
    finishedAt: iso(clock + 1000),
    issues: ["达到本轮时间上限，已保留未完成断点"],
    calls: [],
    sources: [
      {
        source: capture.source,
        enqueuedAt: iso(clock),
        pages: 1,
        status: "partial",
      },
    ],
  };
  assert.equal(shouldAutoContinueBacklog(progress), true);
  clock += 1000;
  db.tx(() => {
    settlePulse(db, { trigger: "capture", focus: [capture.source], pulseCursor: cursor }, progress, clock);
  });
  clock += 21_000;
  const nextWake = controlPulse(pulseHost, { op: "view", revision: auth.revision });
  assert.deepEqual(nextWake.batch, { trigger: "capture", targets: [capture.source] });

  const origConnect = net.connect;
  const origCreateConnection = net.createConnection;
  const fakeImapPort = 29993;
  const intercept = ((...args: unknown[]) => {
    const first = args[0] as { host?: string; port?: number } | number | undefined;
    const isTarget =
      (typeof first === "object" &&
        first !== null &&
        first.host === "127.0.0.1" &&
        first.port === fakeImapPort) ||
      (typeof first === "number" && first === fakeImapPort);
    if (isTarget) {
      const [clientSide, serverSide] = createInMemorySocketPair();
      const cb = args.find((a) => typeof a === "function") as (() => void) | undefined;
      if (cb) clientSide.once("connect", cb);
      serverSide.setEncoding("utf8");
      queueMicrotask(() => {
        serverSide.write("* OK IMAP4rev1 ready\r\n");
        let buf = "";
        serverSide.on("data", (chunk: string) => {
          buf += chunk;
          while (buf.includes("\r\n")) {
            const idx = buf.indexOf("\r\n");
            const line = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const [tag] = line.split(" ");
            const cmd = line.slice(tag.length + 1);
            if (cmd.startsWith("LOGIN ")) serverSide.write(`${tag} OK logged in\r\n`);
            else if (cmd === 'LIST "" "*"') {
              serverSide.write('* LIST (\\HasNoChildren) "/" "INBOX"\r\n');
              serverSide.write('* LIST (\\HasNoChildren) "/" "Sent Items"\r\n');
              serverSide.write('* LIST (\\Noselect) "/" "已发送"\r\n');
              serverSide.write(`${tag} OK list done\r\n`);
            } else if (cmd === 'EXAMINE "Sent Items"') {
              serverSide.write("* OK [UIDVALIDITY 88] ok\r\n");
              serverSide.write(`${tag} OK examine\r\n`);
            } else if (cmd.startsWith("UID SEARCH SINCE ")) {
              serverSide.write("* SEARCH\r\n");
              serverSide.write(`${tag} OK search\r\n`);
            } else {
              serverSide.write(`${tag} NO unsupported\r\n`);
            }
          }
        });
        clientSide.emit("connect");
      });
      return clientSide;
    }
    return (origCreateConnection as (...a: unknown[]) => net.Socket)(...args);
  }) as typeof net.connect;
  net.connect = intercept;
  net.createConnection = intercept;
  t.after(() => {
    net.connect = origConnect;
    net.createConnection = origCreateConnection;
  });

  const mailAcc: MailAccountConfig = {
    id: "legacy-imap",
    name: "内网邮箱",
    preset: "custom",
    email: "owner@corp.test",
    username: "owner@corp.test",
    password: "secret",
    hasPassword: true,
    enabled: true,
    imapHost: "127.0.0.1",
    imapPort: fakeImapPort,
    imapTls: false,
    smtpHost: "127.0.0.1",
    smtpPort: fakeImapPort,
    smtpTls: false,
    domainScope: "work",
  };
  const sentBind = mailBinding(mailAcc, "sent");
  // Strict RFC 6154 SPECIAL-USE contract: a plain "Sent Items" folder without \Sent flag must be refused.
  await assert.rejects(
    (async () => {
      for await (const _pg of readMailbox(mailAcc, sentBind, noon, new AbortController().signal)) {
        // should reject before yielding
      }
    })(),
    /未明确标识/
  );

  const projDir = makeTempDir(t, "veloom-large-md-");
  const largeMdPath = join(projDir, "architecture-log.md");
  const headFact = "# 架构纪要头部：预算核定为320万元\n";
  const middleFiller = "详细流水记录行：系统运行平稳，无异常告警。\n".repeat(6500);
  const tailFact = "\n## 架构纪要尾部：陈澈需周五前完成最终复核\n";
  const fullContent = headFact + middleFiller + tailFact;
  assert.ok(Buffer.byteLength(fullContent, "utf8") > 320_000);
  writeFileSync(largeMdPath, fullContent, "utf8");

  const project = { id: "p-large", name: "大文档空间", path: projDir };
  const wsBind = await projectBinding(project, "work");
  const wsPages = [];
  for await (const pg of readProject(
    wsBind,
    project,
    new Date(Date.now() + 60_000).toISOString(),
    new AbortController().signal
  )) {
    wsPages.push(pg);
  }
  // Strict 256KB contract: oversized text files are skipped with an explicit gap notice and ctimeMs stays part of stamp.
  assert.equal(wsPages[0]!.items.length, 0);
  assert.ok(wsPages[0]!.gaps.some((g) => g.includes("文件过大")));
  assert.notEqual(
    workspaceFileStamp({ dev: 1, ino: 2, size: 100, mtimeMs: 1000, ctimeMs: 1000 }),
    workspaceFileStamp({ dev: 1, ino: 2, size: 100, mtimeMs: 1000, ctimeMs: 2000 })
  );

  const hostDir = makeTempDir(t, "veloom-state-host-");
  const host = new LiteStateHost(hostDir);
  t.after(() => host.close());
  const authed = await host.call(
    "authorize",
    {
      bindings: [workspace],
      engine: fixtureModel,
      automaticEngine: fixtureModel,
      revision: 0,
      selection: { ...emptySelection, ...owner, automation: automatic },
    },
    0
  );
  const backupSnap = await host.call("backup");
  await assert.rejects(host.call("restore", { ...backupSnap, digest: "0".repeat(64) }), /校验失败/);
  await host.call("priorities", {
    runId: "tok-1",
    revision: authed.revision,
    trigger: "manual",
    targets: [workspace.source],
    clock: false,
  });
  await host.call("cancel");
  const restoreMsg = await host.call("restore", backupSnap, true);
  assert.match(restoreMsg, /已恢复备份中的记忆/);
});
