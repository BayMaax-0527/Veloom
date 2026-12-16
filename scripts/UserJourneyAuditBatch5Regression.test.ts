import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chatBinding, readChat } from "../apps/desktop/src/CoreChatSource.js";
import { projectBinding, readProject } from "../apps/desktop/src/CoreSources.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { hash, key, type StoredOriginal } from "../packages/context-loom/src/core/Contracts.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { Documents } from "../packages/context-loom/src/core/Documents.js";
import {
  canonicalTopicStem,
  groupObservations,
  type Claim,
  type Observation,
} from "../packages/context-loom/src/core/Evidence.js";
import { Journal } from "../packages/context-loom/src/core/Journal.js";
import { changeTask, listTasks } from "../packages/context-loom/src/core/Tasks.js";
import {
  extractPureUserChatTextForLoom,
  VELOOM_CANVAS_CONTEXT_CLOSE,
  VELOOM_CANVAS_CONTEXT_OPEN,
} from "../packages/shared/src/ChatUserTextFilter.js";
import type { CoreDocument, CoreProposal } from "../packages/shared/src/LoomCoreTypes.js";
import { formatUserFacingLoomIssue } from "../packages/shared/src/LoomIssueFormatter.js";
import {
  TODO_CATEGORY_LABEL,
  type TodoSidebarCategory,
} from "../packages/ui/src/components/TodoReviewHubHelpers.js";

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

test("P1-25 & P1-8: cross-channel mail + workspace receipt merge into one Matter and skipped Office files surface setting hint", async () => {
  assert.equal(canonicalTopicStem("蓝杉项目结算签收单"), "蓝杉项目结算");

  const mkObs = (
    category: "mail" | "workspace",
    source: string,
    origin: string,
    topic: string,
    kind: Claim["kind"],
    subject: string,
    value: string,
    quote: string
  ): Observation => {
    const o: StoredOriginal = {
      id: key(source, origin),
      source,
      category,
      account: "owner@example.test",
      domain: "work",
      object: origin,
      origin,
      version: hash(quote),
      title: topic,
      actor: category === "mail" ? "partner@example.test" : "",
      locator: origin,
      text: quote,
      when: "2026-12-14T02:00:00.000Z",
      collected: "2026-12-14T03:00:00.000Z",
      ...(category === "mail"
        ? {
            mail: {
              direct: true,
              sentBySelf: false,
              message: "<msg-1@example.test>",
              replyTo: "",
              recipient: "owner@example.test",
            },
          }
        : {}),
    };
    const claim: Claim = {
      topic,
      group: "",
      period: "",
      subject,
      attribute: "结算确认",
      value,
      kind,
      quote,
      effective: "",
      start: 0,
      end: quote.length,
    };
    return {
      original: o,
      claim,
      alternatives: [o.id],
      view: {
        ...claim,
        id: key(o.id, kind, value),
        source,
        origin: o.id,
        version: o.version,
        locator: o.locator,
        positions: [o.locator],
        title: o.title,
        when: o.when,
        actor: o.actor,
        type: kind,
      },
    };
  };

  const mailAsk = mkObs(
    "mail",
    "mail:m1",
    "INBOX/101",
    "蓝杉项目结算",
    "request",
    "陈澈",
    "120万元",
    "陈澈，请收到材料后回复邮件确认蓝杉项目结算120万元无误。"
  );
  const wsReceipt = mkObs(
    "workspace",
    "workspace:w1",
    "签收记录.md",
    "蓝杉项目结算签收单",
    "result",
    "",
    "120万元",
    "蓝杉项目结算120万元材料已签收。"
  );

  const matters = groupObservations([mailAsk, wsReceipt]);
  assert.equal(
    matters.length,
    1,
    "Mail request and workspace receipt for 蓝杉项目结算 must merge into 1 Matter"
  );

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

test("P1-19, P2-7, P0-11 & P2-8: cross-matter self-commitment dedup, pure AI reminder completion loop, deliveries category, and friendly issue formatting", async () => {
  // P0-11 category check
  const cat: TodoSidebarCategory = "deliveries";
  assert.equal(TODO_CATEGORY_LABEL[cat], "签发与执行");

  // P2-8 friendly issue formatting
  const formatted = formatUserFacingLoomIssue("文档未写入 · 工作日历 · 请归纳意义，不能直接照搬原句");
  assert.ok(formatted.includes("文档未写入"));
  assert.ok(!formatted.includes("请归纳意义"));
  assert.ok(formatted.includes("过于接近"));

  const stageFormatted = formatUserFacingLoomIssue("S1 · 2 块尚未归纳 · 模型没有返回完整对象");
  assert.ok(stageFormatted.startsWith("片段提取 · "));
  assert.ok(!stageFormatted.includes("模型没有返回完整对象"));

  // P1-19 & P2-7 in CoreDatabase + Tasks
  const dir = await realpath(await mkdtemp(join(tmpdir(), "vl-b5-tasks-")));
  try {
    const coreDb = new CoreDatabase(dir);
    try {
      const clock = Date.parse("2026-12-14T04:00:00.000Z");
      const journal = new Journal(coreDb, () => clock);

      const sharedCommitmentEvidence = {
        id: "ev-commit-1",
        source: "chat:c1",
        origin: "orig-chat-1",
        version: "ver-1",
        locator: "本人对话",
        title: "本人对话记录",
        when: "2026-12-14T02:00:00.000Z",
        actor: "本人输入，未经事实核验",
        quote: "我会在周五前提交容灾复盘报告。",
        start: 0,
        end: 15,
        positions: ["本人对话"],
        type: "request",
        attribute: "本人承诺",
        value: "在周五前提交容灾复盘报告",
        subject: "我",
        effective: "",
      };

      const makeDoc = (docId: string, propId: string, kind: CoreProposal["kind"] = "todo"): CoreDocument => ({
        id: docId,
        title: "事项 " + docId,
        topic: "容灾复盘",
        group: "架构组",
        period: "2026Q4",
        domain: "work",
        status: "current",
        revision: 1,
        author: "model",
        createdAt: "2026-12-14T03:00:00.000Z",
        note: "",
        body: "正文",
        conclusion: "需跟进承诺。",
        proposals: [
          {
            id: propId,
            kind,
            state: "preview",
            title: "周五前提交容灾复盘报告",
            why: "本人承诺跟进",
            target: "",
            body: "",
            due: "周五前",
            priority: "high",
            options: [],
            refs: ["ev-commit-1"],
            risk: "",
            edited: false,
            request: "",
          },
        ],
        links: [],
        evidence: [sharedCommitmentEvidence],
        unknowns: [],
        reasons: [],
        decisions: [],
      });

      const doc1 = makeDoc("matter-a", "prop-commit-a", "todo");
      const doc2 = makeDoc("matter-b", "prop-commit-b", "todo");

      // P1-19: Identical self-commitment referenced in two active matters deduplicates to 1 card
      const deduped = listTasks(journal, [doc1, doc2]);
      assert.equal(deduped.length, 1);
      assert.equal(deduped[0]?.actionId, "prop-commit-a");

      // Seed a published matter in coreDb so changeTask resolves Documents(journal).list()
      const liveDoc: CoreDocument = {
        ...doc1,
        id: "matter-live",
        proposals: [
          {
            id: "ai-reminder-1",
            kind: "todo",
            state: "preview",
            title: "周五前提交容灾复盘报告",
            why: "本人承诺",
            target: "",
            body: "",
            due: "周五前",
            priority: "high",
            options: [],
            refs: ["ev-commit-1"],
            risk: "",
            edited: false,
            request: "",
          },
          {
            id: "ai-draft-1",
            kind: "draft",
            state: "changed",
            title: "邮件回复草稿",
            why: "测试草稿不可直接标记完成",
            target: "a@b.com",
            body: "草稿正文",
            due: "",
            priority: "normal",
            options: [],
            refs: ["ev-commit-1"],
            risk: "",
            edited: false,
            request: "",
          },
        ],
      };
      coreDb.run(
        "INSERT INTO matters(id,revision,state,basis,data) VALUES(?,?,?,?,?)",
        liveDoc.id,
        liveDoc.revision,
        "current",
        "",
        JSON.stringify(liveDoc)
      );
      const docsStore = new Documents(journal);

      // Pure AI reminder todo ("ai-reminder-1") can be completed & reopened!
      const completed = changeTask(journal, { op: "complete", actionId: "ai-reminder-1" });
      assert.equal(completed.status, "completed_manually");
      assert.equal(completed.origin, "ai");
      const listedAfterComplete = listTasks(journal, docsStore.list());
      assert.equal(
        listedAfterComplete.find((t) => t.actionId === "ai-reminder-1")?.status,
        "completed_manually"
      );

      const reopened = changeTask(journal, { op: "reopen", actionId: "ai-reminder-1" });
      assert.equal(reopened.status, "pending");

      // AI draft ("ai-draft-1") still rejects manual completion!
      assert.throws(() => changeTask(journal, { op: "complete", actionId: "ai-draft-1" }), /手动/);
    } finally {
      coreDb.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
