import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import {
  emptySelection,
  key,
  type Binding,
  type ReadPage,
  type StoredOriginal,
} from "../packages/context-loom/src/core/Contracts.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { DeliveryJournal } from "../packages/context-loom/src/core/Delivery.js";
import { deliveryMaterial, fileTarget } from "../packages/context-loom/src/core/DeliveryMaterial.js";
import { projectActivePreviews } from "../packages/context-loom/src/core/DeliveryProjection.js";
import { Documents } from "../packages/context-loom/src/core/Documents.js";
import {
  canonicalTopicStem,
  groupObservations,
  type Claim,
  type Observation,
} from "../packages/context-loom/src/core/Evidence.js";
import { Journal } from "../packages/context-loom/src/core/Journal.js";
import { Pipeline, PIPELINE_MAX_CALLS } from "../packages/context-loom/src/core/Pipeline.js";
import {
  draftRequest,
  prioritize,
  sanitizeModelDraftOutput,
  validateDraft,
} from "../packages/context-loom/src/core/Preview.js";
import { analyze, judge } from "../packages/context-loom/src/core/Reasoning.js";
import { concisePlan } from "../packages/context-loom/src/core/Writing.js";
import { matchesSafePattern } from "../apps/desktop/src/CoreConnectorSession.js";
import { DesktopDelivery } from "../apps/desktop/src/CoreDelivery.js";
import { projectBinding, readProject } from "../apps/desktop/src/CoreSources.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { noon, original, owner, workspace } from "./fixtures/CoreSamples.js";

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const _BUNDLED_PLUGINS_DIR = resolve(process.cwd(), "plugins");

test("Barrier 4: Grounded workspace content patch succeeds end-to-end while ungrounded numbers and format-only content mutations fail closed", async (t) => {
  // 1-arg fileTarget keeps strict format-only guard
  assert.throws(() => fileTarget("− 预算1200万元\n+ 预算980万元"), /格式/);
  assert.deepEqual(fileTarget("− 预算1200万元\n+ 预算980万元", true), {
    before: "预算1200万元",
    after: "预算980万元",
  });

  const parentDir = makeTempDir(t, "veloom-dogfood-b4-");
  const projDir = join(parentDir, "workspace");
  const excludedRoot = join(parentDir, "excluded");
  const dbDir = join(parentDir, "db");
  mkdirSync(projDir, { recursive: true });
  mkdirSync(excludedRoot, { recursive: true });
  mkdirSync(dbDir, { recursive: true });

  const fileMtime = new Date("2026-12-07T04:00:00.000Z");
  const budgetFile = join(projDir, "预算表.md");
  writeFileSync(
    budgetFile,
    "# 年度预算\n\n基础架构组 2026年四季度 容灾演练。当前预算总额为1200万元。\n",
    "utf8"
  );
  utimesSync(budgetFile, fileMtime, fileMtime);
  const memoFile = join(projDir, "核定通知.md");
  writeFileSync(
    memoFile,
    "基础架构组 2026年四季度 容灾演练。财务核定同期重复统计，原预算总额1200万元应更正为980万元。陈澈，请将预算表中的预算总额更新为980万元。\n",
    "utf8"
  );
  utimesSync(memoFile, fileMtime, fileMtime);

  const project = { id: "proj-b4", name: "项目文档", path: projDir };
  const wsBinding = await projectBinding(project, "work", excludedRoot, false);
  const readPages: ReadPage[] = [];
  for await (const pg of readProject(
    wsBinding,
    project,
    noon,
    new AbortController().signal,
    [],
    excludedRoot
  )) {
    readPages.push(pg);
  }
  assert.equal(readPages[0].items.length, 2);

  const db = new CoreDatabase(dbDir);
  t.after(() => db.close());
  const clock = Date.parse(noon);
  const journal = new Journal(db, () => clock);
  const selection = { ...emptySelection, ...owner, projectIds: [project.id] };
  journal.configure(
    {
      bindings: [wsBinding],
      engine: fixtureModel,
      revision: db.auth.revision,
      selection,
    },
    db.auth.revision
  );

  const grant = journal.start(fixtureModel, db.auth.revision);
  const pipeline = new Pipeline(
    journal,
    grant,
    {
      async *read() {
        yield readPages[0];
      },
      async infer(req) {
        if (req.stage === "S1") {
          const parsed = JSON.parse(req.input) as {
            blocks: Array<{ block: number; title: string; content: string }>;
          };
          return {
            reported: fixtureModel,
            text: JSON.stringify({
              results: parsed.blocks.map((b) => {
                if (b.title.includes("预算表")) {
                  return {
                    block: b.block,
                    status: "facts",
                    reason: "",
                    claims: [
                      {
                        topic: "容灾演练",
                        period: "2026年四季度",
                        group: "基础架构组",
                        subject: "",
                        attribute: "预算总额",
                        value: "1200万元",
                        kind: "fact",
                        quote: "当前预算总额为1200万元。",
                        effective: "",
                      },
                    ],
                  };
                }
                return {
                  block: b.block,
                  status: "facts",
                  reason: "",
                  claims: [
                    {
                      topic: "容灾演练",
                      period: "2026年四季度",
                      group: "基础架构组",
                      subject: "财务",
                      attribute: "预算总额",
                      value: "980万元",
                      kind: "correction",
                      quote: "财务核定同期重复统计，原预算总额1200万元应更正为980万元。",
                      effective: "",
                    },
                    {
                      topic: "容灾演练",
                      period: "2026年四季度",
                      group: "基础架构组",
                      subject: "陈澈",
                      attribute: "文件更新",
                      value: "980万元",
                      kind: "request",
                      quote: "陈澈，请将预算表中的预算总额更新为980万元。",
                      effective: "",
                    },
                  ],
                };
              }),
            }),
          };
        }
        if (req.stage === "S2") {
          const parsedInput = JSON.parse(req.input) as {
            composition?: boolean;
            units?: Array<{ unit: number }>;
            facts?: Array<{ n: number; kind: string }>;
          };
          if (parsedInput.composition && parsedInput.units) {
            return {
              reported: fixtureModel,
              text: JSON.stringify({
                paragraphs: [
                  {
                    units: parsedInput.units.map((u) => u.unit),
                    text: "基础架构组容灾演练的预算总额起初记录为1200万元，经财务排查重复统计后订正为980万元，目前需陈澈把预算表更新为980万元。",
                  },
                ],
              }),
            };
          }
          if (parsedInput.units) {
            return {
              reported: fixtureModel,
              text: JSON.stringify({
                paragraphs: parsedInput.units.map((u) => ({
                  unit: u.unit,
                  text: "基础架构组容灾演练预算经财务核定由1200万元订正为980万元，需陈澈同步更新预算表。",
                })),
              }),
            };
          }
          const s2Facts = parsedInput.facts!;
          const nFact = s2Facts.find((f) => f.kind === "fact")!.n;
          const nCorr = s2Facts.find((f) => f.kind === "correction")!.n;
          const nReq = s2Facts.find((f) => f.kind === "request")!.n;
          return {
            reported: fixtureModel,
            text: JSON.stringify({
              summary: "财务核定原预算总额1200万元有误，更正为980万元，待更新预算表。",
              refs: [1, 2, 3],
              links: [
                {
                  left: nFact,
                  right: nCorr,
                  relation: "correction",
                  why: "财务核定原值重复统计，更正为980万元",
                },
                { left: nCorr, right: nReq, relation: "sequence", why: "按核定值更新预算表" },
              ],
              unknowns: [],
              calculations: [{ label: "预算核减差额", op: "difference", left: nFact, right: nCorr }],
            }),
          };
        }
        if (req.stage === "S3") {
          const idxFile = (
            JSON.parse(req.input) as { facts: Array<{ n: number; title: string }> }
          ).facts.find((f) => f.title.includes("预算表"))!.n;
          const idxReq = (JSON.parse(req.input) as { myRequests: number[] }).myRequests[0];
          return {
            reported: fixtureModel,
            text: JSON.stringify({
              conclusion: "财务已更正预算为980万元，需更新预算表。",
              refs: [1, 2, 3],
              reasons: [],
              actions: [
                {
                  kind: "patch",
                  title: "将预算表中的预算总额更新为980万元",
                  why: "财务已核定更正为980万元",
                  request: idxReq,
                  refs: [1, 2, 3],
                  target: idxFile,
                  due: "",
                  priority: "high",
                  options: [],
                  cost: "low",
                  risk: "",
                },
              ],
            }),
          };
        }
        if (req.stage === "S4") {
          return {
            reported: fixtureModel,
            text: JSON.stringify({
              body: "",
              before: "当前预算总额为1200万元。",
              after: "当前预算总额为980万元。",
              risk: "",
            }),
          };
        }
        throw new Error(`Unexpected stage ${req.stage}`);
      },
      async check() {},
      progress() {},
    },
    new AbortController().signal
  );

  const progress = await pipeline.execute();
  assert.equal(progress.status, "completed", `Pipeline issues: ${progress.issues.join("; ")}`);

  const docs = new Documents(journal).list();
  assert.equal(docs.length, 1);
  const patchProp = docs[0].proposals.find((p) => p.kind === "patch")!;
  assert.ok(patchProp, "Grounded workspace content patch proposal must be generated");
  assert.equal(patchProp.state, "preview");
  assert.equal(patchProp.body, "− 当前预算总额为1200万元。\n+ 当前预算总额为980万元。");
  assert.match(patchProp.risk, /实质内容/);

  const mat = deliveryMaterial(journal, {
    id: docs[0].id,
    revision: docs[0].revision,
    proposal: patchProp.id,
  });
  assert.deepEqual(mat.patch, {
    before: "当前预算总额为1200万元。",
    after: "当前预算总额为980万元。",
  });

  // Execute patch delivery end-to-end onto disk
  const deliveryJournal = new DeliveryJournal(journal);
  const desktopDelivery = new DesktopDelivery(
    {
      dataDir: parentDir,
      configStore: {
        listMailAccountsWithSecrets: async () => [],
      },
    },
    { call: async (_op, cmd) => deliveryJournal.handle(cmd) },
    async () => ({
      enabled: true,
      auth: db.auth,
      options: { projects: [project], selection },
      excludedRoot,
    }),
    async () => true,
    () => {},
    {
      now: () => clock,
      trash: async (p) => rmSync(p, { recursive: true, force: true }),
    }
  );
  t.after(() => desktopDelivery.close());

  const review = await desktopDelivery.deliveryReview({
    id: docs[0].id,
    revision: docs[0].revision,
    proposal: patchProp.id,
  });
  const receipt = await desktopDelivery.deliveryIssue({ reviewId: review.reviewId });
  assert.equal(receipt.status, "verified");
  assert.equal(
    readFileSync(budgetFile, "utf8"),
    "# 年度预算\n\n基础架构组 2026年四季度 容灾演练。当前预算总额为980万元。\n"
  );
  assert.equal(projectActivePreviews(db, docs)[0].proposals.length, 0);

  // Also verify S4 validateDraft rejects ungrounded number on content patch
  const mkObs = (quote: string, kind: Claim["kind"], title: string, subject = ""): Observation => {
    const id = key(title, quote);
    const o: StoredOriginal = {
      ...original(quote, title, { when: noon }),
      ...workspace,
      collected: noon,
      id,
    };
    const claim: Claim = {
      topic: "容灾演练",
      period: "2026年四季度",
      group: "基础架构组",
      subject,
      attribute: "预算",
      value: quote,
      kind,
      quote,
      effective: "",
      start: 0,
      end: quote.length,
    };
    return {
      original: o,
      claim,
      alternatives: [id],
      view: {
        ...claim,
        id,
        origin: id,
        source: o.source,
        type: kind,
        version: o.version,
        actor: "",
        when: noon,
        title: o.title,
        locator: o.locator,
        positions: [o.locator],
      },
    };
  };
  const fFile = mkObs("当前预算总额为1200万元。", "fact", "预算表.md");
  const fReqContent = mkObs("陈澈，请将预算表中的预算总额更新为980万元。", "request", "通知.md", "陈澈");
  const contentCtx = {
    matter: {
      id: "m-test",
      topic: "容灾演练",
      period: "2026年四季度",
      group: "基础架构组",
      facts: [fFile, fReqContent],
    },
    me: owner,
    decisions: [],
    rulings: [],
    notes: [],
    at: noon,
    coverage: [],
  };
  const contentAnalysis = analyze(contentCtx, {
    summary: "要求将预算总额更新为980万元。",
    refs: [1, 2],
    links: [{ left: 1, right: 2, relation: "sequence", why: "更新要求" }],
    unknowns: [],
    calculations: [],
  });
  const contentJudgment = judge(contentCtx, contentAnalysis, {
    conclusion: "需更新预算表。",
    refs: [1, 2],
    reasons: [],
    actions: [
      {
        kind: "patch",
        title: "更新预算表为980万元",
        why: "按通知更新",
        request: 2,
        refs: [1, 2],
        target: 1,
        due: "",
        priority: "high",
        options: [],
        cost: "low",
        risk: "",
      },
    ],
  });
  const [contentIntent] = prioritize(contentCtx, contentAnalysis, contentJudgment);
  assert.match(draftRequest(contentCtx, contentAnalysis, contentIntent).system, /局部内容更新/);
  assert.throws(
    () =>
      validateDraft(
        contentCtx,
        contentIntent,
        {
          body: "",
          before: "当前预算总额为1200万元。",
          after: "当前预算总额为850万元。",
          risk: "",
        },
        contentAnalysis
      ),
    /数字|数量/
  );
});

test("Barrier 5 & 3b: canonicalTopicStem merges cross-source topic variants, concisePlan merges multi-line wrapped sections, and budget/safety guards stay intact", () => {
  assert.equal(PIPELINE_MAX_CALLS, 40);
  assert.equal(matchesSafePattern("(a+)+$", "aaaaaaaa"), false, "ReDoS pattern must fail closed");
  assert.equal(matchesSafePattern("[invalid", "cid_1"), false, "Invalid regex pattern must fail closed");
  assert.equal(matchesSafePattern("^[A-Za-z0-9_]+$", "cid_1"), true);
  assert.deepEqual(sanitizeModelDraftOutput({ body: "王总：\n收到，我会按此口径整理。\n祝好" }, "draft"), {
    body: "收到，按此口径整理。",
  });
  assert.equal(canonicalTopicStem("容灾演练方案"), "容灾演练");
  assert.equal(canonicalTopicStem("容灾演练会议纪要"), "容灾演练");
  assert.equal(canonicalTopicStem("容灾演练进展"), "容灾演练");
  assert.equal(
    canonicalTopicStem("项目方案"),
    "项目方案",
    "Short 2-char generic stems must not over-collapse"
  );

  const makeFact = (
    category: Binding["category"],
    source: string,
    origin: string,
    grp: string,
    per: string,
    topic: string,
    quote: string
  ): Observation => {
    const id = key(source, origin, quote);
    const o: StoredOriginal = {
      ...original(quote, origin, { when: noon }),
      source,
      category,
      account: "acc1",
      domain: "work",
      collected: noon,
      id,
    };
    const claim: Claim = {
      group: grp,
      period: per,
      topic,
      subject: "",
      attribute: "进展",
      value: quote,
      kind: "fact",
      quote,
      effective: "",
      start: 0,
      end: quote.length,
    };
    return {
      original: o,
      claim,
      alternatives: [id],
      view: {
        ...claim,
        id,
        origin: id,
        source,
        type: "fact",
        version: o.version,
        actor: "",
        when: noon,
        title: o.title,
        locator: o.locator,
        positions: [o.locator],
      },
    };
  };

  // Cross-source with partial scope + different doc suffixes
  const docObs = makeFact(
    "workspace",
    "workspace:w1",
    "容灾演练方案.md",
    "基础架构组",
    "2026Q4",
    "容灾演练方案",
    "容灾演练方案初稿已完成。"
  );
  const mailObs = makeFact(
    "mail",
    "mail:m1",
    "msg-1",
    "基础架构组",
    "",
    "容灾演练会议纪要",
    "容灾演练会议纪要确认压测窗口。"
  );
  const cliObs = makeFact(
    "cli",
    "cli:c1",
    "chat-1",
    "",
    "",
    "容灾演练进展",
    "容灾演练进展：主备切换耗时30秒。"
  );
  const groupedScoped = groupObservations([docObs, mailObs, cliObs]);
  assert.equal(
    groupedScoped.length,
    1,
    "Cross-source observations sharing canonical stem must merge into 1 Matter"
  );
  assert.equal(groupedScoped[0].facts.length, 3);
  assert.equal(groupedScoped[0].group, "基础架构组");
  assert.equal(groupedScoped[0].period, "2026Q4");

  // Unscoped workspace + CLI observation sharing specific 4+ char topic stem
  const unscopedDoc = makeFact(
    "workspace",
    "workspace:w1",
    "订单中心迁移方案.md",
    "",
    "",
    "订单中心迁移方案",
    "订单中心迁移方案定于周五评审。"
  );
  const unscopedCli = makeFact(
    "cli",
    "cli:c1",
    "chat-2",
    "",
    "",
    "订单中心迁移",
    "订单中心迁移压测脚本已准备。"
  );
  const groupedUnscoped = groupObservations([unscopedDoc, unscopedCli]);
  assert.equal(
    groupedUnscoped.length,
    1,
    "Unscoped workspace + CLI connector sharing >=4-char topic stem must cluster"
  );
  assert.equal(groupedUnscoped[0].facts.length, 2);

  // Multi-line wrapped 4-section LLM plan output normalizes cleanly in concisePlan
  const wrappedPlan = [
    "**目标**：完成容灾演练方案汇总与压测复核",
    "**路径**：",
    "- 核对主备切换耗时与网关错误率",
    "- 汇总各服务负责人反馈后更新台账",
    "**待确认**：压测窗口是否避开周五晚高峰",
    "**风险**：部分下游服务尚未提供回滚预案",
  ].join("\n");
  const normalizedPlan = concisePlan(wrappedPlan);
  assert.equal(normalizedPlan.split("\n").length, 4);
  assert.equal(
    normalizedPlan,
    [
      "目标　完成容灾演练方案汇总与压测复核",
      "路径　核对主备切换耗时与网关错误率；汇总各服务负责人反馈后更新台账",
      "需决定　压测窗口是否避开周五晚高峰",
      "风险　部分下游服务尚未提供回滚预案",
    ].join("\n")
  );
});
