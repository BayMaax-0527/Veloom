import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  buildTitlebarBreadcrumbs,
  type BuildTitlebarBreadcrumbsInput,
} from "../packages/ui/src/app/AppTitlebarBreadcrumbs.js";

function makeBaseInput(
  overrides: Partial<BuildTitlebarBreadcrumbsInput> = {}
): BuildTitlebarBreadcrumbsInput {
  return {
    navTab: "space",
    activeProject: { name: "个人工作区", path: "/tmp/workspace" },
    spaceCategory: "all",
    spaceLocation: { path: "", directory: true },
    pluginsNavView: { kind: "marketplace" },
    installedPluginEntries: [{ key: "github", displayName: "GitHub" }],
    marketplaceCatalog: { items: [{ id: "figma", displayName: "Figma" } as never] },
    loomSubView: "graph",
    loom2Snapshot: { docs: [{ docId: "doc-1", title: "架构笔记" } as never] },
    loomSelectedDocId: null,
    todoSelectedTitle: null,
    todoCreating: false,
    onBrowseSpaceBreadcrumb: () => {},
    onReturnTodoList: () => {},
    onReturnLoomHome: () => {},
    onOpenPluginHome: () => {},
    ...overrides,
  };
}

test("buildTitlebarBreadcrumbs keeps root views single-level without repeating capsule filters", () => {
  const spaceRoot = buildTitlebarBreadcrumbs(makeBaseInput({ navTab: "space", spaceCategory: "markdown" }));
  assert.deepEqual(
    spaceRoot.items.map((i) => i.label),
    ["空间"]
  );
  assert.equal(spaceRoot.items[0].onClick, undefined);
  assert.equal(spaceRoot.items[0].title, "/tmp/workspace");

  const todoRoot = buildTitlebarBreadcrumbs(makeBaseInput({ navTab: "todo" }));
  assert.deepEqual(
    todoRoot.items.map((i) => i.label),
    ["待办"]
  );

  const loomGraph = buildTitlebarBreadcrumbs(makeBaseInput({ navTab: "loom", loomSubView: "graph" }));
  assert.deepEqual(
    loomGraph.items.map((i) => i.label),
    ["Loomi"]
  );

  const loomDocsList = buildTitlebarBreadcrumbs(makeBaseInput({ navTab: "loom", loomSubView: "docs" }));
  assert.deepEqual(
    loomDocsList.items.map((i) => i.label),
    ["Loomi"]
  );

  const schedules = buildTitlebarBreadcrumbs(makeBaseInput({ navTab: "schedules" }));
  assert.deepEqual(
    schedules.items.map((i) => i.label),
    ["定时任务"]
  );

  const pluginsHome = buildTitlebarBreadcrumbs(
    makeBaseInput({ navTab: "plugins", pluginsNavView: { kind: "marketplace" } })
  );
  assert.deepEqual(
    pluginsHome.items.map((i) => i.label),
    ["插件"]
  );

  const pluginsSkills = buildTitlebarBreadcrumbs(
    makeBaseInput({ navTab: "plugins", pluginsNavView: { kind: "skills" } })
  );
  assert.deepEqual(
    pluginsSkills.items.map((i) => i.label),
    ["插件"]
  );

  const pluginsInstalled = buildTitlebarBreadcrumbs(
    makeBaseInput({ navTab: "plugins", pluginsNavView: { kind: "installed", groupId: "common" } })
  );
  assert.deepEqual(
    pluginsInstalled.items.map((i) => i.label),
    ["插件"]
  );
});

test("buildTitlebarBreadcrumbs builds clickable ancestor paths for nested Space, Todo, Loom, and Plugins pages", () => {
  const spaceCalls: Array<[string, string | undefined]> = [];
  const nestedFile = buildTitlebarBreadcrumbs(
    makeBaseInput({
      navTab: "space",
      spaceCategory: "markdown",
      spaceLocation: { path: "对话归档/2026/测试.md", directory: false },
      onBrowseSpaceBreadcrumb: (path, cat) => spaceCalls.push([path, cat]),
    })
  );
  assert.deepEqual(
    nestedFile.items.map((i) => i.label),
    ["空间", "对话归档", "2026", "测试.md"]
  );
  assert.equal(typeof nestedFile.items[0].onClick, "function");
  assert.equal(typeof nestedFile.items[1].onClick, "function");
  assert.equal(typeof nestedFile.items[2].onClick, "function");
  assert.equal(nestedFile.items[3].onClick, undefined);
  nestedFile.items[0].onClick?.();
  nestedFile.items[1].onClick?.();
  nestedFile.items[2].onClick?.();
  assert.deepEqual(spaceCalls, [
    ["", "markdown"],
    ["对话归档", undefined],
    ["对话归档/2026", undefined],
  ]);

  let todoReturned = 0;
  const todoCreate = buildTitlebarBreadcrumbs(
    makeBaseInput({
      navTab: "todo",
      todoCreating: true,
      onReturnTodoList: () => {
        todoReturned += 1;
      },
    })
  );
  assert.deepEqual(
    todoCreate.items.map((i) => i.label),
    ["待办", "新建待办"]
  );
  todoCreate.items[0].onClick?.();
  assert.equal(todoReturned, 1);

  const todoDetail = buildTitlebarBreadcrumbs(
    makeBaseInput({
      navTab: "todo",
      todoSelectedTitle: "整理周报",
      onReturnTodoList: () => {
        todoReturned += 1;
      },
    })
  );
  assert.deepEqual(
    todoDetail.items.map((i) => i.label),
    ["待办", "整理周报"]
  );
  todoDetail.items[0].onClick?.();
  assert.equal(todoReturned, 2);

  let loomReturned = 0;
  const loomDoc = buildTitlebarBreadcrumbs(
    makeBaseInput({
      navTab: "loom",
      loomSubView: "docs",
      loomSelectedDocId: "doc-1",
      onReturnLoomHome: () => {
        loomReturned += 1;
      },
    })
  );
  assert.deepEqual(
    loomDoc.items.map((i) => i.label),
    ["Loomi", "架构笔记"]
  );
  loomDoc.items[0].onClick?.();
  assert.equal(loomReturned, 1);

  let pluginReturned = 0;
  const pluginCategory = buildTitlebarBreadcrumbs(
    makeBaseInput({
      navTab: "plugins",
      pluginsNavView: { kind: "marketplace", category: "设计协作" },
      onOpenPluginHome: () => {
        pluginReturned += 1;
      },
    })
  );
  assert.deepEqual(
    pluginCategory.items.map((i) => i.label),
    ["插件", "设计协作"]
  );
  pluginCategory.items[0].onClick?.();
  assert.equal(pluginReturned, 1);

  const pluginDetail = buildTitlebarBreadcrumbs(
    makeBaseInput({
      navTab: "plugins",
      pluginsNavView: { kind: "detail", itemKey: "figma" },
      onOpenPluginHome: () => {
        pluginReturned += 1;
      },
    })
  );
  assert.deepEqual(
    pluginDetail.items.map((i) => i.label),
    ["插件", "Figma"]
  );
  pluginDetail.items[0].onClick?.();
  assert.equal(pluginReturned, 2);
});

test("AppTitlebar hides the right-pane toggle on non-chat tabs and removes the floating capture launcher everywhere", async () => {
  const [titlebarSrc, sidebarSrc] = await Promise.all([
    readFile("packages/ui/src/app/AppTitlebar.tsx", "utf8"),
    readFile("packages/ui/src/components/UnifiedSidebar.tsx", "utf8"),
  ]);
  assert.match(titlebarSrc, /\{navTab === "chat" && !showRightPane && \(/);
  assert.doesNotMatch(titlebarSrc, /返回对话后使用右侧栏/);
  assert.doesNotMatch(titlebarSrc, /disabled=\{navTab !== "chat"\}/);
  // Collapsed-only "新建对话" button removed from leading chrome
  assert.doesNotMatch(titlebarSrc, /SquarePen/);
  assert.doesNotMatch(titlebarSrc, /aria-label="新建对话"/);
  assert.doesNotMatch(titlebarSrc + sidebarSrc, /onOpenQuickCapture|快捷收集|<Inbox/);
});

test("Loom and task breadcrumbs do not copy a sensitive title into labels or tooltips", () => {
  const title = "密钥：EXAMPLE_PRIVATE_FIXTURE";
  const loom = buildTitlebarBreadcrumbs(
    makeBaseInput({
      navTab: "loom",
      loomSubView: "matters",
      loomSelectedDocId: "track:1",
      loom2Snapshot: { docs: [], matters: [{ id: "track:1", title } as never] },
    })
  );
  const todo = buildTitlebarBreadcrumbs(
    makeBaseInput({ navTab: "todo", todoSelectedTitle: "请联系 member@example.test" })
  );
  assert.equal(loom.items.length, 2);
  assert.equal(todo.items.length, 2);
  assert.doesNotMatch(JSON.stringify([loom, todo]), /@example|EXAMPLE_PRIVATE_FIXTURE/);
});

test("AppTitlebar mounts after .vl-workbench in DOM order so collapsed leading buttons stay no-drag on macOS", async () => {
  const [appSrc, shellCss] = await Promise.all([
    readFile("packages/ui/src/App.tsx", "utf8"),
    readFile("packages/ui/src/styles/theme/ThemeShell.css", "utf8"),
  ]);
  const workbenchEnd = appSrc.indexOf("</section>");
  const titlebarStart = appSrc.indexOf("<AppTitlebar");
  const modalsStart = appSrc.indexOf("<AppModalsHost");
  assert.ok(
    workbenchEnd > 0 && titlebarStart > workbenchEnd,
    "AppTitlebar must follow .vl-workbench in DOM order"
  );
  assert.ok(modalsStart > titlebarStart, "AppModalsHost must remain after AppTitlebar in DOM order");
  assert.match(
    shellCss,
    /\.vl-shell\[data-loomi\] \.vl-window-chrome\s*\{[^}]*z-index:\s*var\(--vl-z-chrome\)/
  );
  assert.match(
    shellCss,
    /\.vl-shell\[data-loomi\]\[data-sidebar-collapsed="true"\] \.vl-window-chrome\s*\{[^}]*grid-column:\s*1 \/ -1/
  );
  assert.match(
    shellCss,
    /\.vl-shell\[data-rightbar-docked="true"\]:not\(\[data-loomi\]\) \.vl-window-chrome/
  );
  assert.match(
    shellCss,
    /\.vl-shell\[data-sidebar-collapsed="true"\] \.vl-window-leading\s*\{[^}]*-webkit-app-region:\s*no-drag/
  );
});
