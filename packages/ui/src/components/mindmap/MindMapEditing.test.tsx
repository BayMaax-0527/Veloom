import { ReactFlowProvider } from "@xyflow/react";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  createDefaultMindMap,
  MIND_MAP_BRANCH_ERROR,
  type MindMapDocument,
  parseMindMapJson,
} from "../../../../shared/src/Mindmap.js";
import { useChatActions, type UseChatActionsParams } from "../../app/UseChatActions.js";
import { installMockVeloomClient } from "../../services/VeloomClient.js";
import { flushAllAutoSaves } from "../AutoSaveRegistry.js";
import { MindMapCanvas } from "../MindMapCanvas.js";
import { MindMapBranchLabel, useLiveMindMap } from "./MindMapBranchSelection.js";
import { FollowToolbarOverlay } from "./MindMapOverlays.js";
import { TopicNode } from "./MindMapNodesAndEdges.js";
import { CanvasApiContext, type CanvasApi } from "./MindMapTypes.js";
import { buildMindMapSvg } from "./Export.js";
import { branchStyle, labelBacking, layoutMindMap } from "./Layout.js";
import { useMindMapDocument } from "./UseMindMapDocument.js";

vi.mock("../EditorDrafts.js", () => ({
  useEditorDraft: () => ({ record: vi.fn(), forget: vi.fn(), checking: false }),
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const filePath = "/project/plan.vmap";
const parsed = createDefaultMindMap("项目记录");
const editor = {
  filePath,
  parsed,
  rawContent: JSON.stringify(parsed),
  projectRoot: "/project",
  initialMode: "edit" as const,
  setNotice: vi.fn(),
  setOpenMenu: vi.fn(),
};

it("locks an unreadable map without mounting an autosaving editor and offers reload or a byte copy", async () => {
  const duplicateItem = vi.fn(async () => ({ ok: true, newPath: "/project/plan-副本.vmap" }));
  const { restore } = installMockVeloomClient({ files: { duplicateItem } });
  try {
    const onReload = vi.fn(async () => {});
    const onSave = vi.fn(async () => {});
    const view = render(
      <MindMapCanvas
        {...editor}
        fileName="plan.vmap"
        relativePath="plan.vmap"
        rawContent={'{"note":"K107",'}
        onReload={onReload}
        onSave={onSave}
        onAnchorChange={vi.fn()}
        onAskAiForBranch={vi.fn()}
      />
    );
    expect(screen.getByRole("alert").textContent).toContain("原文件已保留");
    expect(view.container.querySelector(".mm-canvas")).toBeNull();
    fireEvent.click(screen.getByText("重新读取"));
    expect(onReload).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByText("另存副本"));
    expect((await screen.findByRole("status")).textContent).toContain("plan-副本.vmap");
    expect(duplicateItem).toHaveBeenCalledWith(filePath, "/project");
    view.unmount();
    expect(await flushAllAutoSaves()).toBe(true);
    expect(onSave).not.toHaveBeenCalled();
  } finally {
    restore();
  }
});

it.each(["immediately", "during save", "after save"])(
  "cancels text %s without reverting another node or creating undo entries",
  async (timing) => {
    vi.useFakeTimers();
    let resolveSave!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolveSave = resolve;
    });
    let disk = editor.rawContent;
    const onSave = vi.fn(async (text: string) => {
      await gate;
      disk = text;
    });
    const { result, unmount } = renderHook(() => useMindMapDocument({ ...editor, onSave }));
    act(() =>
      result.current.commitDoc(
        result.current.updateNode(parsed, "n-1", (n) => ({ ...n, label: "其他已确认" }))
      )
    );
    act(() => result.current.startRename("n-2"));
    act(() => result.current.setTypingText("n-2", "试填尚未确认"));
    if (timing === "immediately") act(() => result.current.cancelTyping());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(700);
    });
    expect(onSave).toHaveBeenCalledOnce();
    expect(onSave.mock.calls[0][0]).not.toContain("试填尚未确认");
    if (timing === "during save") act(() => result.current.cancelTyping());
    await act(async () => {
      resolveSave();
      await flushAllAutoSaves();
    });
    if (timing === "after save") act(() => result.current.cancelTyping());
    expect(result.current.doc.nodes["n-1"].label).toBe("其他已确认");
    expect(result.current.doc.nodes["n-2"].label).toBe(parsed.nodes["n-2"].label);
    expect(result.current.past).toHaveLength(1);
    expect(result.current.future).toHaveLength(0);
    unmount();
    await flushAllAutoSaves();
    expect(parseMindMapJson(disk).nodes["n-1"].label).toBe("其他已确认");
    expect(parseMindMapJson(disk).nodes["n-2"].label).toBe(parsed.nodes["n-2"].label);
    expect(onSave).toHaveBeenCalledOnce();
  }
);

it("confirms a node once on explicit save and discards an unconfirmed link caption", async () => {
  const onSave = vi.fn(async (_text: string) => {});
  const { result } = renderHook(() => useMindMapDocument({ ...editor, onSave }));
  act(() => result.current.startRename("n-1"));
  act(() => result.current.setTypingText("n-1", "已确认"));
  await act(async () => {
    await result.current.saveNow();
  });
  expect(onSave).toHaveBeenCalledOnce();
  expect(parseMindMapJson(onSave.mock.calls[0][0]).nodes["n-1"].label).toBe("已确认");
  act(() => result.current.setRelation({ kind: "branch", id: "n-1", point: { x: 0, y: 0 } }));
  act(() => result.current.changeCaption("仅预览"));
  await act(async () => {
    await flushAllAutoSaves();
  });
  act(() => result.current.finishCaption(true));
  expect(result.current.past).toHaveLength(1);
  expect(result.current.doc.nodes["n-1"].branchLabel).toBeUndefined();
  expect(onSave).toHaveBeenCalledOnce();
});

it("shows deleted branches on the source card and blocks repeated sends without clearing the draft", async () => {
  const ref = {
    kind: "file" as const,
    id: "ref",
    name: "plan.vmap",
    path: filePath,
    nodeIds: ["n-1", "n-2"],
  };
  const setQuickInput = vi.fn();
  const setQuickSources = vi.fn();
  const setSessionToast = vi.fn();
  const send = vi.fn();
  const { restore } = installMockVeloomClient({ chat: { send } });
  try {
    const params = {
      activeProjectId: "p",
      activeSessionId: "s",
      activeSession: { id: "s", projectId: "p" },
      displayedProjectId: { current: "p" },
      activeSessionRef: { current: "s" },
      quickInput: "保留草稿",
      quickPrompt: () => "保留草稿",
      quickSources: [{ label: "plan", reference: ref, text: "" }],
      quickAttachments: [],
      setQuickInput,
      setQuickSources,
      setSessionToast,
    } as unknown as UseChatActionsParams;
    const { result } = renderHook(() => {
      const editorState = useMindMapDocument({ ...editor, onSave: vi.fn() });
      useLiveMindMap(filePath, editorState.doc);
      return { editorState, actions: useChatActions(params) };
    });
    render(<MindMapBranchLabel reference={ref} label="所选分支" />);
    expect(screen.getByText("所选分支")).toBeTruthy();
    act(() => result.current.editorState.setSelected(["n-2"]));
    act(() => result.current.editorState.removeSelectedNodes());
    expect(screen.getByRole("alert").textContent).toBe(MIND_MAP_BRANCH_ERROR);
    await act(async () => {
      await result.current.actions.handleSend(true);
      await result.current.actions.handleSend(true);
    });
    expect(setSessionToast).toHaveBeenCalledWith(MIND_MAP_BRANCH_ERROR);
    expect(send).not.toHaveBeenCalled();
    expect(setQuickInput).not.toHaveBeenCalled();
    expect(setQuickSources).not.toHaveBeenCalled();
    act(() => result.current.editorState.handleUndo());
    expect(screen.getByText("所选分支")).toBeTruthy();
  } finally {
    restore();
  }
});

it("measures the mounted toolbar at the right edge and flips it below the upper corner", () => {
  const pane = document.createElement("div");
  Object.defineProperties(pane, { clientWidth: { value: 720 }, clientHeight: { value: 500 } });
  const width = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(395);
  const height = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(37);
  try {
    const geometry = layoutMindMap(parsed);
    Object.assign(geometry.root, { x: 670, y: 28, w: 80, h: 32 });
    const view = render(
      <ReactFlowProvider>
        <FollowToolbarOverlay ids={[parsed.rootId]} geometry={geometry} canvasRef={{ current: pane }}>
          <button type="button">更多节点操作</button>
        </FollowToolbarOverlay>
      </ReactFlowProvider>
    );
    const bar = view.container.querySelector<HTMLElement>(".mm-follow-bar")!;
    expect(bar.style.visibility).toBe("visible");
    expect(parseFloat(bar.style.left) + 395).toBeLessThanOrEqual(712);
    expect(parseFloat(bar.style.top)).toBeGreaterThanOrEqual(44);
    expect(bar.hasAttribute("data-clear-bottom-right")).toBe(false);

    Object.assign(geometry.root, { x: 670, y: 452, w: 80, h: 32 });
    view.rerender(
      <ReactFlowProvider>
        <FollowToolbarOverlay ids={[parsed.rootId]} geometry={geometry} canvasRef={{ current: pane }}>
          <button type="button">更多节点操作</button>
        </FollowToolbarOverlay>
      </ReactFlowProvider>
    );
    expect(
      view.container.querySelector<HTMLElement>(".mm-follow-bar")!.hasAttribute("data-clear-bottom-right")
    ).toBe(true);
  } finally {
    width.mockRestore();
    height.mockRestore();
  }
});

it("renders cached remote node images on frame 1 after viewport cull remount without flicker", async () => {
  const pngDataUrl =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const fetchRemoteImageDataUrl = vi.fn(async () => ({
    dataUrl: pngDataUrl,
    size: 68,
    mimeType: "image/png",
  }));
  const { restore } = installMockVeloomClient({ files: { fetchRemoteImageDataUrl } });
  try {
    const doc = createDefaultMindMap("图集");
    const targetNode = doc.nodes["n-1"]!;
    targetNode.image = "https://cdn.example.test/chart.png";
    const geometry = layoutMindMap(doc);
    const box = geometry.boxes.get("n-1")!;
    const remoteImages: CanvasApi["remoteImages"] = new Map();
    const api = {
      remoteImages,
      editing: false,
      doc,
      selected: [],
      typing: null,
      noteId: null,
      relation: null,
      mode: null,
      recordRange: vi.fn(),
      setTypingText: vi.fn(),
      finishTyping: vi.fn(),
      cancelTyping: vi.fn(),
      startRename: vi.fn(),
      toggleFold: vi.fn(),
      openNote: vi.fn(),
      closeNote: vi.fn(),
      changeNote: vi.fn(),
      saveNow: vi.fn(),
      openFileRef: vi.fn(),
      openUrl: vi.fn(),
      resolveImageSrc: () => "",
      selectRelation: vi.fn(),
    } as unknown as CanvasApi;

    const renderNode = () =>
      render(
        <ReactFlowProvider>
          <CanvasApiContext.Provider value={api}>
            <TopicNode
              id="n-1"
              type="topic"
              data={{ box }}
              selected={false}
              isConnectable={false}
              zIndex={0}
              positionAbsoluteX={box.x}
              positionAbsoluteY={box.y}
              dragging={false}
              draggable={false}
              selectable={false}
              deletable={false}
            />
          </CanvasApiContext.Provider>
        </ReactFlowProvider>
      );

    const first = renderNode();
    expect(first.container.querySelector('[data-remote-image-blocked="true"]')).not.toBeNull();
    fireEvent.click(first.container.querySelector("button.mm-topic-badge")!);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(first.container.querySelector("img.mm-topic-image")?.getAttribute("src")).toBe(pngDataUrl);
    expect(remoteImages.get("n-1")?.dataUrl).toBe(pngDataUrl);
    first.unmount();

    // Remounting after viewport culling must render the cached image immediately on frame 1
    const second = renderNode();
    expect(second.container.querySelector('[data-remote-image-blocked="true"]')).toBeNull();
    expect(second.container.querySelector("img.mm-topic-image")?.getAttribute("src")).toBe(pngDataUrl);
    expect(fetchRemoteImageDataUrl).toHaveBeenCalledTimes(1);
    second.unmount();
  } finally {
    restore();
  }
});

it("aligns branch styles, TopicNode CSS variables, and SVG export with project tag color tokens", () => {
  const doc: MindMapDocument = {
    version: 1,
    title: "Tag Palette Map",
    layout: "mind",
    edgeStyle: "curve",
    rainbow: true,
    rootId: "root",
    updatedAt: "2026-12-30T00:00:00.000Z",
    nodes: {
      root: {
        id: "root",
        parentId: null,
        label: "Center",
        children: ["b0", "b1", "b2", "b3", "b4", "b5"],
        note: "root note",
      },
      b0: { id: "b0", parentId: "root", label: "Blue Branch", children: ["c0"], note: "b0 note" },
      c0: { id: "c0", parentId: "b0", label: "Child Leaf", children: [] },
      b1: { id: "b1", parentId: "root", label: "Green Branch", children: [] },
      b2: { id: "b2", parentId: "root", label: "Red Branch", children: [] },
      b3: { id: "b3", parentId: "root", label: "Purple Branch", children: [] },
      b4: { id: "b4", parentId: "root", label: "Amber Branch", children: [] },
      b5: { id: "b5", parentId: "root", label: "Teal Branch", children: [] },
    },
    links: [],
    frames: [],
  };

  expect(branchStyle(doc, 0)).toMatchObject({
    ink: "var(--vl-loomi-blue-ink)",
    bg: "var(--vl-loomi-blue-soft)",
    border: "var(--vl-loomi-blue-border)",
  });
  expect(branchStyle(doc, 1)).toMatchObject({
    ink: "var(--vl-loomi-green-ink)",
    bg: "var(--vl-loomi-green-soft)",
  });
  expect(branchStyle({ ...doc, rainbow: false }, 0)).toMatchObject({
    ink: "var(--vl-ink-2)",
    bg: "var(--vl-subtle)",
  });

  const geo = layoutMindMap(doc);
  const b0Box = geo.boxes.get("b0")!;
  const api: CanvasApi = {
    remoteImages: new Map(),
    editing: false,
    doc,
    selected: [],
    typing: null,
    noteId: null,
    relation: null,
    mode: null,
    recordRange: () => {},
    setTypingText: () => {},
    finishTyping: () => {},
    cancelTyping: () => {},
    startRename: () => {},
    toggleFold: () => {},
    openNote: () => {},
    closeNote: () => {},
    changeNote: () => {},
    changeCaption: () => {},
    finishCaption: () => {},
    resolveImageSrc: () => "",
    openUrl: () => {},
    openFileRef: () => {},
    saveNow: () => {},
  };

  const view = render(
    <ReactFlowProvider>
      <CanvasApiContext.Provider value={api}>
        <TopicNode
          id="b0"
          type="topic"
          data={{ box: b0Box }}
          selected={false}
          isConnectable={false}
          zIndex={0}
          positionAbsoluteX={b0Box.x}
          positionAbsoluteY={b0Box.y}
          dragging={false}
          draggable={false}
          selectable={false}
          deletable={false}
        />
      </CanvasApiContext.Provider>
    </ReactFlowProvider>
  );
  const topicEl = view.container.querySelector(".mm-topic.depth-1") as HTMLElement | null;
  expect(topicEl?.style.getPropertyValue("--mm-branch-ink")).toBe("var(--vl-loomi-blue-ink)");
  expect(topicEl?.style.getPropertyValue("--mm-branch-bg")).toBe("var(--vl-loomi-blue-soft)");
  expect(topicEl?.style.getPropertyValue("--mm-branch-border")).toBe("var(--vl-loomi-blue-border)");
  expect(view.container.querySelector("button.mm-note-trigger.has-note")).not.toBeNull();
  view.unmount();

  const svg = buildMindMapSvg(doc);
  expect(svg.xml).toContain('fill="#3565d6"');
  expect(svg.xml).toContain('fill="#ebf1fd" stroke="#3565d6"');
  expect(svg.xml).toContain('fill="#e6faed" stroke="#15803d"');
  doc.nodes.root!.marks = Array.from("Center", () => ({ color: "#3565d6" }));
  expect(buildMindMapSvg(doc).xml).toMatch(/fill="#ffffff"\/><text [^>]*fill="#3565d6">C<\/text>/);
  const rootBox = layoutMindMap(doc).boxes.get("root")!;
  const canvas = render(
    <ReactFlowProvider>
      <CanvasApiContext.Provider value={api}>
        <TopicNode
          id="root"
          type="topic"
          data={{ box: rootBox }}
          selected={false}
          isConnectable={false}
          zIndex={0}
          positionAbsoluteX={0}
          positionAbsoluteY={0}
          dragging={false}
          draggable={false}
          selectable={false}
          deletable={false}
        />
      </CanvasApiContext.Provider>
    </ReactFlowProvider>
  );
  const title = canvas.container.querySelector<HTMLElement>(".mm-topic.depth-0 .mm-topic-label span")!;
  expect(title.style.backgroundColor).toBe("#ffffff");
  expect(title.style.color).toBe("#3565d6");
  expect(labelBacking(true, "#fff")).toBe("#000000");
  expect(labelBacking(true, "#000")).toBe("#ffffff");
  expect(labelBacking(true, "invalid-color", "#ffedaa")).toBe("#ffedaa");
  canvas.unmount();
});
