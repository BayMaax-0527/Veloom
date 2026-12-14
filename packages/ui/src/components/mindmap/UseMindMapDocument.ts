import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { stripMindMapExt } from "../../../../shared/src/AttachmentTypes.js";
import {
  collectBranchIds,
  parseMindMapJson,
  reviseMindMapText,
  type MindMapDocument,
  type MindMapNode,
} from "../../../../shared/src/Mindmap.js";
import { useEditorDraft } from "../EditorDrafts.js";
import { useDebouncedAutoSave, type AutoSaveScope } from "../AutoSaveRegistry.js";
import { exportMindMapToFile, type MindMapExportFormat } from "./Export.js";
import { makeId, type InteractionMode, type RelationSelection } from "./MindMapTypes.js";

export interface UseMindMapDocumentParams {
  filePath: string;
  fileName: string;
  projectRoot: string | null;
  rawContent: string;
  initialMode: "read" | "edit";
  autoSaveScope?: AutoSaveScope;
  onSave: (nextJson: string) => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
  setNotice: (msg: string | null) => void;
  setOpenMenu: (menu: string | null) => void;
}

export function useMindMapDocument(params: UseMindMapDocumentParams) {
  const {
    filePath,
    fileName,
    projectRoot,
    rawContent,
    initialMode,
    autoSaveScope,
    onSave,
    onDirtyChange,
    setNotice,
    setOpenMenu,
  } = params;

  const [doc, setDoc] = useState<MindMapDocument>(() =>
    parseMindMapJson(rawContent, stripMindMapExt(fileName))
  );
  const [editMode, setEditMode] = useState(initialMode);
  const recovery = useEditorDraft(filePath, "map", rawContent);
  const recoveryPending = !!recovery.candidate || recovery.checking;
  const editing = editMode === "edit" && !recoveryPending;
  const liveDoc = useRef(doc);
  const disk = useRef(rawContent);
  const pendingSave = useRef<string | null>(null);
  const [readFolds, setReadFolds] = useState<Record<string, boolean>>({});
  const [past, setPast] = useState<MindMapDocument[]>([]);
  const [future, setFuture] = useState<MindMapDocument[]>([]);
  const [dirty, setDirty] = useState(false);

  const [selected, setSelected] = useState<string[]>([doc.rootId]);
  const [typing, setTyping] = useState<{ id: string; text: string } | null>(null);
  // One undo step for all keystrokes in a node name or relation caption.
  const textStart = useRef<{ doc: MindMapDocument; dirty: boolean; future: MindMapDocument[] } | null>(null);
  const selectionRangeRef = useRef<{ start: number; end: number } | null>(null);
  const [noteId, setNoteId] = useState<string | null>(null);
  const noteChangedRef = useRef(false);
  const [relation, setRelation] = useState<RelationSelection | null>(null);
  const inlineField = typing
    ? "node:" + typing.id
    : relation?.point
      ? relation.kind + ":" + relation.id
      : null;
  useLayoutEffect(() => {
    textStart.current = null;
  }, [inlineField]);
  const [mode, setMode] = useState<InteractionMode>(null);
  const [exporting, setExporting] = useState(false);
  const imageTargetIdRef = useRef<string | null>(null);

  useEffect(() => {
    setEditMode(initialMode);
  }, [initialMode]);
  useEffect(() => {
    if (disk.current === rawContent) return;
    disk.current = rawContent;
    if (pendingSave.current === rawContent) return;
    if (dirty) return;
    const parsed = parseMindMapJson(rawContent, stripMindMapExt(fileName));
    liveDoc.current = parsed;
    setDoc(parsed);
    setPast([]);
    setFuture([]);
    setSelected([parsed.rootId]);
    setTyping(null);
    setNoteId(null);
    setRelation(null);
    setMode(null);
    setReadFolds({});
  }, [rawContent, fileName, dirty]);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, rawContent, onDirtyChange]);

  const primaryNodeId = selected[0] ?? doc.rootId;
  const primaryNode: MindMapNode | null = doc.nodes[primaryNodeId] ?? doc.nodes[doc.rootId] ?? null;

  const remember = useCallback(
    (next: MindMapDocument) => {
      liveDoc.current = next;
      setDoc(next);
      recovery.record(JSON.stringify(next, null, 2));
      setDirty(true);
    },
    [recovery.record]
  );

  const commitDoc = useCallback(
    (next: MindMapDocument, recordHistory = true) => {
      const previous = liveDoc.current;
      if (next === previous) return;
      if (recordHistory) {
        setPast((p) => [...p.slice(-29), previous]);
        setFuture([]);
      }
      remember({ ...next, updatedAt: new Date().toISOString() });
    },
    [remember]
  );

  const updateNode = useCallback(
    (base: MindMapDocument, nodeId: string, updater: (n: MindMapNode) => MindMapNode): MindMapDocument => {
      const target = base.nodes[nodeId];
      if (!target) return base;
      const updated = updater(target);
      return {
        ...base,
        title: nodeId === base.rootId ? updated.label : base.title,
        nodes: { ...base.nodes, [nodeId]: updated },
      };
    },
    []
  );

  const changeInlineText = useCallback(
    (next: MindMapDocument) => {
      const first = !textStart.current;
      if (first) textStart.current = { doc: liveDoc.current, dirty, future };
      commitDoc(next, first);
    },
    [commitDoc, dirty, future]
  );

  const cancelInlineText = useCallback(() => {
    const start = textStart.current;
    if (!start) return;
    textStart.current = null;
    setPast((history) => (history[history.length - 1] === start.doc ? history.slice(0, -1) : history));
    setFuture(start.future);
    if (start.dirty) {
      remember(start.doc);
    } else {
      recovery.forget(JSON.stringify(liveDoc.current, null, 2));
      liveDoc.current = start.doc;
      setDoc(start.doc);
      setDirty(false);
    }
  }, [remember, recovery.forget]);

  const flushTypingToDoc = useCallback((): MindMapDocument => {
    if (!typing) return doc;
    const trimmed = typing.text.trim();
    const cur = doc.nodes[typing.id];
    if (!cur || !trimmed || cur.label === trimmed) return doc;
    return updateNode(doc, typing.id, (n) => reviseMindMapText(n, trimmed));
  }, [doc, typing, updateNode]);

  const finishTyping = useCallback(() => {
    if (!typing) return;
    const next = flushTypingToDoc();
    if (next !== doc) changeInlineText(next);
    textStart.current = null;
    setTyping(null);
  }, [typing, flushTypingToDoc, doc, changeInlineText]);

  const cancelTyping = useCallback(() => {
    if (typing) cancelInlineText();
    setTyping(null);
  }, [typing, cancelInlineText]);

  const setTypingText = useCallback(
    (id: string, text: string) => {
      if (typing?.id !== id) return;
      const base = liveDoc.current;
      const trimmed = text.trim();
      if (trimmed && base.nodes[id] && base.nodes[id].label !== trimmed) {
        changeInlineText(updateNode(base, id, (n) => reviseMindMapText(n, trimmed)));
      }
      setTyping({ id, text });
    },
    [typing, changeInlineText, updateNode]
  );

  const startRename = useCallback(
    (id: string) => {
      const target = doc.nodes[id];
      if (!target) return;
      setMode(null);
      setRelation(null);
      setSelected([id]);
      selectionRangeRef.current = null;
      textStart.current = null;
      setTyping({ id, text: target.label });
    },
    [doc.nodes]
  );

  const handleUndo = useCallback(() => {
    if (past.length === 0) return;
    const prev = past[past.length - 1];
    setPast((p) => p.slice(0, -1));
    setFuture((f) => [doc, ...f.slice(0, 29)]);
    remember(prev);
    setTyping(null);
    setRelation(null);
  }, [past, doc, remember]);

  const handleRedo = useCallback(() => {
    if (future.length === 0) return;
    const next = future[0];
    setFuture((f) => f.slice(1));
    setPast((p) => [...p.slice(-29), doc]);
    remember(next);
    setTyping(null);
    setRelation(null);
  }, [future, doc, remember]);

  const persistLiveDoc = useCallback(async () => {
    const snapshot = liveDoc.current;
    const serialized = JSON.stringify(snapshot, null, 2);
    if (serialized === disk.current) {
      setDirty(false);
      return;
    }
    pendingSave.current = serialized;
    await onSave(serialized);
    disk.current = serialized;
    recovery.forget(serialized);
    if (liveDoc.current === snapshot) {
      setDirty(false);
    }
  }, [onSave, recovery.forget]);

  const { saving, flushNow } = useDebouncedAutoSave({
    dirty,
    enabled: !recoveryPending,
    changeKey: doc,
    delayMs: 550,
    scope: autoSaveScope,
    onSave: persistLiveDoc,
    onError: (error) => {
      pendingSave.current = null;
      setNotice(error instanceof Error ? error.message : String(error));
    },
  });

  const saveNow = useCallback(async () => {
    const finalized = flushTypingToDoc();
    if (finalized !== doc) remember(finalized);
    textStart.current = null;
    setTyping(null);
    setRelation((current) => (current?.point ? { ...current, point: null } : current));
    return flushNow();
  }, [flushTypingToDoc, doc, remember, flushNow]);

  const addNode = useCallback(
    (asSibling: boolean) => {
      const target = primaryNode;
      if (!target) return;
      if (asSibling && !target.parentId) {
        startRename(target.id);
        return;
      }
      const base = flushTypingToDoc();
      const parentId = asSibling ? target.parentId! : target.id;
      const parent = base.nodes[parentId];
      if (!parent) return;

      const newId = makeId("n");
      const label = asSibling ? "同级主题" : "子主题";
      const nextChildren = [...parent.children];
      if (asSibling) {
        const idx = nextChildren.indexOf(target.id);
        nextChildren.splice(idx >= 0 ? idx + 1 : nextChildren.length, 0, newId);
      } else {
        nextChildren.push(newId);
      }

      const nextDoc: MindMapDocument = {
        ...base,
        nodes: {
          ...base.nodes,
          [parentId]: { ...parent, collapsed: false, children: nextChildren },
          [newId]: { id: newId, label, parentId, children: [] },
        },
      };
      commitDoc(nextDoc);
      setSelected([newId]);
      selectionRangeRef.current = null;
      setTyping({ id: newId, text: label });
    },
    [primaryNode, flushTypingToDoc, commitDoc, startRename]
  );

  const removeSelectedNodes = useCallback(() => {
    if (selected.length === 0) return;
    if (selected.includes(doc.rootId)) {
      setNotice("中心主题需要保留，可以直接双击编辑名称。");
      return;
    }
    const dropped = collectBranchIds(doc, selected);
    const nextNodes: Record<string, MindMapNode> = {};
    for (const [id, n] of Object.entries(doc.nodes)) {
      if (dropped.has(id)) continue;
      nextNodes[id] = { ...n, children: n.children.filter((cid) => !dropped.has(cid)) };
    }
    const nextLinks = doc.links.filter((l) => !dropped.has(l.from) && !dropped.has(l.to));
    const nextFrames = doc.frames
      .map((f) => ({ ...f, ids: f.ids.filter((id) => !dropped.has(id)) }))
      .filter((f) => f.ids.length >= 2);
    const fallbackSel =
      primaryNode?.parentId && !dropped.has(primaryNode.parentId) ? primaryNode.parentId : doc.rootId;

    commitDoc({ ...doc, nodes: nextNodes, links: nextLinks, frames: nextFrames });
    setSelected([fallbackSel]);
    setTyping(null);
    setMode(null);
  }, [selected, doc, primaryNode, commitDoc, setNotice]);

  const toggleFold = useCallback(
    (id: string) => {
      const base = flushTypingToDoc();
      const target = base.nodes[id];
      if (!target || target.children.length === 0) return;
      if (!editing) {
        setReadFolds((previous) => ({ ...previous, [id]: !(previous[id] ?? target.collapsed) }));
        return;
      }
      const hidden = collectBranchIds(base, [id]);
      hidden.delete(id);
      commitDoc(updateNode(base, id, (n) => ({ ...n, collapsed: !n.collapsed })));
      setTyping(null);
      setSelected((prev) => (prev.some((sid) => hidden.has(sid)) ? [id] : prev));
    },
    [flushTypingToDoc, commitDoc, updateNode, editing]
  );

  const paintMarks = useCallback(
    (prop: "color" | "highlight", colorValue: string) => {
      const base = flushTypingToDoc();
      const selRange = selectionRangeRef.current;
      const nextNodes = { ...base.nodes };
      for (const id of selected) {
        const n = nextNodes[id];
        if (!n) continue;
        const partial = typing?.id === id && selRange && selRange.end > selRange.start;
        const marks = Array.from({ length: n.label.length }, (_, idx) => {
          const old = n.marks?.[idx] ?? {};
          const shouldApply = !partial || (idx >= selRange.start && idx < selRange.end);
          if (!shouldApply) return old.color || old.highlight ? old : null;
          const nextMark = { ...old, [prop]: colorValue || undefined };
          return nextMark.color || nextMark.highlight ? nextMark : null;
        });
        nextNodes[id] = { ...n, marks: marks.some(Boolean) ? marks : undefined };
      }
      commitDoc({ ...base, nodes: nextNodes });
      setTyping(null);
    },
    [flushTypingToDoc, selected, typing, commitDoc]
  );

  const addFrameForIds = useCallback(
    (ids: string[]) => {
      const unique = Array.from(new Set(ids)).filter((id) => Boolean(doc.nodes[id]));
      if (unique.length < 2) return;
      const frameId = makeId("frame");
      const base = flushTypingToDoc();
      commitDoc({
        ...base,
        frames: [...base.frames, { id: frameId, name: "", ids: unique }],
      });
      setTyping(null);
      setMode(null);
      setSelected([]);
      setRelation({ kind: "frame", id: frameId, point: null });
      setNotice("已添加外框分组（双击外框边线可编辑名称，按 Delete 可移除）");
    },
    [doc.nodes, flushTypingToDoc, commitDoc, setNotice]
  );

  const changeCaption = useCallback(
    (text: string) => {
      if (!relation?.point) return;
      const base = liveDoc.current;
      const label = text.trim().slice(0, 60);
      if (relation.kind === "frame") {
        const frame = base.frames.find((f) => f.id === relation.id);
        if (frame && frame.name !== label) {
          changeInlineText({
            ...base,
            frames: base.frames.map((f) => (f === frame ? { ...f, name: label } : f)),
          });
        }
      } else if (relation.kind === "link") {
        const link = base.links.find((l) => l.id === relation.id);
        if (link && (link.label ?? "") !== label) {
          changeInlineText({
            ...base,
            links: base.links.map((l) => (l === link ? { ...l, label: label || undefined } : l)),
          });
        }
      } else if ((base.nodes[relation.id]?.branchLabel ?? "") !== label) {
        changeInlineText(updateNode(base, relation.id, (n) => ({ ...n, branchLabel: label || undefined })));
      }
    },
    [relation, changeInlineText, updateNode]
  );

  const finishCaption = useCallback(
    (cancel: boolean) => {
      if (cancel) cancelInlineText();
      textStart.current = null;
      setRelation((current) => (current ? { ...current, point: null } : current));
    },
    [cancelInlineText]
  );

  const removeActiveRelation = useCallback(() => {
    if (!relation || relation.kind === "branch") return;
    if (relation.kind === "link") {
      commitDoc({ ...doc, links: doc.links.filter((l) => l.id !== relation.id) });
    } else if (relation.kind === "frame") {
      commitDoc({ ...doc, frames: doc.frames.filter((f) => f.id !== relation.id) });
    }
    setRelation(null);
  }, [relation, doc, commitDoc]);

  const handleImportImage = useCallback(
    (file?: File) => {
      const targetId = imageTargetIdRef.current;
      if (!file || !targetId) return;
      if (!/^image\/(png|jpeg|webp|gif)$/i.test(file.type) || file.size > 10_000_000) {
        setNotice("请选择 10 MB 以内的 PNG、JPEG、WebP 或 GIF 图片。");
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result !== "string") return;
        const dataUrl = reader.result;
        if (projectRoot && window.veloom?.files?.saveImageAsset) {
          void window.veloom.files
            .saveImageAsset({
              projectRoot,
              fileName: file.name || "image.png",
              mimeType: file.type || "image/png",
              dataBase64: dataUrl,
              documentPath: filePath,
            })
            .then((saved) => {
              commitDoc(
                updateNode(liveDoc.current, targetId, (n) => ({
                  ...n,
                  image: saved.relativePath,
                  imageName: file.name,
                }))
              );
              setNotice(`已保存节点图片至 ${saved.relativePath}`);
            })
            .catch(() => {
              commitDoc(
                updateNode(liveDoc.current, targetId, (n) => ({
                  ...n,
                  image: dataUrl,
                  imageName: file.name,
                }))
              );
              setNotice(`已为节点插入图片：${file.name}`);
            });
          return;
        }
        commitDoc(
          updateNode(liveDoc.current, targetId, (n) => ({
            ...n,
            image: dataUrl,
            imageName: file.name,
          }))
        );
        setNotice(`已为节点插入图片：${file.name}`);
      };
      reader.readAsDataURL(file);
    },
    [commitDoc, filePath, projectRoot, updateNode, setNotice]
  );

  const handleExport = useCallback(
    async (format: MindMapExportFormat) => {
      setOpenMenu(null);
      setExporting(true);
      try {
        const finalized = flushTypingToDoc();
        const res = await exportMindMapToFile(finalized, format, { projectRoot, filePath });
        if (res.ok && res.savedPath) {
          setNotice(`已导出到：${res.savedPath.split("/").pop()}`);
        } else if (!res.canceled && res.error) {
          setNotice(`导出失败：${res.error}`);
        }
      } catch (err) {
        setNotice(`导出失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setExporting(false);
      }
    },
    [filePath, flushTypingToDoc, projectRoot, setNotice, setOpenMenu]
  );

  return {
    doc,
    setDoc,
    liveDoc,
    pendingSave,
    editMode,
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
    remember,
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
  };
}
