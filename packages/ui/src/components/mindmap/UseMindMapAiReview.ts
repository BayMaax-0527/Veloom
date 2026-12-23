import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  applySelectedMindMapDiffs,
  MIND_MAP_BRANCH_ERROR,
  parseMindMapDraftItems,
  parseMindMapJson,
  type MindMapDiffItem,
  type MindMapDocument,
} from "../../../../shared/src/Mindmap.js";
import type { CanvasDraftRecord } from "../../../../shared/src/Types.js";
import { useT } from "../../app/UseLocale.js";
import type { DocumentAiStatus } from "../DocumentAiStatusCapsule.js";
import { buildMindMapAiPrompt, type ModalDialog } from "./MindMapTypes.js";

export interface UseMindMapAiReviewParams {
  doc: MindMapDocument;
  liveDoc: React.MutableRefObject<MindMapDocument>;
  pendingSave: React.MutableRefObject<string | null>;
  relativePath: string;
  selected: string[];
  aiDrafts: CanvasDraftRecord[];
  inlineAiStatus: DocumentAiStatus | null;
  dialog: ModalDialog;
  dialogValue: string;
  analysisScope: "map" | "branch";
  flushTypingToDoc: () => MindMapDocument;
  forgetRecovery: (content: string) => void;
  setDoc: React.Dispatch<React.SetStateAction<MindMapDocument>>;
  setDirty: React.Dispatch<React.SetStateAction<boolean>>;
  setDialog: React.Dispatch<React.SetStateAction<ModalDialog>>;
  setNotice: (msg: string | null) => void;
  onAskAiForBranch: (promptText: string) => void;
  onSave: (nextJson: string) => Promise<void>;
  onResolveAiDraft?: (draftId: string, accept: boolean, mergedJson?: string) => Promise<void>;
}

export function useMindMapAiReview(params: UseMindMapAiReviewParams) {
  const {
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
    forgetRecovery,
    setDoc,
    setDirty,
    setDialog,
    setNotice,
    onAskAiForBranch,
    onSave,
    onResolveAiDraft,
  } = params;

  const { t } = useT();
  const [aiReviewExpanded, setAiReviewExpanded] = useState(true);
  const [selectedDiffIds, setSelectedDiffIds] = useState<Set<string>>(new Set());
  const [applyingDraft, setApplyingDraft] = useState(false);
  const [inlineRewriteIds, setInlineRewriteIds] = useState<string[] | null>(null);
  const [localAiAnchorIds, setLocalAiAnchorIds] = useState<string[] | null>(null);
  const aiReviewPanelRef = useRef<HTMLDivElement | null>(null);

  const activeAiDraft = aiDrafts[0] ?? null;
  const parsedDiffItems = useMemo<MindMapDiffItem[]>(
    () => (activeAiDraft ? parseMindMapDraftItems(doc, activeAiDraft.replacement) : []),
    [activeAiDraft, doc]
  );

  const effectiveAiStatus = useMemo<DocumentAiStatus | null>(() => {
    if (inlineAiStatus) {
      if (inlineAiStatus.phase === "ready" && parsedDiffItems.length > 0) {
        return { ...inlineAiStatus, count: parsedDiffItems.length };
      }
      return inlineAiStatus;
    }
    if (aiDrafts.length > 0) {
      return { phase: "ready", count: parsedDiffItems.length > 0 ? parsedDiffItems.length : aiDrafts.length };
    }
    return null;
  }, [inlineAiStatus, aiDrafts.length, parsedDiffItems.length]);

  useEffect(() => {
    if (!effectiveAiStatus) setLocalAiAnchorIds(null);
  }, [effectiveAiStatus]);

  const activeDraftId = activeAiDraft?.draftId ?? null;
  const lastDraftIdRef = useRef<string | null>(null);

  useEffect(() => {
    const validIds = new Set(parsedDiffItems.map((it) => it.id));
    if (lastDraftIdRef.current !== activeDraftId) {
      lastDraftIdRef.current = activeDraftId;
      if (activeDraftId) setAiReviewExpanded(true);
      setSelectedDiffIds(validIds);
      return;
    }
    setSelectedDiffIds((prev) => {
      if (validIds.size === 0) return prev.size === 0 ? prev : new Set();
      const retained = new Set<string>();
      for (const id of prev) {
        if (validIds.has(id)) retained.add(id);
      }
      if (retained.size === prev.size && prev.size > 0) return prev;
      return retained.size > 0 ? retained : validIds;
    });
  }, [activeDraftId, parsedDiffItems]);

  const submitInlineNodeRewrite = useCallback(
    (nodeIds: string[], instruction: string) => {
      const trimmed = instruction.trim();
      if (!trimmed || nodeIds.length === 0) return;
      const base = flushTypingToDoc();
      if (nodeIds.some((id) => !Object.hasOwn(base.nodes, id))) {
        setNotice(MIND_MAP_BRANCH_ERROR);
        return;
      }
      onAskAiForBranch(
        buildMindMapAiPrompt({
          doc: base,
          relativePath,
          scopeLabel: t("ms.mm.scopeSelectedNodes", { count: nodeIds.length }),
          scopeIds: nodeIds,
          instruction: trimmed,
        })
      );
      setInlineRewriteIds(null);
      setLocalAiAnchorIds([...nodeIds]);
    },
    [flushTypingToDoc, onAskAiForBranch, relativePath, setNotice, t]
  );

  const submitAiPromptDialog = useCallback(() => {
    if (!dialogValue.trim()) return;
    const scopeIds =
      dialog?.kind === "aiRewrite"
        ? dialog.nodeIds
        : analysisScope === "branch" && selected.length > 0
          ? selected
          : undefined;
    if (
      (analysisScope === "branch" && !scopeIds) ||
      (scopeIds && (!scopeIds.length || scopeIds.some((id) => !Object.hasOwn(doc.nodes, id))))
    ) {
      setNotice(MIND_MAP_BRANCH_ERROR);
      return;
    }
    const scopeLabel =
      dialog?.kind === "aiRewrite"
        ? t("ms.mm.scopeSelectedNodes", { count: dialog.nodeIds.length })
        : analysisScope === "branch" && selected.length > 0
          ? t("ms.mm.scopeSelectedBranch")
          : t("ms.mm.scopeFullMap");

    onAskAiForBranch(
      buildMindMapAiPrompt({
        doc,
        relativePath,
        scopeLabel,
        scopeIds,
        instruction: dialogValue.trim(),
      })
    );
    setDialog(null);
  }, [
    analysisScope,
    dialog,
    dialogValue,
    doc,
    onAskAiForBranch,
    relativePath,
    selected,
    setDialog,
    setNotice,
    t,
  ]);

  const handleApplySelectedAiDraft = useCallback(async () => {
    if (!activeAiDraft) return;
    setApplyingDraft(true);
    try {
      const base = flushTypingToDoc();
      let nextDoc: MindMapDocument;
      if (parsedDiffItems.length > 0) {
        if (selectedDiffIds.size === 0) {
          setNotice(t("ms.mm.aiSelectAtLeastOne"));
          return;
        }
        nextDoc = applySelectedMindMapDiffs(base, parsedDiffItems, selectedDiffIds);
      } else {
        nextDoc = parseMindMapJson(activeAiDraft.replacement, base.title);
      }
      const nextJson = JSON.stringify(nextDoc, null, 2);
      const before = liveDoc.current;
      pendingSave.current = nextJson;
      if (onResolveAiDraft) {
        await onResolveAiDraft(activeAiDraft.draftId, true, nextJson);
      } else {
        await onSave(nextJson);
      }
      if (liveDoc.current === before) {
        forgetRecovery(JSON.stringify(before, null, 2));
        liveDoc.current = nextDoc;
        setDoc(nextDoc);
        setDirty(false);
      }
      setNotice(
        parsedDiffItems.length > 0
          ? t("ms.mm.aiAppliedCount", { count: selectedDiffIds.size })
          : t("ms.mm.aiAppliedAll")
      );
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setApplyingDraft(false);
    }
  }, [
    activeAiDraft,
    flushTypingToDoc,
    forgetRecovery,
    liveDoc,
    onResolveAiDraft,
    onSave,
    parsedDiffItems,
    pendingSave,
    selectedDiffIds,
    setDirty,
    setDoc,
    setNotice,
    t,
  ]);

  const handleRejectActiveAiDraft = useCallback(async () => {
    if (!activeAiDraft) return;
    setApplyingDraft(true);
    try {
      if (onResolveAiDraft) {
        await onResolveAiDraft(activeAiDraft.draftId, false);
      }
      setNotice(t("ms.mm.aiRejectedNotice"));
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setApplyingDraft(false);
    }
  }, [activeAiDraft, onResolveAiDraft, setNotice, t]);

  const browseAiChanges = useCallback(() => {
    setAiReviewExpanded((v) => !v);
    setLocalAiAnchorIds(null);
  }, []);

  return {
    aiReviewExpanded,
    setAiReviewExpanded,
    selectedDiffIds,
    setSelectedDiffIds,
    applyingDraft,
    inlineRewriteIds,
    setInlineRewriteIds,
    localAiAnchorIds,
    aiReviewPanelRef,
    activeAiDraft,
    effectiveAiStatus,
    parsedDiffItems,
    submitInlineNodeRewrite,
    submitAiPromptDialog,
    handleApplySelectedAiDraft,
    handleRejectActiveAiDraft,
    browseAiChanges,
  };
}
