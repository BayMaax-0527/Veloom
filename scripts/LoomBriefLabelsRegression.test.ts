import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { MessageRecord, ProjectRecord, PromptAttachment } from "../packages/shared/src/Types.js";
import { AppChatTimeline } from "../packages/ui/src/app/AppChatTimeline.js";
import { buildChatTurnRailItems } from "../packages/ui/src/app/AppTypes.js";
import { historyLabels } from "../packages/ui/src/components/ChatAttachments.js";
import {
  BriefContext,
  CoreBriefStrip,
  briefDestination,
} from "../packages/ui/src/components/CoreBriefPanel.js";

const warning = "可能含敏感信息，请核对外发范围";
const pin = { signal: "a".repeat(32), position: 4, scope: 2, revision: 7 };
const note: PromptAttachment = {
  id: "loom2:private-id",
  kind: "loom_note",
  brief: pin,
  name: "私有标题",
  path: "/private/secret",
  relativePath: "私有路径",
  previewText: "私有预览",
  resolvedReferenceText: "私有正文",
  dataBase64: "cached",
};
const user: MessageRecord = {
  id: "u",
  role: "user",
  sessionId: "chat",
  content: "只处理原第 4 项",
  providerId: "api:sample",
  attachments: [note],
  createdAt: "2026-12-12",
  toolCalls: [],
  thought: "",
};
const response: MessageRecord = {
  ...user,
  id: "a",
  role: "assistant",
  attachments: [],
  content: "整理后的建议",
};
const noop = () => {};
const render = (messages: MessageRecord[], live = false) =>
  renderToStaticMarkup(
    createElement(AppChatTimeline, {
      messages,
      loomEnabled: false,
      getProviderLabel: () => "本机测试",
      activeProject: { id: "p", path: "/test-project", name: "项目", createdAt: "", lastOpenedAt: "" },
      activeLiveTurn: live
        ? {
            blocks: [{ id: "text", type: "text", text: "流式回复" }],
            stage: "responding",
            stageLabel: "",
            providerId: "api:sample",
            startedAt: Date.now(),
          }
        : null,
      activeSession: null,
      activeUsage: null,
      pendingElicitation: null,
      pendingPermission: null,
      isStreaming: live,
      sessionToast: null,
      errorText: null,
      showJumpBottom: false,
      messageTargetId: null,
      chatScrollRef: { current: null },
      chatEndRef: { current: null },
      stickToBottomRef: { current: true },
      onScroll: noop,
      onScrollToBottom: noop,
      onPreviewMessageImage: noop,
      onOpenLocalFile: noop,
      onOpenWebUrl: noop,
      onOpenInSpace: noop,
      onPreviewArtifact: noop,
      onRegenerate: noop,
      onEditResend: async () => false,
      onExportMessageToSpace: noop,
      onDistillToLoom: noop,
      onPermissionDecision: noop,
      onElicitationDecision: noop,
      onOpenExternalUrl: noop,
    })
  );
const count = (text: string, phrase: string) => text.split(phrase).length - 1;

test("Brief history preserves the original positions after skips, independently of titles, scope and result order", () => {
  const later: PromptAttachment = {
    ...note,
    id: "loom2:second",
    sourceLabel: "可能含敏感信息",
    brief: { ...pin, signal: "b".repeat(32), position: 1 },
  };
  const input = { ...user, attachments: [note, later] };
  const original = JSON.stringify(input);
  const html = render([input, response]);
  assert.match(html, /简报第 4 项.*仅供审核.*简报第 1 项.*仅供审核/s);
  assert.doesNotMatch(html, /简报第 2 项|私有|secret|cached|loom2:|is-clickable|a{32}|b{32}/);
  assert.equal(count(html, warning), 1);
  assert.ok(
    html.indexOf("只处理原第 4 项") < html.indexOf(warning) &&
      html.indexOf(warning) < html.indexOf("整理后的建议")
  );
  assert.equal(JSON.stringify(input), original);
  const displayed = historyLabels({ ...input, content: "" });
  const [rail] = buildChatTurnRailItems([displayed], null);
  assert.equal(rail.prompt, "[附件] 简报第 4 项、简报第 1 项");
  assert.doesNotMatch(JSON.stringify(displayed.attachments), /私有|secret|cached|a{32}|b{32}/);
});

test("Each brief turn warns once, including live replies and older records missing trustworthy sensitivity data", () => {
  for (const sourceLabel of [undefined, "可能含敏感信息", "其他标签"]) {
    const current = { ...user, attachments: [{ ...note, sourceLabel }] };
    const html = render([current], true);
    assert.ok(html.includes("流式回复"));
    assert.equal(count(html, warning), 1);
    assert.equal(count(render([current]), warning), 1);
    assert.equal(count(render([current, response]), warning), 1);
  }
  const optimistic = { ...user, id: "local-123" };
  assert.equal(count(render([optimistic]), warning), 0);
  assert.equal(count(render([optimistic], true), warning), 1);
  assert.equal(count(render([optimistic, response]), warning), 1);
  const ordinary = { ...user, attachments: [{ ...note, sourceLabel: "简报审核" }] };
  const clear = render([ordinary, response]);
  assert.match(clear, /简报第 4 项.*仅供审核/s);
  assert.equal(count(clear, warning), 0);
  const mixed = {
    ...user,
    attachments: [
      ...ordinary.attachments,
      { ...note, id: "loom2:y", brief: { ...pin, position: 6, signal: "f".repeat(32) } },
    ],
  };
  const next: MessageRecord = { ...user, id: "u2", content: "普通对话", attachments: [] };
  const html = render([mixed, response, next, { ...response, id: "a2" }]);
  assert.equal(count(html, warning), 1);
  assert.ok(html.indexOf(warning) < html.indexOf("普通对话"));
  assert.equal(count(render([next, response]), warning), 0);
});

test("Invalid or legacy references never borrow a new number, a clearance, private text or a clickable path", () => {
  for (const brief of [
    null,
    { ...pin, signal: "wrong" },
    { ...pin, scope: 0 },
    { ...pin, revision: -1 },
    { ...pin, position: "5" },
    { ...pin, position: 0 },
    { ...pin, position: 1.5 },
    { ...pin, position: 2001 },
  ]) {
    const damaged = { ...note, brief, sourceLabel: "简报审核" } as PromptAttachment;
    const html = render([{ ...user, attachments: [damaged] }]);
    assert.doesNotMatch(html, /简报第|私有|secret|cached|is-clickable/);
    assert.match(html, /简报事项.*仅供审核/s);
    assert.equal(count(html, warning), 1);
  }
  const plain = { ...note, brief: undefined, sourceLabel: "简报审核" };
  const html = render([{ ...user, attachments: [plain] }]);
  assert.match(html, /脉络事项.*本轮引用/s);
  assert.doesNotMatch(html, /简报第|仅供审核|可能含敏感信息|私有|secret|is-clickable/);
  const file: PromptAttachment = {
    kind: "file",
    id: "file",
    name: "普通文件.md",
    path: "/test-project/test.md",
  };
  const normal = { ...user, attachments: [file] };
  assert.equal(historyLabels(normal), normal);
  assert.match(render([normal]), /is-clickable.*普通文件.md/s);
});

test("The destination names the current project and follows the actual quick chat fallback without creating one", () => {
  const current = {
    id: "p",
    name: "当前项目甲",
    path: "/private/alpha",
    lastOpenedAt: "2026-12-01",
  } as ProjectRecord;
  const recent = { ...current, id: "q", name: "另一个项目乙", lastOpenedAt: "2026-12-10" };
  const nav = (quickAvailable: boolean) =>
    ({ quickAvailable }) as Parameters<typeof briefDestination>[0]["nav"];
  const app = {
    activeProject: current,
    activeProjectId: current.id,
    projects: [current, recent],
    nav: nav(true),
  };
  assert.match(briefDestination(app), /当前项目「当前项目甲」/);
  assert.doesNotMatch(briefDestination(app), /另一个项目乙|private/);
  assert.match(briefDestination({ ...app, nav: nav(false) }), /当前项目甲/);
  const empty = { ...app, activeProject: null, activeProjectId: null };
  assert.match(briefDestination(empty), /最近打开的项目「另一个项目乙」/);
  assert.match(briefDestination({ ...empty, projects: [] }), /个人工作区/);
  assert.doesNotMatch(briefDestination({ ...empty, nav: nav(false) }), /另一个项目乙|个人工作区/);
  assert.doesNotMatch(briefDestination({ ...app, activeProjectId: "other" }), /当前项目甲|另一个项目乙/);
});

test("A review is unnumbered, is not labelled progress, and never offers a chat instruction on its own", () => {
  const item = {
    id: "a",
    matter: "x",
    revision: 1,
    domain: "work" as const,
    detail: "test",
    risk: false,
    title: "季度",
    unread: true,
  };
  const strip = (unread: boolean, mixed = false) =>
    renderToStaticMarkup(
      createElement(
        BriefContext.Provider,
        {
          value: {
            open() {},
            brief: {
              id: "id",
              readId: "r",
              scope: 1,
              items: [],
              conflicts: [],
              later: [],
              notify: false,
              changes: [
                { ...item, unread, deadlineReview: true },
                ...(mixed ? [{ ...item, id: "b", matter: "y" }] : []),
              ],
            },
          },
        },
        createElement(CoreBriefStrip)
      )
    );
  assert.match(strip(true), /1 项临期复核/);
  assert.match(strip(true), /1 项未读/);
  assert.doesNotMatch(strip(true), /进展|待看|一句话安排|季度|test/);
  assert.doesNotMatch(strip(false), /未读/);
  assert.match(strip(true, true), /1 项进展 · 1 项临期复核/);
});
