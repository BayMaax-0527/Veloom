import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chatBinding, readChat } from "../apps/desktop/src/CoreChatSource.js";
import { projectBinding, readProject } from "../apps/desktop/src/CoreSources.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import {
  extractPureUserChatTextForLoom,
  VELOOM_CANVAS_CONTEXT_CLOSE,
  VELOOM_CANVAS_CONTEXT_OPEN,
} from "../packages/shared/src/ChatUserTextFilter.js";
import { formatUserFacingLoomIssue } from "../packages/shared/src/LoomIssueFormatter.js";

test("P0-7: extractPureUserChatTextForLoom & CoreChatSource strip auto-injected workspace/mindmap excerpts while preserving user-typed statements", async () => {
  const pureRewriteNoTyped = [
    "针对文件 `docs/商业机密.md` 中选中的片段：",
    "> 蓝杉项目内部底价 880 万元，底线不可外泄。",
    "",
    "请帮我优化这段表达，并通过 MCP 工具 veloom_propose_edit 提交可对比采纳的修订草稿：",
  ].join("\n");
  assert.equal(extractPureUserChatTextForLoom(pureRewriteNoTyped), "");

  const rewriteWithUserInstruction = [
    "针对文件 `docs/商业机密.md` 中选中的片段：",
    "> 蓝杉项目内部底价 880 万元，底线不可外泄。",
    "",
    "改写要求：把措辞改得更严谨正式",
    "请直接针对这段文字按要求修订，并通过 MCP 工具 veloom_propose_edit 提交可对比采纳的修订草稿：",
  ].join("\n");
  const extracted = extractPureUserChatTextForLoom(rewriteWithUserInstruction);
  assert.equal(extracted, "把措辞改得更严谨正式");
  assert.ok(!extracted.includes("880 万元"));
  assert.ok(!extracted.includes("商业机密.md"));

  const mindmapPrompt = [
    "基于思维导图 `plan.vmap`（范围：整图，根节点 ID：`root`）：",
    "",
    "```markdown",
    "# 核心战略机密",
    "- 未公开并购标的 Alpha",
    "```",
    "",
    "节点 ID 索引：root: 核心战略机密 | n1: 未公开并购标的 Alpha",
    "",
    "用户指令：补充第三季度里程碑节点",
    "",
    "（如需直接修改或扩充导图结构，请优先调用 `veloom_propose_mindmap_edit` 工具提交结构化增改删操作，便于我在导图画布中逐项勾选采纳。）",
  ].join("\n");
  const extractedMap = extractPureUserChatTextForLoom(mindmapPrompt);
  assert.equal(extractedMap, "补充第三季度里程碑节点");
  assert.ok(!extractedMap.includes("未公开并购标的"));

  const tagged = `${VELOOM_CANVAS_CONTEXT_OPEN}机密段落原文${VELOOM_CANVAS_CONTEXT_CLOSE}我会在周五前提交复盘报告。`;
  assert.equal(extractPureUserChatTextForLoom(tagged), "我会在周五前提交复盘报告。");

  const dir = await realpath(await mkdtemp(join(tmpdir(), "vl-b5-chat-")));
  try {
    const db = new VeloomDatabase(join(dir, "veloom.sqlite"));
    try {
      const proj = db.upsertProject(dir, "Test");
      const sess = db.createSession(proj.id, "antigravity", "测试对话");
      db.updateSessionConfig(sess.id, { loomReferenceEnabled: true });

      db.addMessage({
        sessionId: sess.id,
        role: "user",
        content: pureRewriteNoTyped,
      });
      db.addMessage({
        sessionId: sess.id,
        role: "user",
        content: "收到，我会在周五前整理好会议纪要发给大家。",
      });

      const binding = chatBinding(db, sess.id, "work");
      const items = [];
      for await (const pg of readChat(
        db,
        binding,
        new Date(Date.now() + 60_000).toISOString(),
        new AbortController().signal,
        []
      )) {
        items.push(...pg.items);
      }
      assert.equal(items.length, 1);
      assert.equal(items[0]?.text, "收到，我会在周五前整理好会议纪要发给大家。");
      assert.ok(!JSON.stringify(items).includes("880 万元"));
    } finally {
      db.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("P1-8: skipped Office files surface setting hint", async () => {
  // P1-8: workspace with only Office file surfaces explicit Office setting hint
  const dir = await realpath(await mkdtemp(join(tmpdir(), "vl-b5-ws-")));
  try {
    const xlsxPath = join(dir, "季度预算.xlsx");
    await writeFile(xlsxPath, "placeholder");
    const now = new Date("2026-12-14T04:00:00.000Z");
    await utimes(xlsxPath, now, now);
    const proj = { id: "p-off", name: "财务目录", path: dir };
    const binding = await projectBinding(proj, "work", "", false);
    const pages = [];
    for await (const pg of readProject(binding, proj, now.toISOString(), new AbortController().signal)) {
      pages.push(pg);
    }
    assert.equal(pages[0]?.items.length, 0);
    assert.ok(pages[0]?.gaps.some((g) => g.includes("Office/PDF")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("P2-8: friendly issue formatting hides internal stage prompts and raw error strings", () => {
  const formatted = formatUserFacingLoomIssue("文档未写入 · 工作日历 · 请归纳意义，不能直接照搬原句");
  assert.ok(formatted.includes("文档未写入"));
  assert.ok(!formatted.includes("请归纳意义"));
  assert.ok(formatted.includes("过于接近"));

  const stageFormatted = formatUserFacingLoomIssue("S1 · 2 块尚未归纳 · 模型没有返回完整对象");
  assert.ok(stageFormatted.startsWith("片段提取 · "));
  assert.ok(!stageFormatted.includes("模型没有返回完整对象"));
});
