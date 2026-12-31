import assert from "node:assert/strict";
import { mkdtemp, realpath } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ConfigStore } from "@veloom/config-store";
import { personalSkillReview, personalSkillSave } from "@veloom/shared/PersonalSkillSchemas.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type { PersonalSkillReviewDecision, StreamEvent } from "@veloom/shared/Types.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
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
const { executeSavePersonalSkillTool, resolvePendingPersonalSkillReview } = await import(
  "../apps/desktop/src/PersonalSkillTool.js"
);
await import("../apps/desktop/src/MainRuntimeWorkspace.js");
hook.deregister();

type Request = Extract<StreamEvent, { type: "personal_skill_review_request" }>;
async function reviewHarness(t: TestContext, popup = false) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "VeloomReview")));
  t.after(() => moveToSystemTrash(home));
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
      { sessionId: popup ? "loomi:popup" : "main", runId, loomi: popup }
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

const meta = {
  name: "总部 月结",
  description: "按归属部门核对内部交易",
  stepsMarkdown: "先认领源文件，按期间和归属部门分组，扣除内部交易，再核对分部。",
  targetFormat: "xlsx",
};
test("分四批提交超过 512 KiB 的复刻技能只审阅一次，跨任务隔离，编辑单片并原位重审", async (t) => {
  const f = await reviewHarness(t);
  const shards = Array.from({ length: 16 }, (_, i) => ({
    name: "s" + i,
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
  const saved = f.submit({});
  const req = await f.review(0);
  assert.deepEqual(req.draft.shards, shards);
  assert.equal((await f.decide(req, { approved: true }, true)).ok, false);
  const approved = await f.decide(req, {
    approved: true,
    shards: [{ name: "s1", contentMarkdown: "按单据归属部门抵销" }],
  });
  assert.ok(approved.skill, approved.error);
  assert.equal((await saved).isError, undefined);
  assert.equal(f.requests.length, 1);
  assert.equal(f.finished(), 1);
  const id = approved.skill.id;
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
  const f = await reviewHarness(t, true);
  const changes = ["source", "amount", "layout", "audit"].map((name) => ({ name, contentMarkdown: name }));
  const stages = await Promise.all(changes.map((part) => f.submit({ shards: [part], stageOnly: true })));
  for (const a of stages) assert.ok(!a.isError, a.outputText);
  const controller = new AbortController();
  const first = f.submit(meta, "first", undefined, controller.signal);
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
  const again = f.submit({ ...meta, shards: changes }, "next");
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
