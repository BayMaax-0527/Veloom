import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  FolderInput,
  History,
  Inbox,
  Layers,
  MoreHorizontal,
  SlidersHorizontal,
  Sparkles,
  Wand2,
} from "lucide-react";
import { LoomGraphIcon } from "./LoomGraphIcon.js";
import {
  GLOBAL_LOOM_ID,
  LOOM_MAX_DOCS,
  LOOM_MAX_TOTAL_CHARS,
  type LoomCycleProgress,
  type LoomDocFullRecord,
  type LoomDocMetaPatch,
  type LoomDocSummaryCard,
  type LoomExternalSourceConfig,
  type LoomRuleStrength,
  type ProjectRecord,
  type VeloomApi,
} from "../../../shared/src/Types.js";
import { useDebouncedAutoSave } from "./AutoSaveRegistry.js";
import { confirmAction } from "./ConfirmDialog.js";
import { useFloatingToast } from "./FloatingToast.js";
import { LoomActivityDrawer } from "./LoomActivityDrawer.js";
import { LoomConfigModal, type LoomConfigSectionId } from "./LoomConfigModal.js";
import type { LoomSourcePluginCandidate } from "./LoomConfigSourcesSection.js";
import { LoomDocCatalogList } from "./LoomDocCatalogList.js";
import {
  LOOM_DOC_CATEGORIES,
  LOOM_ROLE_LABEL,
  LoomSidebarV2,
  type LoomDocCategoryFilter,
  type LoomSidebarV2Props,
} from "./LoomSidebarV2.js";
import { LoomStarMapCanvas } from "./LoomStarMapCanvas.js";
import { LoomWorkbenchV2DocDetail } from "./LoomWorkbenchV2DocDetail.js";
import { ViewFilterStrip, type ViewFilterItem } from "./ViewFilterStrip.js";

export { LoomSidebarV2 };
export type { LoomDocCategoryFilter, LoomSidebarV2Props };

export type LoomSubView = "graph" | "situation" | "docs";
export type LoomWorkspaceSnapshot = Awaited<ReturnType<VeloomApi["loom2"]["getWorkspaceState"]>>;

function formatDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

// ---------------------------------------------------------------------------
// Main Global Loom Workbench (rendered in .vl-main when navTab === "loom")
// ---------------------------------------------------------------------------

export interface LoomWorkbenchV2ViewProps {
  project: ProjectRecord | null;
  snapshot: LoomWorkspaceSnapshot | null;
  subView: LoomSubView;
  activeRoleFilter: LoomDocCategoryFilter;
  searchQuery: string;
  docReturnTarget: "graph" | "list";
  starMapMode: "panorama" | "focus";
  focusedCoreId: string | null;
  selectedDocId: string | null;
  highlightedAnchorId: string | null;
  refreshSignal: number;
  loading?: boolean;
  runningCycle: boolean;
  cycleFeedback?: { tone: "info" | "error"; text: string } | null;
  onClearCycleFeedback?: () => void;
  onSearchQueryChange: (query: string) => void;
  onPickProject: () => void;
  onOpenPlugins?: () => void;
  onSubViewChange: (view: LoomSubView) => void;
  onOpenStarMap?: () => void;
  onSelectRoleFilter?: (role: LoomDocCategoryFilter) => void;
  onStarMapModeChange: (mode: "panorama" | "focus", coreId?: string | null) => void;
  onSelectDoc: (docId: string | null, anchorId?: string | null, returnTarget?: "graph" | "list") => void;
  onOpenTodoAction: (actionId: string) => void;
  onRefreshAll: () => Promise<void>;
  onRunFastCycle: () => Promise<void>;
  onRunSlowGardener: () => Promise<void>;
  onAskHere?: (prompt: string, label?: string) => void;
  inboxRequest?: { date: string } | null;
  onInboxRequestHandled?: () => void;
}

export function LoomWorkbenchV2View({
  project,
  snapshot,
  subView,
  activeRoleFilter,
  searchQuery,
  docReturnTarget,
  starMapMode,
  focusedCoreId,
  selectedDocId,
  highlightedAnchorId,
  refreshSignal,
  loading = false,
  runningCycle,
  cycleFeedback,
  onClearCycleFeedback,
  onSearchQueryChange,
  onPickProject,
  onOpenPlugins,
  onSubViewChange,
  onOpenStarMap,
  onSelectRoleFilter,
  onStarMapModeChange,
  onSelectDoc,
  onOpenTodoAction,
  onRefreshAll,
  onRunFastCycle,
  onRunSlowGardener,
  onAskHere,
  inboxRequest,
  onInboxRequestHandled,
}: LoomWorkbenchV2ViewProps) {
  const toast = useFloatingToast();
  const notice: string | null = null;
  const setNotice = useCallback(
    (msg: string | null) => {
      if (msg) toast.show(msg);
    },
    [toast]
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Centered dual-pane Config Modal state + overflow menu
  const [configOpen, setConfigOpen] = useState(false);
  const [configInitialSection, setConfigInitialSection] = useState<LoomConfigSectionId>("identity");
  const [activityOpen, setActivityOpen] = useState(false);
  const [liveProgress, setLiveProgress] = useState<LoomCycleProgress | null>(null);
  const [inboxDate, setInboxDate] = useState<string>();

  useEffect(() => {
    if (!window.veloom?.loom2?.onProgress) return;
    return window.veloom.loom2.onProgress((progress) => {
      if (progress.stage === "done" || !progress.label) {
        setLiveProgress(null);
      } else {
        setLiveProgress(progress);
      }
    });
  }, []);

  useEffect(() => {
    if (!runningCycle) setLiveProgress(null);
  }, [runningCycle]);
  const openConfig = useCallback((section: LoomConfigSectionId, date?: string) => {
    setInboxDate(date);
    setConfigInitialSection(section);
    setConfigOpen(true);
  }, []);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement>(null);

  // Self Anchor form state
  const [ownerName, setOwnerName] = useState("");
  const [ownerPrincipal, setOwnerPrincipal] = useState("");
  const [ownerAliases, setOwnerAliases] = useState("");
  const [selfRole, setSelfRole] = useState("");
  const [selfGoal, setSelfGoal] = useState("");
  const [selfBias, setSelfBias] = useState("");

  // Quick human rule state
  const [ruleStrength, setRuleStrength] = useState<LoomRuleStrength>("hard");
  const [ruleAudience, setRuleAudience] = useState("all");
  const [ruleChannel, setRuleChannel] = useState("all");
  const [ruleDocKind, setRuleDocKind] = useState("all");
  const [ruleStatement, setRuleStatement] = useState("");

  // Pure Doc viewer/editor state
  const [activeDoc, setActiveDoc] = useState<LoomDocFullRecord | null>(null);
  const [showLensDrawer, setShowLensDrawer] = useState(false);
  const [docDeleteConfirmOpen, setDocDeleteConfirmOpen] = useState(false);
  const [autoOpenAiOrganize, setAutoOpenAiOrganize] = useState(false);

  // Redirect legacy subView === "situation" jumps directly into the centered Config Modal ("sources")
  useEffect(() => {
    if (subView === "situation") {
      openConfig("sources");
      onSubViewChange("graph");
    }
  }, [subView, onSubViewChange, openConfig]);

  useEffect(() => {
    if (!inboxRequest) return;
    openConfig("records", inboxRequest.date);
    onInboxRequestHandled?.();
  }, [inboxRequest, onInboxRequestHandled, openConfig]);

  useEffect(() => {
    if (!moreMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
        setMoreMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMoreMenuOpen(false);
    };
    const onBlur = () => setMoreMenuOpen(false);
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", onBlur);
    };
  }, [moreMenuOpen]);

  const loadDocSeqRef = useRef(0);
  // Load selected pure document
  const loadDoc = useCallback(async () => {
    const seq = ++loadDocSeqRef.current;
    if (!selectedDocId) {
      setActiveDoc(null);
      setShowLensDrawer(false);
      setDocDeleteConfirmOpen(false);
      return;
    }
    try {
      const full = await window.veloom.loom2.readDoc(GLOBAL_LOOM_ID, selectedDocId, "full");
      if (loadDocSeqRef.current !== seq) return;
      setActiveDoc(full);
      setDocDeleteConfirmOpen(false);
      setShowLensDrawer(Boolean(highlightedAnchorId));
    } catch (reason) {
      if (loadDocSeqRef.current !== seq) return;
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }, [selectedDocId, highlightedAnchorId]);

  useEffect(() => {
    if (subView === "docs") {
      void loadDoc();
    }
  }, [subView, loadDoc, refreshSignal]);

  const pluginCandidates = useMemo(() => {
    if (!snapshot) return [];
    const existingById = new Map<string, LoomExternalSourceConfig>();
    for (const s of snapshot.externalSources) existingById.set(s.sourceId, s);

    const list: LoomSourcePluginCandidate[] = [];
    for (const p of snapshot.availablePlugins) {
      const sourceId = p.sourceType === "builtin" ? `builtin:${p.pluginId}` : `plugin:${p.pluginId}`;
      list.push({
        sourceId,
        pluginId: p.pluginId,
        displayName: p.displayName,
        sourceType: p.sourceType,
        bundled: p.bundled,
        builtinConnector: p.builtinConnector ?? null,
        saved: existingById.get(sourceId) ?? null,
      });
    }
    for (const m of snapshot.availableMcpServers) {
      const sourceId = `mcp:${m.id}`;
      list.push({
        sourceId,
        pluginId: m.id,
        displayName: m.name,
        sourceType: "mcp",
        saved: existingById.get(sourceId) ?? null,
      });
    }
    return list;
  }, [snapshot]);

  const withBusy = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await onRefreshAll();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  const selfSnapshotSig = useMemo(() => {
    const s = snapshot?.selfAnchor;
    return JSON.stringify({
      ownerName: (s?.ownerName ?? "").trim(),
      ownerPrincipal: (s?.ownerPrincipal ?? "").trim(),
      ownerAliases: (s?.ownerAliases ?? []).map((a) => a.trim()).filter(Boolean),
      role: (s?.role ?? "").trim(),
      goal: (s?.goal ?? "").trim(),
      bias: (s?.bias ?? "").trim(),
    });
  }, [snapshot?.selfAnchor]);

  const currentSelfSig = useMemo(
    () =>
      JSON.stringify({
        ownerName: ownerName.trim(),
        ownerPrincipal: ownerPrincipal.trim(),
        ownerAliases: ownerAliases
          .split(/[,，\n]/)
          .map((s) => s.trim())
          .filter(Boolean),
        role: selfRole.trim(),
        goal: selfGoal.trim(),
        bias: selfBias.trim(),
      }),
    [ownerName, ownerPrincipal, ownerAliases, selfRole, selfGoal, selfBias]
  );

  const currentSelfSigRef = useRef(currentSelfSig);
  currentSelfSigRef.current = currentSelfSig;
  const previousSelfSnapshot = useRef<string | undefined>(undefined);
  useEffect(() => {
    const previous = previousSelfSnapshot.current;
    previousSelfSnapshot.current = selfSnapshotSig;
    const liveSig = currentSelfSigRef.current;
    // An acknowledged save can refresh the snapshot after the next keystroke.
    if (liveSig === selfSnapshotSig || (configOpen && previous !== undefined && liveSig !== previous)) return;
    const anchor = snapshot?.selfAnchor;
    setOwnerName(anchor?.ownerName ?? "");
    setOwnerPrincipal(anchor?.ownerPrincipal ?? "");
    setOwnerAliases(anchor?.ownerAliases.join(", ") ?? "");
    setSelfRole(anchor?.role ?? "");
    setSelfGoal(anchor?.goal ?? "");
    setSelfBias(anchor?.bias ?? "");
  }, [selfSnapshotSig, configOpen, snapshot?.selfAnchor]);

  const selfDirty = currentSelfSig !== selfSnapshotSig;

  const persistSelfAnchor = useCallback(async () => {
    if (!ownerName.trim() || !ownerPrincipal.trim()) return;
    await window.veloom.loom2.setSelfAnchor(GLOBAL_LOOM_ID, {
      ownerName: ownerName.trim(),
      ownerPrincipal: ownerPrincipal.trim(),
      ownerAliases: ownerAliases
        .split(/[,，\n]/)
        .map((s) => s.trim())
        .filter(Boolean),
      role: selfRole.trim(),
      goal: selfGoal.trim(),
      bias: selfBias.trim(),
    });
    await onRefreshAll();
  }, [ownerName, ownerPrincipal, ownerAliases, selfRole, selfGoal, selfBias, onRefreshAll]);

  const { flushNow: flushSelfSave } = useDebouncedAutoSave({
    dirty: selfDirty,
    changeKey: currentSelfSig,
    enabled: Boolean(configOpen && ownerName.trim() && ownerPrincipal.trim()),
    delayMs: 650,
    scope: "loom",
    onSave: persistSelfAnchor,
    onError: (reason) => toast.error(reason instanceof Error ? reason.message : String(reason)),
  });

  const handleSaveSelf = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ownerName.trim() || !ownerPrincipal.trim()) {
      toast.error("请填写你的姓名与身份标识（用于区分哪些决定与发言属于你本人）。");
      return false;
    }
    return await flushSelfSave();
  };

  const changeConfigOpen = async (open: boolean) => {
    if (!open && !(await flushSelfSave())) {
      const discard = await confirmAction({
        title: "身份信息尚未保存",
        description: "保存失败，是否放弃当前修改并关闭窗口？",
        confirmLabel: "放弃并关闭",
        tone: "danger",
      });
      if (!discard) return false;
    }
    setConfigOpen(open);
    return true;
  };

  const handleCreateHumanRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ruleStatement.trim()) {
      setError("请填写规则内容。");
      return;
    }
    await withBusy(async () => {
      await window.veloom.loom2.setHumanRule(GLOBAL_LOOM_ID, {
        strength: ruleStrength,
        audience: ruleAudience.trim() || "all",
        channel: ruleChannel.trim() || "all",
        docKind: ruleDocKind.trim() || "all",
        statement: ruleStatement.trim(),
        enabled: true,
      });
      setRuleStatement("");
      setNotice("个人规则已保存（AI 不可自动修改）。");
    });
  };

  const handleSaveSource = async (input: Omit<LoomExternalSourceConfig, "projectId" | "updatedAt">) => {
    await withBusy(async () => {
      await window.veloom.loom2.upsertExternalSource(GLOBAL_LOOM_ID, input);
    });
  };

  const handleSaveDocFromEditor = useCallback(
    async (nextBody: string, nextTitle?: string) => {
      if (!activeDoc) return;
      const trimmedTitle = nextTitle?.trim() || activeDoc.index.title;
      const titleChanged = trimmedTitle !== activeDoc.index.title;
      const res = await window.veloom.loom2.humanEditDoc(
        GLOBAL_LOOM_ID,
        activeDoc.index.docId,
        nextBody,
        trimmedTitle
      );
      setActiveDoc(res.doc);
      await onRefreshAll();
      if (titleChanged) {
        toast.success(`已重命名为「${trimmedTitle}」`);
      }
    },
    [activeDoc, onRefreshAll, toast]
  );

  const handleUpdateDocMeta = useCallback(
    async (patch: LoomDocMetaPatch) => {
      if (!activeDoc) return;
      const updated = await window.veloom.loom2.updateDocMeta(GLOBAL_LOOM_ID, activeDoc.index.docId, patch);
      if (updated) setActiveDoc(updated);
      await onRefreshAll();
      toast.show(patch.sensitivity !== undefined ? "已更新文档敏感度保护" : "已更新文档生命节律");
    },
    [activeDoc, onRefreshAll, toast]
  );

  const handleRemoveDocLink = useCallback(
    async (linkId: string) => {
      await window.veloom.loom2.removeDocLink(GLOBAL_LOOM_ID, linkId);
      await onRefreshAll();
      toast.show("已解除该条文档线索关联");
    },
    [onRefreshAll, toast]
  );

  const handleDeleteDocById = useCallback(
    async (deletingId: string) => {
      await withBusy(async () => {
        const res = await window.veloom.loom2.deleteDoc(GLOBAL_LOOM_ID, deletingId);
        if (activeDoc?.index.docId === deletingId) {
          setDocDeleteConfirmOpen(false);
          setActiveDoc(null);
          onSelectDoc(null, null);
          if (docReturnTarget === "graph") {
            onSubViewChange("graph");
          }
        }
        setNotice(
          `已删除文档（解除 ${res.detachedInferenceIds.length} 条推演挂载，作废 ${res.cancelledActionIds.length} 条关联待办）。`
        );
      });
    },
    [activeDoc?.index.docId, docReturnTarget, onSelectDoc, onSubViewChange]
  );

  const handleDeletePureDoc = () => {
    if (!activeDoc) return;
    void handleDeleteDocById(activeDoc.index.docId);
  };

  const handleDeleteDocFromCatalog = async (doc: LoomDocSummaryCard) => {
    await handleDeleteDocById(doc.docId);
  };

  const handleMigrateLegacy = async () => {
    setMoreMenuOpen(false);
    try {
      const picked = await window.veloom.settings.pickDirectory("选择要导入的旧脉络目录");
      if (!picked) return;
      await withBusy(async () => {
        const res = await window.veloom.loom2.migrateLegacy(GLOBAL_LOOM_ID, picked);
        const skipped = res.skippedCount ? `跳过 ${res.skippedCount} 篇。` : "";
        setNotice(`旧脉络目录迁移完成：导入 ${res.migratedCount} 篇文档。${skipped}${res.warnings.join(" ")}`);
      });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  const handleBackFromDoc = () => {
    setActiveDoc(null);
    setAutoOpenAiOrganize(false);
    onSelectDoc(null, null);
    if (docReturnTarget === "graph") {
      onSubViewChange("graph");
    }
  };

  const humanRules = (snapshot?.rules ?? []).filter((r) => r.origin === "human_authored");
  const aiRules = (snapshot?.rules ?? []).filter((r) => r.origin === "ai_learned");
  const pendingAiRuleCount = aiRules.filter((r) => !r.enabled).length;
  const erroredSourceCount = (snapshot?.externalSources ?? []).filter((s) => s.enabled && Boolean(s.lastError)).length;
  const configAlertTarget: LoomConfigSectionId =
    erroredSourceCount > 0 ? "sources" : "identity";
  const configAlertHint =
    erroredSourceCount > 0
      ? `${erroredSourceCount} 个信息源同步异常，点击查看`
      : pendingAiRuleCount > 0
        ? `${pendingAiRuleCount} 条新总结的习惯偏好待确认，点击查看`
        : "配置个人信息、规则、纳入的工作区文件夹、插件与收集原件";

  const viewKind: "graph" | "doc-list" | "doc-detail" =
    subView === "docs" ? (selectedDocId ? "doc-detail" : "doc-list") : "graph";

  const loomDocs = snapshot?.docs ?? [];
  const loomMaxDocs = snapshot?.maxDocs ?? LOOM_MAX_DOCS;
  const loomTotalChars = snapshot?.totalChars ?? 0;
  const loomMaxTotalChars = snapshot?.maxTotalChars ?? LOOM_MAX_TOTAL_CHARS;

  const loomViewItems = useMemo<ViewFilterItem[]>(
    () => [
      {
        id: "graph",
        label: "星图",
        title: "脉络星图",
        icon: LoomGraphIcon,
        active: subView === "graph",
        onSelect: () => (onOpenStarMap ? onOpenStarMap() : onSubViewChange("graph")),
      },
      {
        id: "docs",
        label: "文档",
        title: "脉络文档列表",
        icon: Layers,
        count: loomDocs.length,
        active: subView === "docs",
        onSelect: () => onSelectRoleFilter?.(activeRoleFilter),
      },
    ],
    [activeRoleFilter, loomDocs.length, onOpenStarMap, onSelectRoleFilter, onSubViewChange, subView]
  );

  const loomRoleItems = useMemo<ViewFilterItem[]>(() => {
    const shortRoleLabels: Record<Exclude<LoomDocCategoryFilter, "all">, string> = {
      entity: "人物",
      matter: "事项",
      domain: "领域",
      case: "案例",
      playbook: "方法",
    };
    const counts: Record<LoomDocCategoryFilter, number> = {
      all: loomDocs.length,
      entity: 0,
      matter: 0,
      domain: 0,
      case: 0,
      playbook: 0,
    };
    for (const doc of loomDocs) {
      if (doc.role in counts) counts[doc.role] += 1;
    }
    return [
      {
        id: "all",
        label: "全部",
        title: "全部文档",
        active: activeRoleFilter === "all",
        onSelect: () => onSelectRoleFilter?.("all"),
      },
      ...LOOM_DOC_CATEGORIES.map(({ id, label }) => ({
        id,
        label: shortRoleLabels[id],
        title: label,
        count: counts[id],
        active: activeRoleFilter === id,
        onSelect: () => onSelectRoleFilter?.(id),
      })),
    ];
  }, [activeRoleFilter, loomDocs, onSelectRoleFilter]);

  return (
    <div className="lv2-page">
      {/* View 1: Primary Two-level Organic Star Map (Default) */}
      {viewKind === "graph" && (
        <>
          <div className="vl-catalog-toolbar" role="toolbar" aria-label="个人脉络">
            <div className="vl-catalog-start">
              <ViewFilterStrip ariaLabel="脉络视图" items={loomViewItems} />
              {snapshot && (
                <span
                  className="vl-topbar-meta-text"
                  title={`脉络容量：${loomDocs.length}/${loomMaxDocs} 篇，${loomTotalChars.toLocaleString()} / ${loomMaxTotalChars.toLocaleString()} 字`}
                >
                  {loomDocs.length}/{loomMaxDocs} 篇 · {(loomTotalChars / 10000).toFixed(1)} 万字
                </span>
              )}
            </div>

            <div className="vl-catalog-actions">
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon vl-loom-config-icon-btn"
                onClick={() => openConfig(configAlertTarget)}
                title={configAlertHint}
                aria-label="配置脉络"
              >
                <SlidersHorizontal size={14} />
                {(erroredSourceCount > 0 || pendingAiRuleCount > 0) && (
                  <span
                    className={`lv2-config-dot${erroredSourceCount > 0 ? " is-error" : ""}`}
                    aria-label={configAlertHint}
                  />
                )}
              </button>
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-primary"
                disabled={busy || runningCycle}
                onClick={() => void onRunFastCycle()}
                title={liveProgress?.label || "扫描已纳入的工作区文件夹、已开启「脉络」的对话、快速收集与已启用插件源"}
              >
                <Sparkles size={14} />
                <span>{runningCycle ? (liveProgress?.label ? "更新中…" : "正在更新…") : "更新"}</span>
              </button>
              <div className="vl-loom-more-wrap" ref={moreMenuRef}>
                <button
                  type="button"
                  className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
                  data-tooltip="更多脉络维护操作"
                  aria-label="更多脉络维护操作"
                  aria-haspopup="menu"
                  aria-expanded={moreMenuOpen}
                  onClick={() => setMoreMenuOpen((v) => !v)}
                >
                  <MoreHorizontal size={15} />
                </button>
                {moreMenuOpen && (
                  <div className="vl-dropdown-menu vl-loom-more-menu" role="menu">
                    <button
                      type="button"
                      className="vl-dropdown-item"
                      role="menuitem"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        setActivityOpen(true);
                      }}
                    >
                      <History size={14} />
                      <span>脉络最近动态</span>
                    </button>
                    <button
                      type="button"
                      className="vl-dropdown-item"
                      role="menuitem"
                      disabled={busy || runningCycle}
                      onClick={() => {
                        setMoreMenuOpen(false);
                        void onRunSlowGardener();
                      }}
                    >
                      <Wand2 size={14} />
                      <span>整理归档</span>
                    </button>
                    <button
                      type="button"
                      className="vl-dropdown-item"
                      role="menuitem"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        void window.veloom.quickInbox.openWindow(GLOBAL_LOOM_ID);
                      }}
                    >
                      <Inbox size={14} />
                      <span>打开快速收集浮窗</span>
                    </button>
                    <button
                      type="button"
                      className="vl-dropdown-item"
                      role="menuitem"
                      disabled={busy || runningCycle}
                      onClick={() => void handleMigrateLegacy()}
                    >
                      <FolderInput size={14} />
                      <span>导入旧脉络目录…</span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>

          {(liveProgress?.label || cycleFeedback || notice || error) && (
            <div className="vl-todo-catalog-banners">
              {runningCycle && liveProgress?.label && (
                <div className="lv2-toast lv2-progress-banner" role="status">
                  <Sparkles size={13} />
                  <span>{liveProgress.label}</span>
                </div>
              )}
              {cycleFeedback && (
                <div className={cycleFeedback.tone === "error" ? "lv2-callout danger" : "lv2-toast"} role="status">
                  <div className="lv2-callout-body">{cycleFeedback.text}</div>
                  {onClearCycleFeedback && (
                    <button type="button" className="lv2-btn sm subtle" onClick={onClearCycleFeedback}>
                      知道了
                    </button>
                  )}
                </div>
              )}
              {notice && (
                <div className="lv2-toast" role="status">
                  <span>{notice}</span>
                  <button type="button" className="lv2-btn sm subtle" onClick={() => setNotice(null)}>
                    知道了
                  </button>
                </div>
              )}
              {error && (
                <div className="lv2-callout danger" role="alert">
                  <AlertTriangle size={15} />
                  <div className="lv2-callout-body">{error}</div>
                </div>
              )}
            </div>
          )}

          <LoomStarMapCanvas
            projectId={GLOBAL_LOOM_ID}
            mode={starMapMode}
            focusedCoreId={focusedCoreId}
            refreshSignal={refreshSignal}
            onModeChange={onStarMapModeChange}
            onOpenTodoAction={onOpenTodoAction}
            onOpenDoc={(docId, anchorId) => {
              setAutoOpenAiOrganize(false);
              onSelectDoc(docId, anchorId ?? null, "graph");
              onSubViewChange("docs");
            }}
            onInferenceRejected={() => void onRefreshAll()}
            onRunFastCycle={() => void onRunFastCycle()}
            onOpenSourcesConfig={() => openConfig("sources")}
            runningCycle={runningCycle}
          />
        </>
      )}

      {/* View 2: Space-Aligned Document Catalog List */}
      {viewKind === "doc-list" && (
        <LoomDocCatalogList
          docs={loomDocs}
          activeRoleFilter={activeRoleFilter}
          viewNavItems={loomViewItems}
          roleNavItems={loomRoleItems}
          configAlertHint={configAlertHint}
          configAlertTarget={configAlertTarget === "sources" ? "sources" : "identity"}
          configHasAlert={erroredSourceCount > 0 || pendingAiRuleCount > 0}
          configHasError={erroredSourceCount > 0}
          maxDocs={loomMaxDocs}
          totalChars={snapshot?.totalChars}
          maxTotalChars={loomMaxTotalChars}
          searchQuery={searchQuery}
          loading={loading}
          busy={busy}
          runningCycle={runningCycle}
          cycleFeedback={cycleFeedback}
          notice={notice}
          error={error}
          moreMenuOpen={moreMenuOpen}
          moreMenuRef={moreMenuRef}
          onToggleMoreMenu={() => setMoreMenuOpen((v) => !v)}
          onCloseMoreMenu={() => setMoreMenuOpen(false)}
          onClearCycleFeedback={onClearCycleFeedback}
          onClearNotice={() => setNotice(null)}
          onSearchQueryChange={onSearchQueryChange}
          onOpenConfig={(section) => openConfig(section)}
          onRefresh={() => void onRefreshAll()}
          onRunFastCycle={onRunFastCycle}
          onRunSlowGardener={onRunSlowGardener}
          onOpenActivity={() => setActivityOpen(true)}
          onOpenQuickInbox={() => void window.veloom.quickInbox.openWindow(GLOBAL_LOOM_ID)}
          onMigrateLegacy={handleMigrateLegacy}
          onSelectDoc={(docId) => {
            setAutoOpenAiOrganize(false);
            onSelectDoc(docId, null, "list");
          }}
          onOpenDocForAiRewrite={(docId) => {
            setAutoOpenAiOrganize(true);
            onSelectDoc(docId, null, "list");
          }}
          onDeleteDoc={handleDeleteDocFromCatalog}
          formatDate={formatDate}
        />
      )}

      {/* View 3: Full-Bleed Universal MarkdownEditor for Selected Loom Document */}
      {viewKind === "doc-detail" && activeDoc && (
        <LoomWorkbenchV2DocDetail
          activeDoc={activeDoc}
          roleLabel={LOOM_ROLE_LABEL[activeDoc.index.role]}
          lensLabel="摘要与段落锚点"
          projectPath={project?.path ?? snapshot?.spaceDir ?? ""}
          highlightedAnchorId={highlightedAnchorId}
          backLabel={docReturnTarget === "graph" ? "返回脉络星图" : "返回文档列表"}
          autoOpenAiOrganize={autoOpenAiOrganize}
          busy={busy}
          showLensDrawer={showLensDrawer}
          docDeleteConfirmOpen={docDeleteConfirmOpen}
          onBack={handleBackFromDoc}
          onSaveDoc={handleSaveDocFromEditor}
          onToggleLensDrawer={() => setShowLensDrawer((v) => !v)}
          onDocDeleteConfirmOpenChange={setDocDeleteConfirmOpen}
          onDeletePureDoc={handleDeletePureDoc}
          onUpdateDocMeta={handleUpdateDocMeta}
          docLinks={snapshot?.docLinks ?? []}
          allDocs={snapshot?.docs ?? []}
          onOpenLinkedDoc={(docId) => {
            setAutoOpenAiOrganize(false);
            onSelectDoc(docId, null, docReturnTarget);
          }}
          onRemoveDocLink={handleRemoveDocLink}
          onAskHere={onAskHere}
          onConsumeAutoOpenAiOrganize={() => setAutoOpenAiOrganize(false)}
          formatDate={formatDate}
        />
      )}

      <LoomActivityDrawer
        open={activityOpen}
        activities={snapshot?.activities ?? []}
        formatDate={formatDate}
        onClose={() => setActivityOpen(false)}
        onOpenDoc={(docId) => {
          setAutoOpenAiOrganize(false);
          onSelectDoc(docId, null, viewKind === "graph" ? "graph" : "list");
          onSubViewChange("docs");
        }}
      />

      {/* Centered Dual-Pane Loom Configuration Modal (Scheme B) */}
      <LoomConfigModal
        open={configOpen}
        onOpenChange={changeConfigOpen}
        inboxDate={inboxDate}
        initialSection={configInitialSection}
        activeWorkspaceId={project?.id ?? null}
        refreshSignal={refreshSignal}
        busy={busy}
        ownerName={ownerName}
        onOwnerNameChange={setOwnerName}
        ownerPrincipal={ownerPrincipal}
        onOwnerPrincipalChange={setOwnerPrincipal}
        ownerAliases={ownerAliases}
        onOwnerAliasesChange={setOwnerAliases}
        selfRole={selfRole}
        onSelfRoleChange={setSelfRole}
        selfGoal={selfGoal}
        onSelfGoalChange={setSelfGoal}
        selfBias={selfBias}
        onSelfBiasChange={setSelfBias}
        onSaveSelf={handleSaveSelf}
        ruleStrength={ruleStrength}
        onRuleStrengthChange={setRuleStrength}
        ruleAudience={ruleAudience}
        onRuleAudienceChange={setRuleAudience}
        ruleChannel={ruleChannel}
        onRuleChannelChange={setRuleChannel}
        ruleDocKind={ruleDocKind}
        onRuleDocKindChange={setRuleDocKind}
        ruleStatement={ruleStatement}
        onRuleStatementChange={setRuleStatement}
        onCreateHumanRule={handleCreateHumanRule}
        humanRules={humanRules}
        aiRules={aiRules}
        onToggleRule={(ruleId, enabled) =>
          void withBusy(async () => {
            await window.veloom.loom2.toggleRule(GLOBAL_LOOM_ID, ruleId, enabled);
          })
        }
        onPromoteAiRule={(rule) =>
          void withBusy(async () => {
            await window.veloom.loom2.setHumanRule(GLOBAL_LOOM_ID, {
              strength: rule.strength,
              audience: rule.audience,
              channel: rule.channel,
              docKind: rule.docKind,
              statement: rule.statement,
              enabled: true,
            });
            setNotice("已设为固定规则（AI 不可自动修改）。");
          })
        }
        onSuppressRule={(ruleId) =>
          void withBusy(async () => {
            await window.veloom.loom2.suppressRule(GLOBAL_LOOM_ID, ruleId);
          })
        }
        workspaces={snapshot?.workspaces ?? []}
        savedSources={snapshot?.externalSources ?? []}
        pluginCandidates={pluginCandidates}
        onSaveSource={handleSaveSource}
        onPickProject={onPickProject}
        onOpenPlugins={onOpenPlugins}
        feedbackLedger={snapshot?.feedbackLedger ?? []}
        formatDate={formatDate}
      />
    </div>
  );
}
