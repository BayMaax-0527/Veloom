import type React from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Position, useReactFlow, type Edge, type Node } from "@xyflow/react";
import {
  dirnameWorkspacePath,
  isWindowsDrivePath,
  resolvePathWithinRoot,
} from "@veloom/shared/WorkspacePath.js";
import { buildLocalMediaUrl } from "@veloom/shared/MediaPortals.js";
import {
  sanitizeMindMapWebUrl,
  type MindMapDocument,
  type MindMapNode,
  type MindMapRef,
} from "@veloom/shared/Mindmap.js";
import { useT } from "../../app/UseLocale.js";
import { getVeloomClient, tryGetVeloomClient } from "../../services/VeloomClient.js";
import { isSafeDocumentImage } from "../markdown/RichFormattingPure.js";
import type { PickedAttachmentItem } from "../WorkspaceAttachmentPicker.js";
import { resolveMindMapImageAbsPath } from "./Export.js";
import { branchColor, branchPath, crossPath, frameBounds, layoutMindMap, pathMidpoint } from "./Layout.js";
import {
  getNodeFileRefs,
  makeId,
  withNodeFileRefs,
  type CanvasApi,
  type InteractionMode,
  type ModalDialog,
  type RelationSelection,
  type TopicNodeData,
  type WireEdgeData,
} from "./MindMapTypes.js";

function resolveSafeMindMapFileRef(
  rawTarget: string,
  filePath: string,
  projectRoot: string | null
): string | null {
  const trimmed = (rawTarget || "").trim();
  if (!trimmed || !projectRoot) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !isWindowsDrivePath(trimmed)) return null;
  const clean = trimmed.split(/[?#]/)[0] || "";
  if (!clean) return null;
  const preferDocDir =
    clean.startsWith("./") || clean.startsWith("../") || clean.startsWith(".\\") || clean.startsWith("..\\");
  const baseDir = preferDocDir && filePath ? dirnameWorkspacePath(filePath) : projectRoot;
  return resolvePathWithinRoot(clean, baseDir, projectRoot, false);
}

export interface UseMindMapGraphParams {
  doc: MindMapDocument;
  filePath: string;
  projectRoot: string | null;
  editing: boolean;
  readFolds: Record<string, boolean>;
  selected: string[];
  primaryNode: MindMapNode | null;
  typing: { id: string; text: string } | null;
  noteId: string | null;
  relation: RelationSelection | null;
  mode: InteractionMode;
  dialog: ModalDialog;
  dialogValue: string;
  selectionRangeRef: React.MutableRefObject<{ start: number; end: number } | null>;
  noteChangedRef: React.MutableRefObject<boolean>;
  setSelected: React.Dispatch<React.SetStateAction<string[]>>;
  setTyping: React.Dispatch<React.SetStateAction<{ id: string; text: string } | null>>;
  setNoteId: React.Dispatch<React.SetStateAction<string | null>>;
  setRelation: React.Dispatch<React.SetStateAction<RelationSelection | null>>;
  setMode: React.Dispatch<React.SetStateAction<InteractionMode>>;
  setOpenMenu: (menu: string | null) => void;
  setDialog: React.Dispatch<React.SetStateAction<ModalDialog>>;
  setDialogValue: (v: string) => void;
  setDialogError: (v: string) => void;
  setNotice: (msg: string | null) => void;
  commitDoc: (next: MindMapDocument, recordHistory?: boolean) => void;
  updateNode: (
    base: MindMapDocument,
    nodeId: string,
    updater: (n: MindMapNode) => MindMapNode
  ) => MindMapDocument;
  flushTypingToDoc: () => MindMapDocument;
  setTypingText: (id: string, text: string) => void;
  finishTyping: () => void;
  cancelTyping: () => void;
  startRename: (id: string) => void;
  toggleFold: (id: string) => void;
  changeCaption: (text: string) => void;
  finishCaption: (cancel: boolean) => void;
  saveNow: () => Promise<boolean>;
  onOpenLocalFile?: (filePath: string) => void;
  onOpenWebUrl?: (url: string) => void;
}

export function useMindMapGraph(params: UseMindMapGraphParams) {
  const {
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
  } = params;

  const { t } = useT();
  const flow = useReactFlow();

  // Compute exact 5-layout geometry + ReactFlow nodes & custom SVG edges
  const geometry = useMemo(() => {
    if (editing || !Object.keys(readFolds).length) return layoutMindMap(doc);
    const nodes = { ...doc.nodes };
    for (const [id, collapsed] of Object.entries(readFolds)) {
      if (nodes[id]) nodes[id] = { ...nodes[id], collapsed };
    }
    return layoutMindMap({ ...doc, nodes });
  }, [doc, editing, readFolds]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      // Smooth auto-fit zooms out past minZoom on long moves (for example,
      // timeline to tree), mounting thousands of off-screen nodes mid-flight.
      void flow.fitView({ padding: 0.2, minZoom: 0.2, maxZoom: 1.15, duration: 160, interpolate: "linear" });
    }, 30);
    return () => window.clearTimeout(timer);
  }, [doc.layout, filePath, flow]);

  const flowNodes = useMemo<Node<TopicNodeData>[]>(() => {
    return Array.from(geometry.boxes.values()).map((box) => ({
      id: box.node.id,
      type: "topic",
      position: { x: box.x - box.w / 2, y: box.y - box.h / 2 },
      width: box.w,
      height: box.h,
      initialWidth: box.w,
      initialHeight: box.h,
      measured: { width: box.w, height: box.h },
      // The layout already knows both ports. Without handles React Flow
      // mounts every node for DOM measurement, even with viewport culling.
      handles: [
        { type: "target", position: Position.Left, x: 0, y: box.h / 2 },
        { type: "source", position: Position.Right, x: box.w, y: box.h / 2 },
      ],
      selected: false,
      draggable: false,
      selectable: false,
      data: { box },
    }));
  }, [geometry]);

  const flowEdges = useMemo<Edge<WireEdgeData>[]>(() => {
    const list: Edge<WireEdgeData>[] = geometry.branches.map((edge) => ({
      id: `br:${edge.id}`,
      source: edge.p.node.id,
      target: edge.b.node.id,
      type: "wire",
      data: {
        path: branchPath(edge, doc.edgeStyle),
        color: branchColor(doc, edge.b.branch),
        depth: edge.b.depth,
        cross: false,
        relationKind: "branch",
        relationId: edge.b.node.id,
        label: edge.b.node.branchLabel,
      },
    }));

    for (const l of doc.links) {
      const a = geometry.boxes.get(l.from);
      const b = geometry.boxes.get(l.to);
      if (!a || !b) continue;
      list.push({
        id: `lk:${l.id}`,
        source: l.from,
        target: l.to,
        type: "wire",
        data: {
          path: crossPath(a, b, doc.edgeStyle),
          color: "var(--vl-ink-2)",
          depth: 2,
          cross: true,
          relationKind: "link",
          relationId: l.id,
          label: l.label,
        },
      });
    }
    return list;
  }, [geometry, doc]);

  const handleNodeClick = useCallback(
    (e: React.MouseEvent, rfNode: Node) => {
      const id = rfNode.id;
      setRelation(null);
      setOpenMenu(null);
      if (typing && typing.id !== id) finishTyping();

      if (mode?.kind === "link") {
        if (id === mode.from) {
          setNotice(t("ms.mm.linkPickAnother"));
          return;
        }
        const exists = doc.links.some(
          (l) => (l.from === mode.from && l.to === id) || (l.from === id && l.to === mode.from)
        );
        if (exists) {
          setNotice(t("ms.mm.linkAlreadyExists"));
          return;
        }
        commitDoc({
          ...doc,
          links: [...doc.links, { id: makeId("link"), from: mode.from, to: id }],
        });
        setMode(null);
        setSelected([id]);
        setNotice(t("ms.mm.linkCreatedNotice"));
        return;
      }

      if (e.shiftKey || e.metaKey || e.ctrlKey || mode?.kind === "frame") {
        setSelected((prev) => (prev.includes(id) ? prev.filter((v) => v !== id) : [...prev, id]));
      } else {
        setSelected([id]);
      }
    },
    [typing, finishTyping, mode, doc, commitDoc, setMode, setNotice, setOpenMenu, setRelation, setSelected, t]
  );

  const handleEdgeClick = useCallback(
    (e: React.MouseEvent, edge: Edge<WireEdgeData>, editCaption: boolean) => {
      e.stopPropagation();
      if (mode || !edge.data || !editing) return;
      finishTyping();
      setSelected([]);
      setOpenMenu(null);
      const mid = pathMidpoint(edge.data.path);
      setRelation({
        kind: edge.data.relationKind,
        id: edge.data.relationId,
        point: editCaption ? mid : null,
      });
    },
    [mode, finishTyping, editing, setOpenMenu, setRelation, setSelected]
  );

  const handleFrameClick = useCallback(
    (e: React.MouseEvent, frameId: string, editCaption: boolean) => {
      e.stopPropagation();
      if (mode || !editing) return;
      finishTyping();
      setSelected([]);
      setOpenMenu(null);
      const frame = doc.frames.find((f) => f.id === frameId);
      const b = frame ? frameBounds(frame.ids, geometry.boxes) : null;
      setRelation({
        kind: "frame",
        id: frameId,
        point: editCaption && b ? { x: b.x + b.w / 2, y: b.y - 20 } : null,
      });
    },
    [mode, finishTyping, doc.frames, geometry.boxes, editing, setOpenMenu, setRelation, setSelected]
  );

  // A viewport unmount must not discard a user-initiated image load.
  const [remoteImageCaches] = useState(() => new Map<string, CanvasApi["remoteImages"]>());
  const remoteImages = useMemo<CanvasApi["remoteImages"]>(() => {
    let cache = remoteImageCaches.get(filePath);
    if (!cache) {
      cache = new Map();
      remoteImageCaches.clear();
      remoteImageCaches.set(filePath, cache);
    }
    return cache;
  }, [filePath, remoteImageCaches]);
  useEffect(() => {
    for (const [id, image] of remoteImages) {
      if (doc.nodes[id]?.image !== image.raw) remoteImages.delete(id);
    }
  }, [doc, remoteImages]);

  const canvasApi = useMemo<CanvasApi>(
    () => ({
      doc,
      remoteImages,
      editing,
      selected,
      typing,
      noteId,
      relation,
      mode,
      recordRange: (start, end) => {
        if (start !== null && end !== null) {
          selectionRangeRef.current = { start, end };
        }
      },
      setTypingText,
      finishTyping,
      cancelTyping,
      startRename,
      toggleFold,
      openNote: (id) => {
        finishTyping();
        noteChangedRef.current = false;
        setNoteId(id);
      },
      closeNote: () => setNoteId(null),
      changeNote: (id, text) => {
        commitDoc(
          updateNode(doc, id, (n) => ({ ...n, note: text || undefined })),
          !noteChangedRef.current
        );
        noteChangedRef.current = true;
      },
      changeCaption,
      finishCaption,
      resolveImageSrc: (raw) => {
        const trimmed = (raw || "").trim();
        if (!trimmed) return "";
        const safeDataUrl = isSafeDocumentImage(trimmed);
        if (safeDataUrl) return safeDataUrl;
        if (/^(?:veloom-media:|blob:)/i.test(trimmed)) return trimmed;
        // Never auto-load remote HTTP(S) or unknown-scheme image URLs (prevents zero-click exfiltration).
        if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith("//")) return "";
        if (projectRoot) {
          const absPath = resolveMindMapImageAbsPath(trimmed, filePath, projectRoot);
          if (absPath) return buildLocalMediaUrl(projectRoot, absPath);
        }
        return "";
      },
      openUrl: (url) => {
        const safeUrl = sanitizeMindMapWebUrl(url);
        if (!safeUrl) {
          setNotice(t("ms.mm.urlProtocolError"));
          return;
        }
        if (onOpenWebUrl) onOpenWebUrl(safeUrl);
        else void getVeloomClient().files.openExternalUrl(safeUrl);
      },
      openFileRef: (n) => {
        const refs = getNodeFileRefs(n);
        if (refs.length === 0) return;
        if (refs.length === 1 && refs[0].kind === "file" && onOpenLocalFile) {
          const safeAbsPath = resolveSafeMindMapFileRef(refs[0].target, filePath, projectRoot);
          if (safeAbsPath) {
            onOpenLocalFile(safeAbsPath);
            return;
          }
        }
        setDialog({ kind: "fileView", nodeId: n.id, nodeName: n.label, refs });
      },
      saveNow: () => void saveNow(),
    }),
    [
      doc,
      remoteImages,
      editing,
      filePath,
      projectRoot,
      selected,
      typing,
      noteId,
      relation,
      mode,
      selectionRangeRef,
      noteChangedRef,
      setNoteId,
      setDialog,
      setTypingText,
      finishTyping,
      cancelTyping,
      startRename,
      toggleFold,
      commitDoc,
      updateNode,
      changeCaption,
      finishCaption,
      onOpenWebUrl,
      onOpenLocalFile,
      saveNow,
      setNotice,
      t,
    ]
  );

  const openLinkDialog = useCallback(
    (kind: "url" | "filePath") => {
      if (!primaryNode) return;
      setOpenMenu(null);
      setDialogError("");
      setDialogValue(kind === "url" ? (primaryNode.url ?? "") : "");
      setDialog({ kind, nodeId: primaryNode.id });
    },
    [primaryNode, setDialog, setDialogError, setDialogValue, setOpenMenu]
  );

  const toggleNodeFileRef = useCallback(
    (nodeId: string, ref: MindMapRef) => {
      const base = flushTypingToDoc();
      const targetNode = base.nodes[nodeId];
      if (!targetNode) return;
      const current = getNodeFileRefs(targetNode);
      const exists = current.some((r) => r.kind === ref.kind && r.target === ref.target);
      const next = exists
        ? current.filter((r) => !(r.kind === ref.kind && r.target === ref.target))
        : [...current, ref];
      commitDoc(updateNode(base, nodeId, (n) => withNodeFileRefs(n, next)));
    },
    [commitDoc, flushTypingToDoc, updateNode]
  );

  const addPickedRefsToNode = useCallback(
    (nodeId: string, items: PickedAttachmentItem[]) => {
      if (items.length === 0) return;
      const base = flushTypingToDoc();
      const targetNode = base.nodes[nodeId];
      if (!targetNode) return;
      const current = getNodeFileRefs(targetNode);
      const added: MindMapRef[] = items.map((item) => ({
        kind: item.kind,
        label: item.label,
        target: item.target,
      }));
      commitDoc(updateNode(base, nodeId, (n) => withNodeFileRefs(n, [...current, ...added])));
      setNotice(t("ms.mm.refsAttachedNotice", { count: added.length }));
    },
    [commitDoc, flushTypingToDoc, setNotice, t, updateNode]
  );

  const openSingleRef = useCallback(
    (ref: MindMapRef) => {
      if (ref.kind === "url") {
        const safeUrl = sanitizeMindMapWebUrl(ref.target);
        if (!safeUrl) {
          setNotice(t("ms.mm.urlProtocolError"));
          return;
        }
        if (onOpenWebUrl) onOpenWebUrl(safeUrl);
        else void getVeloomClient().files.openExternalUrl(safeUrl);
        return;
      }
      if (ref.kind === "file") {
        const safeAbsPath = resolveSafeMindMapFileRef(ref.target, filePath, projectRoot);
        if (onOpenLocalFile && safeAbsPath) {
          setDialog(null);
          onOpenLocalFile(safeAbsPath);
          return;
        }
        const revealInFinder = tryGetVeloomClient()?.files?.revealInFinder;
        if (safeAbsPath && projectRoot && typeof revealInFinder === "function") {
          void revealInFinder(safeAbsPath, projectRoot).catch(() => {
            void navigator.clipboard?.writeText(ref.target);
            setNotice(t("ms.mm.copiedFilePath"));
          });
          return;
        }
      }
      void navigator.clipboard?.writeText(ref.target);
      setNotice(t("ms.mm.copiedFilePath"));
    },
    [filePath, onOpenLocalFile, onOpenWebUrl, projectRoot, setDialog, setNotice, t]
  );

  const submitUrlOrFileDialog = useCallback(() => {
    if (!dialog || dialog.kind !== "url") return;
    const trimmed = dialogValue.trim();
    if (!trimmed) {
      setDialogError(t("ms.mm.urlRequiredError"));
      return;
    }
    const safeUrl = sanitizeMindMapWebUrl(trimmed);
    if (!safeUrl) {
      setDialogError(t("ms.mm.urlProtocolError"));
      return;
    }
    const base = flushTypingToDoc();
    commitDoc(
      updateNode(base, dialog.nodeId, (n) => ({
        ...n,
        url: safeUrl,
      }))
    );
    setTyping(null);
    setDialog(null);
  }, [commitDoc, dialog, dialogValue, flushTypingToDoc, setDialog, setDialogError, setTyping, t, updateNode]);

  return {
    flow,
    geometry,
    flowNodes,
    flowEdges,
    handleNodeClick,
    handleEdgeClick,
    handleFrameClick,
    canvasApi,
    openLinkDialog,
    toggleNodeFileRef,
    addPickedRefsToNode,
    openSingleRef,
    submitUrlOrFileDialog,
  };
}
