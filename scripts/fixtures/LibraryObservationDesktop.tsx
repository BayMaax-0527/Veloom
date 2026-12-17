import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import "../../packages/ui/src/styles/Theme.css";
import "../../packages/ui/src/components/LoomLibrary.css";
import "../../packages/ui/src/components/LoomStars.css";
import "../../packages/ui/src/components/LoomReading.css";
import "../../packages/ui/src/components/CorePanorama.css";
import "../../packages/ui/src/components/CoreLearning.css";
import "../../packages/ui/src/components/CoreExport.css";
import "../../packages/ui/src/components/CoreReprepare.css";

import { buildLoomCatalog } from "../../packages/ui/src/components/LoomCatalog.js";
import { toSnapshot } from "../../packages/ui/src/components/CoreOverview.js";
import {
  LoomWorkbenchV2View,
  type LoomSubView,
} from "../../packages/ui/src/components/LoomWorkbenchV2View.js";
import { RightLoomV2DocTab } from "../../packages/ui/src/components/RightLoomV2Tab.js";
import type {
  CoreDocument,
  LibraryDocument,
  LibraryObservation,
} from "../../packages/shared/src/LoomCoreTypes.js";
import { citation, libraryCase } from "./LibraryCatalogCases.js";

function material(doc: LibraryDocument, title: string, parts: string[]) {
  doc.title = doc.topic = title;
  doc.body = parts.join("\n\n");
  doc.contextIds = [];
  doc.matterIds = [];
  doc.paragraphs.forEach((p, i) => {
    p.text = parts[i];
    const id = title + i;
    p.refs = [id];
    Object.assign(doc.evidence[i], {
      id,
      title,
      subject: title,
      value: p.text,
      quote: p.text,
      end: p.text.length,
    });
  });
}

export function mountObservations() {
  const { state, policy, roster: progress, next: other, budget: goal, mail: relief, meeting } = libraryCase();
  material(progress, "新港项目验收记录", [
    "## 年度进展\n上半年完成首批设备验收。",
    "10 月和 11 月各有一批设备**延期验收**。",
    "验收组在 11 月出现两名专员的空缺。",
  ]);
  material(goal, "新港项目投运计划", ["项目组已确认，设备必须在年底前投运。"]);
  material(relief, "新港项目人员调整", ["12 月 5 日，两名验收专员已到岗。"]);
  material(other, "南岸项目验收记录", [progress.paragraphs[1].text]);
  const policyContext: CoreDocument = {
    ...meeting,
    id: "policy-reading",
    title: "报销适用范围",
    documentRefs: [citation(policy, 0)],
    evidence: policy.evidence,
    proposals: [],
    conclusion: "这是差旅报销标准。",
    reasons: ["没有本人分工。"],
  };
  const analysis: CoreDocument = {
    ...meeting,
    id: "project-reading",
    title: "新港项目投运评估",
    documentRefs: [citation(goal, 0)],
    evidence: goal.evidence,
    proposals: [],
    conclusion: "投运时间仍取决于验收进展。",
    unknowns: ["验收完成日期仍待确认。"],
  };
  const decision: CoreDocument = {
    ...meeting,
    id: "relief-reading",
    title: "验收组人员安排",
    documentRefs: [citation(relief, 0)],
    evidence: relief.evidence,
    proposals: [],
    conclusion: "调岗已确认。",
    decisions: ["同意跨组补员。"],
  };
  state.documents = [policyContext, analysis, decision];
  state.matters = [];
  state.actions = [];
  const note: LibraryObservation = {
    id: "obs:1",
    status: "reduced",
    note: "验收人员已补齐，年底投运受人手不足影响的风险有所降低。",
    limit: "尚无两批设备通过验收的记录，投运时间仍待确认。",
    refs: [citation(progress, 1), citation(goal, 0), citation(progress, 2)],
    counter: [citation(relief, 0)],
  };
  function publish(item: LibraryObservation = note) {
    for (const doc of state.library!) {
      doc.observations = [...item.refs, ...item.counter].some((ref) => ref?.id === doc.id)
        ? [structuredClone(item)]
        : [];
    }
  }
  publish();
  const root = createRoot(document.getElementById("app")!);
  let id: string | null = null,
    target: string | null = null,
    view: LoomSubView = "graph";
  let width = 950,
    right = false;
  const frame = () =>
    new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  const wait = async () => {
    await frame();
    for (let i = 0; i < 60 && document.querySelector(".lc-document .dp-placeholder"); i++) await frame();
  };
  Object.defineProperty(window, "veloom", {
    value: {
      loom2: {
        core: { deliveryList: async () => [] },
        onProgress: () => () => {},
        onUpdated: () => () => {},
      },
    },
  });
  function render() {
    const snapshot = toSnapshot(state);
    const catalog = buildLoomCatalog(snapshot);
    root.render(
      <div style={{ width, height: 700 }}>
        {right && id ? (
          <RightLoomV2DocTab
            projectId="test"
            active
            docId={id}
            catalog={catalog}
            fallbackTitle=""
            onDirtyChange={() => {}}
            onOpenInLoomMain={(id, anchor) => void show(id, anchor)}
          />
        ) : (
          <LoomWorkbenchV2View
            project={null}
            snapshot={snapshot}
            catalog={catalog}
            subView={view}
            selectedDocId={id}
            highlightedAnchorId={target}
            activeRoleFilter="all"
            searchQuery=""
            focusedCoreId={null}
            docReturnTarget="graph"
            starMapMode="panorama"
            refreshSignal={0}
            runningCycle={false}
            onSelectDoc={(next, anchor) => {
              id = next;
              target = anchor ?? null;
            }}
            onSubViewChange={(next) => {
              view = next;
              render();
            }}
            onStarMapModeChange={() => {}}
            onSearchQueryChange={() => {}}
            onPickProject={() => {}}
            onOpenTodoAction={() => {
              throw new Error("Unexpected duty");
            }}
            onRefreshAll={async () => render()}
            onRunFastCycle={async () => {
              throw new Error("Unexpected model call");
            }}
          />
        )}
      </div>
    );
  }
  async function show(next: string | null = null, anchor: string | null = null, side = false) {
    id = next;
    target = anchor;
    right = side;
    view = id ? "docs" : "graph";
    flushSync(render);
    await wait();
  }
  async function layout(w: number, dark: boolean) {
    width = w;
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    flushSync(render);
    await wait();
  }
  return {
    state,
    note,
    progress,
    goal,
    relief,
    policy,
    other,
    analysis,
    decision,
    policyContext,
    publish,
    show,
    layout,
    wait,
    page: () => ({ id, target, right }),
  };
}
