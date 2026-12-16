import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import test, { type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { geminiThinkingConfig } from "../packages/acp-gateway/src/GeminiThinking.js";
import {
  emptySelection,
  hash,
  iso,
  key,
  matchesReportedModel,
  originalKey,
  type Request,
  type Services,
  type StoredOriginal,
} from "../packages/context-loom/src/core/Contracts.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import {
  acceptBlocks,
  verifiedBlock,
  type BlockResult,
  type Claim,
  type Observation,
} from "../packages/context-loom/src/core/Evidence.js";
import { Journal } from "../packages/context-loom/src/core/Journal.js";
import type { LibraryDraft } from "../packages/context-loom/src/core/LibraryDraft.js";
import { completeParagraphs } from "../packages/context-loom/src/core/LibraryMeaning.js";
import type { StoredClaim } from "../packages/context-loom/src/core/LibraryStorage.js";
import { Pipeline } from "../packages/context-loom/src/core/Pipeline.js";
import { controlPulse } from "../packages/context-loom/src/core/Pulse.js";
import { judge, type Analysis, type Context } from "../packages/context-loom/src/core/Reasoning.js";
import { makeSnapshot } from "../packages/context-loom/src/core/Snapshot.js";
import { coreApiTarget, isTrustedLocalOrLanHttpHost } from "../apps/desktop/src/CoreEngineEndpoint.js";
import {
  coreCompletion,
  coreEngineCompletion,
  resetCoreModelCircuitBreaker,
} from "../apps/desktop/src/CoreModel.js";
import { mailBinding, readMailbox } from "../apps/desktop/src/CoreMail.js";
import { coreProvider, coreRoute } from "../apps/desktop/src/CoreProvider.js";
import { projectBinding, readProject, workspaceFileStamp } from "../apps/desktop/src/CoreSources.js";
import { CoreWorkerClient } from "../apps/desktop/src/CoreWorkerClient.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import type { ApiProviderProfile, UsageBudgetConfig } from "../packages/shared/src/CoreTypes.js";
import type { MailAccountConfig } from "../packages/shared/src/OfficeConnectorTypes.js";
import { shouldAutoContinueBacklog } from "../packages/ui/src/components/CoreOverview.js";
import { setUp } from "./fixtures/CoreHarness.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { capture, noon, original, owner, page, workspace } from "./fixtures/CoreSamples.js";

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

test("1. Zero-whitelist model verification accepts custom endpoint IDs, aliases & arbitrary suffixes while blocking downgrades, and Pipeline parses prose-wrapped JSON", async (t) => {
  assert.equal(matchesReportedModel("ep-20260315120000-abcde", "doubao-seed-1-6-250615"), true);
  assert.equal(matchesReportedModel("ep-m-20260501-xyz987", "deepseek-v3-250324"), true);
  assert.equal(matchesReportedModel("deployment:prod-reasoning", "o4-mini-2025-04-16"), true);
  assert.equal(matchesReportedModel("ep-20260315120000-abcde", "unknown"), false);
  assert.equal(matchesReportedModel("ep-20260315120000-abcde", "claude:unreported"), false);

  assert.equal(matchesReportedModel("claude-sonnet-4-5", "claude-4-5-sonnet-20250929"), true);
  assert.equal(matchesReportedModel("claude-sonnet-4", "claude-sonnet-4-20250514"), true);
  assert.equal(matchesReportedModel("claude-sonnet-4", "claude-4.0-sonnet-20250514"), true);
  assert.equal(matchesReportedModel("claude-4.5-sonnet-20250929", "claude-sonnet-4-5"), true);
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

  const h = setUp(t, [workspace]);
  h.set(workspace, original(owner.name + "，请周五前确认城市花园120万元预算方案。", "budget.md"));
  const proseWrappedService: Services = {
    ...h.service,
    async infer(req, signal) {
      const base = await h.service.infer(req, signal);
      if (req.stage === "S1") {
        const withTrailingComma = base.text.replace(/\}\]\}$/, ",}] }");
        return {
          ...base,
          text:
            "好的，以下是为您提取的结构化 JSON 结果：\n```json\n" + withTrailingComma + "\n```\n已完成提取。",
        };
      }
      return base;
    },
  };
  const runRes = await h.run(proseWrappedService);
  assert.equal(runRes.status, "completed", JSON.stringify(runRes.issues));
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

test("4. S1 whitespace-normalized quote snapping & duplicate-quote context disambiguation, S2 per-unit batch isolation & truncation compaction, and S3 per-action isolation", async (t) => {
  const h = setUp(t, [workspace]);
  const tableDoc = [
    "运营组 2026年四季度 园区改造台账",
    "【东区管网项目】负责人：李明。预算状态：50万元待复核。",
    "【西区绿化项目】负责人：王芳。预算状态：50万元待复核。",
  ].join("\r\n");
  h.set(workspace, original(tableDoc, "table.md"));
  const grant = h.journal.start(fixtureModel, h.db.auth.revision);
  for await (const pg of h.service.read(workspace, {
    cursor: "",
    until: grant.asOf,
    signal: new AbortController().signal,
    known: [],
  })) {
    h.journal.receive(grant, pg, new Set(), "");
  }
  h.journal.advance(grant, "S1");
  const rawBlockRow = h.db.sql.prepare("SELECT id, parent, offset FROM blocks LIMIT 1").get() as {
    id: string;
    parent: string;
    offset: number;
  };
  const storedOrig = h.db.get<StoredOriginal>("SELECT data FROM originals WHERE id=?", rawBlockRow.parent)!;
  const block = {
    id: rawBlockRow.id,
    evidence: storedOrig,
    offset: rawBlockRow.offset,
    content: storedOrig.text,
  };
  const accepted = acceptBlocks(
    h.journal,
    grant,
    [block],
    {
      results: [
        {
          block: 1,
          status: "facts",
          reason: "",
          claims: [
            {
              topic: "园区改造台账",
              period: "2026年四季度",
              group: "运营组",
              subject: "李明",
              attribute: "东区负责人",
              value: "李明",
              kind: "fact",
              quote: "运营组  2026年四季度\n园区改造台账\n【东区管网项目】负责人：李明。",
              effective: "",
            },
            {
              topic: "园区改造台账",
              period: "2026年四季度",
              group: "运营组",
              subject: "",
              attribute: "西区绿化项目预算",
              value: "50万元",
              kind: "open",
              quote: "预算状态：50万元待复核。",
              effective: "",
            },
          ],
        },
      ],
    },
    "a".repeat(64)
  );
  assert.equal(accepted.pending.length, 0, accepted.error);
  const savedBlockResult = JSON.parse(
    String(h.db.sql.prepare("SELECT result FROM blocks WHERE id=?").get(block.id)?.result)
  ) as BlockResult;
  assert.equal(verifiedBlock(block, savedBlockResult), true);
  assert.ok(savedBlockResult.claims[0]!.quote.includes("\r\n"));
  assert.ok(savedBlockResult.claims[1]!.start > tableDoc.indexOf("西区绿化项目"));

  // S2 Pipeline.cached() also compacts reactively when output truncates ("模型输出截断")
  const hCompact = setUp(t, [workspace]);
  const bigDocs = Array.from({ length: 12 }, (_, idx) => {
    const day = String(1 + (idx % 7)).padStart(2, "0");
    return original(
      `运营组 2026年四季度 城市花园计划。第${idx + 1}号排查记录：` +
        "场地与管网方案背景补充说明。".repeat(14) +
        (idx === 0
          ? "陈澈，请你周五前确认是否按120万元上报预算。"
          : `分项${idx + 1}预算测算为${10 + idx}万元。`),
      `garden-${String(idx + 1).padStart(2, "0")}.md`,
      { when: `2026-12-${day}T02:00:00.000Z` }
    );
  });
  hCompact.set(workspace, ...bigDocs);
  const s2Lengths: number[] = [];
  const compactRun = await hCompact.run({
    ...hCompact.service,
    async infer(req, sig) {
      if (req.stage === "S2" && Array.isArray((JSON.parse(req.input) as { facts?: unknown[] }).facts)) {
        s2Lengths.push(req.input.length);
        if (s2Lengths.length === 1) {
          return { reported: fixtureModel, text: "", rejected: "模型输出截断，请限制关系数量和摘要篇幅" };
        }
      }
      return hCompact.service.infer(req, sig);
    },
  });
  assert.equal(compactRun.status, "completed", JSON.stringify(compactRun.issues));
  assert.ok(s2Lengths.length >= 2 && s2Lengths[1]! < s2Lengths[0]!);

  // completeParagraphs splits multi-unit batch on validation error so good siblings succeed
  const proof = new Map<string, StoredClaim>();
  const originals = new Map<string, StoredOriginal>();
  const parts: LibraryDraft["parts"] = [];
  for (let i = 1; i <= 3; i += 1) {
    const refId = `iso-ref-${i}`;
    const origId = `iso-orig-${i}`;
    const quote = `2026年四季度模块${i}仅在完成联调并且安全验收通过时才拨付${i * 10}万元，除非另行通知。`;
    originals.set(origId, {
      id: origId,
      source: workspace.source,
      object: `m${i}.md`,
      origin: origId,
      version: "v1",
      locator: `m${i}.md`,
      title: `m${i}.md`,
      when: `2026-12-0${i}T04:00:00.000Z`,
      actor: "tester",
      text: quote,
      collected: noon,
      account: workspace.account,
      domain: "work",
      category: "workspace",
    });
    proof.set(refId, {
      authority: workspace.source,
      physical: workspace.source,
      label: { id: `rec-${i}`, domain: "work", group: "运营组", topic: `模块${i}`, period: "2026年四季度" },
      evidence: {
        id: refId,
        source: workspace.source,
        locator: `m${i}.md`,
        version: "v1",
        origin: origId,
        when: `2026-12-0${i}T04:00:00.000Z`,
        actor: "tester",
        title: `m${i}.md`,
        quote,
        start: 0,
        end: quote.length,
        positions: [`m${i}.md`],
        type: "fact",
        subject: `模块${i}`,
        attribute: "拨付条件",
        value: `${i * 10}万元`,
        effective: "",
      },
    });
    parts.push({
      key: `part-${i}`,
      topic: `模块${i}`,
      period: "2026年四季度",
      refs: [{ record: `rec-${i}`, ref: refId }],
      text: "",
      needsSynthesis: true,
    });
  }
  const draft: LibraryDraft = { slot: "iso-slot", title: "隔离测试", role: "matter", priority: 1, parts };
  const batchSizes: number[] = [];
  await assert.rejects(
    completeParagraphs(
      [draft],
      workspace,
      proof,
      [workspace],
      async (_name, request, verify) => {
        const parsed = JSON.parse(request.input) as {
          units: Array<{ unit: number; facts: Array<{ topic: string; value: string }> }>;
        };
        batchSizes.push(parsed.units.length);
        return verify({
          paragraphs: parsed.units.map((u) => ({
            unit: u.unit,
            text:
              u.facts[0]!.topic === "模块3"
                ? "模块3满足联调且安全验收通过时拨付999万元。"
                : `${u.facts[0]!.topic}只有在完成联调且安全验收通过的前提下才予以拨付${u.facts[0]!.value}，除非另行通知。`,
          })),
        });
      },
      () => {},
      originals
    ),
    /数字|漏掉/
  );
  assert.deepEqual(batchSizes, [3, 2, 1]);
  assert.equal(draft.parts[0]!.needsSynthesis, undefined);
  assert.equal(draft.parts[1]!.needsSynthesis, undefined);
  assert.equal(draft.parts[2]!.needsSynthesis, true);

  // S3 judge() isolates 1 invalid secondary action while preserving verified conclusion & valid sibling action
  const makeObs = (idx: number, quote: string, value: string): Observation => {
    const o: StoredOriginal = {
      ...original(quote, `req${idx}.md`),
      ...workspace,
      collected: noon,
      id: `orig-j-${idx}`,
    };
    const claim: Claim = {
      topic: "双项任务",
      period: "2026年四季度",
      group: "运营组",
      subject: owner.name,
      attribute: "审批",
      value,
      kind: "request",
      quote,
      effective: "",
      start: 0,
      end: quote.length,
    };
    const vid = key(originalKey(o), 0, quote.length, owner.name, value, "审批");
    return {
      original: o,
      claim,
      alternatives: [o.id],
      view: {
        ...claim,
        id: vid,
        origin: o.id,
        source: workspace.source,
        type: "request",
        version: o.version,
        actor: "",
        when: noon,
        title: o.title,
        locator: o.locator,
        positions: [o.locator],
      },
    };
  };
  const f1 = makeObs(1, "陈澈，请周五前编制双项任务总体执行方案。", "编制双项任务总体执行方案");
  const f2 = makeObs(2, "陈澈，请现场核对机房资产标签。", "现场核对机房资产标签");
  const ctx: Context = {
    matter: { id: key("dual"), topic: "双项任务", period: "2026年四季度", group: "运营组", facts: [f1, f2] },
    me: owner,
    at: noon,
    decisions: [],
    rulings: [],
    notes: [],
    coverage: [],
  };
  const analysis: Analysis = {
    summary: "存在两项待办请求。",
    support: [f1.view.id, f2.view.id],
    links: [],
    unknowns: [],
    calculations: [],
  };
  const isolatedJudgment = judge(ctx, analysis, {
    conclusion: "需编制双项任务总体执行方案并核对机房资产标签。",
    refs: [1, 2],
    reasons: [],
    actions: [
      {
        kind: "plan",
        title: "编制双项任务总体执行方案",
        why: "需周五前拿出总体执行方案。",
        request: 1,
        refs: [1],
        target: 0,
        due: "周五前",
        priority: "high",
        options: [],
        cost: "high",
        risk: "",
      },
      {
        kind: "todo",
        title: "现场核对机房资产标签",
        why: "需现场核对机房资产标签。",
        request: 2,
        refs: [2],
        target: 0,
        due: "下周日",
        priority: "normal",
        options: [],
        cost: "low",
        risk: "",
      },
    ],
  });
  assert.equal(isolatedJudgment.candidates.length, 1);
  assert.equal(isolatedJudgment.candidates[0]!.title, "编制双项任务总体执行方案");
  assert.ok(isolatedJudgment.reasons.some((r) => r.includes("已跳过未通过依据校验的附属行动建议")));
});

test("5. Soft lease checkpointing + Pulse background backlog continuation + strict Sent/256KB/active-run fail-closed contracts", async (t) => {
  const root = makeTempDir(t, "veloom-soft-lease-");
  const db = new CoreDatabase(root);
  t.after(() => db.close());
  let clock = Date.parse(noon);
  const journal = new Journal(db, () => clock);
  const automatic = { events: true, notifications: false, independent: true, cadence: "manual" as const };
  const auth = journal.configure(
    {
      bindings: [capture],
      engine: fixtureModel,
      automaticEngine: fixtureModel,
      revision: db.auth.revision,
      selection: { ...emptySelection, ...owner, captures: true, automation: automatic },
    },
    db.auth.revision
  );
  controlPulse(journal, {
    revision: auth.revision,
    op: "note",
    source: capture.source,
    reason: "capture",
    object: "cap-1",
    version: "v1",
  });
  clock += 21_000;
  const grant = journal.start(fixtureModel, auth.revision, iso(clock), {
    trigger: "capture",
    focus: [capture.source],
  });
  const docItem = original("运营组 2026年四季度 城市花园。陈澈，请周五前确认120万元预算。", "cap-1");
  const progress = await new Pipeline(
    journal,
    grant,
    {
      async *read(b, { until }) {
        yield page(b, [docItem], until);
        clock = grant.expires - 30_000;
      },
      async infer() {
        assert.fail("Soft lease guard should checkpoint before starting S1 inference");
      },
      async check() {},
      progress() {},
    },
    new AbortController().signal
  ).execute();
  assert.equal(progress.status, "partial");
  assert.ok(progress.issues.some((i) => i.includes("达到本轮时间上限")));
  assert.equal(shouldAutoContinueBacklog(progress), true);

  clock += 21_000;
  const nextWake = controlPulse(journal, { op: "view", revision: auth.revision });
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

  const workerDir = makeTempDir(t, "veloom-worker-failclosed-");
  const outfile = join(workerDir, "CoreWorker.cjs");
  await build({
    entryPoints: [fileURLToPath(new URL("../apps/desktop/src/CoreWorker.ts", import.meta.url))],
    bundle: true,
    platform: "node",
    target: "node24",
    format: "cjs",
    outfile,
  });
  let releaseReadGate: (() => void) | undefined;
  const readStarted = new Promise<void>((resolve) => {
    releaseReadGate = resolve;
  });
  const client = new CoreWorkerClient(
    join(workerDir, "db"),
    async (job, sig) => {
      if (job.query.kind === "check" || job.query.kind === "release") return;
      if (job.query.kind === "pull") {
        releaseReadGate?.();
        await new Promise<void>((_, reject) => {
          sig.addEventListener("abort", () => reject(sig.reason ?? new Error("aborted")), { once: true });
        });
      }
      return null;
    },
    () => {},
    (msg) => assert.fail("Unexpected worker fault: " + msg),
    pathToFileURL(outfile)
  );
  t.after(() => client.close());

  const authed = await client.call(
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
  const backupSnap = makeSnapshot(db, noon);
  const activeBegin = client.call("begin", "tok-1", fixtureModel, authed.revision, { trigger: "manual" });
  await readStarted;

  // Strict fail-closed contract: restore while a run is active refuses until explicitly cancelled.
  await assert.rejects(client.call("restore", backupSnap), /停止/);
  await client.call("cancel");
  const finishedBegin = await activeBegin;
  assert.equal(finishedBegin.status, "cancelled");
  const restoreMsg = await client.call("restore", backupSnap);
  assert.match(restoreMsg, /已恢复备份中的记忆/);
});
