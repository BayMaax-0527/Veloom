import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ConfigStore } from "@veloom/config-store";
import { personalSkillReview, personalSkillSave } from "@veloom/shared/PersonalSkillSchemas.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type { PersonalSkillReviewDecision, StreamEvent } from "@veloom/shared/Types.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { preparePersonalSkillDraft, type RehearseFiles } from "../apps/desktop/src/PersonalSkillDraft.js";
import { SessionScratchWorkspace } from "../apps/desktop/src/SessionScratchWorkspace.js";

const hook = registerHooks({
  resolve(specifier, ctx, next) {
    if (specifier !== "electron") return next(specifier, ctx);
    return {
      shortCircuit: true,
      url:
        "data:text/javascript," +
        encodeURIComponent(
          "export const net={},app={isReady:()=>false,getLocale:()=> 'zh-CN'},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={},nativeTheme={},session={},safeStorage={},screen={},nativeImage={},protocol={};export class Notification{static isSupported(){return false;}}"
        ),
    };
  },
});
const { editedReviewPrompt, executeSavePersonalSkillTool, resolvePendingPersonalSkillReview } = await import(
  "../apps/desktop/src/PersonalSkillTool.js"
);
const { prepareReplicationTurn } = await import("../apps/desktop/src/ReplicationTurn.js");
await import("../apps/desktop/src/MainRuntimeWorkspace.js");
hook.deregister();

type Request = Extract<StreamEvent, { type: "personal_skill_review_request" }>;
async function reviewHarness(
  t: TestContext,
  popup = false,
  rehearse?: import("../apps/desktop/src/PersonalSkillDraft.js").ReviewContext["rehearse"]
) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "VeloomReview")));
  t.after(() => moveToSystemTrash(home).catch(() => {}));
  const configStore = new ConfigStore(join(home, "settings"), join(home, "bundled"));
  const requests: Request[] = [];
  const windows: string[] = [];
  const refreshed: string[] = [];
  const win = (which: string) => ({
    isDestroyed: () => false,
    isVisible: () => which === "popup" || !popup,
    once: () => {},
    off: () => {},
    webContents: {
      isDestroyed: () => false,
      send: (_c: string, event: StreamEvent) => {
        if (event.type === "personal_skill_review_resolved" && event.saved) refreshed.push(which);
        if (event.type === "personal_skill_review_request") {
          requests.push(event);
          windows.push(which);
        }
      },
    },
  });
  const rt = {
    configStore,
    mainWindow: win("main"),
    loomiPopup: win("popup"),
    loomCore: { isPopupLoomiSession: (id: string) => id === "loomi:popup" },
    portableRuntimeService: { scratch: new SessionScratchWorkspace(home) },
  } as unknown as MainRuntime;
  let finished = 0;
  const submit = (args: Record<string, unknown>, runId = "first", skillId?: string, signal?: AbortSignal) =>
    executeSavePersonalSkillTool(
      rt,
      args,
      signal,
      skillId ? { mode: "replay", skillId } : { mode: "replicate" },
      () => finished++,
      { sessionId: popup ? "loomi:popup" : "main", runId, loomi: popup, rehearse }
    );
  const review = async (index: number) => {
    const limit = AbortSignal.timeout(5000);
    while (!requests[index]) {
      limit.throwIfAborted();
      await new Promise((r) => setTimeout(r, 10));
    }
    return requests[index];
  };
  const decide = (req: Request, decision: PersonalSkillReviewDecision, other = false) =>
    resolvePendingPersonalSkillReview(
      rt,
      req.requestId,
      personalSkillReview.parse(decision),
      (popup !== other ? rt.loomiPopup : rt.mainWindow)!.webContents
    );
  return { rt, requests, submit, review, decide, windows, refreshed, finished: () => finished };
}

function generated(primaryFile = "sample.xlsx", outputText = "checked") {
  return { files: [primaryFile], primaryFile, outputText };
}
const meta = {
  name: "总部 月结",
  description: "按归属部门核对内部交易",
  stepsMarkdown: "先认领源文件，按期间和归属部门分组，扣除内部交易，再核对分部。",
  targetFormat: "xlsx",
};
test("分四批提交超过 512 KiB 的复刻技能只审阅一次，跨任务隔离，编辑单片并原位重审", async (t) => {
  const f = await reviewHarness(t, false, async () => generated());
  const shards = Array.from({ length: 16 }, (_, i) => ({
    name: i === 0 ? "parameters" : "s" + i,
    contentMarkdown: "账".repeat(14 * 1024) + String(i),
  }));
  assert.ok(Buffer.byteLength(JSON.stringify(shards)) > 512 * 1024);
  for (let i = 0; i < 4; i++) {
    const result = await f.submit({
      ...(i === 0 ? meta : {}),
      shards: shards.slice(i * 4, i * 4 + 4),
      stageOnly: true,
    });
    assert.ok(!result.isError, result.outputText);
  }
  assert.equal(f.requests.length, 0);
  assert.equal(f.finished(), 0);
  assert.equal((await f.submit({}, "another")).isError, true);
  assert.ok(JSON.parse((await f.submit({})).outputText).rehearsal.primaryFile);
  const saved = f.submit({});
  const req = await f.review(0);
  assert.deepEqual(req.draft.shards, shards);
  assert.equal((await f.decide(req, { approved: true }, true)).ok, false);
  const approved = await f.decide(req, {
    approved: true,
    shards: [{ name: "s1", contentMarkdown: "按单据归属部门抵销" }],
  });
  assert.ok(approved.ok, approved.error);
  assert.equal((await saved).isError, undefined);
  const { id } = JSON.parse((await f.submit({})).outputText);
  assert.ok(id);
  assert.equal(f.requests.length, 1);
  assert.equal(f.finished(), 1);
  const original = await f.rt.configStore.readPersonalSkill(id);
  assert.equal(original.shards?.[1].contentMarkdown, "按单据归属部门抵销");
  assert.equal(original.shards?.length, 16);
  assert.equal((await f.decide(req, { approved: true })).ok, false);
  const updated = f.submit(
    { mode: "update", shards: [{ name: "s1", contentMarkdown: "按实际金额抵销" }] },
    "second",
    id
  );
  const update = await f.review(1);
  assert.equal(update.draft.bodyChanged, false);
  assert.deepEqual(update.draft.changedShards, ["s1"]);
  assert.equal(update.draft.targetFormat, "xlsx");
  assert.equal((await f.decide(update, { approved: true, body: "/Users/fixture/secret" })).ok, false);
  assert.deepEqual(await f.rt.configStore.readPersonalSkill(id), original);
  assert.equal((await f.decide(update, { approved: true })).ok, true);
  await updated;
  const fresh = await f.rt.configStore.readPersonalSkill(id);
  assert.equal(fresh.rawMarkdown, original.rawMarkdown);
  assert.deepEqual(
    fresh.shards,
    shards.map((part, i) => (i === 1 ? { name: "s1", contentMarkdown: "按实际金额抵销" } : part))
  );
  const canceled = f.submit({ mode: "update", removeShards: ["s1"] }, "third", id);
  const deletion = await f.review(2);
  assert.deepEqual(deletion.draft.removeShards, ["s1"]);
  assert.ok((await f.decide(deletion, { approved: false })).ok);
  await canceled;
  assert.deepEqual(await f.rt.configStore.readPersonalSkill(id), fresh);
});

test("主窗口隐藏时由 Loomi 浮窗审阅，终止后原卡片失效，分批修改不丢失", async (t) => {
  const f = await reviewHarness(t, true, async () => generated());
  const changes = ["source", "amount", "parameters", "audit"].map((name) => ({
    name,
    contentMarkdown: name,
  }));
  const stages = await Promise.all(changes.map((part) => f.submit({ shards: [part], stageOnly: true })));
  for (const a of stages) assert.ok(!a.isError, a.outputText);
  const controller = new AbortController();
  await f.submit(meta);
  const first = f.submit({}, "first", undefined, controller.signal);
  const req = await f.review(0);
  assert.equal(f.rt.loomiSkillReviewOpen, true);
  assert.deepEqual(f.windows, ["popup"]);
  assert.deepEqual(
    new Set(req.draft.shards?.map((part) => part.name)),
    new Set(changes.map((part) => part.name))
  );
  controller.abort();
  await first;
  assert.equal(f.rt.loomiSkillReviewOpen, false);
  assert.equal((await f.decide(req, { approved: true })).ok, false);
  await f.submit({ ...meta, shards: changes }, "next");
  const again = f.submit({}, "next");
  const approved = await f.decide(await f.review(1), { approved: true });
  assert.ok(approved.skill, approved.error);
  await again;
  assert.deepEqual(f.refreshed, ["popup", "main"]);
  assert.deepEqual(f.windows, ["popup", "popup"]);
  assert.deepEqual((await f.rt.configStore.readPersonalSkill(approved.skill.id)).shards, changes);
});

test("工具和两处 IPC 按 UTF-8 计算容量，拒绝越界标识", async (t) => {
  const f = await reviewHarness(t);
  const exact = { name: "ok", contentMarkdown: "华".repeat(16384) };
  const valid = { name: "n", description: "d", body: "a".repeat(65536), shards: [exact] };
  assert.ok(personalSkillSave.safeParse(valid).success);
  for (const part of [
    { ...exact, contentMarkdown: exact.contentMarkdown + "b" },
    { ...exact, name: "../evil.md" },
  ]) {
    assert.equal((await f.submit({ ...meta, shards: [part] })).isError, true);
    assert.equal(personalSkillSave.safeParse({ ...valid, shards: [part] }).success, false);
    assert.equal(personalSkillReview.safeParse({ approved: true, shards: [part] }).success, false);
  }
  assert.equal(f.requests.length, 0);
});

test("name isolation: a reference update cannot convert the only ordinary skill into a reference", async (t) => {
  const { rt } = await reviewHarness(t);
  const { name, description, stepsMarkdown: body } = meta;
  const normal = await rt.configStore.savePersonalSkill({ name, description, body });
  const update = { mode: "update", name, description: "存货统计", referenceMarkdown: "|成本|入库金额|" };
  await assert.rejects(preparePersonalSkillDraft(rt, update));
  await assert.rejects(
    preparePersonalSkillDraft(rt, { mode: "update", name, description }, { mode: "replicate" })
  );
  await assert.rejects(preparePersonalSkillDraft(rt, { ...update, overwriteManagedId: normal.id }));
  const untouched = await rt.configStore.readPersonalSkill(normal.id);
  assert.equal(untouched.body, body);
  assert.equal(untouched.skill.kind, undefined);
});

test("name isolation: update by name binds the intended kind after combining staged edits", async (t) => {
  const f = await reviewHarness(t);
  const { name, description, stepsMarkdown: body } = meta;
  const normal = await f.rt.configStore.savePersonalSkill({ name, description, body });
  const reference = await f.rt.configStore.savePersonalSkill({
    name,
    description,
    kind: "replication",
    body: "|期末|上期结余加本期净入|",
  });
  const update = { mode: "update", name, description: "仓储口径" };
  await assert.rejects(preparePersonalSkillDraft(f.rt, update));
  const actual = await preparePersonalSkillDraft(f.rt, { ...update, stepsMarkdown: body });
  assert.ok("overwriteManagedId" in actual);
  assert.equal(actual.overwriteManagedId, normal.id);
  const learning = { sessionId: "main", runId: "another" };
  const partial = await preparePersonalSkillDraft(f.rt, update, { mode: "replicate" }, learning);
  assert.ok("staged" in partial && !partial.rehearsal);
  const trial = await preparePersonalSkillDraft(
    f.rt,
    { parametersMarkdown: "金额以元计" },
    { mode: "replicate" },
    {
      ...learning,
      rehearse: async (draft) => {
        assert.equal(draft.overwriteManagedId, reference.id);
        return generated();
      },
    }
  );
  assert.ok("staged" in trial && trial.rehearsal);
  const active = await preparePersonalSkillDraft(f.rt, update, { mode: "replay", skillId: reference.id });
  assert.ok("overwriteManagedId" in active);
  assert.equal(active.overwriteManagedId, reference.id);
  const context = { sessionId: "main", runId: "partial" };
  await preparePersonalSkillDraft(f.rt, { kind: "replication", stageOnly: true }, undefined, context);
  const submitted = executeSavePersonalSkillTool(f.rt, update, undefined, undefined, undefined, context);
  const req = await f.review(0);
  assert.equal(req.draft.overwriteManagedId, reference.id);
  assert.equal(req.draft.body, "|期末|上期结余加本期净入|");
  assert.ok((await f.decide(req, { approved: true })).ok);
  await submitted;
  assert.equal(
    (await f.rt.configStore.readPersonalSkill(reference.id)).skill.description,
    update.description
  );
  assert.equal((await f.rt.configStore.readPersonalSkill(normal.id)).skill.description, description);
});

test("completed replay can update a unique personal skill by name without asking for internal IDs", async (t) => {
  const f = await reviewHarness(t, false, async () => generated());
  const shards = ["source", "policy", "parameters", "audit"].map((name) => ({ name, contentMarkdown: name }));
  await f.submit({ ...meta, shards });
  const creating = f.submit({});
  const saved = await f.decide(await f.review(0), { approved: true });
  await creating;
  assert.ok(saved.skill);
  const replacement = { name: "policy", contentMarkdown: "按发生值，负数保留符号。" };
  const submitted = executeSavePersonalSkillTool(f.rt, {
    mode: "update",
    name: meta.name,
    shards: [replacement],
  });
  const req = await f.review(1);
  assert.equal(req.draft.overwriteManagedId, saved.skill.id);
  assert.deepEqual(req.draft.changedShards, ["policy"]);
  assert.ok((await f.decide(req, { approved: true })).ok);
  await submitted;
  assert.deepEqual((await f.rt.configStore.readPersonalSkill(saved.skill.id)).shards, [
    shards[0],
    replacement,
    shards[2],
    shards[3],
  ]);
});

test("a candidate without a generated file cannot pass, metadata needs no rerun and edited rules are verified", async (t) => {
  const generations: string[] = [];
  const f = await reviewHarness(t, false, async (draft, files) => {
    generations.push(draft.body);
    assert.deepEqual(files.sources, ["input.xlsx"]);
    return generations.length === 1 ? { files: [], outputText: "interrupted" } : generated("fresh.xlsx");
  });
  const first = await f.submit({
    ...meta,
    stepsMarkdown: "900",
    parametersMarkdown: "金额 0.00",
    rehearse: { sources: ["input.xlsx"] },
  });
  assert.deepEqual(JSON.parse(first.outputText).rehearsal.files, []);
  assert.equal(f.requests.length, 0);
  assert.equal(JSON.parse((await f.submit({ stepsMarkdown: meta.stepsMarkdown })).outputText).staged, true);
  assert.equal(f.requests.length, 0);
  const saving = f.submit({ description: "月度核对" });
  const req = await f.review(0);
  assert.deepEqual(generations, ["900", meta.stepsMarkdown]);
  const edit = meta.stepsMarkdown + "负值冲回。";
  const accepted = await f.decide(req, { approved: true, body: edit });
  const check = JSON.parse((await saving).outputText);
  assert.ok(accepted.ok);
  assert.equal(accepted.skill, undefined);
  assert.deepEqual(check.rehearsal.files, ["fresh.xlsx"]);
  assert.equal(f.finished(), 0);
  assert.deepEqual(await f.rt.configStore.listManagedPersonalSkills(), []);
  const final = JSON.parse((await f.submit({})).outputText);
  assert.ok(final.ok);
  assert.deepEqual(generations, ["900", meta.stepsMarkdown, edit]);
  assert.equal((await f.rt.configStore.readPersonalSkill(final.id)).body, edit);
  assert.equal(f.finished(), 1);
  assert.equal(f.requests.length, 1);
});

test("description-only edits leave the independently generated candidate intact", async (t) => {
  let runs = 0;
  const f = await reviewHarness(t, true, async () => generated(String(++runs) + ".xlsx"));
  const staged = await f.submit({ ...meta, parametersMarkdown: "金额 0.00" });
  assert.equal(JSON.parse(staged.outputText).staged, true);
  const save = f.submit({});
  const answer = await f.decide(await f.review(0), { approved: true, description: "另一句说明" });
  assert.ok(answer.skill);
  await save;
  assert.equal(runs, 1);
});

test("a hidden interactive window can finish rehearsal and retain its one review without granting save", async (t) => {
  const f = await reviewHarness(t, false, async (draft) => generated("report.xlsx", draft.body));
  f.rt.mainWindow!.isVisible = () => false;
  const result = await f.submit({
    name: "收入月结",
    description: "各部门的净收入",
    targetFormat: "xlsx",
    referenceMarkdown: "|指标|口径|\n|---|---|\n|净收入|收入减逐笔抵销|",
    parametersMarkdown: "金额 0.00",
    rehearse: {},
  });
  assert.equal(JSON.parse(result.outputText).rehearsal.files[0], "report.xlsx");
  assert.equal(f.requests.length, 0);
  const done = f.submit({});
  const review = await f.review(0);
  assert.equal(review.draft.kind, "replication");
  assert.deepEqual(await f.rt.configStore.listManagedPersonalSkills(), []);
  const accepted = await f.decide(review, { approved: true });
  await done;
  assert.equal(f.requests.length, 1);
  assert.ok(accepted.skill?.path.endsWith("REFERENCE.md"));
});

test("Loomi hands the reviewed revision and its new output to the next round, scoped to one goal", async (t) => {
  const f = await reviewHarness(t, true, async (draft) =>
    generated(draft.body === "本期按单号去重" ? "reviewed.xlsx" : "initial.xlsx")
  );
  await f.submit({ ...meta, parametersMarkdown: "金额 0.00", rehearse: {} });
  const save = f.submit({});
  await f.decide(await f.review(0), { approved: true, body: "本期按单号去重" });
  const { next } = JSON.parse((await save).outputText);
  const binding = { mode: "replicate" } as const;
  const resume = async (id: string) => {
    const goal = { id, status: "active", activation: "armed", replication: binding, revision: 2 };
    Object.assign(f.rt, { goalDriver: { getGoal: () => goal } });
    return (
      await prepareReplicationTurn(
        f.rt,
        "loomi:popup",
        tmpdir(),
        "继续",
        binding,
        () => new Map(),
        undefined,
        new AbortController().signal
      )
    ).prompt;
  };
  assert.match(next, /用户已修改.*确认/);
  assert.match(next, /核心复刻逻辑/);
  assert.match(next, /reviewed\.xlsx/);
  assert.doesNotMatch(next, /initial\.xlsx/);
  assert.ok((await resume("first")).includes(next));
  assert.ok(!(await resume("other")).includes(next));
  const result = JSON.parse((await f.submit({})).outputText);
  assert.equal((await f.rt.configStore.readPersonalSkill(result.id)).body, "本期按单号去重");
  assert.equal(f.requests.length, 1);
  assert.ok(!(await resume("first")).includes(next));
});

test("approval of an edited parameter table does not cover a later model change", async (t) => {
  const f = await reviewHarness(t, true, async () => generated());
  await f.submit({ ...meta, parametersMarkdown: "金额 0.00" });
  const initial = f.submit({});
  const first = await f.review(0);
  assert.ok((await f.decide(first, { approved: true, body: "按入账日归属" })).ok);
  await initial;
  await f.submit({ referenceMarkdown: "按发货日归属" });
  const second = f.submit({});
  assert.equal((await f.review(1)).draft.body, "按发货日归属");
  assert.deepEqual(await f.rt.configStore.listManagedPersonalSkills(), []);
  await f.decide(f.requests[1], { approved: false });
  await second;
  assert.equal(f.requests.length, 2);
});

test("one work item keeps core logic and adaptable parameters distinct across review and updates", async (t) => {
  const logic = "单据号相同且内容相同的交接计一次。片区期末=已签收上期期末+发出-收回+调整。";
  const baseline = "报告月份 F3，表头 B5:H5。期末在 H 列。合计覆盖动态片区行。";
  const f = await reviewHarness(t, false, async (draft) => {
    assert.equal(draft.body, logic);
    assert.equal(draft.shards?.find((s) => s.name === "parameters")?.contentMarkdown, baseline);
    return generated("monthly.xlsx", "月报");
  });
  const staged = await f.submit({
    name: "周转箱月报",
    description: "片区收发",
    targetFormat: "xlsx",
    referenceMarkdown: logic,
    rehearse: {},
  });
  assert.equal(JSON.parse(staged.outputText).staged, true);
  assert.equal(f.requests.length, 0);
  const trial = await f.submit({ parametersMarkdown: baseline });
  assert.deepEqual(JSON.parse(trial.outputText).rehearsal.files, ["monthly.xlsx"]);
  const saving = f.submit({});
  const req = await f.review(0);
  assert.equal(req.draft.body, logic);
  assert.deepEqual(req.draft.shards, [{ name: "parameters", contentMarkdown: baseline }]);
  const saved = await f.decide(req, { approved: true });
  await saving;
  assert.equal(f.requests.length, 1);
  assert.ok(saved.skill);
  const id = saved.skill.id;
  const before = await f.rt.configStore.readPersonalSkill(id);
  const edit = f.submit(
    { mode: "update", parametersMarkdown: "月份 F3，表头 B5:H5，期末 H 列。合计加粗。" },
    "later",
    id
  );
  const changed = await f.review(1);
  assert.equal(changed.draft.bodyChanged, false);
  assert.deepEqual(changed.draft.changedShards, ["parameters"]);
  await f.decide(changed, { approved: true });
  await edit;
  const after = await f.rt.configStore.readPersonalSkill(id);
  assert.equal(after.body, before.body);
  assert.notDeepEqual(after.shards, before.shards);
  assert.equal((await f.rt.configStore.listManagedPersonalSkills()).length, 1);
});

test("first extraction without rehearsal retains the candidate and never falls through to review", async (t) => {
  const f = await reviewHarness(t);
  const task = { mode: "replicate" } as const;
  const context = { sessionId: "main", runId: "unavailable" };
  const candidate = { ...meta, referenceMarkdown: "实收按单号去重" };
  const first = await preparePersonalSkillDraft(f.rt, candidate, task, context);
  assert.ok("staged" in first);
  const second = await preparePersonalSkillDraft(
    f.rt,
    { parametersMarkdown: "金额保留两位", rehearse: {} },
    task,
    context
  );
  assert.ok("staged" in second && !second.rehearsal);
  await assert.rejects(preparePersonalSkillDraft(f.rt, candidate, task), /彩排|任务/);
  const recovered = await preparePersonalSkillDraft(f.rt, {}, task, {
    ...context,
    rehearse: async (draft) => {
      assert.equal(draft.body, candidate.referenceMarkdown);
      assert.equal(draft.shards?.[0].contentMarkdown, "金额保留两位");
      return { files: [], outputText: "待生成" };
    },
  });
  assert.ok("staged" in recovered && recovered.rehearsal);
  assert.equal(f.requests.length, 0);
});

test("retry of the user-edited version retains the current rehearsal and survives a failed final write", async (t) => {
  let runs = 0;
  const f = await reviewHarness(t, true, async () => generated("r" + ++runs + ".xlsx"));
  await f.submit({ ...meta, parametersMarkdown: "金额列" });
  const waiting = f.submit({});
  const userBody = "按单据逐行抵销";
  const first = await f.decide(await f.review(0), { approved: true, body: userBody });
  assert.ok(first.ok);
  await waiting;
  const batch = await f.submit({ stageOnly: true, referenceMarkdown: userBody });
  assert.match(JSON.parse(batch.outputText).next, /r2\.xlsx/);
  const retry = await f.submit({ rehearse: {} });
  const next = JSON.parse(retry.outputText).next;
  assert.match(next, /用户已修改/);
  assert.match(next, /r3\.xlsx/);
  assert.doesNotMatch(next, /r2\.xlsx/);
  assert.equal(editedReviewPrompt("loomi:popup", "first"), next);
  const lease = await f.rt.portableRuntimeService.scratch.acquire("loomi:popup", "first");
  const file = join(lease.dir, ".personal-skill-draft.json");
  lease.release();
  const stored = async () => JSON.parse(await readFile(file, "utf8"));
  const fail = t.mock.method(f.rt.configStore, "savePersonalSkill", async () => {
    throw new Error("temporary write failure");
  });
  const failed = await f.submit({});
  assert.ok(failed.isError);
  assert.equal((await stored()).body, userBody);
  assert.equal(editedReviewPrompt("loomi:popup", "first"), next);
  fail.mock.restore();
  const saved = JSON.parse((await f.submit({})).outputText);
  assert.equal((await f.rt.configStore.readPersonalSkill(saved.id)).body, userBody);
  assert.equal(f.requests.length, 1);
  assert.equal(runs, 3);
  assert.equal(editedReviewPrompt("loomi:popup", "first"), undefined);
  await assert.rejects(stored(), { code: "ENOENT" });
});

for (const stageOnly of [true, false]) {
  const reason = stageOnly ? "staged sources" : "references changed while rehearsal is unavailable";
  test("recheck " + reason + " before review without regenerating for a rename or retry", async (t) => {
    const { rt } = await reviewHarness(t);
    const binding = { mode: "replicate" } as const;
    const calls: RehearseFiles[] = [];
    const owner = { sessionId: "main", runId: "replace" };
    const run = (args: Record<string, unknown>, available = true) =>
      preparePersonalSkillDraft(rt, args, binding, {
        ...owner,
        rehearse: available
          ? async (_draft, files) => {
              calls.push(files);
              return generated("result" + calls.length + ".xlsx");
            }
          : undefined,
      });
    const initial = { sources: ["A.xlsx"], references: ["format.xlsx"] };
    const changed = stageOnly
      ? { ...initial, sources: ["A.xlsx", "B.xlsx"] }
      : { ...initial, references: ["updated.xlsx"] };
    await run({ ...meta, parametersMarkdown: "金额列", rehearse: initial });
    const held = await run({ stageOnly, rehearse: changed }, stageOnly);
    assert.ok("staged" in held && !held.rehearsal);
    assert.deepEqual(calls, [initial]);
    const resumed = await run({});
    assert.deepEqual(calls, [initial, changed]);
    assert.ok("staged" in resumed && resumed.rehearsal?.primaryFile === "result2.xlsx");
    await run({ name: "新月结", stageOnly, rehearse: changed }, stageOnly);
    for (const review of [await run({}), await run({})]) {
      assert.ok(!("staged" in review));
      assert.equal(review.name, "新月结");
    }
    assert.deepEqual(calls, [initial, changed]);
  });
}

test("a user-edited draft drops obsolete output hints on a source change and keeps its single approval", async (t) => {
  const runs: RehearseFiles["sources"][] = [];
  const f = await reviewHarness(t, true, async (_draft, files) => {
    runs.push(files.sources);
    return generated("book" + runs.length + ".xlsx");
  });
  const runId = "corrected";
  const submit = (args: Record<string, unknown>) => f.submit(args, runId);
  const original = { sources: ["A.xlsx"] };
  const revised = { sources: ["A.xlsx", "B.xlsx"] };
  await submit({ ...meta, parametersMarkdown: "金额列", rehearse: original });
  const save = submit({});
  const body = "按实际发生日期归属";
  assert.ok((await f.decide(await f.review(0), { approved: true, body })).ok);
  await save;
  assert.match(editedReviewPrompt("loomi:popup", runId)!, /book2\.xlsx/);
  const staged = await submit({ stageOnly: true, rehearse: revised });
  assert.doesNotMatch(staged.outputText, /book2\.xlsx/);
  assert.doesNotMatch(editedReviewPrompt("loomi:popup", runId) ?? "", /book2\.xlsx/);
  const result = JSON.parse((await submit({})).outputText);
  assert.equal(result.rehearsal.primaryFile, "book3.xlsx");
  assert.match(result.next, /book3\.xlsx/);
  assert.deepEqual(runs, [original.sources, original.sources, revised.sources]);
  const saved = JSON.parse((await submit({})).outputText);
  assert.equal((await f.rt.configStore.readPersonalSkill(saved.id)).body, body);
  assert.equal(f.requests.length, 1);
});
