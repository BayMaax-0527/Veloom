import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  emptySelection,
  PIPELINE_MAX_CALLS,
  type Authorization,
  type ReadPage,
} from "../packages/context-loom/src/core/Contracts.js";
import { fileTarget } from "../packages/context-loom/src/core/DeliveryPrimitives.js";
import { actionMaterial } from "../packages/context-loom/src/lite/ActionMaterial.js";
import { verifyDraftAmountsAgainstWorkbook } from "../packages/context-loom/src/lite/LoomDraftAmountAudit.js";
import { LoomLiteDb } from "../packages/context-loom/src/lite/LoomLiteDb.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import type { LiteFacets } from "../packages/shared/src/LoomLite.js";
import { ActionDelivery } from "../apps/desktop/src/ActionDelivery.js";
import { matchesSafePattern } from "../apps/desktop/src/CoreConnectorSession.js";
import type { DeliveryAccess } from "../apps/desktop/src/CoreDelivery.js";
import { projectBinding, readProject } from "../apps/desktop/src/CoreSources.js";
import { verifyLitePlan } from "../apps/desktop/src/LiteFile.js";
import { toLiteOriginal } from "../apps/desktop/src/LiteSources.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { noon, owner } from "./fixtures/CoreSamples.js";

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(async () => {
    await moveToSystemTrash(dir).catch(() => {});
  });
  return dir;
}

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
  mkdirSync(projDir, { recursive: true });
  mkdirSync(excludedRoot, { recursive: true });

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
  assert.equal(readPages[0]!.items.length, 2);

  const clock = Date.parse(noon);
  const store = new LoomLiteDb(join(parentDir, "loom-lite.sqlite"));
  t.after(() => store.close());
  const selection = { ...emptySelection, ...owner, projectIds: [project.id] };
  const auth: Authorization = {
    bindings: [wsBinding],
    engine: fixtureModel,
    revision: 1,
    selection,
  };
  const access: DeliveryAccess = {
    enabled: true,
    auth,
    options: { projects: [project], selection },
    excludedRoot,
  };

  store.source({
    source_id: wsBinding.source,
    category: "workspace",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
    last_synced_at: clock,
    cursor_token: JSON.stringify({ at: clock, fingerprint: wsBinding.fingerprint }),
  });
  let budgetOrigId = "";
  let memoOrigId = "";
  for (const item of readPages[0]!.items) {
    const id = store.ingest(toLiteOriginal(wsBinding, item, clock));
    if (item.title.includes("预算表")) budgetOrigId = id;
    else memoOrigId = id;
  }
  assert.ok(budgetOrigId && memoOrigId);

  const verifiedPlan = await verifyLitePlan(access, store.db, {
    id: "patch-b4",
    revision: 1,
    title: "将预算表中的预算总额更新为980万元",
    fileRef: budgetOrigId,
    intent: {
      op: "replace_text",
      before: "当前预算总额为1200万元。",
      after: "当前预算总额为980万元。",
    },
    dependencies: [{ originalId: budgetOrigId }, { originalId: memoOrigId }],
  });
  assert.equal(verifiedPlan.verified, true);
  assert.equal(verifiedPlan.preview, "− 当前预算总额为1200万元。\n+ 当前预算总额为980万元。");
  assert.ok(verifiedPlan.seal && /^[a-f0-9]{64}$/.test(verifiedPlan.seal));

  const facets: LiteFacets = {
    sensitive: "将修改原文件实质内容，请核对新旧金额。",
    filePlans: [verifiedPlan],
  };
  store.db
    .prepare(
      "INSERT INTO work_items(work_id,domain,item_kind,title,citations_json,created_at,updated_at) VALUES('work-b4','work','owner_todo','基础架构组 · 容灾演练',?,?,?)"
    )
    .run(JSON.stringify([{ originalId: budgetOrigId }, { originalId: memoOrigId }]), clock, clock);
  const cardId = store.card(
    {
      card_id: "card-b4",
      work_id: "work-b4",
      work_revision: 1,
      domain: "work",
      dedupe_key: "dedupe-b4",
      title: "基础架构组 · 容灾演练",
      prepared_summary: "财务已更正预算为980万元，需更新预算表。",
      citations_json: JSON.stringify([{ originalId: budgetOrigId }, { originalId: memoOrigId }]),
      facets_json: JSON.stringify(facets),
      card_state: "open",
    },
    clock
  );

  const mat = actionMaterial(store.db, auth, { id: cardId, revision: 1, proposal: verifiedPlan.id }, clock);
  assert.equal(mat.patch?.before, "当前预算总额为1200万元。");
  assert.equal(mat.patch?.after, "当前预算总额为980万元。");
  assert.match(mat.risk, /实质内容/);

  // Execute patch delivery end-to-end onto disk via ActionDelivery
  const runtime = {
    dataDir: parentDir,
    configStore: {
      listMailAccountsWithSecrets: async () => [],
    },
  } as unknown as MainRuntime;
  const delivery = new ActionDelivery(
    runtime,
    store.db,
    async () => access,
    () => {},
    {
      now: () => clock,
      confirm: async () => true,
      trash: async (p) => {
        await moveToSystemTrash(p).catch(() => {});
      },
    }
  );
  t.after(() => delivery.close());

  const review = await delivery.deliveryReview({ id: cardId, revision: 1, proposal: verifiedPlan.id });
  assert.equal(review.channel, "file_patch");
  const receipt = await delivery.deliveryIssue({ reviewId: review.reviewId });
  assert.equal(receipt.status, "verified");
  assert.equal(
    readFileSync(budgetFile, "utf8"),
    "# 年度预算\n\n基础架构组 2026年四季度 容灾演练。当前预算总额为980万元。\n"
  );
  await assert.rejects(
    delivery.deliveryReview({ id: cardId, revision: 1, proposal: verifiedPlan.id }),
    /重复/
  );

  // Tampered preview introducing ungrounded amount (850万元) without matching intent fails closed
  const tamperedFacets: LiteFacets = {
    ...facets,
    filePlans: [
      {
        ...verifiedPlan,
        preview: "− 当前预算总额为1200万元。\n+ 当前预算总额为850万元。",
      },
    ],
  };
  store.db
    .prepare("UPDATE work_cards SET facets_json=? WHERE card_id=?")
    .run(JSON.stringify(tamperedFacets), cardId);
  assert.throws(
    () => actionMaterial(store.db, auth, { id: cardId, revision: 1, proposal: verifiedPlan.id }, clock),
    /已变化/
  );

  // Workbook amount audit rejects ungrounded 850万元 figure against verified totals
  assert.equal(
    verifyDraftAmountsAgainstWorkbook(
      "财务已确认按850万元更新预算。",
      [
        {
          ...verifiedPlan,
          workbook: {
            source: "预算表",
            destination: "",
            row: 2,
            totals: [{ label: "预算总额(万元)", before: 1200, remaining: 980, moved: 220 }],
            cells: [],
          },
        },
      ],
      undefined,
      ["原预算总额1200万元应更正为980万元。"]
    ),
    false
  );
});

test("Barrier 5 & 3b: budget and regex safety guards stay intact", () => {
  assert.equal(PIPELINE_MAX_CALLS, 40);
  assert.equal(matchesSafePattern("(a+)+$", "aaaaaaaa"), false, "ReDoS pattern must fail closed");
  assert.equal(matchesSafePattern("[invalid", "cid_1"), false, "Invalid regex pattern must fail closed");
  assert.equal(matchesSafePattern("^[A-Za-z0-9_]+$", "cid_1"), true);
});
