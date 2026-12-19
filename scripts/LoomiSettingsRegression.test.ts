import assert from "node:assert/strict";
import test from "node:test";
import { LoomiSettings } from "../apps/desktop/src/LoomiSettings.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import type { CoreOptions, CoreSelection, BackgroundStatus, LoomDomain } from "@veloom/shared/LoomCoreTypes";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { chat } from "@veloom/context-loom/lite/LoomConversation";
import { viewLoom } from "@veloom/context-loom/lite/LoomView";
import type { LiteIO } from "@veloom/context-loom/lite/LoomWork";
import { setting, type LoomiSetting } from "@veloom/context-loom/lite/LoomSettings";
import { selectionSchema } from "@veloom/context-loom/core/Contracts";
import { findAccess, runtime } from "./LoomCoreWorkerTestHarness.js";

function setup() {
  let o: CoreOptions = {
    enabled: true,
    revision: 11,
    projects: [{ id: "pr", name: "月报", path: "/example" }],
    mail: [{ id: "m", email: "me@example.invalid", name: "家庭邮箱", domain: "personal" }],
    provider: "plan",
    model: "organize",
    engines: [{ id: "plan", label: "示例服务", models: ["organize", "screen"] }],
    selection: {
      name: "小夏",
      role: "项目主管",
      rules: "遵守范围",
      captures: false,
      projectIds: [],
      mailIds: [],
      automation: { cadence: "weekly", independent: false, events: true, notifications: false },
      blockOutbound: true,
    },
    sources: [
      { category: "chat", source: "work1", domain: "work", label: "工作资料", account: "w" },
      { category: "chat", source: "personal1", domain: "personal", label: "私人资料", account: "p" },
    ],
  };
  let state: BackgroundStatus = { running: true, independent: false, waiting: 0 };
  const writes: unknown[] = [],
    approvals: string[] = [];
  let allow = false;
  const overview = async () => ({ options: o, background: state });
  const rt = {
    loomCore: {
      overview,
      configure: async (s: CoreSelection, revision: number) => {
        assert.equal(revision, o.revision);
        writes.push(s);
        o = { ...o, revision: revision + 1, selection: selectionSchema.parse(s) };
      },
      clearSource: async () => ({ cleared: false }),
      controlBackground: async (op: string) => {
        writes.push(op);
        state =
          op === "pause"
            ? {
                ...state,
                running: false,
                userPaused: true,
                pausedUntil: new Date(Date.now() + 3600000).toISOString(),
              }
            : { running: true, independent: false, waiting: 0 };
      },
      settingsChanged: async () => {},
    },
    configStore: {
      setAppPreferences: async (patch: unknown) => {
        writes.push(patch);
        return patch;
      },
    },
  } as unknown as MainRuntime;
  const settings = new LoomiSettings(rt, async (_, title, detail) => {
    approvals.push(title + detail);
    return allow;
  });
  const run = (action: LoomiSetting, text = "", domain: LoomDomain = "work", popup = false) =>
    settings.handle(action, o, domain, text, popup);
  return {
    run,
    get: () => o,
    writes,
    approvals,
    settings,
    accept: () => {
      allow = true;
    },
  };
}

test("real chat storage and settings dispatch separate model intent from host receipts and work", async (t) => {
  const h = setup(),
    store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  const requests: string[] = [],
    outputs: unknown[] = [];
  const io: LiteIO = {
    owner: "小夏",
    role: "项目主管",
    rules: "规则只供上下文使用",
    now: Date.now(),
    infer: async (r) => {
      requests.push(r.input);
      return JSON.stringify(outputs.shift());
    },
  };
  const send = async (text: string, ...items: unknown[]) => {
    outputs.push(...items);
    io.now++;
    const id = await chat(store, io, { op: "chat", text, domain: "work" }, false, (a) => h.run(a, text));
    const view = viewLoom(store.db, true);
    assert.equal(view.work.length + view.cards.length, 0);
    assert.equal(outputs.length, 0);
    return view.turns.find((v) => v.id === id)!.text;
  };
  const read = await send("你能读什么？", {
    setting: { op: "inspect", topic: "sources" },
    answer: "我已经更改了设置",
  });
  assert.match(read, /工作资料/);
  assert.ok(!read.includes("私人资料") && !read.includes("更改了"));
  assert.equal(requests.length, 1);
  assert.equal(h.writes.length, 0);
  const proposal = { setting: { op: "timing", digestTime: "09:30" } };
  const reply = await send("每天九点半汇报", proposal, { approved: true });
  assert.match(reply, /09:30/);
  assert.equal(h.get().selection.automation?.cadence, "weekly");
  assert.equal(h.get().selection.automation?.digestTime, "09:30");
  assert.equal(h.get().selection.blockOutbound, true);
  assert.ok(!requests[1].includes("工作资料") && !requests[1].includes("你能读什么"));
  const review = JSON.parse(requests[2]);
  assert.deepEqual(review.context, { text: "每天九点半汇报", proposed: proposal.setting });
  assert.deepEqual([review.owner, review.role, review.rules], ["", "", ""]);
  assert.match(await send("比如改成九点半？", proposal, { approved: false }), /保留/);
  assert.match(await send("既要设置又要新任务", { ...proposal, alert: "任务" }), /没有改动/);
  assert.equal(h.writes.length, 1);
  assert.match(await h.run({ op: "undo" }, "撤销", "personal"), /没有可以/);
  assert.match(await send("撤销刚才设置", { setting: { op: "undo" } }, { approved: true }), /已撤销/);
  assert.equal(h.get().selection.automation?.digestTime, undefined);
  h.get().selection.blockOutbound = false;
  const ban = { setting: { op: "profile", blockOutbound: true } };
  assert.equal(setting.safeParse({ op: "profile", blockOutbound: false }).success, false);
  assert.match(await send("帮我翻译禁止 Loomi 外发", ban, { approved: false }), /保留/);
  assert.equal(h.get().selection.blockOutbound, false);
  assert.match(await send("禁止 Loomi 对外发送任何消息和邮件", ban, { approved: true }), /已禁止/);
  assert.equal(h.get().selection.blockOutbound, true);
  assert.match(await h.run({ op: "undo" }, "撤销"), /没有可以/);
  assert.equal(h.get().selection.blockOutbound, true);
  assert.equal(
    store.db
      .prepare("SELECT count(*) n FROM originals WHERE json_extract(metadata_json,'$.question') IS NOT 1")
      .get()?.n,
    0
  );
  assert.equal(store.db.prepare("SELECT count(*) n FROM narrative_facts").get()?.n, 0);
});

test("settings cannot widen scope or change models from a popup, guessed identity, wrong domain or cancelled review", async () => {
  const h = setup();
  const project = { op: "source", kind: "workspace", label: "月报", action: "allow" } as const;
  const mail = { ...project, kind: "mail", label: "家庭邮箱" } as const;
  const screen = { op: "model", use: "screen", model: "screen" } as const;
  assert.match(await h.run(project, "加入月报", "work", true), /小窗/);
  assert.match(await h.run({ op: "inspect", topic: "profile" }, "", "work", true), /已禁止/);
  await h.run(project, "加入别的项目");
  await h.run(mail, "加入家庭邮箱");
  await h.run(screen, "帮我挑个便宜的");
  assert.equal(h.approvals.length, 0);
  await h.run(project, "加入月报");
  await h.run(screen, "初筛改成 screen");
  assert.equal(h.approvals.length, 2);
  assert.equal(h.writes.length, 0);
  assert.match(await h.run({ op: "source", kind: "chat", action: "clear" }), /已取消/);
  h.accept();
  await h.run(mail, "加入家庭邮箱", "personal");
  assert.deepEqual(h.get().selection.mailIds, ["m"]);
  await h.run(project, "加入月报");
  assert.deepEqual(h.get().selection.projectIds, ["pr"]);
  await h.run(screen, "使用 screen");
  assert.deepEqual(h.writes.at(-1), {
    loomLightProviderId: "plan",
    loomLightModelId: "screen",
    loomLightThoughtLevel: null,
  });
  assert.ok(!setting.safeParse({ ...screen, baseUrl: "https://unsupported.invalid" }).success);
  assert.ok(!setting.safeParse({ op: "timing", digestTime: "35:95" }).success);
});

test("profile edits are literal, undo is revision bound and background control does not update grants", async () => {
  const h = setup(),
    initial = h.get();
  await h.run({ op: "profile", rule: "越权规则" }, "改职责");
  assert.equal(h.writes.length, 0);
  await h.run({ op: "profile", rule: "先核对来源" }, "加一条规则，先核对来源");
  assert.equal(h.get().selection.rules, "遵守范围\n先核对来源");
  assert.match(await h.settings.handle({ op: "undo" }, initial, "work", "撤销"), /已变化/);
  await h.run({ op: "source", kind: "chat", action: "pause" });
  assert.deepEqual(h.get().selection.paused, ["work1"]);
  assert.match(await h.run({ op: "undo" }), /没有可以/);
  const revision = h.get().revision;
  assert.match(await h.run({ op: "background", action: "pause" }), /预约照常/);
  assert.match(await h.run({ op: "background", action: "resume" }), /已恢复/);
  assert.equal(h.get().revision, revision);
  await h.run({ op: "timing", cadence: "daily" });
  assert.equal(h.approvals.length, 1);
  assert.equal(h.get().selection.automation?.cadence, "weekly");
});

test("an unrelated edit cannot consent to a different automatic reader", async (t) => {
  const { reviewAutomation } = await import("../apps/desktop/src/CoreScope.js");
  const { rt, selection } = await runtime(t);
  const input = {
    ...selection,
    automation: { cadence: "weekly" as const, events: false, notifications: false, independent: false },
  };
  const current = await findAccess(rt, input, 0, true);
  const before = await findAccess(rt, input, 0, false, { ...current.auth, automaticEngine: "old" });
  assert.equal(before.options.automationReview, current.auth.engine);
  const edits = await findAccess(rt, { ...input, role: "新职责" }, 0, true);
  reviewAutomation(before, edits);
  assert.equal(edits.auth.automaticEngine, "old");
  assert.throws(() => reviewAutomation(before, edits, current.auth.engine));
  assert.throws(() => reviewAutomation(before, current, "invalid"));
  reviewAutomation(before, current, before.options.automationReview);
  assert.equal(current.auth.automaticEngine, current.auth.engine);
});

test("only a reviewed owner request changes event quota, without granting notification or network access", async (t) => {
  const h = setup(),
    store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  const send = async (text: string, approved: boolean) => {
    const answers = [{ setting: { op: "timing", eventBatchLimit: 48 } }, { approved }];
    const io: LiteIO = {
      now: Date.now(),
      owner: "小夏",
      role: "项目主管",
      infer: async (r) => {
        if (answers.length === 1) assert.match(r.system, /eventBatchLimit/);
        return JSON.stringify(answers.shift());
      },
    };
    const id = await chat(store, io, { op: "chat", domain: "work", text }, false, (a) => h.run(a, text));
    return viewLoom(store.db, true).turns.find((turn) => turn.id === id)?.text ?? "";
  };
  assert.match(await h.run({ op: "inspect", topic: "timing" }), /均衡档.*24 批/);
  assert.match(await send("比如我把事件采集调成积极？", false), /保留/);
  assert.equal(h.writes.length, 0);
  const before = h.get().selection.automation;
  assert.match(await send("请把事件采集上限调为积极档", true), /积极档.*48 批/);
  assert.deepEqual(h.get().selection.automation, { ...before, eventBatchLimit: 48 });
  await h.run({ op: "undo" });
  assert.deepEqual(h.get().selection.automation, before);
  for (const invalid of [
    { eventBatchLimit: 12 },
    { eventBatchLimit: "8" },
    { publicResearch: true },
    { allowQuietOverride: true },
  ])
    assert.equal(setting.safeParse({ op: "timing", ...invalid }).success, false);
  assert.equal(
    selectionSchema.safeParse({ ...h.get().selection, automation: { ...before, eventBatchLimit: 16 } })
      .success,
    false
  );
});
