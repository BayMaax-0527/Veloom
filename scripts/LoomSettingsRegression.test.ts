import { strict as assert } from "node:assert";
import { registerHooks } from "node:module";
import test, { type TestContext } from "node:test";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ConnectorReadGrant, ConnectorReadOption } from "../packages/shared/src/ConnectorReadTypes.js";
import type { CoreOptions, CoreSelection, SourceOption } from "../packages/shared/src/LoomCoreTypes.js";
import { DEFAULT_APP_PREFERENCES } from "../packages/config-store/src/StoreHelpers.js";
import { registerAutoSaveFlush } from "../packages/ui/src/components/AutoSaveRegistry.js";
import {
  chooseCalendar,
  chooseChat,
  chooseGrant,
  chooseProject,
  included,
  manualOnly,
  pauseGroup,
  sameScope,
  selectReader,
  settingsForSave,
  sourceGroups,
  toggleSource,
} from "../packages/ui/src/components/CoreSettingsScope.js";
import { CoreSettingsSources, inspectedGrants } from "../packages/ui/src/components/CoreSettingsSources.js";
import {
  LoomiBackground,
  LoomiCadenceRows,
  LoomiReminders,
  type LoomiSettings,
} from "../packages/ui/src/components/SettingsLoomiControls.js";
import { SettingsLoomiReaders } from "../packages/ui/src/components/SettingsLoomiReaders.js";
import { CoreSettingsModels, modelChoice } from "../packages/ui/src/components/CoreSettingsModels.js";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    return specifier.endsWith(".css")
      ? { url: "data:text/javascript,export default {};", shortCircuit: true }
      : next(specifier, context);
  },
});
const [{ LoomiSourceActions }, { useLoomiChanges }] = await Promise.all([
  import("../packages/ui/src/components/LoomiScopeDetails.js"),
  import("../packages/ui/src/components/LoomiScope.js"),
]).finally(() => hooks.deregister());

const form: CoreSelection = {
  name: "演示",
  role: "负责人",
  projectIds: [],
  mailIds: [],
  captures: false,
  rules: "",
};
const grant: ConnectorReadGrant = {
  instance: "cli:" + "a".repeat(32),
  kind: "cli",
  account: "team",
  tool: "read.tasks",
  revision: "a".repeat(64) + "." + "3".repeat(64) + ".1",
  domain: "work",
};
const other = { ...grant, account: "other" };
const option: ConnectorReadOption = {
  instance: grant.instance,
  label: "示例只读源",
  kind: "cli",
  inspect: true,
};
const inbox: SourceOption = {
  source: "inbox",
  selectionId: "one",
  category: "mail",
  label: "主邮箱 · 收件箱",
  account: "a@sample.invalid",
  domain: "work",
};
const sent: SourceOption = { ...inbox, source: "sent", category: "sent", label: "主邮箱 · 已发送" };
const calendar: SourceOption = {
  source: "calendar",
  selectionId: "private",
  category: "calendar",
  label: "家庭",
  account: "private",
  domain: "personal",
  localOnly: true,
};
const workspace: SourceOption = {
  source: "project",
  selectionId: "ws",
  category: "workspace",
  label: "合同",
  account: "ws",
  domain: "work",
};
const cli: SourceOption = {
  source: "link",
  selectionId: grant.instance,
  category: "cli",
  account: grant.account,
  label: "示例只读源",
  tool: grant.tool,
  domain: "work",
};
const configured: CoreSelection = {
  ...form,
  projectIds: ["ws"],
  personalProjectIds: ["ws"],
  officeProjectIds: ["ws"],
  mailIds: ["one"],
  calendarIds: ["private"],
  busyCalendarIds: ["private"],
  connectors: [grant, other],
  chatIds: ["conversation"],
  personalChatIds: ["conversation"],
  paused: ["inbox", "sent"],
  readers: [{ source: "inbox", provider: "api:test", model: "one", thoughtLevel: "high" }],
};
const options: CoreOptions = {
  enabled: true,
  revision: 7,
  selection: configured,
  provider: "api:example",
  model: "primary",
  projects: [{ id: "ws", name: "合同", path: "/example/fixture" }],
  mail: [{ id: "one", name: "主邮箱", email: inbox.account }],
  calendars: [{ id: "private", name: "家庭", domain: "personal", kind: "ics_file" }],
  chats: [{ id: "conversation", name: "汇报草案", projectId: "ws" }],
  connectors: [option, { ...option, instance: "cli:" + "b".repeat(32) }],
  engines: [{ id: "api:test", label: "接口", models: ["one", "two"] }],
  sources: [inbox, sent, calendar, workspace, cli],
};
const props = { options, form: configured, patch() {} };

type Control = ReactElement<{
  children?: ReactNode;
  "aria-label"?: string;
  onCheckedChange?(value: boolean): void;
  onClick?(): Promise<void>;
  onChange?(e: { target: { checked?: boolean; value?: string } }): void;
}>;
function elements(node: ReactNode): Control[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Control["props"]>(node)) return [];
  return [node, ...elements(node.props.children)];
}
// Exercise the actual element callbacks with an isolated host. No renderer/electron processes or service sessions.
function capture(render: () => ReactElement) {
  let tree!: ReactElement;
  function Render() {
    tree = render();
    return null;
  }
  renderToStaticMarkup(createElement(Render));
  return elements(tree);
}
function renderChild(child: Control) {
  const component = child.type as (props: unknown) => ReactElement;
  return capture(() => component(child.props));
}
function host(t: TestContext, core: object) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      setTimeout: () => 1,
      clearTimeout() {},
      veloom: { loom2: { core } },
    },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  });
}

test("C source opt-ins keep workspaces text-only until chosen, and drop dependent permissions without affecting neighboring sources", () => {
  const plain = { ...form, ...chooseProject(form, "ws", true) };
  assert.equal(plain.officeProjectIds, undefined);
  assert.equal(plain.chatIds, undefined);
  const withoutOffice = { ...configured, ...chooseProject(configured, "ws", false) };
  assert.deepEqual(withoutOffice.projectIds, []);
  assert.deepEqual(withoutOffice.officeProjectIds, []);
  assert.deepEqual(withoutOffice.personalProjectIds, []);
  const undone = { ...withoutOffice, ...toggleSource(withoutOffice, workspace, configured) };
  assert.ok(sameScope(configured, undone));
  const noChat = { ...configured, ...chooseChat(configured, "conversation", false) };
  assert.deepEqual(noChat.chatIds, []);
  assert.deepEqual(noChat.personalChatIds, []);
  const missing = settingsForSave(configured, { ...options, projects: [], mail: [], chats: [] });
  assert.ok(missing.lost);
  assert.deepEqual(missing.next.officeProjectIds, []);
  assert.deepEqual(missing.next.personalChatIds, []);
  assert.deepEqual(missing.next.readers, []);
  assert.deepEqual(missing.next.paused, []);
  assert.deepEqual(missing.next.calendarIds, ["private"]);
  const html = renderToStaticMarkup(createElement(CoreSettingsSources, props));
  assert.match(html, /读取 Office 和 PDF 正文.*checked/);
  assert.match(html, /只读取你输入的文字/);
  assert.match(html, /仅提取可读文字/);
  assert.doesNotMatch(
    renderToStaticMarkup(createElement(CoreSettingsSources, { ...props, form })),
    /读取 Office 和 PDF 正文/
  );
});

test("C personal calendar starts as local busy-only, cannot send to a reader until authorized for details", () => {
  let changed: Partial<CoreSelection> = {};
  const root = elements(
    CoreSettingsSources({
      ...props,
      form,
      patch: (patch) => {
        changed = patch;
      },
    })
  );
  const picker = root.find((c) => typeof c.type === "function" && c.type.name === "CalendarSources")!;
  renderChild(picker).find((c) => c.type === "input")!.props.onChange!({ target: { checked: true } });
  assert.deepEqual(changed, { calendarIds: ["private"], busyCalendarIds: ["private"] });
  const clear = chooseCalendar(configured, "private", false, true);
  assert.deepEqual(clear, { calendarIds: [], busyCalendarIds: [] });
  const selected = {
    ...configured,
    ...selectReader(configured, calendar.source, { provider: "api:test", model: "two" }),
  };
  assert.deepEqual(settingsForSave(selected, options).next.readers, configured.readers);
  const details = { ...selected, ...chooseCalendar(selected, "private", true, false) };
  assert.match(
    renderToStaticMarkup(createElement(CoreSettingsSources, { ...props, form: details })),
    /此个人日历的标题/
  );
  assert.deepEqual(
    settingsForSave(details, options).next.readers,
    configured.readers,
    "local-only source has no inherited assignment"
  );
});

test("C connector discovery is foreground-only, rejects mismatched instances, and grants one exact version/account/tool at a time", async (t) => {
  const probes: string[] = [];
  const changes: unknown[] = [];
  const defaults = { ...props, form, patch: (patch: Partial<CoreSelection>) => changes.push(patch) };
  host(t, {
    inspectConnector: async (instance: string) => {
      probes.push(instance);
      return [{ ...option, grant }];
    },
  });
  const html = renderToStaticMarkup(createElement(CoreSettingsSources, defaults));
  assert.deepEqual(probes, []);
  assert.match(html, /检查 示例只读源 · aaaaaa/);
  assert.match(html, /检查 示例只读源 · bbbbbb/);
  assert.doesNotMatch(html, /read\.tasks/);
  const widget = elements(CoreSettingsSources(defaults)).find((c) => "base" in c.props)!;
  const buttons = renderChild(widget).filter((c) => c.type === "button");
  assert.equal(buttons.length, 1);
  await buttons[0].props.onClick!();
  assert.deepEqual(probes, [grant.instance]);
  assert.deepEqual(changes, []);
  assert.throws(
    () => inspectedGrants(option, [{ ...option, grant: { ...grant, instance: "other" } }]),
    /实例/
  );
  const withUnexpectedField = { ...grant, command: "out-of-scope" };
  assert.throws(() => inspectedGrants(option, [{ ...option, grant: withUnexpectedField }]), /实例/);
  assert.throws(
    () =>
      inspectedGrants(option, [
        { ...option, grant },
        { ...option, grant },
      ]),
    /不唯一/
  );
  assert.deepEqual(
    inspectedGrants(option, [
      { ...option, grant },
      { ...option, grant: other },
    ]).length,
    2
  );
  const updated = chooseGrant(configured, { ...grant, revision: "new" }, true, "personal");
  assert.deepEqual(updated.connectors, [other, { ...grant, revision: "new", domain: "personal" }]);
  const removed = { ...configured, ...toggleSource(configured, cli, configured) };
  assert.deepEqual(removed.connectors, [other]);
  assert.ok(!included(removed, cli));
  assert.ok(sameScope(configured, { ...removed, ...toggleSource(removed, cli, configured) }));
});

test("C scheduling, independent process and desktop reminders are separate choices, all off before opt-in", () => {
  let patch: Partial<CoreSelection> = {};
  const loomi: LoomiSettings = {
    options: { ...options, selection: form },
    saving: false,
    refresh: async () => {},
    save: async (value) => {
      patch = value;
      return true;
    },
  };
  const html = renderToStaticMarkup(createElement(LoomiCadenceRows, { loomi }));
  assert.doesNotMatch(html, /\schecked=|aria-checked="true"/);
  assert.match(html, /aria-pressed="true"[^>]*><span>手动<\/span>/);
  const backgroundHtml = renderToStaticMarkup(createElement(LoomiBackground, { loomi }));
  const remindersHtml = renderToStaticMarkup(createElement(LoomiReminders, { loomi }));
  assert.match(backgroundHtml, /退出 Veloom 后继续运行 Loomi.*开机自动启动需另行开启/);
  assert.doesNotMatch(backgroundHtml + remindersHtml, /aria-checked="true"/);
  const cadenceEls = capture(() => LoomiCadenceRows({ loomi }));
  cadenceEls.find((e) => e.props.onCheckedChange)!.props.onCheckedChange!(true);
  assert.deepEqual(patch, { automation: { ...manualOnly, events: true } });
  const reminderRows = capture(() => LoomiReminders({ loomi })).find(
    (e) => typeof e.type === "function" && e.type.name === "LoomiReminderRows"
  )!;
  for (const [controls, field] of [
    [capture(() => LoomiBackground({ loomi })), "independent"],
    [renderChild(reminderRows), "notifications"],
  ] as const) {
    controls.find((e) => e.props.onCheckedChange)!.props.onCheckedChange!(true);
    assert.deepEqual(patch, { automation: { ...manualOnly, [field]: true } });
  }
  const weeklyBtn = cadenceEls.find(
    (e) => e.type === "button" && renderToStaticMarkup(e).includes("每周一 09:00")
  );
  weeklyBtn!.props.onClick!();
  assert.deepEqual(patch, { automation: { ...manualOnly, cadence: "weekly" } });
  const active = renderToStaticMarkup(
    createElement(LoomiCadenceRows, {
      loomi: { ...loomi, options: { ...options, selection: { ...form, ...patch } } },
      status: {
        running: true,
        independent: true,
        waiting: 2,
        issue: "待核对",
        nextUpdate: "2026-12-14T01:00:00Z",
      },
    })
  );
  assert.match(active, /独立后台运行中/);
  assert.match(active, /2 项等待.*下次更新/);
  assert.match(active, /待核对/);
  assert.match(active, /可能产生费用/);
});

test("D saved sources link one mailbox's inbox and sent. Pending edits gate clearing, independent readers preserve their own effort", () => {
  const groups = sourceGroups(options.sources);
  assert.deepEqual(groups[0], [inbox, sent]);
  assert.deepEqual(pauseGroup(configured, groups[0], false), { paused: [] });
  assert.deepEqual(pauseGroup(form, groups[0], true), { paused: ["inbox", "sent"] });
  const without = { ...configured, ...toggleSource(configured, sent, configured) };
  const next = settingsForSave(without, options).next;
  assert.deepEqual(next.mailIds, []);
  assert.deepEqual(next.paused, []);
  assert.deepEqual(next.readers, []);
  assert.ok(sameScope(configured, { ...without, ...toggleSource(without, inbox, configured) }));
  assert.ok(!sameScope(configured, without));
  assert.ok(sameScope(form, { ...form, readers: [], paused: [], automation: manualOnly }));
  const preserved = selectReader(configured, "inbox", { provider: "api:test", model: "one" });
  assert.deepEqual(preserved.readers, configured.readers);
  const switched = selectReader(configured, "inbox", { provider: "api:test", model: "two" });
  assert.deepEqual(switched.readers, [{ source: "inbox", provider: "api:test", model: "two" }]);
  assert.deepEqual(selectReader(configured, "inbox").readers, []);
  const html = groups
    .map((group) =>
      renderToStaticMarkup(
        createElement(LoomiSourceActions, { ...props, group, disabled: true, async clear() {} })
      )
    )
    .join("");
  assert.equal(html.match(/清除 .*? 的 Loomi 数据"/g)?.length, 4);
  assert.match(html, /收件箱和已发送/);
  assert.equal(html.match(/清除 .*? 的 Loomi 数据" disabled/g)?.length, 4);
  assert.match(html, /清除 主邮箱 · a@sample.invalid 的 Loomi 数据" disabled/);
  const readers = renderToStaticMarkup(
    createElement(SettingsLoomiReaders, {
      loomi: { options, saving: false, save: async () => false, refresh: async () => {} },
    })
  );
  assert.match(readers, /主邮箱 · a@sample.invalid · 收件箱的初筛模型/);
  assert.match(readers, /主邮箱 · a@sample.invalid · 已发送/);
  assert.doesNotMatch(readers, /家庭|<details/);
  const autoChatOptions: CoreOptions = {
    ...options,
    chats: [{ id: "chat-auto", projectId: "p1", name: "自动纳入会话" }],
    sources: [
      ...(options.sources ?? []),
      {
        source: "chat:chat-auto",
        category: "chat",
        selectionId: "chat-auto",
        label: "自动纳入会话",
        account: "",
        domain: "work",
        paused: false,
      },
    ],
    selection: {
      ...options.selection,
      projectIds: ["p1"],
      chatIds: [],
      autoProjectChats: true,
    },
  };
  const autoChatReaders = renderToStaticMarkup(
    createElement(SettingsLoomiReaders, {
      loomi: { options: autoChatOptions, saving: false, save: async () => false, refresh: async () => {} },
    })
  );
  assert.match(autoChatReaders, /自动纳入会话/);
});

test("D Loomi scope flushes edits before sending clear to the host and preserves state on a cancelled confirmation", async (t) => {
  const cleared: unknown[] = [];
  let accept = false,
    refreshed = 0;
  host(t, {
    clearSource: async (...args: unknown[]) => {
      cleared.push(args);
      return { cleared: accept, matters: 0 };
    },
  });
  let changes!: ReturnType<typeof useLoomiChanges>;
  const view = capture(() => {
    changes = useLoomiChanges(async () => {
      refreshed++;
    });
    return createElement(LoomiSourceActions, {
      ...props,
      group: [inbox, sent],
      disabled: changes.saving,
      clear: (item) => changes.clear(options, item),
    });
  });
  const clear = renderChild(view[0]).find(
    (node) => node.props["aria-label"] === "清除 主邮箱 · a@sample.invalid 的 Loomi 数据"
  )!.props.onClick!;
  const unsubscribe = registerAutoSaveFlush(async () => false, "loom");
  try {
    await clear();
  } finally {
    unsubscribe();
  }
  assert.deepEqual(cleared, []);
  await clear();
  assert.deepEqual(cleared, [[inbox.source, 7]]);
  assert.equal(refreshed, 0);
  accept = true;
  await Promise.all([clear(), clear()]);
  assert.equal(cleared.length, 2, "one confirmation per user gesture");
  assert.equal(refreshed, 1);
});

test("C primary and optional screening choices never leak effort across engines, and preserve missing and restricted selections", () => {
  assert.deepEqual(modelChoice("organize", "provider", "codex"), {
    loomBackgroundDeferred: false,
    loomBackgroundProviderId: "codex",
    loomBackgroundModelId: null,
    loomBackgroundThoughtLevel: null,
  });
  assert.deepEqual(modelChoice("screen", "provider", ""), {
    loomLightProviderId: null,
    loomLightModelId: null,
    loomLightThoughtLevel: null,
  });
  assert.deepEqual(modelChoice("screen", "model", "x"), {
    loomLightModelId: "x",
    loomLightThoughtLevel: null,
  });
  assert.deepEqual(modelChoice("organize", "thought", "high"), { loomBackgroundThoughtLevel: "high" });
  assert.deepEqual(modelChoice("screen", "thought", "low"), { loomLightThoughtLevel: "low" });
  const markup = renderToStaticMarkup(
    createElement(CoreSettingsModels, {
      preferences: {
        ...DEFAULT_APP_PREFERENCES,
        loomBackgroundProviderId: "codex",
        loomLightProviderId: "api:missing",
        loomLightModelId: "custom",
        loomLightThoughtLevel: "low",
      },
      providers: [
        {
          id: "codex",
          label: "Codex",
          vendor: "本机",
          protocol: "acp-native",
          cliInstalled: false,
          cliPath: null,
          cliVersion: null,
          adapterAvailable: false,
          launchCommand: null,
          launchArgs: [],
          ready: false,
        },
      ],
      onNotice() {},
      async onUpdatePreferences() {},
    })
  );
  assert.match(markup, /value="codex" selected/);
  assert.match(markup, /未就绪/);
  assert.match(markup, /api:missing · 不可用/);
  assert.match(markup, /custom · 未在列表/);
  assert.match(markup, /value="low" selected/);
});

test("C source edits use a single pinned revision, keep a matching source assignment and omit out-of-scope busy-only readers", async (t) => {
  const updates: Array<{ form: CoreSelection; revision: number }> = [];
  let committed = false;
  host(t, {
    overview: async () => ({ options }),
    configure: async (form: CoreSelection, revision: number) => {
      updates.push({ form, revision });
    },
  });
  const field = {
    ...configured,
    readers: [...configured.readers!, { source: calendar.source, provider: "api:other", model: "hidden" }],
  };
  let changes!: ReturnType<typeof useLoomiChanges>;
  capture(() => {
    changes = useLoomiChanges(async () => {
      committed = true;
    });
    return createElement("div");
  });
  await Promise.all([changes.save(options, field), changes.save(options, field)]);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].revision, options.revision);
  assert.ok(sameScope(updates[0].form, configured));
  assert.equal(committed, true);
  const moved = settingsForSave(
    {
      ...configured,
      personalProjectIds: [],
      officeProjectIds: [],
      paused: [workspace.source],
      readers: [{ source: workspace.source, provider: "api:test", model: "two" }],
    },
    options
  );
  assert.deepEqual(moved.next.paused, [workspace.source]);
  assert.equal(moved.next.readers?.[0].source, workspace.source);
});
