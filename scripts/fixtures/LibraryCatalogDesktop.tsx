import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import "../../packages/ui/src/styles/Theme.css";
import { ConfirmDialogHost } from "../../packages/ui/src/components/ConfirmDialog.js";
import { flushAllAutoSaves } from "../../packages/ui/src/components/AutoSaveRegistry.js";
import { planDocumentMerge } from "../../packages/ui/src/components/CoreDocumentMerge.js";
import {
  LoomWorkbenchV2View,
  type LoomSubView,
} from "../../packages/ui/src/components/LoomWorkbenchV2View.js";
import { RightLoomV2DocTab } from "../../packages/ui/src/components/RightLoomV2Tab.js";
import { RightContentCatalog } from "../../packages/ui/src/components/RightContentCatalog.js";
import { TodoReviewHubView } from "../../packages/ui/src/components/TodoReviewHubView.js";
import { toSnapshot } from "../../packages/ui/src/components/CoreOverview.js";
import { buildLoomCatalog } from "../../packages/ui/src/components/LoomCatalog.js";
import type { CoreEdit, CoreRevision, LibraryDocument } from "../../packages/shared/src/LoomCoreTypes.js";
import type { ExportRequest } from "../../packages/shared/src/LoomExport.js";
import type { PromptAttachment } from "../../packages/shared/src/CoreTypes.js";
import { libraryCase } from "./LibraryCatalogCases.js";

interface Page {
  id: string | null;
  target: string | null;
  view: LoomSubView;
  search: string;
}

/** A real React surface over an isolated in-memory IPC double. No host, model, file or mailbox access. */
export function mountCatalog() {
  const { state, policy, roster, mail, shared } = libraryCase();
  const root = createRoot(document.getElementById("app")!);
  const records = new Map(state.library!.map((doc) => [doc.id, [structuredClone(doc)]]));
  const edits: CoreEdit[] = [];
  const exports: ExportRequest[] = [];
  const opens: Array<{ id: string; anchor?: string }> = [];
  const history: Page[] = [];
  let page: Page = { view: "graph", id: null, target: null, search: "" };
  let right = false,
    width = 950,
    height = 700,
    scope = 1,
    visible = true;
  let selectedTodo: string | null = null;
  let extra: "todos" | "catalog" | undefined;
  const attachments: PromptAttachment[] = [];
  let beforeRead: Promise<void> | undefined;
  let submit: null | (() => boolean | Promise<boolean>) = null;
  function snapshot() {
    return toSnapshot({
      ...state,
      library: visible ? [...records.values()].map((items) => items.at(-1)!) : [],
      documents: visible ? state.documents : [],
      matters: visible ? state.matters : [],
      actions: visible ? state.actions : [],
      options: { ...state.options, revision: scope },
      coverage: visible ? state.coverage : [],
    });
  }
  function commit(doc: LibraryDocument, title: string, body: string) {
    const revision = doc.revision + 1;
    const paragraphs = (body ? body.split("\n\n") : []).map((text, i) => {
      const p = doc.paragraphs[i];
      if (p?.text === text) return p;
      return {
        id: p?.id ?? String(i + 1).repeat(32),
        text,
        refs: p?.refs ?? [],
        human: true,
        revision: (p?.revision ?? 0) + 1,
        digest: (revision.toString(16) + i).repeat(32),
      };
    });
    const next: LibraryDocument = {
      ...doc,
      revision,
      title,
      body,
      paragraphs,
      author: "human",
      note: "本人编辑",
      evidence: body ? doc.evidence : [],
    };
    records.get(doc.id)!.push(next);
    return structuredClone(next);
  }
  const core = {
    overview: async () => {
      const view = snapshot();
      await beforeRead;
      return view;
    },
    history: async (id: string): Promise<CoreRevision[]> =>
      visible ? structuredClone(records.get(id) ?? []) : [],
    edit: async (input: CoreEdit) => {
      if (!visible) throw new Error("授权已撤回");
      const versions = records.get(input.id)!;
      const latest = versions.at(-1)!;
      const base = versions.find((v) => v.revision === input.revision)!;
      if (!base || (input.resolutionBase && latest.revision !== input.revision))
        throw new Error("库中版本再次更新");
      const merged = planDocumentMerge(base, input, latest)?.resolve({});
      if (!merged) throw new Error("同一段已有新版本，请对比差异后再保存。输入已保留");
      edits.push(input);
      return commit(latest, merged.title, merged.body);
    },
    inspect: async (id: string, ref: string) => {
      const proof = snapshot()
        .library?.find((d) => d.id === id)
        ?.evidence.find((e) => e.id === ref);
      if (!proof) throw new Error("原文不可读");
      return { content: proof.quote, start: proof.start, end: proof.end };
    },
    exportDocuments: async (request: ExportRequest) => {
      exports.push(request);
      return { canceled: true, items: [] };
    },
    deliveryList: async () => [],
  };
  Object.defineProperty(window, "veloom", {
    configurable: true,
    value: {
      loom2: { core, onProgress: () => () => {}, onUpdated: () => () => {} },
    },
  });
  function render() {
    const current = snapshot();
    const catalog = buildLoomCatalog(current);
    const select = (id: string | null, target?: string | null) => {
      if (page.id !== id) history.push(page);
      page = { ...page, id, target: target ?? null };
    };
    if (extra) {
      const go = (id: string, anchor?: string | null) => {
        if (!id) throw new Error("Missing target");
        right = extra === "catalog";
        extra = undefined;
        page = { view: "docs", id, target: anchor ?? null, search: "" };
        render();
      };
      root.render(
        <div style={{ width, height }}>
          {extra === "todos" ? (
            <TodoReviewHubView
              actions={current.actions}
              documents={current.documents}
              catalog={catalog}
              action={current.actions.find((a) => a.actionId === selectedTodo) ?? null}
              activeCategory="open"
              nowMs={Date.now()}
              project={null}
              providers={[]}
              defaultProviderId={null}
              runningCycle={false}
              creatingTodo={false}
              searchQuery=""
              onSearchQueryChange={() => {}}
              onBackToList={() => {}}
              onCreatingChange={() => {}}
              onSelectCategory={() => {}}
              onPickProject={() => {}}
              onRefresh={async () => {}}
              onRunFastCycle={async () => {}}
              onSelectAction={(id) => {
                selectedTodo = id;
                render();
              }}
              onInspectStarMap={() => {}}
              onOpenLoomDoc={go}
              onOpenLoomPanorama={() => {}}
              onOpenSpaceFile={() => {}}
            />
          ) : (
            <RightContentCatalog
              projectRoot={null}
              loomCatalog={catalog}
              loom2Actions={current.actions}
              loom2Docs={current.libraryCards}
              onOpenFile={() => {}}
              onOpenLoom2Doc={(id) => go(id)}
            />
          )}
        </div>
      );
      return;
    }
    root.render(
      <div style={{ width, height }}>
        <ConfirmDialogHost />
        {right ? (
          <RightLoomV2DocTab
            docId={page.id!}
            active
            fallbackTitle="无效的缓存标题"
            projectId="test"
            catalog={catalog}
            anchor={page.target ?? undefined}
            onDirtyChange={() => {}}
            onSaved={async () => render()}
            onRegisterSendAction={(fn) => {
              submit = fn;
            }}
            onSendDocPromptToChat={async (_, reference) => {
              attachments.push(reference);
              return true;
            }}
            onOpenInLoomMain={(id, anchor) => opens.push({ id, anchor })}
          />
        ) : (
          <LoomWorkbenchV2View
            project={null}
            snapshot={current}
            catalog={catalog}
            subView={page.view}
            activeRoleFilter="all"
            docReturnTarget="list"
            searchQuery={page.search}
            starMapMode="panorama"
            focusedCoreId={null}
            selectedDocId={page.id}
            highlightedAnchorId={page.target}
            runningCycle={false}
            refreshSignal={0}
            onSearchQueryChange={(search) => {
              page = { ...page, search };
              render();
            }}
            onSubViewChange={(view) => {
              page = { ...page, view };
              render();
            }}
            onStarMapModeChange={() => {}}
            onSelectDoc={select}
            onBack={
              history.length
                ? () => {
                    page = history.pop()!;
                    render();
                  }
                : undefined
            }
            onPickProject={() => {}}
            onOpenTodoAction={() => {}}
            onRefreshAll={async () => render()}
            onRunFastCycle={async () => {}}
          />
        )}
      </div>
    );
  }
  flushSync(render);
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const frame = () =>
    new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  const wait = async () => {
    await tick();
    await frame();
    for (let i = 0; i < 60 && document.querySelector(".lc-document .dp-placeholder"); i++) {
      await tick();
      await frame();
    }
    // Let passive effects and follow-up rAF callbacks from any just-resolved React.lazy subtree settle.
    await tick();
    await frame();
  };
  const button = (label: string, from: ParentNode = document) =>
    [...from.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
  const field = (label: string) =>
    document.querySelector<HTMLInputElement | HTMLTextAreaElement>(
      '[aria-label="' + label + '"]:is(input,textarea)'
    );
  return {
    wait,
    button,
    field,
    policy,
    roster,
    mail,
    shared,
    edits,
    exports,
    opens,
    snapshot,
    sent: () => attachments.length,
    attachments,
    submit: () => submit?.(),
    delayRead() {
      let release!: () => void;
      beforeRead = new Promise((resolve) => {
        release = () => {
          beforeRead = undefined;
          resolve();
        };
      });
      return release;
    },
    flush: () => flushAllAutoSaves(right ? "loomPane" : "loom"),
    async layout(w: number, dark = false, h = 700) {
      width = w;
      height = h;
      document.documentElement.dataset.theme = dark ? "dark" : "light";
      flushSync(render);
      await wait();
    },
    async show(id: string, target: string | null = null, isRight = false) {
      extra = undefined;
      right = isRight;
      page = { view: "docs", id, target, search: "" };
      flushSync(render);
      await wait();
    },
    async list(view: "todos" | "catalog") {
      extra = view;
      flushSync(render);
      await wait();
    },
    async access(next: boolean) {
      scope++;
      visible = next;
      flushSync(render);
      await wait();
      await wait();
    },
    remote(body: string) {
      const latest = records.get(page.id!)!.at(-1)!;
      commit(latest, latest.title, body);
    },
    async click(label: string, from: ParentNode = document) {
      const b = button(label, from);
      if (!b || b.disabled) throw new Error("Missing button " + label);
      b.click();
      await wait();
      await wait();
    },
    async type(label: string, value: string) {
      const input = field(label);
      if (!input) throw new Error("Missing input " + label);
      const proto =
        input instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await wait();
    },
  };
}
