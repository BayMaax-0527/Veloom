import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import type { TestContext } from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { PromptAttachment, StreamEvent } from "../../packages/shared/src/Types.js";
import type { MatterTurnTarget } from "../../packages/shared/src/MatterAttachment.js";
import { setActiveLocale } from "../../packages/shared/src/I18n.js";

// Exercise the real host callback without mounting its editor or the plugin stylesheet.
const css = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.endsWith(".css"))
      return { url: "data:text/javascript,export default {};", shortCircuit: true };
    if (specifier === "../components/RightWorkbenchPane.js") {
      return {
        url: "data:text/javascript,export function RightWorkbenchPane(){ return null }",
        shortCircuit: true,
      };
    }
    return next(specifier, context);
  },
});
const [{ useAppState }, { AppRightPaneHost }, { ChatWelcomeHero }, { DEFAULT_PREFERENCES }] =
  await Promise.all([
    import("../../packages/ui/src/app/UseAppState.js"),
    import("../../packages/ui/src/app/AppRightPaneHost.js"),
    import("../../packages/ui/src/components/ChatWelcomeHero.js"),
    import("../../packages/ui/src/app/AppTypes.js"),
  ]).finally(() => css.deregister());

const doc = {
  id: "x",
  title: "样本内部标题",
  body: "样本内部正文",
  createdAt: "2026-12-10T05:00:00.000Z",
  revision: 1,
  status: "current",
  proposals: [],
  unknowns: [],
};
const note: PromptAttachment = { id: "loom2:x", kind: "loom_note", name: doc.title };
const file: PromptAttachment = { id: "file:doc", kind: "file", name: "普通文档" };
const noop = () => {};
const empty = async () => [];

async function mount(t: TestContext) {
  const storage = new Map<string, string>([["veloom:locale", "zh-CN"]]);
  setActiveLocale("zh-CN");
  const sent: { id: string; text: string; attachments?: PromptAttachment[] }[] = [];
  const handlers = new Set<(event: StreamEvent) => void>();
  const session = (id: string, projectId: string) => ({
    id,
    projectId,
    providerId: "antigravity",
    modelId: null as string | null,
  });
  const docs = [doc];
  const access = { enabled: true, selection: {}, revision: 7 };
  const targets: (MatterTurnTarget | undefined)[] = [];
  const api = {
    providers: { list: empty },
    schedules: { list: empty },
    files: { listDrafts: empty },
    settings: {
      getPreferences: async () => ({ ...DEFAULT_PREFERENCES, locale: "zh-CN" }),
      setThemeSource: async () => null,
    },
    projects: {
      list: async () => [
        { id: "p", path: "/sample" },
        { id: "q", path: "/alternate" },
      ],
    },
    extensions: { listPlugins: empty, listMcpServers: empty, listSkills: empty },
    sessions: {
      getMessages: empty,
      getOrganization: async () => ({}),
      list: async (projectId: string) =>
        (projectId === "p" ? ["a", "b"] : ["c"]).map((id) => session(id, projectId)),
      create: async (id: string) => session("created", id),
      forkFromMessage: async () => ({ ...session("fork", "p"), title: "分支" }),
    },
    loom2: {
      core: { overview: async () => ({ options: { ...access }, documents: [...docs], actions: [] }) },
    },
    chat: {
      onEvent: (handler: (event: StreamEvent) => void) => {
        handlers.add(handler);
        return () => {
          handlers.delete(handler);
        };
      },
      send: async (
        id: string,
        text: string,
        attachments?: PromptAttachment[],
        expected?: MatterTurnTarget
      ) => {
        targets.push(expected);
        sent.push({ id, text, attachments });
        return { ok: true };
      },
    },
  };
  const events = { addEventListener: noop, removeEventListener: noop };
  const win = {
    ...events,
    HTMLIFrameElement: class {},
    innerWidth: 1200,
    clearTimeout,
    setTimeout: (fn: () => void, ms: number) => (ms > 1000 ? 0 : setTimeout(fn, ms)),
    localStorage: { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) },
    veloom: api,
  };
  const document = {
    ...events,
    nodeType: 9,
    defaultView: win,
    activeElement: null,
    documentElement: { setAttribute: noop, style: { setProperty: noop } },
  };
  const globals = { document, window: win, IS_REACT_ACT_ENVIRONMENT: true };
  const before = Object.getOwnPropertyDescriptors(globalThis);
  for (const [k, value] of Object.entries(globals))
    Object.defineProperty(globalThis, k, { value, configurable: true });
  const root = createRoot({
    ...events,
    nodeType: 1,
    nodeName: "DIV",
    tagName: "DIV",
    ownerDocument: document,
  } as unknown as HTMLElement);
  t.after(async () => {
    await act(async () => root.unmount());
    setActiveLocale("zh-CN");
    for (const key of Object.keys(globals)) {
      if (before[key]) Object.defineProperty(globalThis, key, before[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  let app!: ReturnType<typeof useAppState>;
  function App() {
    app = useAppState();
    return null;
  }
  await act(async () => root.render(createElement(App)));
  assert.equal(app.activeSessionId, "a");
  assert.equal(app.loom.loom2Snapshot?.documents[0].title, doc.title);
  const restart = async () => {
    await act(async () => root.render(createElement(App, { key: "restart" })));
    assert.equal(app.activeSessionId, "a");
  };
  return {
    get app() {
      return app;
    },
    storage,
    docs,
    sent,
    api,
    restart,
    targets,
    access,
    emit: (ev: StreamEvent) => {
      for (const fn of handlers) {
        fn(ev);
      }
    },
  };
}

export { mount, noop, doc, note, file, AppRightPaneHost, ChatWelcomeHero };
