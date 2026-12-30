import assert from "node:assert/strict";
import { chmod, writeFile } from "node:fs/promises";
import test from "node:test";
import { join } from "node:path";
import type { Binding, ReadPage } from "../packages/context-loom/src/core/Contracts.js";
import { windowStart } from "../packages/context-loom/src/core/WindowAging.js";
import {
  runAutonomousCliCollection,
  type AutonomousPlanCacheEntry,
  type SkillGuideEntry,
} from "../apps/desktop/src/CoreAutonomousSensor.js";
import { program } from "../apps/desktop/src/CoreConnectorProcess.js";
import { readRows } from "../apps/desktop/src/CoreConnectorRows.js";
import { Session, type Capability } from "../apps/desktop/src/CoreConnectorSession.js";
import { isolatedRoot, noon } from "./fixtures/CoreSamples.js";

test("CoreConnectorRows accepts stringified success='true' and detail payloads without echoed ID while rejecting false/mismatch", async () => {
  const binding: Binding = {
    source: "cli:detail-envelope",
    category: "cli",
    label: "通用纪要连接器",
    account: "corp",
    domain: "work",
    fingerprint: "b".repeat(64),
  };
  const grant = {
    instance: "cli:generic",
    kind: "cli" as const,
    tool: "notes",
    account: "corp",
    revision: "1.0.0",
    domain: "work" as const,
  };

  let mode: "ok" | "false" | "mismatch" = "ok";
  const cap: Capability = {
    option: { kind: "cli", instance: "cli:generic", events: false, label: "通用纪要", grant },
    paths: {
      itemsPath: "minutes",
      idPath: "taskUuid",
      titlePath: "title",
      detailTextPath: "fullSummary|summary",
    },
    maxPages: 5,
    cost: 1,
    numbered: false,
    cursor: false,
    async list() {
      return {
        ok: "true",
        data: {
          minutes: [
            { taskUuid: "note-1", title: "周会纪要", startTime: Date.parse("2026-12-07T08:00:00.000Z") },
          ],
        },
      };
    },
    async detail() {
      if (mode === "false") {
        return { success: "false", errorMsg: "denied", result: {} };
      }
      if (mode === "mismatch") {
        return { success: "true", result: { taskUuid: "other-note", fullSummary: "错配正文" } };
      }
      // Sub-resource summary body: stringified success="true" and no echoed taskUuid
      return {
        success: "true",
        errorMsg: "ok",
        result: { currentTemplate: { id: "tpl-1" }, fullSummary: "已确认采用新接口协议。" },
      };
    },
  };

  // 1. Valid stringified "true" + un-echoed ID detail succeeds
  const s1 = new Session(new AbortController().signal);
  const pages1: ReadPage[] = [];
  for await (const p of readRows(cap, binding, noon, [], s1)) pages1.push(p);
  s1.close();
  assert.equal(pages1[0]!.complete, true, JSON.stringify(pages1[0]!.gaps));
  assert.equal(pages1[0]!.items.length, 1);
  assert.equal(pages1[0]!.items[0]!.text, "已确认采用新接口协议。");

  // 2. Re-reading unchanged detail marks item unchanged
  const known = pages1[0]!.items.map((item) => ({
    id: `id:${item.object}`,
    object: item.object,
    version: item.version,
    stamp: item.stamp,
  }));
  const s2 = new Session(new AbortController().signal);
  const pages2: ReadPage[] = [];
  for await (const p of readRows(cap, binding, "2026-12-08T06:00:00.000Z", known, s2)) pages2.push(p);
  s2.close();
  assert.equal(pages2[0]!.complete, true);
  assert.equal(pages2[0]!.items.length, 0);
  assert.equal(pages2[0]!.unchanged?.length, 1);

  // 3. Stringified success="false" is strictly rejected
  mode = "false";
  const s3 = new Session(new AbortController().signal);
  const pages3: ReadPage[] = [];
  for await (const p of readRows(cap, binding, noon, [], s3)) pages3.push(p);
  s3.close();
  assert.equal(pages3[0]!.complete, false);
  assert.equal(pages3[0]!.items.length, 0);

  // 4. Mismatched echoed ID is still strictly rejected
  mode = "mismatch";
  const s4 = new Session(new AbortController().signal);
  const pages4: ReadPage[] = [];
  for await (const p of readRows(cap, binding, noon, [], s4)) pages4.push(p);
  s4.close();
  assert.equal(pages4[0]!.complete, false);
  assert.equal(pages4[0]!.items.length, 0);
});

test("Autonomous CLI keeps version invariant to AI purpose phrasing, filters meta/schema commands, and replays proven planCache without re-planning", async (t) => {
  const dir = isolatedRoot(t);
  const mockCli = join(dir, "work-cli");
  await writeFile(
    mockCli,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("schema") || args.includes("--help")) {
  console.error("meta inspection should never be invoked");
  process.exit(99);
}
if (args.includes("broken-scan")) {
  console.error("command failed");
  process.exit(1);
}
if (args.includes("mentions")) {
  console.log(JSON.stringify({
    items: [
      {
        messageId: "m-100",
        conversation: { name: "对接评审群", openConversationId: "cid-1" },
        createTime: "2026-12-07T06:00:00.000Z",
        content: { text: "请确认发布排期" }
      }
    ]
  }));
  process.exit(0);
}
if (args.includes("recent-docs")) {
  const startIdx = args.indexOf("--start");
  const startVal = startIdx >= 0 ? args[startIdx + 1] : "";
  console.log(JSON.stringify({
    items: [
      {
        dentryUuid: "doc-77",
        fileName: "年度预算表",
        accessTime: "2026-12-07T14:00:00+08:00",
        windowEcho: startVal ? "ok" : "missing"
      }
    ]
  }));
  process.exit(0);
}
console.log(JSON.stringify({ items: [] }));
`
  );
  await chmod(mockCli, 0o755);

  const spec = await program(mockCli, [], {}, [dir]);
  const guides: SkillGuideEntry[] = [
    {
      name: "work-chat",
      description: "Chat mentions",
      commandPrefix: "work-cli chat",
      excerpt: "work-cli chat mentions",
    },
    {
      name: "work-drive",
      description: "Recent docs",
      commandPrefix: "work-cli drive",
      excerpt: "work-cli drive recent-docs",
    },
  ];
  const binding: Binding = {
    source: "cli:plan-cache-test",
    category: "cli",
    label: "Work CLI",
    account: "corp",
    domain: "work",
    fingerprint: "c".repeat(64),
  };

  // Part A: Without planCache, changing AI `purpose` text must NOT change object/title/version
  const runAdHoc = async (until: string, purposeA: string, purposeB: string) => {
    const sess = new Session(new AbortController().signal);
    let round = 0;
    try {
      return await runAutonomousCliCollection({
        binding,
        programSpec: spec,
        commandBase: "work-cli",
        reads: [
          { label: "mentions", argvTemplate: ["chat", "mentions", "-f", "json"] },
          { label: "docs", argvTemplate: ["drive", "recent-docs", "--start", "{{fromIso}}", "-f", "json"] },
          { label: "unavailable", argvTemplate: ["chat", "broken-scan", "-f", "json"] },
        ],
        ownerName: "林致远",
        guides,
        from: windowStart(until),
        until,
        session: sess,
        complete: async () => {
          round += 1;
          if (round === 1) {
            return {
              reported: "mock",
              text: JSON.stringify({
                commands: [
                  { argv: ["chat", "mentions", "-f", "json"], purpose: purposeA },
                  {
                    argv: ["drive", "recent-docs", "--start", windowStart(until), "-f", "json"],
                    purpose: purposeB,
                  },
                  { argv: ["schema", "--cli-path", "chat"], purpose: "查看命令schema" },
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

  const a1 = await runAdHoc("2026-12-08T04:00:00.000Z", "查看@我的消息", "拉取近期文档");
  const a2 = await runAdHoc(
    "2026-12-08T05:00:00.000Z",
    "跨会话查看近期@我的高信号线索",
    "补足云盘近期编辑文档"
  );
  assert.equal(a1.gaps.length, 0);
  assert.equal(a2.gaps.length, 0);
  assert.equal(a1.items.length, 2, "Meta schema command must be filtered out");
  const a1ByObj = new Map(a1.items.map((i) => [i.object, i]));
  const a2ByObj = new Map(a2.items.map((i) => [i.object, i]));
  assert.deepEqual([...a1ByObj.keys()].sort(), [...a2ByObj.keys()].sort());
  for (const [obj, first] of a1ByObj.entries()) {
    const second = a2ByObj.get(obj)!;
    assert.equal(
      first.version,
      second.version,
      `Version for ${first.title} must be invariant to AI purpose wording`
    );
    assert.equal(first.title, second.title);
  }
  assert.ok(
    a1.items.some((i) => i.title === "对接评审群"),
    "Should pick nested conversation.name as title"
  );
  assert.ok(
    a1.items.some((i) => i.title === "年度预算表" && i.when === "2026-12-07T06:00:00.000Z"),
    "Should parse accessTime and fileName"
  );

  // Part B: With planCache, Run 1 prunes failing command and Run 2 replays proven commands with 0 LLM calls
  const planCache = new Map<string, AutonomousPlanCacheEntry>();
  let llmCalls = 0;
  const runWithCache = async (until: string) => {
    const sess = new Session(new AbortController().signal);
    let round = 0;
    try {
      return await runAutonomousCliCollection({
        binding,
        programSpec: spec,
        commandBase: "work-cli",
        reads: [
          { label: "mentions", argvTemplate: ["chat", "mentions", "-f", "json"] },
          { label: "docs", argvTemplate: ["drive", "recent-docs", "--start", "{{fromIso}}", "-f", "json"] },
          { label: "unavailable", argvTemplate: ["chat", "broken-scan", "-f", "json"] },
        ],
        ownerName: "林致远",
        guides,
        from: windowStart(until),
        until,
        session: sess,
        planCache,
        complete: async () => {
          llmCalls += 1;
          round += 1;
          if (round === 1) {
            return {
              reported: "mock",
              text: JSON.stringify({
                commands: [
                  { argv: ["chat", "mentions", "-f", "json"], purpose: "查看@我消息" },
                  {
                    argv: ["drive", "recent-docs", "--start", windowStart(until), "-f", "json"],
                    purpose: "近期文档",
                  },
                  { argv: ["chat", "broken-scan", "-f", "json"], purpose: "会失败的会话全扫" },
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

  const c1 = await runWithCache("2026-12-08T04:00:00.000Z");
  assert.equal(c1.items.length, 2);
  assert.equal(c1.gaps.length, 1, "Run 1 should report the broken command as a gap");
  assert.equal(llmCalls, 2);
  assert.equal(
    planCache.get(binding.source)?.commands.length,
    2,
    "Only the 2 working commands should be cached"
  );

  const callsBeforeRun2 = llmCalls;
  const c2 = await runWithCache("2026-12-08T06:00:00.000Z");
  assert.equal(llmCalls, callsBeforeRun2, "Run 2 should replay proven planCache with 0 S0 LLM calls");
  assert.equal(c2.gaps.length, 0, "Pruned broken command should not fail on Run 2");
  assert.equal(c2.items.length, 2);
  const c1Map = new Map(c1.items.map((i) => [i.object, i.version]));
  const c2Map = new Map(c2.items.map((i) => [i.object, i.version]));
  assert.deepEqual([...c2Map.entries()].sort(), [...c1Map.entries()].sort());

  // Previously successful plans still require an exact match to the current host declaration.
  planCache.get(binding.source)!.commands[0].argvTemplate.push("--unknown");
  const c3 = await runWithCache("2026-12-08T07:00:00.000Z");
  assert.ok(llmCalls > callsBeforeRun2);
  assert.equal(c3.items.length, 2);
  assert.ok(!planCache.get(binding.source)!.commands[0].argvTemplate.includes("--unknown"));
});
