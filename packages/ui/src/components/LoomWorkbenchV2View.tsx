import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Compass,
  FilePlus2,
  FolderInput,
  FolderOpen,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Wand2,
} from "lucide-react";
import type {
  LoomDocFullRecord,
  LoomDocRole,
  LoomExternalSourceConfig,
  LoomRuleStrength,
  ProjectRecord,
  VeloomApi,
} from "../../../shared/src/Types.js";
import { LOOM_MAX_DOC_CHARS } from "../../../shared/src/Types.js";
import { LoomStarMapCanvas } from "./LoomStarMapCanvas.js";
import {
  LoomWorkbenchV2SituationPanel,
  type LoomExternalSourceCandidate,
} from "./LoomWorkbenchV2SituationPanel.js";
import { LoomWorkbenchV2DocDetail } from "./LoomWorkbenchV2DocDetail.js";
import { MeetingImportModal } from "./MeetingImportModal.js";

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
// Single-Space Left Sidebar (rendered in .vl-context-track when navTab === "loom")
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
  project,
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

  return (
    <div className="lv2-sidebar">
      <header className="lv2-sidebar-header">
        <div className="lv2-sidebar-title-group">
          <div className="lv2-sidebar-title">
            <span>空间脉络</span>
          </div>
          <span className="lv2-sidebar-sub" title={project?.path ?? ""}>
            {project ? project.name : "未选择项目空间"}
          </span>
        </div>
        <button
          type="button"
          className="vl-icon-button"
          title="刷新空间脉络"
          disabled={!project || loading}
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
            {project ? "当前分类暂无已沉淀文档。" : "请先打开一个项目空间。"}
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
// Main Loom Calibration Workbench (rendered in .vl-main when navTab === "loom")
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

  // Self Anchor form state
  const [ownerName, setOwnerName] = useState("");
  const [ownerPrincipal, setOwnerPrincipal] = useState("");
  const [ownerAliases, setOwnerAliases] = useState("");
  const [selfRole, setSelfRole] = useState("");
  const [selfGoal, setSelfGoal] = useState("");
  const [selfBias, setSelfBias] = useState("");

  // New human rule form state
  const [showAddRule, setShowAddRule] = useState(false);
  const [meetingModalOpen, setMeetingModalOpen] = useState(false);
  const [ruleStrength, setRuleStrength] = useState<LoomRuleStrength>("hard");
  const [ruleAudience, setRuleAudience] = useState("all");
  const [ruleChannel, setRuleChannel] = useState("all");
  const [ruleDocKind, setRuleDocKind] = useState("all");
  const [ruleStatement, setRuleStatement] = useState("");

  // External source local edits keyed by sourceId
  const [sourceDrafts, setSourceDrafts] = useState<
    Record<string, { enabled: boolean; scopeInstruction: string }>
  >({});

  // Pure Doc editor state
  const [activeDoc, setActiveDoc] = useState<LoomDocFullRecord | null>(null);
  const [docViewMode, setDocViewMode] = useState<"preview" | "edit">("preview");
  const [docTitleBuf, setDocTitleBuf] = useState("");
  const [docBodyBuf, setDocBodyBuf] = useState("");
  const [docDirty, setDocDirty] = useState(false);
  const [showLensDrawer, setShowLensDrawer] = useState(false);
  const [docDeleteConfirmOpen, setDocDeleteConfirmOpen] = useState(false);

  // Sync Self Anchor & external source drafts from snapshot
  useEffect(() => {
    const sa = snapshot?.selfAnchor;
    setOwnerName(sa?.ownerName ?? "");
    setOwnerPrincipal(sa?.ownerPrincipal ?? "");
    setOwnerAliases(sa?.ownerAliases.join(", ") ?? "");
    setSelfRole(sa?.role ?? "");
    setSelfGoal(sa?.goal ?? "");
    setSelfBias(sa?.bias ?? "");

    const nextDrafts: Record<string, { enabled: boolean; scopeInstruction: string }> = {};
    for (const s of snapshot?.externalSources ?? []) {
      nextDrafts[s.sourceId] = { enabled: s.enabled, scopeInstruction: s.scopeInstruction };
    }
    setSourceDrafts(nextDrafts);
  }, [snapshot?.selfAnchor, snapshot?.externalSources]);

  // Load selected pure document
  const loadDoc = useCallback(async () => {
    if (!project || !selectedDocId) {
      setActiveDoc(null);
      setDocTitleBuf("");
      setDocBodyBuf("");
      setDocDirty(false);
      return;
    }
    try {
      const full = await window.veloom.loom2.readDoc(project.id, selectedDocId, "full");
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
  }, [project?.id, selectedDocId, highlightedAnchorId]);

  useEffect(() => {
    if (subView === "docs") {
      void loadDoc();
    }
  }, [subView, loadDoc, refreshSignal]);

  const externalSourceCandidates = useMemo(() => {
    if (!snapshot) return [];
    const existingById = new Map<string, LoomExternalSourceConfig>();
    for (const s of snapshot.externalSources) existingById.set(s.sourceId, s);

    const list: LoomExternalSourceCandidate[] = [];

    for (const p of snapshot.availablePlugins) {
      const sourceId = `plugin:${p.pluginId}`;
      list.push({
        sourceId,
        pluginId: p.pluginId,
        displayName: p.displayName,
        sourceType: p.sourceType,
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

  if (!project) {
    return (
      <div className="lv2-page">
        <div className="lv2-empty-stage">
          <FolderOpen size={28} />
          <h3>请先打开一个项目空间</h3>
          <p>每个项目空间拥有独立、互不污染的专属脉络与文档。</p>
          <button type="button" className="lv2-btn primary" onClick={onPickProject}>
            打开项目文件夹
          </button>
        </div>
      </div>
    );
  }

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

  const handleSaveSelf = (e: React.FormEvent) => {
    e.preventDefault();
    if (!ownerName.trim() || !ownerPrincipal.trim()) {
      setError("请填写你的姓名与身份标识（用于识别哪些决定与发言属于你本人）。");
      return;
    }
    void withBusy(async () => {
      await window.veloom.loom2.setSelfAnchor(project.id, {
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
      setNotice("本空间自我定位已保存，后续推演与草稿都会据此对齐你的角色与立场。");
    });
  };

  const handleCreateHumanRule = (e: React.FormEvent) => {
    e.preventDefault();
    if (!ruleStatement.trim()) {
      setError("请填写规则内容。");
      return;
    }
    void withBusy(async () => {
      await window.veloom.loom2.setHumanRule(project.id, {
        strength: ruleStrength,
        audience: ruleAudience.trim() || "all",
        channel: ruleChannel.trim() || "all",
        docKind: ruleDocKind.trim() || "all",
        statement: ruleStatement.trim(),
        enabled: true,
      });
      setRuleStatement("");
      setShowAddRule(false);
      setNotice("亲定规则已写入（受不可改写硬保护，AI 任何阶段都不得擅自篡改）。");
    });
  };

  const handleSaveExternalSource = (candidate: (typeof externalSourceCandidates)[number]) => {
    const draft = sourceDrafts[candidate.sourceId] ?? {
      enabled: candidate.saved?.enabled ?? false,
      scopeInstruction: candidate.saved?.scopeInstruction ?? "",
    };
    void withBusy(async () => {
      await window.veloom.loom2.upsertExternalSource(project.id, {
        sourceId: candidate.sourceId,
        pluginId: candidate.pluginId,
        displayName: candidate.displayName,
        sourceType: candidate.sourceType,
        enabled: draft.enabled,
        scopeInstruction: draft.scopeInstruction.trim(),
        allowedReadTools: candidate.saved?.allowedReadTools ?? [],
        enhancedCollectorId: candidate.saved?.enhancedCollectorId ?? null,
      });
      setNotice(`已更新外部只读输入源「${candidate.displayName}」。`);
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
        project.id,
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
      const res = await window.veloom.loom2.deleteDoc(project.id, deletingId);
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
    try {
      const picked = await window.veloom.files.pickExternalPaths();
      if (!picked.length) return;
      await withBusy(async () => {
        const res = (await window.veloom.loom2.migrateLegacy(project.id, picked[0])) as {
          importedCount?: number;
          skippedCount?: number;
        };
        setNotice(
          `旧脉络目录迁移完成：导入 ${res.importedCount ?? 0} 篇文档（已自动剥离机器元信息头并归入五类角色）。`
        );
      });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  const humanRules = (snapshot?.rules ?? []).filter((r) => r.origin === "human_authored");
  const aiRules = (snapshot?.rules ?? []).filter((r) => r.origin === "ai_learned");

  return (
    <div className="lv2-page">
      {/* Unified Space-style Capsule Toolbar */}
      <div className="vl-catalog-toolbar" role="toolbar" aria-label="空间脉络">
        <div className="vl-catalog-start">
          <div className="vl-capsule-view" role="tablist" aria-label="脉络工作台视图">
            <button
              type="button"
              role="tab"
              className="vl-capsule-tab"
              aria-selected={subView === "graph"}
              onClick={() => onSubViewChange("graph")}
            >
              <Compass size={14} />
              <span>脉络星图</span>
            </button>
            <button
              type="button"
              role="tab"
              className="vl-capsule-tab"
              aria-selected={subView === "situation"}
              onClick={() => onSubViewChange("situation")}
            >
              <SlidersHorizontal size={14} />
              <span>规则与来源</span>
            </button>
          </div>
        </div>

        <div className="vl-catalog-actions">
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral"
            disabled={busy || runningCycle}
            onClick={() => setMeetingModalOpen(true)}
            title="导入会议纪要或逐字稿，自动抽取决议、行动项与截止时间进入脉络"
          >
            <FilePlus2 size={14} />
            <span>导入会议纪要</span>
          </button>
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral"
            disabled={busy || runningCycle}
            onClick={() => void handleMigrateLegacy()}
            title="从旧版脉络目录无损导入 Markdown 笔记"
          >
            <FolderInput size={14} />
            <span>导入旧脉络</span>
          </button>
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral"
            disabled={busy || runningCycle}
            onClick={() => void onRunSlowGardener()}
            title="清理长期未活跃内容、合并重复文档，并从近期审阅记录中提炼习惯"
          >
            <Wand2 size={14} />
            <span>整理归档</span>
          </button>
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-primary"
            disabled={busy || runningCycle}
            onClick={() => void onRunFastCycle()}
            title="扫描最新对话、文件与已启用外部来源，更新脉络并生成待办"
          >
            <Sparkles size={14} />
            <span>{runningCycle ? "正在更新…" : "立即更新"}</span>
          </button>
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

      {/* Sub-view 1: Two-level Organic Star Map */}
      {subView === "graph" && (
        <LoomStarMapCanvas
          projectId={project.id}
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

      {/* Sub-view 2: Self Anchor, Rules & Space Read-Only Sources */}
      {subView === "situation" && (
        <LoomWorkbenchV2SituationPanel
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
          showAddRule={showAddRule}
          onShowAddRuleChange={setShowAddRule}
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
              await window.veloom.loom2.toggleRule(project.id, ruleId, enabled);
            })
          }
          onPromoteAiRule={(rule) =>
            void withBusy(async () => {
              await window.veloom.loom2.setHumanRule(project.id, {
                strength: rule.strength,
                audience: rule.audience,
                channel: rule.channel,
                docKind: rule.docKind,
                statement: rule.statement,
                enabled: true,
              });
              setNotice("已将该条 AI 归纳经验升格为亲定规则。");
            })
          }
          onSuppressRule={(ruleId) =>
            void withBusy(async () => {
              await window.veloom.loom2.suppressRule(project.id, ruleId);
            })
          }
          externalSourceCandidates={externalSourceCandidates}
          sourceDrafts={sourceDrafts}
          onSourceDraftChange={(sourceId, next) =>
            setSourceDrafts((prev) => ({
              ...prev,
              [sourceId]: next,
            }))
          }
          onSaveExternalSource={handleSaveExternalSource}
          feedbackLedger={snapshot?.feedbackLedger ?? []}
          formatDate={formatDate}
        />
      )}

      {/* Selected Doc Viewer & Editor (opened directly from left sidebar doc list or Star Map) */}
      {subView === "docs" && activeDoc && (
        <LoomWorkbenchV2DocDetail
          activeDoc={activeDoc}
          roleLabel={ROLE_LABEL[activeDoc.index.role]}
          lensLabel="摘要与段落锚点"
          projectPath={project.path}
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
      {project && (
        <MeetingImportModal
          open={meetingModalOpen}
          projectId={project.id}
          onClose={() => setMeetingModalOpen(false)}
          onImported={({ relativePath, cycleTriggered }) => {
            setNotice(
              cycleTriggered
                ? `已归档会议纪要「${relativePath}」并完成脉络行动项抽取。`
                : `已归档会议纪要「${relativePath}」，可随时点击「立即更新」提炼行动项。`
            );
            void onRefreshAll();
          }}
        />
      )}
    </div>
  );
}
