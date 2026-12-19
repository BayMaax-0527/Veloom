import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { prepareCli } from "../apps/desktop/src/CoreConnectorCli.js";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import type { Services } from "../packages/context-loom/src/core/Contracts.js";
import { changeTask } from "../packages/context-loom/src/core/Tasks.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { setUp, task } from "./fixtures/CoreHarness.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { original, workspace } from "./fixtures/CoreSamples.js";

test("1. Per-matter dirty check physically freezes untouched matters when another project changes", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(
    workspace,
    original("# 云帆 2.3 上线\n12-22 灰度上线，华晨导出 504 需在 12-18 前修复。", "yunfan.md"),
    original("# 季度招聘计划\nQ1 需补充 2 名后端工程师。", "hiring.md")
  );

  const s2SeenTopics: string[][] = [];
  const service: Services = {
    ...h.service,
    async infer(req, signal) {
      signal.throwIfAborted();
      if (req.stage === "S1") {
        const input = JSON.parse(req.input) as {
          origins: Array<{ id: string; file: string; content: string }>;
          existingDocuments?: Array<{ docId: string; topic: string }>;
        };
        const existingByTopic = new Map((input.existingDocuments ?? []).map((d) => [d.topic, d.docId]));
        return {
          reported: fixtureModel,
          tokens: 120,
          text: JSON.stringify({
            documents: input.origins.map((o) => {
              const isYunfan = o.file.includes("yunfan");
              const topic = isYunfan ? "云帆 2.3" : "季度招聘";
              return {
                ...(existingByTopic.get(topic) ? { docId: existingByTopic.get(topic) } : {}),
                title: isYunfan ? "云帆 2.3 上线进展" : "季度招聘计划",
                topic,
                group: isYunfan ? "研发" : "人力",
                role: "matter",
                sections: [
                  {
                    heading: "现状",
                    markdown: `- ${o.content.replace(/\n/g, " ")}`,
                    kind: "fact",
                    originIds: [o.id],
                    quote: o.content.slice(0, 40),
                  },
                ],
              };
            }),
            ignoredOrigins: [],
          }),
        };
      }
      const s2Input = JSON.parse(req.input) as {
        documents: Array<{ topic: string; title: string; paragraphs: Array<{ id: string }> }>;
        existingMatters?: Array<{ matterId: string; topic: string }>;
      };
      s2SeenTopics.push(s2Input.documents.map((d) => d.topic));
      const existingByTopic = new Map((s2Input.existingMatters ?? []).map((m) => [m.topic, m.matterId]));
      return {
        reported: fixtureModel,
        tokens: 140,
        text: JSON.stringify({
          matters: s2Input.documents.map((d) => ({
            ...(existingByTopic.get(d.topic) ? { matterId: existingByTopic.get(d.topic) } : {}),
            title: `${d.topic} 推进`,
            topic: d.topic,
            group: d.topic === "云帆 2.3" ? "研发" : "人力",
            period: "2026-12",
            status: "active",
            participants: [],
            paragraphIds: d.paragraphs.map((p) => p.id),
            brief: `${d.topic} 持续推进。`,
            conclusion: `按节点跟进 ${d.topic}。`,
            unknowns: [],
            privacyRisk: "",
            links: [],
            insights: [],
            proposals: existingByTopic.has(d.topic)
              ? []
              : [
                  {
                    kind: "todo",
                    title: `${d.topic} 核心动作`,
                    why: "关键节点需要推进",
                    due: "2026-12-18",
                    priority: "high",
                    paragraphIds: [d.paragraphs[0]!.id],
                    privacyRisk: "",
                    options: [],
                  },
                ],
          })),
        }),
      };
    },
  };

  assert.equal((await h.run(service)).status, "completed");
  assert.equal(s2SeenTopics.length, 1);
  assert.equal(s2SeenTopics[0]!.length, 2);

  const yunfanBefore = h.docs.list().find((m) => m.topic === "云帆 2.3")!;
  assert.equal(yunfanBefore.proposals.length, 1);
  const yunfanRevBefore = yunfanBefore.revision;

  // Edit ONLY hiring.md — yunfan.md is untouched.
  h.advance(10_000);
  h.set(
    workspace,
    original("# 云帆 2.3 上线\n12-22 灰度上线，华晨导出 504 需在 12-18 前修复。", "yunfan.md"),
    original("# 季度招聘计划\nQ1 调整为补充 3 名后端工程师和 1 名测试。", "hiring.md")
  );
  assert.equal((await h.run(service)).status, "completed");
  assert.equal(s2SeenTopics.length, 2);
  assert.deepEqual(
    s2SeenTopics[1],
    ["季度招聘"],
    "Untouched 云帆 2.3 must be physically frozen and excluded from S2"
  );

  const yunfanAfter = h.docs.list().find((m) => m.topic === "云帆 2.3")!;
  assert.equal(yunfanAfter.revision, yunfanRevBefore, "Frozen matter revision must not increment");
  assert.equal(yunfanAfter.proposals[0]?.title, yunfanBefore.proposals[0]?.title);
});

test("2. Drafts silently update while unseen, surface inline draftRevision once viewed, and support reject + accept", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(workspace, original("# 华晨客户反馈\n请于 12-18 17:00 前书面回复批量导出修复方案。", "huachen.md"));

  let phase = 1;
  const seenLifecycles: string[] = [];
  const service: Services = {
    ...h.service,
    async infer(req, signal) {
      signal.throwIfAborted();
      if (req.stage === "S1") {
        const input = JSON.parse(req.input) as {
          origins: Array<{ id: string; content: string }>;
          existingDocuments?: Array<{ docId: string }>;
        };
        return {
          reported: fixtureModel,
          tokens: 100,
          text: JSON.stringify({
            documents: [
              {
                ...(input.existingDocuments?.[0] ? { docId: input.existingDocuments[0].docId } : {}),
                title: "华晨客户试点反馈",
                topic: "云帆 2.3",
                group: "研发",
                role: "matter",
                sections: [
                  {
                    heading: "反馈",
                    markdown: `- ${input.origins[0]!.content.replace(/\n/g, " ")}`,
                    kind: "request",
                    originIds: [input.origins[0]!.id],
                    quote: input.origins[0]!.content.slice(0, 30),
                  },
                ],
              },
            ],
            ignoredOrigins: [],
          }),
        };
      }
      const s2Input = JSON.parse(req.input) as {
        documents: Array<{ paragraphs: Array<{ id: string }> }>;
        existingMatters?: Array<{
          matterId: string;
          existingActions?: Array<{ actionId: string; lifecycle: string; kind: string }>;
        }>;
      };
      const pid = s2Input.documents[0]!.paragraphs[0]!.id;
      const existing = s2Input.existingMatters?.[0];
      const draftAction = existing?.existingActions?.find((a) => a.kind === "draft");
      if (draftAction) seenLifecycles.push(draftAction.lifecycle);

      if (phase === 1) {
        return {
          reported: fixtureModel,
          tokens: 120,
          text: JSON.stringify({
            matters: [
              {
                title: "云帆 2.3 华晨导出回复",
                topic: "云帆 2.3",
                group: "研发",
                period: "2026-12",
                status: "active",
                participants: ["陆明"],
                paragraphIds: [pid],
                brief: "华晨等待回复。",
                conclusion: "12-18 17:00 前发出书面回复。",
                unknowns: [],
                privacyRisk: "",
                links: [],
                insights: [],
                proposals: [
                  {
                    kind: "draft",
                    title: "回复华晨物流：批量导出修复方案",
                    why: "客户明确要求书面回复",
                    due: "2026-12-18 17:00",
                    priority: "critical",
                    paragraphIds: [pid],
                    target: "陆明",
                    privacyRisk: "",
                    options: [],
                    body: "陆总您好，我们将在 12-18 17:00 前提交 5,000+ 行导出修复方案。",
                  },
                ],
              },
            ],
          }),
        };
      }

      const revisedText =
        phase === 2
          ? "陆总您好，我们将在 12-17 18:00 前提交 5,000+ 行导出修复方案与回滚预案。"
          : phase === 3
            ? "陆总您好，我们将在 12-17 15:00 前提交 5,000+ 行导出修复方案、切流窗与回滚预案。"
            : "陆总您好，我们将在 12-17 12:00 前提交完整修复方案、压测报告与回滚预案。";
      return {
        reported: fixtureModel,
        tokens: 120,
        text: JSON.stringify({
          matters: [
            {
              matterId: existing!.matterId,
              title: "云帆 2.3 华晨导出回复",
              topic: "云帆 2.3",
              group: "研发",
              period: "2026-12",
              status: "active",
              participants: ["陆明"],
              paragraphIds: [pid],
              brief: "华晨回复日期已更新。",
              conclusion: "按最新节点回复。",
              unknowns: [],
              privacyRisk: "",
              links: [],
              insights: [],
              actionUpdates: [
                {
                  actionId: draftAction!.actionId,
                  op: "revise_draft",
                  reason: `截止时间更新（阶段 ${phase}）`,
                  body: revisedText,
                },
              ],
              proposals: [],
            },
          ],
        }),
      };
    },
  };

  // Phase 1: create initial unseen draft
  assert.equal((await h.run(service)).status, "completed");
  const m1 = h.docs.list()[0]!;
  const d1 = m1.proposals[0]!;
  assert.equal(d1.kind, "draft");
  assert.equal(d1.viewedAt, undefined);
  assert.equal(d1.draftRevision, undefined);

  // Phase 2: still unseen -> silently updates body in-place without draftRevision banner
  phase = 2;
  h.advance(10_000);
  h.set(
    workspace,
    original("# 华晨客户反馈\n请提前于 12-17 18:00 前书面回复批量导出修复方案。", "huachen.md")
  );
  assert.equal((await h.run(service)).status, "completed");
  assert.equal(seenLifecycles[0], "unseen");
  const m2 = h.docs.list()[0]!;
  const d2 = m2.proposals[0]!;
  assert.equal(d2.id, d1.id, "Draft must keep stable ID");
  assert.ok(d2.body.includes("12-17 18:00"), "Unseen draft should update silently in-place");
  assert.equal(d2.draftRevision, undefined);

  // User views the draft detail -> marks viewedAt
  changeTask(h.journal, { op: "view", actionId: d2.id });
  const m2Viewed = h.docs.list()[0]!;
  assert.ok(m2Viewed.proposals[0]?.viewedAt, "Draft must now project viewedAt");

  // Phase 3: viewed (not edited) -> body MUST NOT be overwritten; attaches draftRevision!
  phase = 3;
  h.advance(10_000);
  h.set(workspace, original("# 华晨客户反馈\n请提前于 12-17 15:00 前书面回复。", "huachen.md"));
  assert.equal((await h.run(service)).status, "completed");
  assert.equal(seenLifecycles[1], "viewed");
  const m3 = h.docs.list()[0]!;
  const d3 = m3.proposals[0]!;
  assert.ok(d3.body.includes("12-17 18:00"), "Viewed draft body must NOT be overwritten");
  assert.ok(
    d3.draftRevision?.body.includes("12-17 15:00"),
    "Viewed draft must carry candidate draftRevision"
  );

  // User rejects revision -> cleared and remembered
  h.docs.change("preview", {
    ...task(m3.id, m3.revision),
    proposal: d3.id,
    rejectDraftRevision: true,
  });
  const m3AfterReject = h.docs.list()[0]!;
  assert.equal(m3AfterReject.proposals[0]?.draftRevision, undefined, "Rejected revision must be cleared");
  assert.ok(m3AfterReject.proposals[0]?.body.includes("12-17 18:00"));

  // Phase 4: newer evidence produces a different revision -> user accepts -> body updated & locked!
  phase = 4;
  h.advance(10_000);
  h.set(workspace, original("# 华晨客户反馈\n请提前于 12-17 12:00 前书面回复完整方案。", "huachen.md"));
  assert.equal((await h.run(service)).status, "completed");
  const m4 = h.docs.list()[0]!;
  const d4 = m4.proposals[0]!;
  assert.ok(d4.draftRevision?.body.includes("12-17 12:00"));

  h.docs.change("preview", {
    ...task(m4.id, m4.revision),
    proposal: d4.id,
    acceptDraftRevision: true,
  });
  const m4AfterAccept = h.docs.list()[0]!;
  const d4Accepted = m4AfterAccept.proposals[0]!;
  assert.ok(d4Accepted.body.includes("12-17 12:00"), "Accepted revision must become active body");
  assert.equal(d4Accepted.edited, true);
  assert.equal(d4Accepted.locked, true);
  assert.equal(d4Accepted.draftRevision, undefined);
});

test("3. Viewed/locked todos preserve title/body on refine, append updates, never vanish on suggest_close, and dismiss closeHint", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(workspace, original("# 技术卡点\nSSO 回调失效需张磊 12-17 前修复。", "sso.md"));

  let phase = 1;
  const service: Services = {
    ...h.service,
    async infer(req, signal) {
      signal.throwIfAborted();
      if (req.stage === "S1") {
        const input = JSON.parse(req.input) as {
          origins: Array<{ id: string; content: string }>;
          existingDocuments?: Array<{ docId: string }>;
        };
        return {
          reported: fixtureModel,
          tokens: 100,
          text: JSON.stringify({
            documents: [
              {
                ...(input.existingDocuments?.[0] ? { docId: input.existingDocuments[0].docId } : {}),
                title: "技术卡点清单",
                topic: "云帆 2.3",
                group: "研发",
                role: "matter",
                sections: [
                  {
                    heading: "SSO",
                    markdown: `- ${input.origins[0]!.content.replace(/\n/g, " ")}`,
                    kind: "open",
                    originIds: [input.origins[0]!.id],
                    quote: input.origins[0]!.content.slice(0, 30),
                  },
                ],
              },
            ],
            ignoredOrigins: [],
          }),
        };
      }
      const s2Input = JSON.parse(req.input) as {
        documents: Array<{ paragraphs: Array<{ id: string }> }>;
        existingMatters?: Array<{
          matterId: string;
          existingActions?: Array<{ actionId: string; title: string }>;
        }>;
      };
      const pid = s2Input.documents[0]!.paragraphs[0]!.id;
      const existing = s2Input.existingMatters?.[0];
      const existingTodo = existing?.existingActions?.[0];

      if (phase === 1) {
        return {
          reported: fixtureModel,
          tokens: 100,
          text: JSON.stringify({
            matters: [
              {
                title: "云帆 2.3 技术卡点",
                topic: "云帆 2.3",
                group: "研发",
                period: "2026-12",
                status: "active",
                participants: ["张磊"],
                paragraphIds: [pid],
                brief: "SSO 回调失效待修。",
                conclusion: "盯办 SSO 闭环。",
                unknowns: [],
                privacyRisk: "",
                links: [],
                insights: [],
                proposals: [
                  {
                    kind: "todo",
                    title: "盯办 SSO 回调失效修复与复测",
                    why: "影响 12-22 灰度上线",
                    due: "2026-12-17",
                    priority: "high",
                    paragraphIds: [pid],
                    privacyRisk: "",
                    options: [],
                    notes: "- 跟进张磊提交 PR\n- 安排周敏复测",
                  },
                ],
              },
            ],
          }),
        };
      }
      if (phase === 2) {
        // Model attempts `refine` on a viewed+pinned todo -> code MUST downgrade to append & protect title/due!
        return {
          reported: fixtureModel,
          tokens: 100,
          text: JSON.stringify({
            matters: [
              {
                matterId: existing!.matterId,
                title: "云帆 2.3 技术卡点",
                topic: "云帆 2.3",
                group: "研发",
                period: "2026-12",
                status: "active",
                participants: ["张磊"],
                paragraphIds: [pid],
                brief: "张磊已提 PR，待周敏复测。",
                conclusion: "推动复测通过。",
                unknowns: [],
                privacyRisk: "",
                links: [],
                insights: [],
                actionUpdates: [
                  {
                    actionId: existingTodo!.actionId,
                    op: "refine",
                    title: "完全改写的新标题（不应覆盖）",
                    due: "2026-12-20",
                    reason: "张磊已提交 PR，进入周敏复测环节",
                    source: "sso.md",
                  },
                ],
                proposals: [],
              },
            ],
          }),
        };
      }
      // Phase 3: model emits suggest_close -> viewed/locked todo MUST NOT vanish, must attach closeHint!
      return {
        reported: fixtureModel,
        tokens: 100,
        text: JSON.stringify({
          matters: [
            {
              matterId: existing!.matterId,
              title: "云帆 2.3 技术卡点",
              topic: "云帆 2.3",
              group: "研发",
              period: "2026-12",
              status: "active",
              participants: ["张磊"],
              paragraphIds: [pid],
              brief: "周敏确认复测通过。",
              conclusion: "SSO 已闭环。",
              unknowns: [],
              privacyRisk: "",
              links: [],
              insights: [],
              actionUpdates: [
                {
                  actionId: existingTodo!.actionId,
                  op: "suggest_close",
                  reason: "新记录显示周敏已复测通过并合入主干",
                },
              ],
              proposals: [],
            },
          ],
        }),
      };
    },
  };

  assert.equal((await h.run(service)).status, "completed");
  const todo1 = h.docs.list()[0]!.proposals[0]!;
  // User pins/locks the todo
  changeTask(h.journal, { op: "pin", actionId: todo1.id });
  assert.equal(h.docs.list()[0]!.proposals[0]!.locked, true);

  phase = 2;
  h.advance(10_000);
  h.set(workspace, original("# 技术卡点\n张磊已提交 PR，待周敏复测。", "sso.md"));
  assert.equal((await h.run(service)).status, "completed");
  const todo2 = h.docs.list()[0]!.proposals[0]!;
  assert.equal(todo2.title, "盯办 SSO 回调失效修复与复测", "Locked todo title must never be overwritten");
  assert.equal(todo2.due, "2026-12-17", "Locked todo due must never be auto-mutated");
  assert.equal(todo2.updates?.length, 1);
  assert.ok(todo2.updates?.[0]?.note.includes("张磊已提交 PR"));

  phase = 3;
  h.advance(10_000);
  h.set(workspace, original("# 技术卡点\n周敏已复测通过并合入主干。", "sso.md"));
  assert.equal((await h.run(service)).status, "completed");
  const todo3 = h.docs.list()[0]!.proposals[0]!;
  assert.equal(todo3.id, todo1.id, "Viewed/locked todo must never silently disappear on suggest_close");
  assert.equal(todo3.closeHint, "新记录显示周敏已复测通过并合入主干");

  changeTask(h.journal, { op: "dismissCloseHint", actionId: todo3.id, hint: todo3.closeHint! });
  assert.equal(h.docs.list()[0]!.proposals[0]!.closeHint, undefined, "Dismissed closeHint must stay hidden");
});

test("4. Legacy 0.2.0 DingTalk connector plugin in user dir backfills template 0.3.0 metadata and passes prepareCli", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "veloom-dws-upgrade-"));
  t.after(async () => {
    await moveToSystemTrash(root);
  });
  const bundledPluginsDir = resolve(process.cwd(), "plugins");
  const fakeBinDir = join(root, "bin");
  await mkdir(fakeBinDir, { recursive: true });
  const fakeDwsPath = join(fakeBinDir, process.platform === "win32" ? "dws.exe" : "dws");
  await writeFile(fakeDwsPath, "#!/bin/sh\necho 0.3.0\n", "utf8");
  await chmod(fakeDwsPath, 0o755);
  const userDingtalkDir = join(root, "plugins", "veloom.connector.dingtalk");
  await mkdir(userDingtalkDir, { recursive: true });
  await writeFile(
    join(userDingtalkDir, "plugin.json"),
    JSON.stringify(
      {
        id: "veloom.connector.dingtalk",
        name: "钉钉连接器（dws）",
        version: "0.2.0",
        description: "legacy 0.2.0 manifest without authProbe or senseSources",
        category: "connector",
        defaultEnabled: false,
        settings: { cliCommand: fakeDwsPath },
        cli: { command: "dws", versionArgs: ["--version"] },
        skills: [],
        mcpServers: [],
      },
      null,
      2
    ),
    "utf8"
  );
  await writeFile(
    join(root, "plugins.state.json"),
    JSON.stringify({
      enabled: { "veloom.connector.dingtalk": true },
      settings: { "veloom.connector.dingtalk": { cliCommand: fakeDwsPath } },
    }),
    "utf8"
  );

  const store = new ConfigStore(root, bundledPluginsDir);
  const plugins = await store.listPlugins();
  const dingtalk = plugins.find((p) => p.id === "veloom.connector.dingtalk");
  assert.ok(dingtalk, "Expected DingTalk plugin to be loaded");
  assert.equal(dingtalk.version, "0.3.0", "Legacy 0.2.0 copy must inherit template version 0.3.0");
  assert.ok(dingtalk.cli?.authProbe?.authenticatedPath, "authProbe must be backfilled from template");
  assert.ok((dingtalk.senseSources?.length ?? 0) > 0, "senseSources must be backfilled from template");

  const prepared = await prepareCli(
    {
      bundledPluginsDir,
      dataDir: root,
      configStore: store as never,
      extensionConnections: undefined as never,
    },
    { instance: "cli:veloom.connector.dingtalk", label: dingtalk.name, kind: "cli" },
    dingtalk
  );
  assert.equal(prepared.pluginId, "veloom.connector.dingtalk");
  assert.ok(prepared.specs.length > 0, "prepareCli must verify template senseSources cleanly");
});
