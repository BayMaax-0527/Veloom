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
import { outputProof } from "../packages/context-loom/src/core/Duties.js";
import { Documents } from "../packages/context-loom/src/core/Documents.js";
import {
  canonicalTopicStem,
  groupObservations,
  type Claim,
  type Observation,
} from "../packages/context-loom/src/core/Evidence.js";
import { Journal } from "../packages/context-loom/src/core/Journal.js";
import { Pipeline, PIPELINE_MAX_CALLS } from "../packages/context-loom/src/core/Pipeline.js";
import { matchesSafePattern } from "../apps/desktop/src/CoreConnectorSession.js";
import { DesktopDelivery } from "../apps/desktop/src/CoreDelivery.js";
import { projectBinding, readProject } from "../apps/desktop/src/CoreSources.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { noon, original, owner } from "./fixtures/CoreSamples.js";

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
            origins: Array<{ id: string; title: string; content: string }>;
          };
          const budgetOrig = parsed.origins.find((o) => o.title.includes("预算表"))!;
          const memoOrig = parsed.origins.find((o) => !o.title.includes("预算表"))!;
          return {
            reported: fixtureModel,
            text: JSON.stringify({
              documents: [
                {
                  title: "基础架构组 · 容灾演练",
                  topic: "容灾演练",
                  group: "基础架构组",
                  role: "matter",
                  paragraphs: [
                    {
                      text: "预算表当前载明2026年四季度容灾演练预算总额为1200万元。",
                      kind: "fact",
                      originIds: [budgetOrig.id],
                      quote: "当前预算总额为1200万元。",
                      subject: "",
                      attribute: "预算总额",
                      value: "1200万元",
                      effective: "",
                    },
                    {
                      text: "财务核定同期重复统计，原预算总额1200万元应更正为980万元。",
                      kind: "correction",
                      originIds: [memoOrig.id],
                      quote: "财务核定同期重复统计，原预算总额1200万元应更正为980万元。",
                      subject: "财务",
                      attribute: "预算总额",
                      value: "980万元",
                      effective: "",
                    },
                    {
                      text: "通知请陈澈将预算表中的预算总额更新为980万元。",
                      kind: "request",
                      originIds: [memoOrig.id],
                      quote: "陈澈，请将预算表中的预算总额更新为980万元。",
                      subject: "陈澈",
                      attribute: "文件更新",
                      value: "980万元",
                      effective: "",
                    },
                  ],
                },
              ],
              matters: [
                {
                  topic: "容灾演练",
                  title: "基础架构组 · 容灾演练",
                  summary: "财务核定预算总额更正为980万元，需更新预算表。",
                  status: "active",
                  participants: ["陈澈", "财务"],
                  originIds: [budgetOrig.id, memoOrig.id],
                },
              ],
              ignoredOrigins: [],
            }),
          };
        }
        if (req.stage === "S2") {
          const parsed = JSON.parse(req.input) as {
            documents: Array<{ paragraphs: Array<{ id: string; text: string }> }>;
          };
          const paras = parsed.documents.flatMap((d) => d.paragraphs);
          const pids = paras.map((p) => p.id);
          return {
            reported: fixtureModel,
            text: JSON.stringify({
              matters: [
                {
                  topic: "容灾演练",
                  title: "基础架构组 · 容灾演练",
                  group: "基础架构组",
                  period: "2026年四季度",
                  summary: "财务核定原预算总额1200万元有误，更正为980万元，待更新预算表。",
                  conclusion: "财务已更正预算为980万元，需更新预算表。",
                  status: "active",
                  participants: ["陈澈", "财务"],
                  paragraphIds: pids,
                  links:
                    pids.length >= 3
                      ? [
                          {
                            left: pids[0]!,
                            right: pids[1]!,
                            relation: "correction",
                            why: "财务核定原值重复统计，更正为980万元",
                          },
                          {
                            left: pids[1]!,
                            right: pids[2]!,
                            relation: "sequence",
                            why: "按核定值更新预算表",
                          },
                        ]
                      : [],
                  unknowns: [],
                  risk: "",
                  insights: [],
                  proposals: [
                    {
                      kind: "patch",
                      title: "将预算表中的预算总额更新为980万元",
                      why: "财务已核定更正为980万元",
                      due: "",
                      priority: "high",
                      paragraphIds: pids,
                      target: "预算表.md",
                      risk: "将修改原文件实质内容，请核对新旧金额。",
                      options: [],
                      body: "",
                      before: "当前预算总额为1200万元。",
                      after: "当前预算总额为980万元。",
                    },
                  ],
                },
              ],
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

  // Also verify deliveryMaterial fails closed if a content patch introduces an ungrounded number (850万元)
  const badBody = "− 当前预算总额为1200万元。\n+ 当前预算总额为850万元。";
  const badDoc = {
    ...docs[0],
    proposals: docs[0].proposals.map((p) => (p.id === patchProp.id ? { ...p, body: badBody } : p)),
  };
  db.run("UPDATE matters SET data=? WHERE id=?", JSON.stringify(badDoc), docs[0].id);
  const badProp = badDoc.proposals.find((p) => p.id === patchProp.id)!;
  db.run(
    "UPDATE duty_outputs SET data=?, proof=? WHERE id=?",
    JSON.stringify(badProp),
    outputProof(badProp),
    patchProp.id
  );
  assert.throws(
    () =>
      deliveryMaterial(journal, {
        id: docs[0].id,
        revision: docs[0].revision,
        proposal: patchProp.id,
      }),
    /依据|数字|数量|850/
  );
});

test("Barrier 5 & 3b: canonicalTopicStem merges cross-source topic variants and budget/safety guards stay intact", () => {
  assert.equal(PIPELINE_MAX_CALLS, 40);
  assert.equal(matchesSafePattern("(a+)+$", "aaaaaaaa"), false, "ReDoS pattern must fail closed");
  assert.equal(matchesSafePattern("[invalid", "cid_1"), false, "Invalid regex pattern must fail closed");
  assert.equal(matchesSafePattern("^[A-Za-z0-9_]+$", "cid_1"), true);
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
});
