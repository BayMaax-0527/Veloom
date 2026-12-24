import assert from "node:assert/strict";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import test from "node:test";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  emptySelection,
  iso,
  type Binding,
  type ReadPage,
  type Request,
} from "../packages/context-loom/src/core/Contracts.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { Journal, windowStart } from "../packages/context-loom/src/core/Journal.js";
import {
  validateReasoningOutput,
  type ParagraphBinding,
} from "../packages/context-loom/src/core/NativeReasoning.js";
import { Pipeline } from "../packages/context-loom/src/core/Pipeline.js";
import { readResource, routeConcurrency, runLanes } from "../packages/context-loom/src/core/ReadPlan.js";
import type { CoreDocument, LibraryDocument } from "../packages/shared/src/LoomCoreTypes.js";
import type { ApiProviderProfile, AppPreferences, ProviderInfo } from "../packages/shared/src/Types.js";
import {
  discoverOwnerIdentity,
  runAutonomousCliCollection,
  type SkillGuideEntry,
} from "../apps/desktop/src/CoreAutonomousSensor.js";
import { skillMatchesCommand } from "../apps/desktop/src/CoreAutonomousSkillGuard.js";
import { cliOutput, program, safeConnectorCustomEnv } from "../apps/desktop/src/CoreConnectorProcess.js";
import { autoDetectedLocalCliPlugins } from "../apps/desktop/src/CoreConnectors.js";
import { readRows } from "../apps/desktop/src/CoreConnectorRows.js";
import { Session, type Capability } from "../apps/desktop/src/CoreConnectorSession.js";
import { planReaders, routeReceipt } from "../apps/desktop/src/CoreRoutes.js";
import {
  isolatedRoot,
  mailbox,
  noon,
  original,
  owner,
  page,
  sent,
  workspace,
} from "./fixtures/CoreSamples.js";

test("Rolling anti-stall lease lets active runs exceed 30 minutes without hitting a wall-clock cap", async (t) => {
  const root = isolatedRoot(t);
  let clock = Date.parse(noon);
  const db = new CoreDatabase(root);
  t.after(() => db.close());
  const journal = new Journal(db, () => clock);
  const auth = journal.configure(
    {
      revision: db.auth.revision,
      engine: "mock-cloud",
      bindings: [workspace],
      selection: { ...emptySelection, ...owner, projectIds: ["one"] },
    },
    db.auth.revision
  );
  const grant = journal.start("deepseek-v4.1", auth.revision, iso(clock), {
    trigger: "manual",
    provider: "api:cloud",
    maxConcurrency: 3,
  });

  let stageCalls = 0;
  const result = await new Pipeline(
    journal,
    grant,
    {
      async *read(b, { until }) {
        // Advance 20 min before yielding page 1 and another 20 min before page 2 (40 min > 30 min lease!)
        clock += 20 * 60_000;
        const p1: ReadPage = {
          ...page(b, [original("云帆 2.3 第一批进度：后端压测完成，等待前端联调。", "doc-1")], until),
          next: "page-2",
          complete: false,
        };
        yield p1;
        clock += 20 * 60_000;
        const p2: ReadPage = {
          ...page(b, [original("云帆 2.3 第二批进度：周五前需确认灰度名单。", "doc-2")], until),
          cursor: "page-2",
          next: "",
          complete: true,
        };
        yield p2;
      },
      async infer(req: Request) {
        stageCalls += 1;
        // Advance 20 min inside each LLM call (total run spans 80 min!)
        clock += 20 * 60_000;
        if (req.stage === "S1") {
          return {
            reported: "deepseek-v4.1",
            text: JSON.stringify({
              documents: [
                {
                  topic: "云帆 2.3 发布",
                  title: "云帆 2.3 进度汇总",
                  role: "summary",
                  paragraphs: [
                    {
                      text: "后端压测已完成，待前端联调并在周五前确认灰度名单。",
                      originIds: ["O1", "O2"],
                    },
                  ],
                },
              ],
            }),
          };
        }
        return {
          reported: "deepseek-v4.1",
          text: JSON.stringify({
            matters: [
              {
                topic: "云帆 2.3 发布",
                title: "推进云帆 2.3 联调与灰度确认",
                brief: "后端压测完成，需推进前端联调并于周五前确认灰度名单。",
                conclusion: "优先完成前端联调并敲定灰度名单。",
                status: "active",
                paragraphIds: ["D1:P1"],
                proposals: [
                  {
                    kind: "todo",
                    title: "周五前确认云帆 2.3 灰度名单",
                    why: "决定灰度发布范围",
                    due: "周五",
                    priority: "high",
                    paragraphIds: ["D1:P1"],
                  },
                ],
              },
            ],
          }),
        };
      },
      async check() {},
      progress() {},
    },
    new AbortController().signal
  ).execute();

  assert.equal(result.status, "completed", JSON.stringify(result.issues));
  assert.equal(stageCalls, 2);
  assert.ok(clock - Date.parse(noon) >= 80 * 60_000, "Total simulated elapsed time exceeded 80 minutes");
});

test("ReadPlan and CoreRoutes unlock parallel CLI reads and 3-way cloud HTTPS concurrency while keeping loopback/ACP serialized", async () => {
  const cliA: Binding = {
    source: "cli:minutes",
    category: "cli",
    label: "我的钉钉听记",
    account: "corp",
    domain: "work",
    fingerprint: "fp-a",
    resource: "cli:dingtalk",
  };
  const cliB: Binding = {
    source: "cli:todos",
    category: "cli",
    label: "钉钉待办",
    account: "corp",
    domain: "work",
    fingerprint: "fp-b",
    resource: "cli:dingtalk",
  };
  const mcpA: Binding = {
    ...cliA,
    source: "mcp:one",
    category: "mcp",
    resource: "mcp:shared",
  };
  const mcpB: Binding = {
    ...cliB,
    source: "mcp:two",
    category: "mcp",
    resource: "mcp:shared",
  };

  assert.notEqual(readResource(cliA), readResource(cliB), "Stateless CLI bindings run on separate lanes");
  assert.equal(readResource(mcpA), readResource(mcpB), "Shared MCP session remains serialized");
  assert.equal(readResource(mailbox), readResource(sent), "Paired mailbox/sent stays serialized");

  const cloudProfile: ApiProviderProfile = {
    id: "cloud",
    name: "Cloud API",
    protocol: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "sk-cloud-test",
    defaultModel: "deepseek-v4.1",
    models: ["deepseek-v4.1"],
    enabled: true,
  };
  const localProfile: ApiProviderProfile = {
    id: "local",
    name: "Local Ollama",
    protocol: "openai-compatible",
    baseUrl: "http://127.0.0.1:11434/v1",
    apiKey: "sk-local-test",
    defaultModel: "qwen3",
    models: ["qwen3"],
    enabled: true,
  };
  const acpProviders: ProviderInfo[] = [
    {
      id: "codex",
      label: "Codex",
      vendor: "OpenAI",
      protocol: "acp",
      command: "codex",
      launchCommand: "codex",
      launchArgs: [],
      cliInstalled: true,
      cliPath: "/usr/local/bin/codex",
      ready: true,
      available: true,
    } as unknown as ProviderInfo,
  ];
  const prefs: AppPreferences = {
    loomBackgroundProviderId: "api:cloud",
    loomBackgroundModelId: "deepseek-v4.1",
    loomBackgroundThoughtLevel: "high",
  } as AppPreferences;
  const bindings: Binding[] = [workspace, cliA, cliB];
  const selection = {
    ...owner,
    projectIds: ["one"],
    readers: [
      { source: workspace.source, provider: "api:cloud", model: "deepseek-v4.1", thoughtLevel: "high" },
      { source: cliA.source, provider: "api:local", model: "qwen3" },
      { source: cliB.source, provider: "codex", model: "default" },
    ],
  };

  const plan = planReaders(prefs, [cloudProfile, localProfile], selection, bindings, acpProviders);
  const receipt = routeReceipt(plan, bindings);
  assert.equal(receipt.maxConcurrency, 3, "Cloud HTTPS primary route gets 3-way concurrency");
  assert.equal(
    receipt.readers?.[workspace.source]?.maxConcurrency,
    3,
    "Cloud HTTPS reader gets 3-way concurrency"
  );
  assert.equal(
    receipt.readers?.[cliA.source]?.maxConcurrency,
    undefined,
    "Loopback HTTP stays 1-way serialized"
  );
  assert.equal(receipt.readers?.[cliB.source]?.maxConcurrency, undefined, "Local ACP stays 1-way serialized");
  const synthGrant = {
    ...receipt,
    runId: "r",
    generation: 1,
    revision: 1,
    asOf: noon,
    model: "m",
    expires: 1,
  };
  assert.equal(routeConcurrency(synthGrant), 3, "Primary S2 route concurrency is 3");
  assert.equal(routeConcurrency(synthGrant, workspace.source), 3, "Cloud reader concurrency is 3");
  assert.equal(
    routeConcurrency(synthGrant, cliA.source),
    1,
    "Loopback reader must stay 1 even with cloud primary"
  );
  assert.equal(
    routeConcurrency(synthGrant, cliB.source),
    1,
    "ACP reader must stay 1 even with cloud primary"
  );

  // Verify runLanes honors limit=3 on a shared cloud lane while strictly ordering same-source batches via exclusive()
  const items = [
    { source: "src-a", batch: 1 },
    { source: "src-b", batch: 1 },
    { source: "src-c", batch: 1 },
    { source: "src-a", batch: 2 },
  ];
  let active = 0;
  let peak = 0;
  const sourceOrder: string[] = [];
  await runLanes(
    items,
    () => "cloud-lane",
    new AbortController().signal,
    async (item) => {
      active += 1;
      peak = Math.max(peak, active);
      sourceOrder.push(`start:${item.source}#${item.batch}`);
      await delay(item.source === "src-a" && item.batch === 1 ? 40 : 15);
      sourceOrder.push(`end:${item.source}#${item.batch}`);
      active -= 1;
    },
    3,
    () => 3,
    (item) => item.source
  );
  assert.equal(peak, 3, "3 distinct sources should run concurrently on the same cloud lane");
  assert.ok(
    sourceOrder.indexOf("end:src-a#1") < sourceOrder.indexOf("start:src-a#2"),
    "Batch 2 of src-a must wait for Batch 1 of src-a to finish"
  );
});

test("Autonomous CLI stabilizes entity cache across runs, runs commands in parallel, and injects coveredBuiltInSources", async (t) => {
  const dir = isolatedRoot(t);
  const mockDws = join(dir, "dws");
  const counterFile = join(dir, "inflight.txt");
  await writeFile(
    mockDws,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  fs.appendFileSync(${JSON.stringify(counterFile)}, "start:" + args.join(" ") + "\\n");
  // A fixed sleep alone races process startup on loaded hosts. Require a live
  // peer for each planned command, then exercise the original read latency.
  const starts = () => fs.readFileSync(${JSON.stringify(counterFile)}, "utf8")
    .split("\\n").filter(line => line.startsWith("start:")).length;
  const target = Math.ceil(starts() / 3) * 3;
  const deadline = Date.now() + 2000;
  while (starts() < target) {
    if (Date.now() >= deadline) throw Error("Three CLI reads did not overlap");
    await sleep(10);
  }
  await sleep(60);
  fs.appendFileSync(${JSON.stringify(counterFile)}, "end:" + args.join(" ") + "\\n");
  const reqId = "req-" + Math.random().toString(36).slice(2);
  if (args.includes("calendar")) {
    console.log(JSON.stringify({
      requestId: reqId,
      items: [
        { eventId: "evt-1", title: "周会对齐", gmtModified: "2026-12-07 10:30:00", requestId: reqId },
        { eventId: "evt-undated", title: "长期跟踪事项", requestId: reqId },
        { eventId: "evt-old", title: "跨月延续项", gmtCreate: "2026-09-01 09:00:00", requestId: reqId },
      ],
    }));
  } else if (args.includes("drive")) {
    console.log(JSON.stringify({
      requestId: reqId,
      items: [{ dentryUuid: "doc-9", title: "发布方案", modifiedTime: "2026-12-07 15:00:00" }],
    }));
  } else {
    console.log(JSON.stringify({ requestId: reqId, data: { id: "me-1", name: "陈澈" } }));
  }
})();
`
  );
  await chmod(mockDws, 0o755);

  const spec = await program(mockDws, [], {}, [dir]);
  const guides: SkillGuideEntry[] = [
    {
      name: "dingtalk-calendar",
      description: "Calendar",
      commandPrefix: "dws calendar",
      excerpt: "dws calendar list",
    },
    { name: "dingtalk-drive", description: "Drive", commandPrefix: "dws drive", excerpt: "dws drive recent" },
  ];
  const binding: Binding = {
    source: "cli:autonomous-test",
    category: "cli",
    label: "钉钉 (dws)",
    account: "corp",
    domain: "work",
    fingerprint: "f".repeat(64),
  };

  let capturedPrompt = "";
  const runOnce = async (until: string, limitArg: string) => {
    const sess = new Session(new AbortController().signal, undefined, false);
    let round = 0;
    try {
      return await runAutonomousCliCollection({
        binding,
        programSpec: spec,
        commandBase: "dws",
        reads: [
          {
            label: "calendar",
            argvTemplate: ["--profile", "corp", "calendar", "+list", "--limit", limitArg, "-f", "json"],
          },
          {
            label: "drive",
            argvTemplate: ["--profile", "corp", "drive", "+recent", "--limit", limitArg, "-f", "json"],
          },
          { label: "me", argvTemplate: ["--profile", "corp", "contact", "+me", "-f", "json"] },
        ],
        profile: "corp",
        profileFlag: "--profile",
        coveredBuiltInSources: ["我的钉钉听记 (minutes_mine)", "钉钉未完成待办 (todos)"],
        guides,
        from: windowStart(until),
        until,
        session: sess,
        complete: async (req) => {
          round += 1;
          if (round === 1) {
            capturedPrompt = req.input;
            return {
              reported: "mock",
              text: JSON.stringify({
                commands: [
                  { argv: ["calendar", "+list", "--limit", limitArg, "-f", "json"], purpose: "近期待办日程" },
                  { argv: ["drive", "+recent", "--limit", limitArg, "-f", "json"], purpose: "近期文档" },
                  { argv: ["contact", "+me", "-f", "json"], purpose: "当前用户" },
                ],
                done: true,
              }),
            };
          }
          return { reported: "mock", text: '{"commands":[],"done":true}' };
        },
      });
    } finally {
      sess.close();
    }
  };

  const run1 = await runOnce("2026-12-08T04:00:00.000Z", "20");
  const run2 = await runOnce("2026-12-08T05:00:00.000Z", "50");

  assert.equal(run1.gaps.length, 0);
  assert.equal(run2.gaps.length, 0);
  assert.ok(
    capturedPrompt.includes("我的钉钉听记 (minutes_mine)"),
    "Covered built-in tools must be hinted in prompt"
  );
  assert.ok(capturedPrompt.includes("钉钉未完成待办 (todos)"));

  const map1 = new Map(run1.items.map((item) => [item.object, item]));
  const map2 = new Map(run2.items.map((item) => [item.object, item]));
  assert.equal(map1.size, 5);
  assert.deepEqual(
    [...map1.keys()].sort(),
    [...map2.keys()].sort(),
    "Entity object keys must stay stable despite flag changes"
  );
  for (const [obj, item1] of map1.entries()) {
    const item2 = map2.get(obj)!;
    assert.equal(
      item1.version,
      item2.version,
      `Version for ${item1.title} must stay stable across different until timestamps`
    );
    assert.ok(
      item1.when >= windowStart("2026-12-08T04:00:00.000Z") && item1.when <= "2026-12-08T04:00:00.000Z"
    );
  }

  // Verify the 3 planned commands overlapped in parallel
  const log = (await import("node:fs/promises")).readFile(counterFile, "utf8");
  const lines = (await log).trim().split("\n").slice(0, 6);
  const firstEnd = lines.findIndex((l) => l.startsWith("end:"));
  assert.ok(firstEnd >= 2, `Expected concurrent starts before first end, got: ${lines.join(", ")}`);
  const bothRuns = (await log).trim().split("\n");
  assert.equal(bothRuns.length, 12);
  for (const offset of [0, 6]) {
    assert.ok(bothRuns.slice(offset, offset + 3).every((line) => line.startsWith("start:")));
    assert.ok(bothRuns.slice(offset + 3, offset + 6).every((line) => line.startsWith("end:")));
  }
});

test("validateReasoningOutput recovers missing paragraphIds from links and matterMap instead of failing the entire S2 call", () => {
  const doc = {
    id: "doc-1",
    topic: "云帆发布",
    title: "云帆 2.3 方案",
    domain: "work",
    group: "研发组",
    role: "matter",
    status: "current",
    revision: 1,
    createdAt: noon,
    updatedAt: noon,
    body: "内容",
    paragraphs: [
      { id: "p-1", text: "后端压测已完成", human: false, revision: 1, digest: "d1", refs: ["e1"] },
      { id: "p-2", text: "周五确认灰度名单", human: false, revision: 1, digest: "d2", refs: ["e2"] },
    ],
    evidence: [],
  } as unknown as LibraryDocument;
  const paragraphMap = new Map<string, ParagraphBinding>([
    ["D1:P1", { key: "D1:P1", doc, paragraph: doc.paragraphs[0]! }],
    ["D1:P2", { key: "D1:P2", doc, paragraph: doc.paragraphs[1]! }],
  ]);
  const existingMatter = {
    id: "m-existing",
    topic: "云帆发布",
    title: "云帆 2.3 发布",
    domain: "work",
    documentRefs: [{ id: "doc-1", anchor: "p-2", revision: 1, digest: "d2", refs: ["e2"] }],
  } as unknown as CoreDocument;
  const matterMap = new Map<string, CoreDocument>([["M1", existingMatter]]);

  const validated = validateReasoningOutput(
    {
      matters: [
        {
          topic: "云帆发布",
          title: "从 links 恢复依据的事项",
          brief: "通过关联恢复",
          paragraphIds: [],
          links: [{ left: "D1:P1", right: "D1:P2", relation: "sequence", why: "先后顺序" }],
          proposals: [{ kind: "todo", title: "跟进压测", why: "确保发布稳定", paragraphIds: [] }],
        },
        {
          matterId: "M1",
          topic: "云帆发布",
          title: "从锚定事项恢复依据的事项",
          brief: "承接既有事项依据",
          paragraphIds: [],
        },
        {
          topic: "无关事项",
          title: "完全无依据的事项应单条跳过",
          brief: "无依据",
          paragraphIds: [],
        },
      ],
    },
    paragraphMap,
    matterMap
  );

  assert.equal(validated.matters.length, 2, "Only the truly ungrounded matter should be skipped");
  assert.deepEqual(validated.matters[0]!.paragraphIds, ["D1:P1", "D1:P2"]);
  assert.deepEqual(validated.matters[0]!.proposals[0]!.paragraphIds, ["D1:P1", "D1:P2"]);
  assert.deepEqual(validated.matters[1]!.paragraphIds, ["D1:P2"]);
});

test("CoreConnectorRows handles DingTalk undated todos, space-separated dates, and detail-deferred minutes while preserving strict message validation", async () => {
  const binding: Binding = {
    source: "cli:dingtalk-rows",
    category: "cli",
    label: "钉钉",
    account: "corp",
    domain: "work",
    fingerprint: "a".repeat(64),
  };

  const baseGrant = (tool: string) => ({
    instance: "cli:dingtalk",
    kind: "cli" as const,
    tool,
    account: "corp",
    revision: "1.0.0",
    domain: "work" as const,
  });

  // 1. Undated open todo + space-separated gmtModified todo
  const todoCap: Capability = {
    option: {
      kind: "cli",
      instance: "cli:dingtalk",
      events: false,
      label: "钉钉未完成待办",
      grant: baseGrant("todos"),
    },
    paths: {
      itemsPath: "todos",
      idPath: "taskId",
      timePath: "dueTime|planFinishDate",
      titlePath: "subject",
      textPath: "description",
    },
    maxPages: 5,
    cost: 1,
    numbered: false,
    cursor: false,
    async list() {
      return {
        todos: [
          { taskId: "t-undated", subject: "核对周报数据", description: "周会前发群里" },
          { taskId: "t-dated", subject: "提交费用单", gmtModified: "2026-12-07 14:30:00" },
        ],
      };
    },
  };
  const s1 = new Session(new AbortController().signal);
  const todoPages1: ReadPage[] = [];
  for await (const p of readRows(todoCap, binding, noon, [], s1)) todoPages1.push(p);
  s1.close();
  assert.equal(todoPages1[0]!.complete, true);
  assert.equal(todoPages1[0]!.items.length, 2);
  const undatedItem = todoPages1[0]!.items.find((i) => i.title === "核对周报数据")!;
  assert.ok(!undatedItem.text.includes("【待办字段】"), "Should not append empty metadata trailer");

  // Re-reading undated todo with known hints should mark it unchanged
  const known = todoPages1[0]!.items.map((item) => ({
    id: `id:${item.object}`,
    object: item.object,
    version: item.version,
    stamp: item.stamp,
  }));
  const s2 = new Session(new AbortController().signal);
  const todoPages2: ReadPage[] = [];
  for await (const p of readRows(todoCap, binding, "2026-12-08T06:00:00.000Z", known, s2)) todoPages2.push(p);
  s2.close();
  assert.equal(todoPages2[0]!.items.length, 0);
  assert.equal(todoPages2[0]!.unchanged?.length, 2);

  // 2. Detail-backed minutes without list-row timestamps
  const minutesCap: Capability = {
    option: {
      kind: "cli",
      instance: "cli:dingtalk",
      events: false,
      label: "我的钉钉听记",
      grant: baseGrant("minutes_mine"),
    },
    paths: { itemsPath: "items", idPath: "taskUuid", titlePath: "title", detailTextPath: "fullSummary" },
    maxPages: 5,
    cost: 1,
    numbered: false,
    cursor: false,
    async list() {
      return {
        items: [
          { taskUuid: "m-1", title: "架构评审纪要" },
          { taskUuid: "m-2", title: "无时间字段纪要" },
        ],
      };
    },
    async detail(id: string) {
      if (id === "m-1") {
        return { taskUuid: "m-1", gmtCreate: "2026-12-07 11:00:00", fullSummary: "确定采用方案 A。" };
      }
      return { taskUuid: "m-2", fullSummary: "保持现有排期不变。" };
    },
  };
  const s3 = new Session(new AbortController().signal);
  const minPages1: ReadPage[] = [];
  for await (const p of readRows(minutesCap, binding, noon, [], s3)) minPages1.push(p);
  s3.close();
  assert.equal(minPages1[0]!.complete, true);
  assert.equal(minPages1[0]!.items.length, 2);
  const m2Run1 = minPages1[0]!.items.find((i) => i.title === "无时间字段纪要")!;

  const s4 = new Session(new AbortController().signal);
  const minPages2: ReadPage[] = [];
  for await (const p of readRows(minutesCap, binding, "2026-12-08T06:00:00.000Z", [], s4)) minPages2.push(p);
  s4.close();
  const m2Run2 = minPages2[0]!.items.find((i) => i.title === "无时间字段纪要")!;
  assert.equal(m2Run1.version, m2Run2.version, "Undated minutes version must stay stable across runs");

  // 3. Non-detail message listing still strictly rejects undated rows
  const msgCap: Capability = {
    option: {
      kind: "cli",
      instance: "cli:dingtalk",
      events: false,
      label: "钉钉群消息",
      grant: baseGrant("group_messages"),
    },
    paths: { itemsPath: "messages", idPath: "messageId", textPath: "text" },
    maxPages: 5,
    cost: 1,
    numbered: false,
    cursor: false,
    async list() {
      return { messages: [{ messageId: "msg-empty", text: "无时间消息" }] };
    },
  };
  const s5 = new Session(new AbortController().signal);
  const msgPages: ReadPage[] = [];
  for await (const p of readRows(msgCap, binding, noon, [], s5)) msgPages.push(p);
  s5.close();
  assert.equal(msgPages[0]!.complete, false);
  assert.equal(msgPages[0]!.items.length, 0);
});

test("Pipeline executes independent S2 clusters concurrently on cloud HTTPS routes", async (t) => {
  const root = isolatedRoot(t);
  const clock = Date.parse(noon);
  const db = new CoreDatabase(root);
  t.after(() => db.close());
  const journal = new Journal(db, () => clock);
  const personalWorkspace: Binding = {
    source: "workspace:personal",
    category: "workspace",
    account: "personal",
    label: "个人空间",
    domain: "personal",
    fingerprint: "bound-personal",
  };
  const auth = journal.configure(
    {
      revision: db.auth.revision,
      engine: "mock-cloud",
      bindings: [workspace, personalWorkspace],
      selection: { ...emptySelection, ...owner, projectIds: ["one"], personalProjectIds: ["personal"] },
    },
    db.auth.revision
  );
  const grant = journal.start("deepseek-v4.1", auth.revision, iso(clock), {
    trigger: "manual",
    provider: "api:cloud",
    maxConcurrency: 3,
    readers: {
      [workspace.source]: { provider: "api:cloud", model: "deepseek-v4.1", lane: "0", maxConcurrency: 3 },
      [personalWorkspace.source]: {
        provider: "api:cloud",
        model: "deepseek-v4.1",
        lane: "0",
        maxConcurrency: 3,
      },
    },
  });

  // Produce 5 paragraphs (~18k chars per doc, ~36k total > 28k singleCallMaxChars) to trigger 2 S2 clusters
  const chunk =
    "这是一段用于触发多聚类并发推演的详细项目进展记录，包含里程碑节点、负责人与待确认事项。".repeat(90);
  let s1Active = 0;
  let s1Peak = 0;
  let s2Active = 0;
  let s2Peak = 0;

  const result = await new Pipeline(
    journal,
    grant,
    {
      async *read(b, { until }) {
        const label = b.domain === "work" ? "工作项目" : "个人计划";
        yield page(b, [original(`${label}核心记录。${chunk.slice(0, 1200)}`, `obj-${b.domain}`)], until);
      },
      async infer(req: Request) {
        if (req.stage === "S1") {
          s1Active += 1;
          s1Peak = Math.max(s1Peak, s1Active);
          await delay(50);
          s1Active -= 1;
          const isWork = req.source === workspace.source;
          return {
            reported: "deepseek-v4.1",
            text: JSON.stringify({
              documents: [
                {
                  topic: isWork ? "工作发布" : "个人旅行",
                  title: isWork ? "工作发布方案" : "个人旅行方案",
                  role: "summary",
                  paragraphs: [1, 2, 3, 4, 5].map((n) => ({
                    text: `第${n}节：${chunk}`,
                    originIds: ["O1"],
                  })),
                },
              ],
            }),
          };
        }
        s2Active += 1;
        s2Peak = Math.max(s2Peak, s2Active);
        await delay(60);
        s2Active -= 1;
        const parsed = JSON.parse(req.input) as { documents: Array<{ topic: string; title: string }> };
        const topic = parsed.documents[0]?.topic ?? "主题";
        return {
          reported: "deepseek-v4.1",
          text: JSON.stringify({
            matters: [
              {
                topic,
                title: `跟进${topic}`,
                brief: `${topic}当前状态清晰，按计划推进。`,
                conclusion: `确认${topic}下一步节点。`,
                status: "active",
                paragraphIds: ["D1:P1"],
              },
            ],
          }),
        };
      },
      async check() {},
      progress() {},
    },
    new AbortController().signal
  ).execute();

  assert.equal(result.status, "completed", JSON.stringify(result.issues));
  assert.equal(s1Peak, 2, "2 distinct sources on cloud HTTPS lane should run S1 concurrently");
  assert.equal(s2Peak, 2, "2 disjoint S2 clusters on cloud HTTPS route should run concurrently");
});

test("Generic CLI template discovery, declarative keychain fallback, identity probe, env scoping, and skill matching work for any CLI vendor", async (t) => {
  const root = isolatedRoot(t);
  const bundledDir = join(root, "bundled-plugins");
  const acmeTplDir = join(bundledDir, "templates", "acme");
  const runtimeBinDir = join(root, "plugin-cli-runtime");
  await mkdir(acmeTplDir, { recursive: true });
  await mkdir(runtimeBinDir, { recursive: true });

  const mockAcme = join(runtimeBinDir, "acme-cli");
  await writeFile(
    mockAcme,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (process.env.ACME_NO_KEYRING !== "1") {
  console.error("Error: OS keyring unavailable");
  process.exit(1);
}
if (args[0] === "whoami") {
  console.log(JSON.stringify({ data: { name: "林致远", title: "架构师", email: "lin@acme.test", tenant: process.env.ACME_TENANT || "" } }));
  process.exit(0);
}
console.log(JSON.stringify({ ok: true, tenant: process.env.ACME_TENANT || "" }));
`
  );
  await chmod(mockAcme, 0o755);

  await writeFile(
    join(acmeTplDir, "plugin.json"),
    JSON.stringify({
      id: "veloom.connector.acme",
      name: "Acme 工作台 CLI",
      version: "1.0.0",
      description: "Generic third-party CLI template",
      category: "connector",
      cli: {
        command: "acme-cli",
        versionArgs: ["--version"],
        identityArgs: ["whoami", "--format", "json"],
        keychainFallbackEnv: { ACME_NO_KEYRING: "1" },
        authProbe: {
          statusArgs: ["auth", "status", "--format", "json"],
          authenticatedPath: "authenticated",
        },
      },
    })
  );

  // 1. Generic template auto-discovery detects arbitrary bundled CLI template without vendor hardcoding
  const discoveredPlugins = await autoDetectedLocalCliPlugins(
    {
      dataDir: root,
      bundledPluginsDir: bundledDir,
      cachedPreferences: {
        runtimeEnv: {
          customVars: {
            ACME_TENANT: "prod-cn",
            OTHER_TOOL_MODE: "isolated",
            ACME_API_KEY: "must-block-secret",
            LD_PRELOAD: "/tmp/evil.so",
          },
        },
      },
      configStore: {
        listPlugins: async () => [],
        listMcpServers: async () => [],
        listSkills: async () => [],
      },
    },
    []
  );
  assert.equal(discoveredPlugins.length, 1);
  assert.equal(discoveredPlugins[0]!.id, "veloom.connector.acme");

  // 2. Per-command custom env scoping blocks secrets and unrelated tool vars
  const scopedEnv = safeConnectorCustomEnv(
    {
      ACME_TENANT: "prod-cn",
      OTHER_TOOL_MODE: "isolated",
      ACME_API_KEY: "must-block-secret",
      LD_PRELOAD: "/tmp/evil.so",
    },
    "acme-cli"
  );
  assert.deepEqual(scopedEnv, { ACME_TENANT: "prod-cn" });

  // 3. Declarative keychainFallbackEnv retries any CLI on keyring failure
  const acmeSpec = await program(mockAcme, [], scopedEnv, [], {
    keychainFallbackEnv: discoveredPlugins[0]!.cli?.keychainFallbackEnv,
  });
  const sess = new Session(new AbortController().signal, undefined, false);
  try {
    const out = JSON.parse(await cliOutput(sess, acmeSpec, ["whoami", "--format", "json"]));
    assert.equal(out.data.name, "林致远");
    assert.equal(out.data.tenant, "prod-cn");
  } finally {
    sess.close();
  }

  // 4. Declarative discoverOwnerIdentity resolves identity for arbitrary CLI via identityArgs + keychainFallbackEnv
  const identity = await discoverOwnerIdentity({
    plugins: discoveredPlugins,
    searchDirs: [runtimeBinDir],
  });
  assert.equal(identity?.name, "林致远");
  assert.equal(identity?.role, "架构师");
  assert.equal(identity?.email, "lin@acme.test");

  // 5. Generic skill prefix matching works for arbitrary plugins without hardcoded vendor names
  const makeSkill = (name: string, description = "") => ({
    name,
    description,
    path: `/tmp/${name}/SKILL.md`,
    scope: "global" as const,
  });
  assert.equal(skillMatchesCommand(makeSkill("github-pr"), "gh", "veloom.connector.github"), true);
  assert.equal(skillMatchesCommand(makeSkill("gh-issues"), "gh", "veloom.connector.github"), true);
  assert.equal(skillMatchesCommand(makeSkill("lark-calendar"), "lark-cli", "veloom.connector.feishu"), true);
  assert.equal(skillMatchesCommand(makeSkill("feishu-doc"), "lark-cli", "veloom.connector.feishu"), true);
  assert.equal(skillMatchesCommand(makeSkill("linear-triage"), "linear-cli", "acme.connector.linear"), true);
  assert.equal(skillMatchesCommand(makeSkill("custom-ops"), "foo", "acme.connector.foo", ["custom"]), true);
  assert.equal(skillMatchesCommand(makeSkill("unrelated-skill"), "gh", "veloom.connector.github"), false);
});
