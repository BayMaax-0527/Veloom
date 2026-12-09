import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  collectDeclarativeCliPluginSense,
  extractOwnerHintsFromCliAuth,
  type GenericCliExec,
} from "../apps/desktop/src/DeclarativeCliSense.js";
import { evaluateLoomAutoCadenceDue } from "../apps/desktop/src/LoomCadencePolicy.js";
import {
  assembleConsolidateWorkingMemory,
  executeLoomPrimitive,
  LoomKernel,
  upsertExternalSource,
} from "../packages/context-loom/src/Index.js";
import { applyStreamEventToBlocks } from "../packages/shared/src/Timeline.js";
import type { PluginManifest, TimelineBlock } from "../packages/shared/src/Types.js";

async function makeTempKernel(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "veloom-shortboards-"));
  const kernel = new LoomKernel({ dataRoot: dir, projectId: "shortboards" });
  t.after(async () => {
    kernel.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, kernel };
}

test("evaluateLoomAutoCadenceDue enforces master switch, quiet hours, budget pause, and fast/slow intervals", () => {
  const baseNow = Date.parse("2026-12-09T10:00:00Z");
  const cfg = { enabled: true, fastIntervalMinutes: 45, slowIntervalHours: 24, respectQuietHours: true };

  // First run: both fast and slow due
  assert.deepEqual(
    evaluateLoomAutoCadenceDue({
      config: cfg, masterAutoEnabled: true, nowMs: baseNow,
      lastFastMs: null, lastSlowMs: null, inQuietHours: false, pausedByBudget: false,
    }),
    { runFast: true, runSlow: true }
  );

  // Within fast window: neither due
  assert.deepEqual(
    evaluateLoomAutoCadenceDue({
      config: cfg, masterAutoEnabled: true, nowMs: baseNow,
      lastFastMs: baseNow - 20 * 60_000, lastSlowMs: baseNow - 2 * 3_600_000,
      inQuietHours: false, pausedByBudget: false,
    }),
    { runFast: false, runSlow: false }
  );

  // Fast due after 46 min, slow still waiting
  assert.deepEqual(
    evaluateLoomAutoCadenceDue({
      config: cfg, masterAutoEnabled: true, nowMs: baseNow,
      lastFastMs: baseNow - 46 * 60_000, lastSlowMs: baseNow - 5 * 3_600_000,
      inQuietHours: false, pausedByBudget: false,
    }),
    { runFast: true, runSlow: false }
  );

  // Quiet hours & budget pause block background runs cleanly
  assert.equal(
    evaluateLoomAutoCadenceDue({
      config: cfg, masterAutoEnabled: true, nowMs: baseNow,
      lastFastMs: null, lastSlowMs: null, inQuietHours: true, pausedByBudget: false,
    }).skipReason,
    "quiet_hours"
  );
  assert.equal(
    evaluateLoomAutoCadenceDue({
      config: cfg, masterAutoEnabled: true, nowMs: baseNow,
      lastFastMs: null, lastSlowMs: null, inQuietHours: false, pausedByBudget: true,
    }).skipReason,
    "budget_paused"
  );
  assert.equal(
    evaluateLoomAutoCadenceDue({
      config: cfg, masterAutoEnabled: false, nowMs: baseNow,
      lastFastMs: null, lastSlowMs: null, inQuietHours: false, pausedByBudget: false,
    }).skipReason,
    "master_disabled"
  );
});

test("applyStreamEventToBlocks prepends and deduplicates loom_recall transparency blocks", () => {
  let blocks: TimelineBlock[] = [{ id: "t1", type: "text", text: "好的，我来整理" }];
  blocks = applyStreamEventToBlocks(blocks, {
    type: "loom_recall",
    sessionId: "s1",
    hits: [{ docId: "doc_1", title: "人才盘点打法", role: "playbook" }],
    linkedClues: [{ docId: "doc_2", title: "去年校准复盘", viaDocTitle: "人才盘点打法", linkLabel: "校准前须先对齐" }],
  });
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].type, "loom_recall");
  if (blocks[0].type === "loom_recall") {
    assert.equal(blocks[0].hits[0].docId, "doc_1");
    assert.equal(blocks[0].linkedClues[0].docId, "doc_2");
  }
});

test("multi-source owner identity extracts CLI account hints and safely learns non-generic aliases", async (t) => {
  const { kernel } = await makeTempKernel(t);
  kernel.setSelfAnchor({ ownerPrincipal: "u_lin", ownerName: "李平仲", ownerAliases: [] });

  const hints = extractOwnerHintsFromCliAuth({
    authenticated: true,
    activeProfile: "ding123:16182746",
    profiles: [{ id: "ding123:16182746", label: "河南日辰集团 / 李平仲" }],
  });
  assert.ok(hints.includes("李平仲"));
  assert.ok(hints.includes("16182746"));
  assert.ok(!hints.includes("河南日辰集团"), "org name must not be treated as person alias");

  // Generic alias rejected; genuine flower name accepted & logged in activity ledger
  const blocked = executeLoomPrimitive(kernel, "loom_learn_owner_alias", { alias: "管理员" }, { phase: "distill" }) as { added: boolean };
  assert.equal(blocked.added, false);

  const learned = executeLoomPrimitive(
    kernel,
    "loom_learn_owner_alias",
    { alias: "老李", evidenceSummary: "项目群统一称呼" },
    { phase: "distill" }
  ) as { added: boolean; aliases: string[] };
  assert.equal(learned.added, true);
  assert.deepEqual(learned.aliases, ["老李"]);
  assert.ok(kernel.listActivityLog(10).some((a) => a.title.includes("老李")));
});

test("Feishu and WeCom declarative templates execute read-only senseSources with zero vendor code", async (t) => {
  const { dir, kernel } = await makeTempKernel(t);

  for (const [tplPath, expectedTitle, mockReply] of [
    [
      "plugins/templates/feishu/plugin.json",
      "飞书季度预算评审",
      (cmd: string) => {
        if (cmd === "auth status") return { authenticated: true };
        if (cmd === "task +list") return { items: [{ guid: "ft1", summary: "飞书季度预算评审", description: "本周五提交最终测算" }] };
        return { items: [] };
      },
    ],
    [
      "plugins/templates/wecom/plugin.json",
      "企微核心岗位审批",
      (cmd: string) => {
        if (cmd === "auth status") return { authenticated: true };
        if (cmd === "approval list") return { approvals: [{ sp_no: "wc1", sp_name: "企微核心岗位审批", summary: "同意新增两位资深工程师 HC" }] };
        return { items: [], schedules: [], messages: [] };
      },
    ],
  ] as const) {
    const manifest = JSON.parse(await readFile(tplPath, "utf8")) as PluginManifest;
    const plugin: PluginManifest = {
      ...manifest,
      bundled: false,
      enabled: true,
      path: join(dir, `${manifest.id}.json`),
      skillsCount: 1,
      mcpServersCount: 0,
    };
    const source = upsertExternalSource(kernel, {
      sourceId: `cli:${manifest.id}`,
      pluginId: manifest.id,
      displayName: manifest.name,
      sourceType: "cli",
      enabled: true,
      allowedReadTools: [],
      scopeInstruction: "",
      enhancedCollectorId: null,
    });
    const execCli: GenericCliExec = async (_cmd, argv) => ({
      stdout: JSON.stringify({ success: true, data: mockReply(argv.slice(0, 2).join(" ")) }),
      stderr: "",
    });
    const items = await collectDeclarativeCliPluginSense({ kernel, source, plugin, execCli });
    assert.ok(items.some((i) => i.excerpt.includes(expectedTitle)), `${manifest.id} should collect ${expectedTitle}`);
  }
});

test("Slow Gardener prompt elevates >=35K rolling docs into urgent soft compaction section", async (t) => {
  const { kernel } = await makeTempKernel(t);
  const ev = kernel.recordEvidence({
    sourceKind: "chat_window",
    sourceLocator: "session/long#m1-m2",
    channelId: "veloom_chat",
    isolationKey: "chat:long",
    eventAt: "2026-12-09T09:00:00Z",
    isOwnerAction: true,
    excerpt: "长期项目滚动记录",
  }).record.versionId;

  kernel.upsertDoc({
    title: "超长年度战略滚动文档",
    role: "matter",
    cadence: "evergreen",
    body: "## 现状\n" + "阶段进展与复盘细节记录。".repeat(3_200),
    semanticSummary: "年度战略滚动文档",
    eventAt: "2026-12-09T09:00:00Z",
    evidenceVersionIds: [ev],
  });

  const preReport = kernel.consolidateLoom({ nowIso: "2026-12-09T09:10:00Z" });
  const diagnostics = kernel.analyzeGraphForConsolidation();
  const { workingMemoryPrompt } = assembleConsolidateWorkingMemory({
    kernel,
    preReport,
    totalCharsAfter: preReport.totalCharsAfter ?? 0,
    diagnostics,
  });
  assert.ok(workingMemoryPrompt.includes("超长滚动文档 · 优先精炼瘦身"));
  assert.ok(workingMemoryPrompt.includes("超长年度战略滚动文档"));
});
