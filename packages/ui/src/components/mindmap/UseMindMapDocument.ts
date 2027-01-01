import {
  collectBranchIds,
  type MindMapDocument,
  type MindMapNode,
  reviseMindMapText,
} from "@veloom/shared/Mindmap.js";
import { basenameWorkspacePath } from "@veloom/shared/WorkspacePath.js";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../../app/UseLocale.js";
import { tryGetVeloomClient } from "../../services/VeloomClient.js";
import { type AutoSaveScope, useDebouncedAutoSave } from "../AutoSaveRegistry.js";
import { useEditorDraft } from "../EditorDrafts.js";
import { exportMindMapToFile, type MindMapExportFormat } from "./Export.js";
import { type InteractionMode, makeId, type RelationSelection } from "./MindMapTypes.js";

export interface UseMindMapDocumentParams {
  filePath: string;
  parsed: MindMapDocument;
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
    parsed,
    projectRoot,
    rawContent,
    initialMode,
    autoSaveScope,
    onSave,
    onDirtyChange,
    setNotice,
    setOpenMenu,
  } = params;

  const { t } = useT();
  const [doc, setDoc] = useState(parsed);
  const [editMode, setEditMode] = useState(initialMode);
  const editModeRef = useRef(editMode);
  editModeRef.current = editMode;
  const recovery = useEditorDraft(filePath, "map", rawContent);
  const recoveryPending = !!recovery.candidate || recovery.checking;
  const editing = editMode === "edit" && !recoveryPending;
  const liveDoc = useRef(doc);
  const disk = useRef(rawContent);
  const lastSource = useRef(rawContent);
  const pendingSave = useRef<string | null>(null);
  const [readFolds, setReadFolds] = useState<Record<string, boolean>>({});
  const [past, setPast] = useState<MindMapDocument[]>([]);
  const [future, setFuture] = useState<MindMapDocument[]>([]);
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const docVersionRef = useRef(0);
  const explicitConfirmRef = useRef(false);

  const [selected, setSelected] = useState<string[]>(() => (initialMode === "read" ? [] : [doc.rootId]));
  const [typing, setTyping] = useState<{ id: string; text: string } | null>(null);
  const typingRef = useRef(typing);
  typingRef.current = typing;
  const captionDraft = useRef<string | null>(null);
  const selectionRangeRef = useRef<{ start: number; end: number } | null>(null);
  const [noteId, setNoteId] = useState<string | null>(null);
  const noteChangedRef = useRef(false);
  const [relation, setRelation] = useState<RelationSelection | null>(null);
  const relationRef = useRef(relation);
  relationRef.current = relation;
  useLayoutEffect(() => {
    if (!relation?.point) captionDraft.current = null;
  }, [relation]);
  const [mode, setMode] = useState<InteractionMode>(null);
  const [exporting, setExporting] = useState(false);
  const imageTargetIdRef = useRef<string | null>(null);

  useEffect(() => {
    setEditMode(initialMode);
  }, [initialMode]);
  useEffect(() => {
    // A save can resolve before the parent publishes its updated file snapshot.
    if (lastSource.current === rawContent) return;
    lastSource.current = rawContent;
    if (disk.current === rawContent) return;
    disk.current = rawContent;
    if (pendingSave.current === rawContent) return;
    if (dirty) return;
    liveDoc.current = parsed;
    setDoc(parsed);
    setPast([]);
    setFuture([]);
    setSelected(editModeRef.current === "read" ? [] : [parsed.rootId]);
    setTyping(null);
    setNoteId(null);
    setRelation(null);
    setMode(null);
    setReadFolds({});
  }, [rawContent, parsed, dirty]);

  const lastDirtyRawContentRef = useRef(rawContent);
  useEffect(() => {
    lastDirtyRawContentRef.current = rawContent;
    onDirtyChange?.(dirty);
  }, [dirty, rawContent, onDirtyChange]);

  const primaryNodeId = selected[0] ?? doc.rootId;
  const primaryNode: MindMapNode | null = doc.nodes[primaryNodeId] ?? doc.nodes[doc.rootId] ?? null;

  const remember = useCallback(
    (next: MindMapDocument) => {
      liveDoc.current = next;
      docVersionRef.current += 1;
      setDoc(next);
      recovery.record(JSON.stringify(next, null, 2));
      dirtyRef.current = true;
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
    if (next !== doc) commitDoc(next);
    setTyping(null);
  }, [typing, flushTypingToDoc, doc, commitDoc]);

  const cancelTyping = useCallback(() => {
    typingRef.current = null;
    setTyping(null);
  }, []);

  const setTypingText = useCallback((id: string, text: string) => {
    if (typingRef.current?.id === id) {
      typingRef.current = { id, text };
    }
    setTyping((current) => (current?.id === id ? { id, text } : current));
  }, []);

  const startRename = useCallback(
    (id: string) => {
      const target = doc.nodes[id];
      if (!target) return;
      setMode(null);
      setRelation(null);
      setSelected([id]);
      selectionRangeRef.current = null;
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

  const applyPendingInlineDrafts = useCallback(
    (base: MindMapDocument): MindMapDocument => {
      let next = base;
      const curTyping = typingRef.current;
      if (curTyping) {
        const trimmed = curTyping.text.trim();
        const curNode = next.nodes[curTyping.id];
        if (curNode && trimmed && curNode.label !== trimmed) {
          next = updateNode(next, curTyping.id, (n) => reviseMindMapText(n, trimmed));
        }
      }
      const curRelation = relationRef.current;
      const rawCaption = captionDraft.current;
      if (curRelation?.point && rawCaption !== null) {
        const label = rawCaption.trim().slice(0, 60);
        if (curRelation.kind === "frame") {
          const frame = next.frames.find((f) => f.id === curRelation.id);
          if (frame && frame.name !== label) {
            next = {
              ...next,
              frames: next.frames.map((f) => (f === frame ? { ...f, name: label } : f)),
            };
          }
        } else if (curRelation.kind === "link") {
          const link = next.links.find((l) => l.id === curRelation.id);
          if (link && (link.label ?? "") !== label) {
            next = {
              ...next,
              links: next.links.map((l) => (l === link ? { ...l, label: label || undefined } : l)),
            };
          }
        } else if ((next.nodes[curRelation.id]?.branchLabel ?? "") !== label) {
          next = updateNode(next, curRelation.id, (n) => ({ ...n, branchLabel: label || undefined }));
        }
      }
      return next;
    },
    [updateNode]
  );

  const hasPendingInlineDraft = useCallback((): boolean => {
    const base = liveDoc.current;
    return applyPendingInlineDrafts(base) !== base;
  }, [applyPendingInlineDrafts]);

  const commitPendingInlineDrafts = useCallback((): boolean => {
    const baseDoc = liveDoc.current;
    const merged = applyPendingInlineDrafts(baseDoc);
    const hadTyping = Boolean(typingRef.current);
    const hadCaption = Boolean(relationRef.current?.point);
    if (hadTyping) {
      typingRef.current = null;
      setTyping(null);
    }
    if (hadCaption) {
      captionDraft.current = null;
      relationRef.current = relationRef.current ? { ...relationRef.current, point: null } : null;
      setRelation((current) => (current ? { ...current, point: null } : current));
    }
    if (merged !== baseDoc) {
      commitDoc(merged);
      return true;
    }
    return false;
  }, [applyPendingInlineDrafts, commitDoc]);

  const persistLiveDoc = useCallback(async () => {
    if (explicitConfirmRef.current) {
      commitPendingInlineDrafts();
    }
    const snapshot = liveDoc.current;
    const serialized = JSON.stringify(snapshot, null, 2);
    if (serialized === disk.current) {
      dirtyRef.current = false;
      setDirty(false);
      return;
    }
    pendingSave.current = serialized;
    await onSave(serialized);
    disk.current = serialized;
    recovery.forget(serialized);
    if (liveDoc.current === snapshot) {
      dirtyRef.current = false;
      setDirty(false);
    }
  }, [commitPendingInlineDrafts, onSave, recovery.forget]);

  const { saving, flushNow } = useDebouncedAutoSave({
    dirty,
    isDirty: () => dirtyRef.current || (explicitConfirmRef.current && hasPendingInlineDraft()),
    getChangeKey: () => docVersionRef.current,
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
      const label = asSibling ? t("ms.mm.siblingTopic") : t("ms.mm.childTopic");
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
    [primaryNode, flushTypingToDoc, commitDoc, startRename, t]
  );

  const removeSelectedNodes = useCallback(() => {
    if (selected.length === 0) return;
    if (selected.includes(doc.rootId)) {
      setNotice(t("ms.mm.rootCannotDelete"));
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
  }, [selected, doc, primaryNode, commitDoc, setNotice, t]);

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
      setNotice(t("ms.mm.frameAddedNotice"));
    },
    [doc.nodes, flushTypingToDoc, commitDoc, setNotice, t]
  );

  const changeCaption = useCallback((text: string) => {
    captionDraft.current = text;
  }, []);

  const finishCaption = useCallback(
    (cancel: boolean) => {
      if (!relation?.point) return;
      const text = captionDraft.current;
      captionDraft.current = null;
      setRelation((current) => (current ? { ...current, point: null } : current));
      if (cancel || text === null) return;
      const base = liveDoc.current;
      const label = text.trim().slice(0, 60);
      if (relation.kind === "frame") {
        const frame = base.frames.find((f) => f.id === relation.id);
        if (frame && frame.name !== label) {
          commitDoc({
            ...base,
            frames: base.frames.map((f) => (f === frame ? { ...f, name: label } : f)),
          });
        }
      } else if (relation.kind === "link") {
        const link = base.links.find((l) => l.id === relation.id);
        if (link && (link.label ?? "") !== label) {
          commitDoc({
            ...base,
            links: base.links.map((l) => (l === link ? { ...l, label: label || undefined } : l)),
          });
        }
      } else if ((base.nodes[relation.id]?.branchLabel ?? "") !== label) {
        commitDoc(updateNode(base, relation.id, (n) => ({ ...n, branchLabel: label || undefined })));
      }
    },
    [relation, commitDoc, updateNode]
  );

  const saveNow = useCallback(async () => {
    // Explicit save confirms any active inline typing/caption draft before flushing.
    explicitConfirmRef.current = true;
    try {
      commitPendingInlineDrafts();
      return await flushNow();
    } finally {
      explicitConfirmRef.current = false;
    }
  }, [commitPendingInlineDrafts, flushNow]);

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
        setNotice(t("ms.mm.imageSizeTypeError"));
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result !== "string") return;
        const dataUrl = reader.result;
        const saveImageAsset = tryGetVeloomClient()?.files?.saveImageAsset;
        if (projectRoot && saveImageAsset) {
          void saveImageAsset({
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
              setNotice(t("ms.mm.imageSavedNotice", { path: saved.relativePath }));
            })
            .catch(() => {
              commitDoc(
                updateNode(liveDoc.current, targetId, (n) => ({
                  ...n,
                  image: dataUrl,
                  imageName: file.name,
                }))
              );
              setNotice(t("ms.mm.imageInsertedNotice", { name: file.name }));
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
        setNotice(t("ms.mm.imageInsertedNotice", { name: file.name }));
      };
      reader.readAsDataURL(file);
    },
    [commitDoc, filePath, projectRoot, updateNode, setNotice, t]
  );

  const handleExport = useCallback(
    async (format: MindMapExportFormat) => {
      setOpenMenu(null);
      setExporting(true);
      try {
        const finalized = flushTypingToDoc();
        const res = await exportMindMapToFile(finalized, format, { projectRoot, filePath });
        if (res.ok && res.savedPath) {
          setNotice(t("ms.mm.exportedNotice", { name: basenameWorkspacePath(res.savedPath) }));
        } else if (!res.canceled && res.error) {
          setNotice(t("ms.mm.exportFailedNotice", { error: res.error }));
        }
      } catch (err) {
        setNotice(t("ms.mm.exportFailedNotice", { error: err instanceof Error ? err.message : String(err) }));
      } finally {
        setExporting(false);
      }
    },
    [filePath, flushTypingToDoc, projectRoot, setNotice, setOpenMenu, t]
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
