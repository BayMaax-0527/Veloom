import { Background, type Edge, MiniMap, ReactFlow, ReactFlowProvider } from "@xyflow/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import "../styles/vendor/VendorXyFlow.css";
import { stripMindMapExt } from "@veloom/shared/AttachmentTypes.js";
import {
  getNodePathLabels,
  MIND_MAP_READ_ERROR,
  type MindMapDocument,
  mindMapCanvasAnchor,
  parseMindMapJson,
  serializeMindMapToPlaybook,
} from "@veloom/shared/Mindmap.js";
import { basenameWorkspacePath } from "@veloom/shared/WorkspacePath.js";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { DocumentAiStatusCapsule } from "./DocumentAiStatusCapsule.js";
import { useFloatingToast } from "./FloatingToast.js";
import { InlineAiRewritePopover } from "./InlineAiRewritePopover.js";
import { branchStyle, frameBounds, pathMidpoint } from "./mindmap/Layout.js";
import { MindMapAiReviewBar } from "./mindmap/MindMapAiReviewBar.js";
import { useLiveMindMap } from "./mindmap/MindMapBranchSelection.js";
import { MindMapFollowToolbar } from "./mindmap/MindMapFollowToolbar.js";
import { MindMapModals } from "./mindmap/MindMapModals.js";
import { EDGE_TYPES, NODE_TYPES } from "./mindmap/MindMapNodesAndEdges.js";
import {
  CaptionFloatingInput,
  FramesAndTimelineOverlay,
  LinkPreviewOverlay,
  MindMapSelectionFloatBar,
  NodeAnchoredOverlay,
  ZoomPanel,
} from "./mindmap/MindMapOverlays.js";
import {
  MindMapRecoveryAndModeBanners,
  MindMapRelationBanner,
  MindMapStatusBar,
} from "./mindmap/MindMapStatusAndBanners.js";
import { MindMapToolbar } from "./mindmap/MindMapToolbar.js";
import {
  CanvasApiContext,
  type FollowSubmenuKind,
  type MindMapCanvasProps,
  type ModalDialog,
  type TopicNodeData,
  type WireEdgeData,
} from "./mindmap/MindMapTypes.js";
import { useMindMapAiReview } from "./mindmap/UseMindMapAiReview.js";
import { useMindMapDocument } from "./mindmap/UseMindMapDocument.js";
import { useMindMapGraph } from "./mindmap/UseMindMapGraph.js";
import { useMindMapShortcuts } from "./mindmap/UseMindMapShortcuts.js";

function MindMapInner({
  parsed,
  filePath,
  relativePath,
  fileName,
  projectRoot = null,
  rawContent,
  compact = false,
  initialMode = "read",
  autoSaveScope,
  searchLocation,
  fileActions,
  onBack,
  backLabel,
  onSave,
  onDirtyChange,
  onAnchorChange,
  onAskAiForBranch,
  onSendSelectionToAi,
  onAskHere,
  onCreateFromMap,
  onOpenLocalFile,
  onOpenWebUrl,
  aiDrafts = [],
  inlineAiStatus = null,
  onOpenInlineAiReply,
  onResolveAiDraft,
}: MindMapCanvasProps & { parsed: MindMapDocument }) {
  const { t } = useT();
  const resolvedBackLabel = backLabel ?? t("cm.sheet.backToFiles");
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const [dialog, setDialog] = useState<ModalDialog>(null);
  const [dialogValue, setDialogValue] = useState("");
  const [dialogError, setDialogError] = useState("");
  const [analysisScope, setAnalysisScope] = useState<"map" | "branch">("map");
  const toast = useFloatingToast();
  const notice: string | null = null;
  const setNotice = useCallback(
    (msg: string | null) => {
      if (!msg) return;
      // i18n-allow-cjk: classify error notices from mindmap hooks
      const cjkErr = ["失败", "错误", "请选择"].some((w) => msg.includes(w));
      if (cjkErr || /\b(fail|failed|error|please select)\b/i.test(msg)) {
        toast.error(msg);
      } else {
        toast.show(msg);
      }
    },
    [toast]
  );
  const [showMiniMap, setShowMiniMap] = useState(!compact);
  const [followSubmenuState, setFollowSubmenuState] = useState<{
    kind: FollowSubmenuKind;
    selected: string[];
    editing: boolean;
  } | null>(null);

  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const boxStartRef = useRef<{ x: number; y: number } | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);

  const state = useMindMapDocument({
    filePath,
    parsed,
    projectRoot,
    rawContent,
    initialMode,
    autoSaveScope,
    onSave,
    onDirtyChange,
    setNotice,
    setOpenMenu,
  });

  const {
    doc,
    setDoc,
    liveDoc,
    pendingSave,
    setEditMode,
    recovery,
    recoveryPending,
    editing,
    readFolds,
    setReadFolds,
    past,
    future,
    dirty,
    setDirty,
    saving,
    selected,
    setSelected,
    primaryNode,
    typing,
    setTyping,
    selectionRangeRef,
    noteId,
    setNoteId,
    noteChangedRef,
    relation,
    setRelation,
    mode,
    setMode,
    exporting,
    imageTargetIdRef,
    commitDoc,
    updateNode,
    flushTypingToDoc,
    finishTyping,
    cancelTyping,
    setTypingText,
    startRename,
    handleUndo,
    handleRedo,
    saveNow,
    addNode,
    removeSelectedNodes,
    toggleFold,
    paintMarks,
    addFrameForIds,
    changeCaption,
    finishCaption,
    removeActiveRelation,
    handleImportImage,
    handleExport,
  } = state;

  useLiveMindMap(filePath, doc);
  const ai = useMindMapAiReview({
    doc,
    liveDoc,
    pendingSave,
    relativePath,
    selected,
    aiDrafts,
    inlineAiStatus,
    dialog,
    dialogValue,
    analysisScope,
    flushTypingToDoc,
    forgetRecovery: recovery.forget,
    setDoc,
    setDirty,
    setDialog,
    setNotice,
    onAskAiForBranch,
    onSave,
    onResolveAiDraft,
  });

  // Changing the culling mode on collapse would briefly remount the entire
  // previous graph while React Flow updates its internal node store.
  const largeMap = useMemo(() => Object.keys(doc.nodes).length > 200, [doc.nodes]);
  const graph = useMindMapGraph({
    doc,
    filePath,
    projectRoot,
    editing,
    readFolds,
    selected,
    primaryNode,
    typing,
    noteId,
    relation,
    mode,
    dialog,
    dialogValue,
    selectionRangeRef,
    noteChangedRef,
    setSelected,
    setTyping,
    setNoteId,
    setRelation,
    setMode,
    setOpenMenu,
    setDialog,
    setDialogValue,
    setDialogError,
    setNotice,
    commitDoc,
    updateNode,
    flushTypingToDoc,
    setTypingText,
    finishTyping,
    cancelTyping,
    startRename,
    toggleFold,
    changeCaption,
    finishCaption,
    saveNow,
    onOpenLocalFile,
    onOpenWebUrl,
  });

  // A keyboard insert can land beyond the viewport. Bring its input into
  // view once, without chasing the pointer while the user pans or types.
  const editId = typing?.id;
  const boxesRef = useRef(graph.geometry.boxes);
  boxesRef.current = graph.geometry.boxes;
  useEffect(() => {
    const box = editId && boxesRef.current.get(editId);
    const canvas = canvasRef.current;
    if (!box || !canvas || !largeMap) return;
    const { x, y, zoom } = graph.flow.getViewport();
    const left = (box.x - box.w / 2) * zoom + x;
    const right = (box.x + box.w / 2) * zoom + x;
    const top = (box.y - box.h / 2) * zoom + y;
    const bottom = (box.y + box.h / 2) * zoom + y;
    if (left < 0 || right > canvas.clientWidth || top < 0 || bottom > canvas.clientHeight) {
      void graph.flow.setCenter(box.x, box.y, { zoom });
    }
  }, [editId, graph.flow, largeMap]);

  // Under viewport culling (>200 nodes), panning an edited node or open note
  // off-screen unmounts its input without firing DOM blur. Commit/close it
  // before the node disappears so typing state is never stranded.
  const flushCulledInlineEditors = useCallback(
    (viewport: { x: number; y: number; zoom: number }) => {
      if (!largeMap || (!typing && !noteId)) return;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const isOffscreen = (id: string) => {
        const box = boxesRef.current.get(id);
        if (!box) return true;
        const left = (box.x - box.w / 2) * viewport.zoom + viewport.x;
        const right = (box.x + box.w / 2) * viewport.zoom + viewport.x;
        const top = (box.y - box.h / 2) * viewport.zoom + viewport.y;
        const bottom = (box.y + box.h / 2) * viewport.zoom + viewport.y;
        return right < 0 || left > canvas.clientWidth || bottom < 0 || top > canvas.clientHeight;
      };
      if (typing && isOffscreen(typing.id)) {
        finishTyping();
      }
      if (noteId && isOffscreen(noteId)) {
        setNoteId(null);
      }
    },
    [finishTyping, largeMap, noteId, setNoteId, typing]
  );

  const handleCanvasMove = useCallback(
    (event: unknown, viewport: { x: number; y: number; zoom: number }) => {
      if (!event) return;
      flushCulledInlineEditors(viewport);
    },
    [flushCulledInlineEditors]
  );

  const handleCanvasMoveEnd = useCallback(
    (_event: unknown, viewport: { x: number; y: number; zoom: number }) => {
      flushCulledInlineEditors(viewport);
    },
    [flushCulledInlineEditors]
  );

  const focusedNode = useRef<typeof searchLocation>(undefined);
  useEffect(() => {
    if (!searchLocation || focusedNode.current === searchLocation || !doc.nodes[searchLocation.nodeId])
      return;
    focusedNode.current = searchLocation;
    const ancestors: Record<string, boolean> = {};
    let parentId = doc.nodes[searchLocation.nodeId].parentId;
    while (parentId && doc.nodes[parentId] && !(parentId in ancestors)) {
      ancestors[parentId] = false;
      parentId = doc.nodes[parentId].parentId;
    }
    setReadFolds((previous) => ({ ...previous, ...ancestors }));
    setSelected([searchLocation.nodeId]);
  }, [doc, searchLocation, setReadFolds, setSelected]);

  const revealedNode = useRef<typeof searchLocation>(undefined);
  useEffect(() => {
    if (
      !searchLocation ||
      revealedNode.current === searchLocation ||
      !graph.geometry.boxes.has(searchLocation.nodeId)
    )
      return;
    const timer = window.setTimeout(() => {
      revealedNode.current = searchLocation;
      void graph.flow.fitView({
        nodes: [{ id: searchLocation.nodeId }],
        maxZoom: 1.15,
        duration: 160,
        interpolate: "linear",
      });
    }, 50);
    return () => window.clearTimeout(timer);
  }, [graph.flow, graph.geometry, searchLocation]);

  const followSubmenu: FollowSubmenuKind =
    followSubmenuState && followSubmenuState.selected === selected && followSubmenuState.editing === editing
      ? followSubmenuState.kind
      : null;
  const setFollowSubmenu = useCallback(
    (next: FollowSubmenuKind | ((prev: FollowSubmenuKind) => FollowSubmenuKind)) => {
      setFollowSubmenuState((cur) => {
        const prevKind = cur && cur.selected === selected && cur.editing === editing ? cur.kind : null;
        const kind = typeof next === "function" ? next(prevKind) : next;
        return kind ? { kind, selected, editing } : null;
      });
    },
    [selected, editing]
  );

  // Close menus on outside click (allow clicks inside dropdown menu items to fire!)
  useEffect(() => {
    if (!openMenu) return;
    const close = (e: MouseEvent) => {
      if ((e.target as HTMLElement | null)?.closest(".mm-dropdown-wrap")) return;
      setOpenMenu(null);
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [openMenu]);

  const anchor = useMemo(
    () =>
      selected.length && primaryNode
        ? {
            ...mindMapCanvasAnchor(doc, primaryNode.id, selected),
            nodeIds: selected.includes(doc.rootId) ? undefined : [...selected],
          }
        : null,
    [doc, primaryNode, selected]
  );
  useEffect(() => {
    onAnchorChange(anchor);
  }, [anchor, onAnchorChange]);

  const handleEscapeCanvas = useCallback(() => {
    setRelation(null);
    setMode(null);
    setOpenMenu(null);
    setFollowSubmenuState(null);
    ai.setInlineRewriteIds(null);
    ai.setAiReviewExpanded(false);
    setNoteId(null);
    cancelTyping();
    if (!editing) setSelected([]);
  }, [
    ai.setAiReviewExpanded,
    ai.setInlineRewriteIds,
    cancelTyping,
    editing,
    setMode,
    setNoteId,
    setRelation,
    setSelected,
  ]);

  useMindMapShortcuts({
    surfaceRef,
    dialog,
    editing,
    relation,
    selected,
    mode,
    primaryNode,
    onSaveNow: () => void saveNow(),
    onCloseDialog: () => setDialog(null),
    onEscapeCanvas: handleEscapeCanvas,
    onRemoveActiveRelation: removeActiveRelation,
    onUndo: handleUndo,
    onRedo: handleRedo,
    onAddNode: addNode,
    onStartRename: startRename,
    onRemoveSelectedNodes: removeSelectedNodes,
  });

  const pickImageForNode = useCallback(
    (nodeId: string) => {
      imageTargetIdRef.current = nodeId;
      if (imageInputRef.current) {
        imageInputRef.current.value = "";
        imageInputRef.current.click();
      }
    },
    [imageTargetIdRef]
  );

  const triggerSendSelectionToAi = useCallback(
    async (nodeIds: string[]) => {
      if (nodeIds.length === 0) return;
      if (editing && dirty && !(await saveNow())) return;
      const scopeIds = nodeIds.includes(doc.rootId) ? undefined : [...nodeIds];
      const summary = serializeMindMapToPlaybook(doc, nodeIds);
      const scopeDesc =
        nodeIds.length === 1
          ? getNodePathLabels(doc, nodeIds[0]).join(" / ") || doc.nodes[nodeIds[0]]?.label || ""
          : t("ms.mm.scopeSelectedNodes", { count: nodeIds.length });
      const prompt = t("ms.mm.sendSelectionPrompt", {
        path: relativePath,
        scope: scopeDesc,
        summary: summary.slice(0, 2400),
      });
      if (onSendSelectionToAi) {
        onSendSelectionToAi(prompt, scopeIds);
      } else if (onCreateFromMap) {
        onCreateFromMap(scopeIds);
      } else {
        onAskAiForBranch(prompt);
      }
    },
    [doc, dirty, editing, onAskAiForBranch, onCreateFromMap, onSendSelectionToAi, relativePath, saveNow, t]
  );

  const isSingleSelected = selected.length === 1 && Boolean(primaryNode);

  return (
    <div ref={surfaceRef} tabIndex={-1} className={compact ? "mm-wrap compact" : "mm-wrap"}>
      <MindMapToolbar
        fileName={fileName}
        doc={doc}
        editing={editing}
        dirty={dirty}
        saving={saving}
        recoveryPending={recoveryPending}
        pastCount={past.length}
        futureCount={future.length}
        selected={selected}
        primaryNode={primaryNode}
        isSingleSelected={isSingleSelected}
        mode={mode}
        openMenu={openMenu}
        exporting={exporting}
        fileActions={fileActions}
        onBack={
          onBack
            ? () => {
                void (async () => {
                  if (!(await saveNow())) return;
                  onBack();
                })();
              }
            : undefined
        }
        backLabel={resolvedBackLabel}
        effectiveAiStatus={ai.effectiveAiStatus}
        aiReviewOpen={Boolean(ai.activeAiDraft && ai.aiReviewExpanded)}
        onOpenInlineAiReply={onOpenInlineAiReply}
        onBrowseAiChanges={ai.browseAiChanges}
        onExitEditMode={async () => {
          if (!(await saveNow())) return;
          setMode(null);
          setRelation(null);
          setNoteId(null);
          setOpenMenu(null);
          setEditMode("read");
        }}
        onEnterEditMode={() => setEditMode("edit")}
        onSaveNow={() => void saveNow()}
        onUndo={handleUndo}
        onRedo={handleRedo}
        onToggleMenu={(menu) => setOpenMenu((m) => (m === menu ? null : menu))}
        onCloseMenu={() => setOpenMenu(null)}
        onChangeLayout={(layout) => commitDoc({ ...flushTypingToDoc(), layout })}
        onChangeEdgeStyle={(edgeStyle) => commitDoc({ ...flushTypingToDoc(), edgeStyle })}
        onToggleRainbow={() => commitDoc({ ...flushTypingToDoc(), rainbow: !doc.rainbow })}
        onAddNode={addNode}
        onPaintMarks={paintMarks}
        onOpenLinkDialog={graph.openLinkDialog}
        onPickImageForNode={pickImageForNode}
        onToggleLinkMode={(e, nodeId) => {
          finishTyping();
          setMode((cur) =>
            cur?.kind === "link"
              ? null
              : { kind: "link", from: nodeId, pointer: { x: e.clientX, y: e.clientY } }
          );
        }}
        onTriggerFrameMode={() => {
          finishTyping();
          if (selected.length >= 2) addFrameForIds(selected);
          else setMode((cur) => (cur?.kind === "frame" ? null : { kind: "frame" }));
        }}
        onExport={(format) => void handleExport(format)}
        onOpenKeysDialog={() => setDialog({ kind: "keys" })}
        onAskHere={onAskHere}
      />

      <MindMapRecoveryAndModeBanners
        hasRecoveryCandidate={Boolean(recovery.candidate)}
        recoveryError={Boolean(recovery.error)}
        mode={mode}
        selectedCount={selected.length}
        onRestoreRecovery={() => {
          if (!recovery.candidate) return;
          try {
            const restored = parseMindMapJson(recovery.candidate.content, fileName);
            commitDoc(restored);
            setSelected([restored.rootId]);
            setEditMode("edit");
          } catch {
            setNotice(t("cm.mindmap.draftRestoreFailed"));
          }
        }}
        onForgetRecovery={() => recovery.candidate && recovery.forget(recovery.candidate.content)}
        onAddFrameForSelected={() => addFrameForIds(selected)}
        onCancelMode={() => setMode(null)}
      />

      {/* Main Interactive ReactFlow Canvas */}
      <CanvasApiContext.Provider value={graph.canvasApi}>
        <div
          className="mm-canvas"
          ref={canvasRef}
          data-connecting={mode?.kind === "link" || undefined}
          onPointerDownCapture={(e) => {
            if (
              e.button === 0 &&
              !mode &&
              (e.target as HTMLElement | null)?.classList.contains("react-flow__pane")
            ) {
              boxStartRef.current = graph.flow.screenToFlowPosition({ x: e.clientX, y: e.clientY });
            }
          }}
        >
          {ai.activeAiDraft && (
            <MindMapAiReviewBar
              panelRef={ai.aiReviewPanelRef}
              activeAiDraft={ai.activeAiDraft}
              totalDraftCount={aiDrafts.length}
              doc={doc}
              parsedDiffItems={ai.parsedDiffItems}
              selectedDiffIds={ai.selectedDiffIds}
              aiReviewExpanded={ai.aiReviewExpanded}
              applyingDraft={ai.applyingDraft}
              onToggleExpanded={() => ai.setAiReviewExpanded((v) => !v)}
              onSelectDiffIds={ai.setSelectedDiffIds}
              onFocusNode={(nodeId) => setSelected([nodeId])}
              onReject={() => void ai.handleRejectActiveAiDraft()}
              onApply={() => void ai.handleApplySelectedAiDraft()}
            />
          )}
          {editing && relation && !relation.point && (
            <MindMapRelationBanner
              relation={relation}
              onEditCaption={() => {
                if (relation.kind === "frame") {
                  const f = doc.frames.find((x) => x.id === relation.id);
                  const b = f ? frameBounds(f.ids, graph.geometry.boxes) : null;
                  if (b) setRelation({ ...relation, point: { x: b.x + b.w / 2, y: b.y - 20 } });
                } else {
                  const targetEdge = graph.flowEdges.find((e) => e.data?.relationId === relation.id);
                  const mid = targetEdge?.data ? pathMidpoint(targetEdge.data.path) : { x: 0, y: 0 };
                  setRelation({ ...relation, point: mid });
                }
              }}
              onRemoveRelation={removeActiveRelation}
              onClose={() => setRelation(null)}
            />
          )}
          <ReactFlow
            nodes={graph.flowNodes}
            edges={graph.flowEdges}
            nodeTypes={NODE_TYPES}
            edgeTypes={EDGE_TYPES}
            onlyRenderVisibleElements={largeMap}
            fitView
            fitViewOptions={{ padding: 0.2, minZoom: 0.2, maxZoom: 1.15 }}
            minZoom={0.15}
            maxZoom={2.2}
            zoomOnDoubleClick={false}
            deleteKeyCode={null}
            selectionKeyCode={null}
            selectionOnDrag={!mode}
            panOnDrag={[1, 2]}
            panOnScroll
            nodesDraggable={false}
            nodesConnectable={false}
            onNodeClick={graph.handleNodeClick}
            onEdgeClick={(e, edge) => graph.handleEdgeClick(e, edge as Edge<WireEdgeData>, false)}
            onEdgeDoubleClick={(e, edge) => graph.handleEdgeClick(e, edge as Edge<WireEdgeData>, true)}
            onMove={handleCanvasMove}
            onMoveEnd={handleCanvasMoveEnd}
            onSelectionEnd={(e) => {
              const start = boxStartRef.current;
              boxStartRef.current = null;
              if (!start || mode) return;
              const end = graph.flow.screenToFlowPosition({ x: e.clientX, y: e.clientY });
              const bounds = {
                x: Math.min(start.x, end.x),
                y: Math.min(start.y, end.y),
                width: Math.abs(end.x - start.x),
                height: Math.abs(end.y - start.y),
              };
              if (bounds.width < 6 && bounds.height < 6) return;
              const hitIds = graph.flow.getIntersectingNodes(bounds).map((n) => n.id);
              if (hitIds.length > 0) setSelected(hitIds);
            }}
            onPaneClick={() => {
              finishTyping();
              setOpenMenu(null);
              setFollowSubmenu(null);
              ai.setInlineRewriteIds(null);
              setRelation(null);
              setNoteId(null);
              if (!mode) setSelected([]);
            }}
            proOptions={{ hideAttribution: true }}
          >
            <Background gap={20} size={1} color="var(--vl-canvas-dot-color)" />
            <ZoomPanel showMiniMap={showMiniMap} onToggleMiniMap={() => setShowMiniMap((v) => !v)} />
            {showMiniMap && (
              <MiniMap
                position="bottom-left"
                pannable
                zoomable
                nodeStrokeWidth={2}
                nodeColor={(n) => {
                  const box = (n.data as TopicNodeData | undefined)?.box;
                  if (!box) return "var(--vl-border-strong)";
                  return box.depth === 0 ? "var(--vl-accent)" : branchStyle(doc, box.branch).ink;
                }}
                maskColor="var(--vl-minimap-mask)"
                className="mm-minimap"
              />
            )}

            <FramesAndTimelineOverlay
              doc={doc}
              geometry={graph.geometry}
              selectedFrameId={relation?.kind === "frame" ? relation.id : null}
              onSelectFrame={graph.handleFrameClick}
            />

            {mode?.kind === "link" && (
              <LinkPreviewOverlay
                from={graph.geometry.boxes.get(mode.from)}
                style={doc.edgeStyle}
                initialPointer={mode.pointer}
                canvasRef={canvasRef}
              />
            )}

            {editing && relation?.point && (
              <CaptionFloatingInput key={relation.kind + relation.id} api={graph.canvasApi} />
            )}

            {!editing && !mode && selected.length > 0 && (
              <MindMapSelectionFloatBar
                doc={doc}
                geometry={graph.geometry}
                ids={selected}
                canvasRef={canvasRef}
                onSendToAi={() => void triggerSendSelectionToAi(selected)}
                onClear={() => setSelected([])}
              />
            )}

            {editing && !mode && selected.length > 0 && (
              <MindMapFollowToolbar
                doc={doc}
                geometry={graph.geometry}
                selected={selected}
                primaryNode={primaryNode}
                canvasRef={canvasRef}
                inlineRewriteActive={Boolean(ai.inlineRewriteIds)}
                followSubmenu={followSubmenu}
                hasCreateFromMap={Boolean(onSendSelectionToAi || onCreateFromMap || onAskAiForBranch)}
                onSetFollowSubmenu={setFollowSubmenu}
                onToggleInlineRewrite={() => {
                  finishTyping();
                  setFollowSubmenu(null);
                  ai.setInlineRewriteIds((cur) => (cur ? null : [...selected]));
                }}
                onCreateFromSelection={() => {
                  setFollowSubmenu(null);
                  void triggerSendSelectionToAi(selected);
                }}
                onAddFrameForSelected={() => addFrameForIds(selected)}
                onPaintMarks={paintMarks}
                onRemoveSelectedNodes={removeSelectedNodes}
                onAddNode={addNode}
                onOpenLinkDialog={graph.openLinkDialog}
                onPickImageForNode={pickImageForNode}
                onStartLinkMode={(e, nodeId) => {
                  finishTyping();
                  setMode({ kind: "link", from: nodeId, pointer: { x: e.clientX, y: e.clientY } });
                }}
                onStartFrameMode={() => {
                  finishTyping();
                  setMode({ kind: "frame" });
                }}
                onStartRename={startRename}
                onOpenNote={(nodeId) => {
                  finishTyping();
                  noteChangedRef.current = false;
                  setNoteId(nodeId);
                }}
                onRemoveUrl={(nodeId) => {
                  commitDoc(updateNode(doc, nodeId, (n) => ({ ...n, url: undefined })));
                }}
                onRemoveImage={(nodeId) => {
                  commitDoc(
                    updateNode(doc, nodeId, (n) => ({
                      ...n,
                      image: undefined,
                      imageName: undefined,
                    }))
                  );
                }}
              />
            )}

            {/* Anchored Inline AI Rewrite Popover beside selected MindMap node(s) */}
            {editing && ai.inlineRewriteIds && ai.inlineRewriteIds.length > 0 && (
              <NodeAnchoredOverlay
                geometry={graph.geometry}
                ids={ai.inlineRewriteIds}
                canvasRef={canvasRef}
                estimatedWidth={384}
                estimatedHeight={44}
                className="mm-rewrite-anchor"
              >
                <InlineAiRewritePopover
                  label={t("cm.mindmap.rewriteSelectedNodes")}
                  source={t("cm.mindmap.sourceLabel", { fileName })}
                  scope={t("cm.mindmap.rewriteScope", { count: ai.inlineRewriteIds.length })}
                  excerpt={ai.inlineRewriteIds
                    .map((id) => doc.nodes[id]?.label)
                    .filter(Boolean)
                    .join(t("cm.common.listSep"))}
                  onSubmit={(instruction) => ai.submitInlineNodeRewrite(ai.inlineRewriteIds!, instruction)}
                  onDismiss={() => ai.setInlineRewriteIds(null)}
                />
              </NodeAnchoredOverlay>
            )}

            {/* In-Place Node AI Modification Status Capsule */}
            {!ai.inlineRewriteIds &&
              ai.localAiAnchorIds &&
              ai.localAiAnchorIds.length > 0 &&
              ai.effectiveAiStatus && (
                <NodeAnchoredOverlay
                  geometry={graph.geometry}
                  ids={ai.localAiAnchorIds}
                  canvasRef={canvasRef}
                  estimatedWidth={168}
                  estimatedHeight={32}
                  className="mm-ai-status-anchor"
                >
                  <DocumentAiStatusCapsule
                    status={ai.effectiveAiStatus}
                    local
                    onBrowseChanges={ai.browseAiChanges}
                    onOpenReply={onOpenInlineAiReply}
                  />
                </NodeAnchoredOverlay>
              )}
          </ReactFlow>
        </div>
      </CanvasApiContext.Provider>

      <MindMapStatusBar
        inlineDraft={Boolean(typing || relation?.point)}
        doc={doc}
        notice={notice}
        editing={editing}
        dirty={dirty}
        saving={saving}
      />

      <input
        ref={imageInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        hidden
        onChange={(e) => handleImportImage(e.target.files?.[0])}
      />

      <MindMapModals
        dialog={dialog}
        dialogValue={dialogValue}
        dialogError={dialogError}
        analysisScope={analysisScope}
        selectedCount={selected.length}
        editing={editing}
        doc={doc}
        filePath={filePath}
        projectRoot={projectRoot}
        hasOpenLocalFile={Boolean(onOpenLocalFile)}
        onSetDialogValue={setDialogValue}
        onSetAnalysisScope={setAnalysisScope}
        onClose={() => setDialog(null)}
        onToggleNodeFileRef={graph.toggleNodeFileRef}
        onPickItems={graph.addPickedRefsToNode}
        onSubmitUrl={graph.submitUrlOrFileDialog}
        onOpenSingleRef={graph.openSingleRef}
        onManageFileRefs={(nodeId) => {
          setSelected([nodeId]);
          setDialogError("");
          setDialogValue("");
          setDialog({ kind: "filePath", nodeId });
        }}
        onSubmitAiPrompt={ai.submitAiPromptDialog}
      />
    </div>
  );
}

function UnreadableMap({ filePath, projectRoot, onReload, onBack }: MindMapCanvasProps) {
  const { t } = useT();
  useLiveMindMap(filePath, null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function copyOriginal() {
    if (!projectRoot) return;
    setBusy(true);
    try {
      const copy = await getVeloomClient().files.duplicateItem(filePath, projectRoot);
      setMessage(t("cm.mindmap.savedCopyNotice", { name: basenameWorkspacePath(copy.newPath) }));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mm-wrap mm-unreadable">
      <span role="alert">{MIND_MAP_READ_ERROR}</span>
      <div className="disk-conflict-actions">
        {onBack && (
          <button type="button" className="btn-ghost mm-tool-btn" onClick={onBack}>
            {t("cm.sheet.backToFiles")}
          </button>
        )}
        <button type="button" className="btn-primary mm-tool-btn" onClick={() => void onReload()}>
          {t("cm.doc.reloadFile")}
        </button>
        {projectRoot && (
          <button
            type="button"
            className="btn-ghost mm-tool-btn"
            disabled={busy}
            onClick={() => void copyOriginal()}
          >
            {t("cm.mindmap.saveCopy")}
          </button>
        )}
      </div>
      {message && <span role="status">{message}</span>}
    </div>
  );
}

export function MindMapCanvas(props: MindMapCanvasProps) {
  const parsed = useMemo(() => {
    try {
      return parseMindMapJson(props.rawContent, stripMindMapExt(props.fileName));
    } catch {
      return null;
    }
  }, [props.rawContent, props.fileName]);
  if (!parsed) return <UnreadableMap key={props.filePath} {...props} />;
  return (
    <ReactFlowProvider key={props.filePath}>
      <MindMapInner {...props} parsed={parsed} />
    </ReactFlowProvider>
  );
}
