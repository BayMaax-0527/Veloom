import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Compass,
  FolderInput,
  Inbox,
  MoreHorizontal,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Wand2,
} from "lucide-react";
import {
  GLOBAL_LOOM_ID,
  LOOM_MAX_DOC_CHARS,
  type LoomDocFullRecord,
  type LoomDocRole,
  type LoomExternalSourceConfig,
  type LoomRuleStrength,
  type ProjectRecord,
  type VeloomApi,
} from "../../../shared/src/Types.js";
import { LoomConfigModal, type LoomConfigSectionId } from "./LoomConfigModal.js";
import type { LoomSourcePluginCandidate } from "./LoomConfigSourcesSection.js";
import { LoomStarMapCanvas } from "./LoomStarMapCanvas.js";
import { LoomWorkbenchV2DocDetail } from "./LoomWorkbenchV2DocDetail.js";

export type LoomSubView = "graph" | "situation" | "docs";
export type LoomWorkspaceSnapshot = Awaited<ReturnType<VeloomApi["loom2"]["getWorkspaceState"]>>;

const DOC_ROLES: Array<{ key: LoomDocRole | "all"; label: string }> = [
  { key: "all", label: "全部" },
  { key: "entity", label: "人物与组织" },
  { key: "matter", label: "事项与项目" },
  { key: "domain", label: "领域与知识" },
  { key: "case", label: "案例与复盘" },
  { key: "playbook", label: "方法与套路" },
];

const ROLE_LABEL: Record<LoomDocRole, string> = {
  entity: "人物与组织",
  matter: "事项与项目",
  domain: "领域与知识",
  case: "案例与复盘",
  playbook: "方法与套路",
};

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
// Global Personal Loom Left Sidebar (rendered in .vl-context-track when navTab === "loom")
// ---------------------------------------------------------------------------

export interface LoomSidebarV2Props {
  project: ProjectRecord | null;
  snapshot: LoomWorkspaceSnapshot | null;
  subView: LoomSubView;
  selectedDocId: string | null;
  onSelectDoc: (docId: string) => void;
  onRefresh: () => void;
  loading: boolean;
}

export function LoomSidebarV2({
  snapshot,
  subView,
  selectedDocId,
  onSelectDoc,
  onRefresh,
  loading,
}: LoomSidebarV2Props) {
  const [roleFilter, setRoleFilter] = useState<LoomDocRole | "all">("all");

  const filteredDocs = useMemo(() => {
    const docs = snapshot?.docs ?? [];
    if (roleFilter === "all") return docs;
    return docs.filter((d) => d.role === roleFilter);
  }, [snapshot?.docs, roleFilter]);

  const optedWorkspaceCount = useMemo(
    () => (snapshot?.externalSources ?? []).filter((s) => s.sourceType === "workspace" && s.enabled).length,
    [snapshot?.externalSources]
  );

  return (
    <div className="lv2-sidebar">
      <header className="lv2-sidebar-header">
        <div className="lv2-sidebar-title-group">
          <div className="lv2-sidebar-title">
            <span>个人脉络</span>
          </div>
          <span className="lv2-sidebar-sub">
            {optedWorkspaceCount > 0 ? `已纳入 ${optedWorkspaceCount} 个工作区` : "完整个人知识与事件星图"}
          </span>
        </div>
        <button
          type="button"
          className="vl-icon-button"
          title="刷新脉络"
          disabled={loading}
          onClick={onRefresh}
        >
          <RefreshCw size={14} className={loading ? "spin" : undefined} />
        </button>
      </header>

      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "2px 4px 0" }}>
        <span style={{ fontSize: 11.5, color: "var(--vl-muted)", fontWeight: 500 }}>脉络文档目录</span>
        <select
          aria-label="按角色筛选文档"
          style={{
            height: 22,
            borderRadius: 6,
            border: "0.5px solid var(--vl-border-l2)",
            background: "var(--vl-surface)",
            color: "var(--vl-ink-2)",
            fontSize: 11,
            padding: "0 4px",
          }}
          value={roleFilter}
          onChange={(e) => setRoleFilter(e.target.value as LoomDocRole | "all")}
        >
          {DOC_ROLES.map((r) => (
            <option key={r.key} value={r.key}>
              {r.label}
            </option>
          ))}
        </select>
      </div>

      <div className="lv2-list" role="listbox" aria-label="脉络文档列表">
        {filteredDocs.length === 0 ? (
          <div style={{ padding: "18px 8px", textAlign: "center", fontSize: 12, color: "var(--vl-muted)" }}>
            当前分类暂无已沉淀文档。
          </div>
        ) : (
          filteredDocs.map((doc) => {
            const selected = subView === "docs" && selectedDocId === doc.docId;
            return (
              <button
                key={doc.docId}
                type="button"
                role="option"
                aria-selected={selected}
                className={`lv2-list-item${selected ? " is-selected" : ""}`}
                onClick={() => onSelectDoc(doc.docId)}
              >
                <div className="lv2-list-item-top">
                  <span className="lv2-badge">{ROLE_LABEL[doc.role]}</span>
                </div>
                <div className="lv2-list-item-title">{doc.title}</div>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main Global Loom Workbench (rendered in .vl-main when navTab === "loom")
// ---------------------------------------------------------------------------

export interface LoomWorkbenchV2ViewProps {
  project: ProjectRecord | null;
  snapshot: LoomWorkspaceSnapshot | null;
  subView: LoomSubView;
  starMapMode: "panorama" | "focus";
  focusedCoreId: string | null;
  selectedDocId: string | null;
  highlightedAnchorId: string | null;
  refreshSignal: number;
  runningCycle: boolean;
  cycleFeedback?: { tone: "info" | "error"; text: string } | null;
  onClearCycleFeedback?: () => void;
  onPickProject: () => void;
  onOpenPlugins?: () => void;
  onSubViewChange: (view: LoomSubView) => void;
  onStarMapModeChange: (mode: "panorama" | "focus", coreId?: string | null) => void;
  onSelectDoc: (docId: string | null, anchorId?: string | null) => void;
  onOpenTodoAction: (actionId: string) => void;
  onRefreshAll: () => Promise<void>;
  onRunFastCycle: () => Promise<void>;
  onRunSlowGardener: () => Promise<void>;
  onAskHere?: (prompt: string, label?: string) => void;
}

export function LoomWorkbenchV2View({
  project,
  snapshot,
  subView,
  starMapMode,
  focusedCoreId,
  selectedDocId,
  highlightedAnchorId,
  refreshSignal,
  runningCycle,
  cycleFeedback,
  onClearCycleFeedback,
  onPickProject,
  onOpenPlugins,
  onSubViewChange,
  onStarMapModeChange,
  onSelectDoc,
  onOpenTodoAction,
  onRefreshAll,
  onRunFastCycle,
  onRunSlowGardener,
  onAskHere,
}: LoomWorkbenchV2ViewProps) {
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Centered dual-pane Config Modal state + overflow menu
  const [configOpen, setConfigOpen] = useState(false);
  const [configInitialSection, setConfigInitialSection] = useState<LoomConfigSectionId>("identity");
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

  // Pure Doc editor state
  const [activeDoc, setActiveDoc] = useState<LoomDocFullRecord | null>(null);
  const [docViewMode, setDocViewMode] = useState<"preview" | "edit">("preview");
  const [docTitleBuf, setDocTitleBuf] = useState("");
  const [docBodyBuf, setDocBodyBuf] = useState("");
  const [docDirty, setDocDirty] = useState(false);
  const [showLensDrawer, setShowLensDrawer] = useState(false);
  const [docDeleteConfirmOpen, setDocDeleteConfirmOpen] = useState(false);

  // Redirect legacy subView === "situation" jumps directly into the centered Config Modal ("sources")
  useEffect(() => {
    if (subView === "situation") {
      setConfigInitialSection("sources");
      setConfigOpen(true);
      onSubViewChange("graph");
    }
  }, [subView, onSubViewChange]);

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
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [moreMenuOpen]);

  // Sync Self Anchor from snapshot
  useEffect(() => {
    const sa = snapshot?.selfAnchor;
    setOwnerName(sa?.ownerName ?? "");
    setOwnerPrincipal(sa?.ownerPrincipal ?? "");
    setOwnerAliases(sa?.ownerAliases.join(", ") ?? "");
    setSelfRole(sa?.role ?? "");
    setSelfGoal(sa?.goal ?? "");
    setSelfBias(sa?.bias ?? "");
  }, [snapshot?.selfAnchor]);

  // Load selected pure document
  const loadDoc = useCallback(async () => {
    if (!selectedDocId) {
      setActiveDoc(null);
      setDocTitleBuf("");
      setDocBodyBuf("");
      setDocDirty(false);
      return;
    }
    try {
      const full = await window.veloom.loom2.readDoc(GLOBAL_LOOM_ID, selectedDocId, "full");
      setActiveDoc(full);
      setDocTitleBuf(full?.index.title ?? "");
      setDocBodyBuf(full?.body ?? "");
      setDocDirty(false);
      setDocViewMode("preview");
      setDocDeleteConfirmOpen(false);
      if (highlightedAnchorId) setShowLensDrawer(true);
    } catch (reason) {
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

  const handleSaveSelf = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ownerName.trim() || !ownerPrincipal.trim()) {
      setError("请填写你的姓名与身份标识（用于区分哪些决定与发言属于你本人）。");
      return;
    }
    await withBusy(async () => {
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
      setNotice("个人身份定位已保存。");
    });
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
      setNotice("亲定规则已写入（受不可改写硬保护）。");
    });
  };

  const handleSaveSource = async (input: Omit<LoomExternalSourceConfig, "projectId" | "updatedAt">) => {
    await withBusy(async () => {
      await window.veloom.loom2.upsertExternalSource(GLOBAL_LOOM_ID, input);
    });
  };

  const handleSavePureDoc = () => {
    if (!activeDoc) return;
    if (docBodyBuf.length > LOOM_MAX_DOC_CHARS) {
      setError("文档正文过长，请先精简后再保存。");
      return;
    }
    void withBusy(async () => {
      const res = await window.veloom.loom2.humanEditDoc(
        GLOBAL_LOOM_ID,
        activeDoc.index.docId,
        docBodyBuf,
        docTitleBuf.trim() || activeDoc.index.title
      );
      setActiveDoc(res.doc);
      setDocDirty(false);
      setDocViewMode("preview");
      setNotice(
        `已保存正文修订：更新 ${res.modifiedAnchors.length} 处段落锚点并进入 3 次碰撞软保护${
          res.invalidatedActionIds.length ? `，已同步标记 ${res.invalidatedActionIds.length} 条关联待办需刷新` : ""
        }。`
      );
    });
  };

  const handleDeletePureDoc = () => {
    if (!activeDoc) return;
    const deletingId = activeDoc.index.docId;
    void withBusy(async () => {
      const res = await window.veloom.loom2.deleteDoc(GLOBAL_LOOM_ID, deletingId);
      setDocDeleteConfirmOpen(false);
      setActiveDoc(null);
      onSelectDoc(null, null);
      onSubViewChange("graph");
      setNotice(
        `已删除文档（解除 ${res.detachedInferenceIds.length} 条推演挂载，作废 ${res.cancelledActionIds.length} 条关联待办）。`
      );
    });
  };

  const handleMigrateLegacy = async () => {
    setMoreMenuOpen(false);
    try {
      const picked = await window.veloom.files.pickExternalPaths();
      if (!picked.length) return;
      await withBusy(async () => {
        const res = (await window.veloom.loom2.migrateLegacy(GLOBAL_LOOM_ID, picked[0])) as {
          importedCount?: number;
        };
        setNotice(`旧脉络目录迁移完成：导入 ${res.importedCount ?? 0} 篇文档。`);
      });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  const humanRules = (snapshot?.rules ?? []).filter((r) => r.origin === "human_authored");
  const aiRules = (snapshot?.rules ?? []).filter((r) => r.origin === "ai_learned");
  const activeView = subView === "docs" && activeDoc ? "docs" : "graph";

  return (
    <div className="lv2-page">
      {/* Focused Minimal Top Toolbar */}
      <div className="vl-catalog-toolbar" role="toolbar" aria-label="个人脉络">
        <div className="vl-catalog-start">
          <button
            type="button"
            className={`vl-capsule-pill ${activeView === "graph" ? "vl-capsule-accent" : "vl-capsule-neutral"}`}
            onClick={() => onSubViewChange("graph")}
          >
            <Compass size={14} />
            <span>脉络星图</span>
          </button>
          {activeView === "docs" && activeDoc && (
            <span className="vl-loom-doc-crumb" title={activeDoc.index.title}>
              / {activeDoc.index.title}
            </span>
          )}
        </div>

        <div className="vl-catalog-actions">
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral"
            onClick={() => {
              setConfigInitialSection("identity");
              setConfigOpen(true);
            }}
            title="配置身份、规则、纳入的工作区文件夹、插件与收集原件"
          >
            <SlidersHorizontal size={14} />
            <span>配置</span>
          </button>
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-primary"
            disabled={busy || runningCycle}
            onClick={() => void onRunFastCycle()}
            title="扫描已纳入的工作区文件夹、已开启「脉络」的对话、快速收集与已启用插件源"
          >
            <Sparkles size={14} />
            <span>{runningCycle ? "正在更新…" : "立即更新"}</span>
          </button>
          <div className="vl-loom-more-wrap" ref={moreMenuRef}>
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-loom-more-btn"
              aria-label="更多脉络维护操作"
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

      {(cycleFeedback || notice || error) && (
        <div style={{ padding: "10px 20px 0", flexShrink: 0, display: "flex", flexDirection: "column", gap: 8 }}>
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

      {/* Primary View: Two-level Organic Star Map */}
      {activeView === "graph" && (
        <LoomStarMapCanvas
          projectId={GLOBAL_LOOM_ID}
          mode={starMapMode}
          focusedCoreId={focusedCoreId}
          refreshSignal={refreshSignal}
          onModeChange={onStarMapModeChange}
          onOpenTodoAction={onOpenTodoAction}
          onOpenDoc={(docId, anchorId) => {
            onSelectDoc(docId, anchorId ?? null);
            onSubViewChange("docs");
          }}
          onInferenceRejected={() => void onRefreshAll()}
          onRunFastCycle={() => void onRunFastCycle()}
          runningCycle={runningCycle}
        />
      )}

      {/* Selected Pure Doc Viewer & Editor */}
      {activeView === "docs" && activeDoc && (
        <LoomWorkbenchV2DocDetail
          activeDoc={activeDoc}
          roleLabel={ROLE_LABEL[activeDoc.index.role]}
          lensLabel="摘要与段落锚点"
          projectPath={project?.path ?? snapshot?.spaceDir ?? ""}
          highlightedAnchorId={highlightedAnchorId}
          busy={busy}
          docViewMode={docViewMode}
          onDocViewModeChange={setDocViewMode}
          docTitleBuf={docTitleBuf}
          onDocTitleChange={(val) => {
            setDocTitleBuf(val);
            setDocDirty(true);
          }}
          docBodyBuf={docBodyBuf}
          onDocBodyChange={(val) => {
            setDocBodyBuf(val);
            setDocDirty(true);
          }}
          docDirty={docDirty}
          onCancelDocEdit={() => {
            setDocTitleBuf(activeDoc.index.title);
            setDocBodyBuf(activeDoc.body);
            setDocDirty(false);
            setDocViewMode("preview");
          }}
          onSavePureDoc={handleSavePureDoc}
          showLensDrawer={showLensDrawer}
          onToggleLensDrawer={() => setShowLensDrawer((v) => !v)}
          docDeleteConfirmOpen={docDeleteConfirmOpen}
          onDocDeleteConfirmOpenChange={setDocDeleteConfirmOpen}
          onDeletePureDoc={handleDeletePureDoc}
          onAskHere={onAskHere}
          formatDate={formatDate}
        />
      )}

      {/* Centered Dual-Pane Loom Configuration Modal (matches SettingsModal aesthetic) */}
      <LoomConfigModal
        open={configOpen}
        onOpenChange={setConfigOpen}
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
            setNotice("已将该条归纳经验升格为亲定规则。");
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
