import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chatBinding, readChat } from "../apps/desktop/src/CoreChatSource.js";
import { projectBinding, readProject } from "../apps/desktop/src/CoreSources.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import {
  emptySelection,
  hash,
  key,
  type Binding,
  type StoredOriginal,
} from "../packages/context-loom/src/core/Contracts.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { Documents } from "../packages/context-loom/src/core/Documents.js";
import {
  canonicalTopicStem,
  groupObservations,
  type Claim,
  type Observation,
} from "../packages/context-loom/src/core/Evidence.js";
import { Journal } from "../packages/context-loom/src/core/Journal.js";
import { applyAmendments } from "../packages/context-loom/src/core/LibraryComposition.js";
import type { LibraryDraft, LibraryPart } from "../packages/context-loom/src/core/LibraryDraft.js";
import { completeParagraphs, verified } from "../packages/context-loom/src/core/LibraryMeaning.js";
import type { StoredClaim } from "../packages/context-loom/src/core/LibraryStorage.js";
import { authorityFor, lacksBasis } from "../packages/context-loom/src/core/Obligations.js";
import { grounded, judgeRequest, type Context } from "../packages/context-loom/src/core/Reasoning.js";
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

test("P1-18: grounded() accepts spaced Chinese dates and 号/日 variants while still blocking ungrounded dates/numbers", () => {
  assert.doesNotThrow(() =>
    grounded("定于2026年12月18日召开评审会，12月20日截止提交。", [
      "会议通知：定于 2026 年 12 月 18 日 召开评审会，12 月 20 号 截止提交。",
    ])
  );
  assert.doesNotThrow(() => grounded("改至下周五举行。", ["原通知：改至 下周 五 举行。"]));
  assert.throws(
    () => grounded("定于2026年12月19日召开评审会。", ["会议通知：定于 2026 年 12 月 18 日 召开评审会。"]),
    /数字或时间/
  );
});

test("P1-17: applyAmendments retires same-file superseded facts and completeParagraphs labels cross-file numeric discrepancies", async () => {
  const wsBinding: Binding = {
    source: "workspace:w1",
    category: "workspace",
    label: "项目空间",
    account: "p1",
    domain: "work",
    fingerprint: "a".repeat(64),
  };
  const label = {
    id: "rec1",
    domain: "work" as const,
    group: "财务组",
    topic: "蓝杉预算",
    period: "2026年四季度",
  };
  const makeClaim = (
    id: string,
    origin: string,
    title: string,
    type: StoredClaim["evidence"]["type"],
    subject: string,
    attribute: string,
    value: string,
    quote: string,
    start = 0
  ): StoredClaim => ({
    authority: "auth-w1",
    physical: origin,
    label,
    evidence: {
      id,
      source: wsBinding.source,
      origin,
      version: "v1",
      locator: title,
      when: "2026-12-10T04:00:00.000Z",
      actor: "",
      title,
      start,
      end: start + quote.length,
      positions: [title],
      quote,
      type,
      subject,
      attribute,
      value,
      effective: "",
    },
  });

  // 1. Same-file superseded fact retired in favor of correction carrying both refs
  const oldSameFile = makeClaim(
    "f-old",
    "file-same",
    "预算说明.md",
    "fact",
    "研发预算",
    "金额",
    "100万元",
    "初稿记研发预算为100万元。",
    0
  );
  const corrSameFile = makeClaim(
    "f-corr",
    "file-same",
    "预算说明.md",
    "correction",
    "研发预算",
    "金额",
    "120万元",
    "经核对原100万元有误，研发预算更正为120万元。",
    30
  );
  const partsAfterAmend = applyAmendments(
    [
      {
        key: "k-old",
        topic: label.topic,
        period: label.period,
        text: "2026年四季度，研发预算为100万元。",
        refs: [{ record: label.id, ref: "f-old" }],
      },
      {
        key: "k-corr",
        topic: label.topic,
        period: label.period,
        text: "2026年四季度，研发预算应为120万元，此前记录的100万元有误。",
        refs: [{ record: label.id, ref: "f-corr" }],
      },
    ],
    new Map([
      ["f-old", oldSameFile],
      ["f-corr", corrSameFile],
    ])
  );
  assert.equal(partsAfterAmend.length, 1);
  assert.equal(partsAfterAmend[0]?.refs.length, 2);
  assert.ok(partsAfterAmend[0]?.text.includes("120万元"));

  // 2. Cross-file numeric discrepancy explicitly attributed
  const fileA = makeClaim(
    "c-a",
    "file-a",
    "采购台账A.md",
    "fact",
    "设备采购额",
    "金额",
    "80万元",
    "设备采购额为80万元。"
  );
  const fileB = makeClaim(
    "c-b",
    "file-b",
    "财务汇总B.md",
    "fact",
    "设备采购额",
    "金额",
    "95万元",
    "设备采购额为95万元。"
  );
  const draft: LibraryDraft = {
    slot: "slot-discrepancy",
    role: "domain",
    title: "蓝杉预算",
    priority: 70,
    parts: [
      {
        key: "p-a",
        topic: "蓝杉预算",
        period: "",
        text: "记录存在差异，需核对相关依据。",
        needsSynthesis: true,
        refs: [{ record: label.id, ref: "c-a" }],
      },
      {
        key: "p-b",
        topic: "蓝杉预算",
        period: "",
        text: "记录存在差异，需核对相关依据。",
        needsSynthesis: true,
        refs: [{ record: label.id, ref: "c-b" }],
      },
    ],
  };
  const retired = new Set<string>();
  const mkOrig = (id: string, title: string, text: string): StoredOriginal => ({
    id,
    source: wsBinding.source,
    category: "workspace",
    account: "p1",
    domain: "work",
    object: title,
    origin: id,
    version: "v1",
    title,
    actor: "",
    locator: title,
    text,
    when: "2026-12-10T04:00:00.000Z",
    collected: "2026-12-10T04:00:00.000Z",
  });
  await completeParagraphs(
    [draft],
    wsBinding,
    new Map([
      ["c-a", fileA],
      ["c-b", fileB],
    ]),
    [wsBinding],
    async () => {
      throw new Error("Should synthesize locally without LLM call");
    },
    () => {},
    new Map([
      ["file-a", mkOrig("file-a", "采购台账A.md", "设备采购额为80万元。")],
      ["file-b", mkOrig("file-b", "财务汇总B.md", "设备采购额为95万元。")],
    ]),
    () => ({ paragraphs: [], hidden: new Set(), retire: retired })
  );
  assert.equal(draft.parts.length, 1);
  assert.ok(draft.parts[0]?.text.includes("口径差异"), draft.parts[0]?.text);
  assert.ok(draft.parts[0]?.text.includes("采购台账A.md") && draft.parts[0]?.text.includes("80万元"));
  assert.ok(draft.parts[0]?.text.includes("财务汇总B.md") && draft.parts[0]?.text.includes("95万元"));
  assert.equal(draft.parts[0]?.refs.length, 2);
  assert.ok(retired.has("p-b"));
});

test("P1-26: short calendar entries synthesize locally and pass verified() without false copied() deadlock", async () => {
  const calBinding: Binding = {
    source: "calendar:cal1",
    category: "calendar",
    label: "工作日历",
    account: "cal1",
    domain: "work",
    fingerprint: "b".repeat(64),
  };
  const quote = "产品周会 2026-12-16 14:00 3号会议室";
  const calClaim: StoredClaim = {
    authority: "auth-cal1",
    physical: "ev-1",
    label: {
      id: "cal-rec",
      domain: "work",
      group: "",
      topic: "产品周会",
      period: "",
    },
    evidence: {
      id: "cal-f1",
      source: calBinding.source,
      origin: "cal-orig-1",
      version: "v1",
      locator: "calendar.ics#1",
      when: "2026-12-15T01:00:00.000Z",
      actor: "",
      title: "产品周会",
      start: 0,
      end: quote.length,
      positions: ["calendar.ics#1"],
      quote,
      type: "fact",
      subject: "产品周会",
      attribute: "会议时间与地点",
      value: "2026-12-16 14:00 3号会议室",
      effective: "",
    },
  };
  const part: LibraryPart = {
    key: "cal-k1",
    topic: "产品周会",
    text: "需要结合前后文厘清产品周会。",
    needsSynthesis: true,
    refs: [{ record: "cal-rec", ref: "cal-f1" }],
  };
  const draft: LibraryDraft = {
    slot: "cal-slot",
    role: "domain",
    title: "产品周会",
    priority: 62,
    parts: [part],
  };
  await completeParagraphs(
    [draft],
    calBinding,
    new Map([["cal-f1", calClaim]]),
    [calBinding],
    async () => {
      throw new Error("Calendar short item should resolve via localMeaning");
    },
    () => {},
    new Map()
  );
  assert.equal(draft.parts[0]?.needsSynthesis, undefined);
  assert.ok(draft.parts[0]?.text.includes("产品周会"));
  assert.ok(draft.parts[0]?.text.includes("3号会议室"));
  assert.doesNotThrow(() => verified(draft.parts[0]?.text ?? "", [calClaim]));
});

test("P1-25 & P1-8: cross-channel mail + workspace receipt merge into one Matter without suppressing external reply basis, and skipped Office files surface setting hint", async () => {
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
  const ctx: Context = {
    matter: matters[0]!,
    me: { ...emptySelection, name: "陈澈", mailIds: ["m1"] },
    decisions: [],
    rulings: [],
    notes: [],
    at: "2026-12-14T04:00:00.000Z",
    coverage: [
      {
        category: "sent",
        source: "sent:m1",
        label: "已发送",
        status: "complete",
        from: "2026-12-01T00:00:00.000Z",
        until: "2026-12-14T04:00:00.000Z",
        received: 1,
        processed: 1,
        blocks: 1,
        gaps: [],
      },
    ],
  };
  assert.equal(lacksBasis(ctx, mailAsk), false, "Workspace receipt with matching 120万元 must satisfy basis");
  assert.equal(authorityFor(ctx, mailAsk), undefined, "Internal receipt alone is not an external reply");
  const jReq = JSON.parse(
    judgeRequest(ctx, { summary: "已签收但尚未回信", support: [], links: [], unknowns: [], calculations: [] })
      .input
  );
  assert.deepEqual(jReq.myRequests, [1]);
  assert.deepEqual(jReq.answered, []);
  assert.deepEqual(jReq.missing, []);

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
