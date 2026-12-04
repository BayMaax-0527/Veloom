import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Compass,
  Eye,
  FolderInput,
  FolderOpen,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  UserCheck,
  Wand2,
} from "lucide-react";
import type {
  LoomDocFullRecord,
  LoomDocRole,
  LoomExternalSourceConfig,
  LoomRuleStrength,
  ProjectRecord,
  VeloomApi,
} from "../../../shared/src/types.js";
import { LOOM_HUMAN_EDIT_CONFLICT_THRESHOLD, LOOM_MAX_DOC_CHARS } from "../../../shared/src/types.js";
import { LoomStarMapCanvas } from "./LoomStarMapCanvas.js";
import { MarkdownView } from "./MarkdownView.js";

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

const FEEDBACK_KIND_LABEL: Record<string, string> = {
  draft_diff: "改稿调整",
  plan_diff: "方案微调",
  zero_edit_accept: "直接采纳",
  decision: "拍板决定",
  dismiss: "忽略事项",
  rejection: "推演纠偏",
  human_edit: "文档修订",
};

function formatRuleScope(value: string): string {
  const clean = value.trim();
  if (!clean || clean.toLowerCase() === "all") return "全部";
  return clean;
}

function stripLeadingDuplicateHeading(body: string, title: string): string {
  const normalizedTitle = title.trim();
  if (!normalizedTitle) return body;
  const lines = body.replace(/^\uFEFF/, "").split(/\r?\n/);
  let firstIdx = 0;
  while (firstIdx < lines.length && lines[firstIdx].trim() === "") firstIdx++;
  const firstLine = lines[firstIdx]?.trim() ?? "";
  const headingMatch = firstLine.match(/^#\s+(.+?)\s*#*$/);
  if (headingMatch && headingMatch[1].trim() === normalizedTitle) {
    return lines.slice(firstIdx + 1).join("\n").replace(/^\s+/, "");
  }
  return body;
}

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

    const list: Array<{
      sourceId: string;
      pluginId: string;
      displayName: string;
      sourceType: "mcp" | "cli";
      saved: LoomExternalSourceConfig | null;
    }> = [];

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
        <div className="lv2-scroll-body">
          <div className="lv2-center-column">
            {/* Singleton Self Anchor */}
            <form className="lv2-card" onSubmit={handleSaveSelf}>
              <div className="lv2-card-title">
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <UserCheck size={15} />
                  本空间自我定位与目标
                </span>
                <button type="submit" className="lv2-btn sm primary" disabled={busy}>
                  <Save size={13} />
                  保存定位
                </button>
              </div>
              <p style={{ margin: 0, fontSize: 12.5, color: "var(--vl-muted)", lineHeight: 1.5 }}>
                用于帮助 AI 准确区分「哪些发言与拍板来自你本人」，并据此站在你的岗位目标与决策倾向上起草内容。
              </p>
              <div className="lv2-form-grid">
                <label className="lv2-field">
                  <span>你的称呼</span>
                  <input
                    className="lv2-input"
                    placeholder="例如：张明"
                    value={ownerName}
                    onChange={(e) => setOwnerName(e.target.value)}
                  />
                </label>
                <label className="lv2-field">
                  <span>本空间身份标识（账号/工号/邮箱）</span>
                  <input
                    className="lv2-input"
                    placeholder="例如：zhangming@company.com"
                    value={ownerPrincipal}
                    onChange={(e) => setOwnerPrincipal(e.target.value)}
                  />
                </label>
                <label className="lv2-field full">
                  <span>常见别名或群昵称（逗号分隔）</span>
                  <input
                    className="lv2-input"
                    placeholder="例如：明哥, Ming, ZM"
                    value={ownerAliases}
                    onChange={(e) => setOwnerAliases(e.target.value)}
                  />
                </label>
                <label className="lv2-field">
                  <span>在本空间的角色</span>
                  <input
                    className="lv2-input"
                    placeholder="例如：产品负责人 / 技术架构师"
                    value={selfRole}
                    onChange={(e) => setSelfRole(e.target.value)}
                  />
                </label>
                <label className="lv2-field">
                  <span>阶段核心目标</span>
                  <input
                    className="lv2-input"
                    placeholder="例如：守住 Q3 交付节点与关键客户体验"
                    value={selfGoal}
                    onChange={(e) => setSelfGoal(e.target.value)}
                  />
                </label>
                <label className="lv2-field full">
                  <span>决策偏好与沟通口径</span>
                  <input
                    className="lv2-input"
                    placeholder="例如：对高层先给结论再给数据；对跨团队风险提前暴露不粉饰"
                    value={selfBias}
                    onChange={(e) => setSelfBias(e.target.value)}
                  />
                </label>
              </div>
            </form>

            {/* Rules: Human Authored (Immutable) vs AI Learned */}
            <section className="lv2-card">
              <div className="lv2-card-title">
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <ShieldCheck size={15} />
                  规则与经验（仅「亲定规则」永远不可被 AI 改写）
                </span>
                <button
                  type="button"
                  className="lv2-btn sm"
                  onClick={() => setShowAddRule((v) => !v)}
                >
                  <Plus size={13} />
                  添加亲定规则
                </button>
              </div>

              {showAddRule && (
                <form className="lv2-thought-block" style={{ gap: 10 }} onSubmit={handleCreateHumanRule}>
                  <div className="lv2-form-grid">
                    <label className="lv2-field">
                      <span>约束强度</span>
                      <select
                        className="lv2-input"
                        value={ruleStrength}
                        onChange={(e) => setRuleStrength(e.target.value as LoomRuleStrength)}
                      >
                        <option value="hard">硬红线（必须严格遵守）</option>
                        <option value="soft">软偏好（优先参考）</option>
                      </select>
                    </label>
                    <label className="lv2-field">
                      <span>适用对象</span>
                      <input
                        className="lv2-input"
                        placeholder="all / 客户 / 研发团队 / 老板"
                        value={ruleAudience}
                        onChange={(e) => setRuleAudience(e.target.value)}
                      />
                    </label>
                    <label className="lv2-field">
                      <span>适用渠道</span>
                      <input
                        className="lv2-input"
                        placeholder="all / 群聊 / 邮件 / 文档"
                        value={ruleChannel}
                        onChange={(e) => setRuleChannel(e.target.value)}
                      />
                    </label>
                    <label className="lv2-field">
                      <span>文稿或事项类型</span>
                      <input
                        className="lv2-input"
                        placeholder="all / 决策 / 汇报 / 通知"
                        value={ruleDocKind}
                        onChange={(e) => setRuleDocKind(e.target.value)}
                      />
                    </label>
                    <label className="lv2-field full">
                      <span>规则陈述</span>
                      <input
                        className="lv2-input"
                        placeholder="例如：发给外部客户的进度邮件中，严禁直接暴露内部尚未定稿的排期细节"
                        value={ruleStatement}
                        onChange={(e) => setRuleStatement(e.target.value)}
                      />
                    </label>
                  </div>
                  <div className="lv2-action-group" style={{ justifyContent: "flex-end" }}>
                    <button type="button" className="lv2-btn sm" onClick={() => setShowAddRule(false)}>
                      取消
                    </button>
                    <button type="submit" className="lv2-btn sm primary" disabled={busy}>
                      保存亲定规则
                    </button>
                  </div>
                </form>
              )}

              {/* Human-authored rules */}
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <span style={{ fontSize: 12, fontWeight: 600, color: "var(--vl-ink-2)" }}>
                  亲定规则（{humanRules.length}）
                </span>
                {humanRules.length === 0 ? (
                  <span style={{ fontSize: 12.5, color: "var(--vl-muted)" }}>
                    尚未设置亲定规则。点击右上角「添加亲定规则」即可锁定不可逾越的沟通或决策红线。
                  </span>
                ) : (
                  humanRules.map((rule) => (
                    <div key={rule.ruleId} className={`lv2-rule-item${rule.enabled ? "" : " is-disabled"}`}>
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                        <div className="lv2-chip-row">
                          <span className="lv2-badge tone-warn">
                            <Lock size={10} />
                            亲定不可改
                          </span>
                          <span className="lv2-badge">{rule.strength === "hard" ? "硬红线" : "软偏好"}</span>
                          <span className="lv2-badge">对象：{formatRuleScope(rule.audience)}</span>
                          <span className="lv2-badge">渠道：{formatRuleScope(rule.channel)}</span>
                        </div>
                        <button
                          type="button"
                          className="lv2-btn sm"
                          disabled={busy}
                          onClick={() =>
                            void withBusy(async () => {
                              await window.veloom.loom2.toggleRule(project.id, rule.ruleId, !rule.enabled);
                            })
                          }
                        >
                          {rule.enabled ? "停用" : "启用"}
                        </button>
                      </div>
                      <div style={{ fontSize: 13, lineHeight: 1.55 }}>{rule.statement}</div>
                    </div>
                  ))
                )}
              </div>

              {/* AI-learned rules */}
              <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 6 }}>
                <span style={{ fontSize: 12, fontWeight: 600, color: "var(--vl-ink-2)" }}>
                  AI 从近期审阅中归纳的偏好（{aiRules.length}）
                </span>
                {aiRules.length === 0 ? (
                  <span style={{ fontSize: 12.5, color: "var(--vl-muted)" }}>
                    暂无 AI 归纳偏好（当同场景审阅样本累积达到阈值时会自动提炼供你把关）。
                  </span>
                ) : (
                  aiRules.map((rule) => (
                    <div key={rule.ruleId} className={`lv2-rule-item${rule.enabled ? "" : " is-disabled"}`}>
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                        <div className="lv2-chip-row">
                          <span className="lv2-badge tone-blue">AI 归纳 · {rule.observationCount} 次样本</span>
                          <span className="lv2-badge">对象：{formatRuleScope(rule.audience)}</span>
                          <span className="lv2-badge">渠道：{formatRuleScope(rule.channel)}</span>
                        </div>
                        <div className="lv2-action-group">
                          <button
                            type="button"
                            className="lv2-btn sm"
                            disabled={busy}
                            onClick={() =>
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
                          >
                            升格为亲定
                          </button>
                          <button
                            type="button"
                            className="lv2-btn sm"
                            disabled={busy}
                            onClick={() =>
                              void withBusy(async () => {
                                await window.veloom.loom2.toggleRule(project.id, rule.ruleId, !rule.enabled);
                              })
                            }
                          >
                            {rule.enabled ? "停用" : "启用"}
                          </button>
                          <button
                            type="button"
                            className="lv2-btn sm danger"
                            disabled={busy}
                            onClick={() =>
                              void withBusy(async () => {
                                await window.veloom.loom2.suppressRule(project.id, rule.ruleId);
                              })
                            }
                          >
                            永不提示
                          </button>
                        </div>
                      </div>
                      <div style={{ fontSize: 13, lineHeight: 1.55 }}>{rule.statement}</div>
                    </div>
                  ))
                )}
              </div>
            </section>

            {/* Space Inbound Read-Only Sources (100% generic plugin/MCP driven) */}
            <section className="lv2-card">
              <div className="lv2-card-title">
                <span>本空间输入源（全自动内置 + 外部只读插件勾选）</span>
              </div>

              <div className="lv2-callout">
                <div className="lv2-callout-body">
                  <strong>内置零配置输入源（已自动启用）</strong>
                  <span>
                    1. 本空间中开启「脉络引用」的对话窗口（会话静默或切换后自动沉淀对话记录，衍生文件留在本空间、仅提炼摘要入脉络）；
                  </span>
                  <span>
                    2. 本空间本地文档与脑图（支持 Markdown、脑图、PDF、Word、Excel、PPT 文本增量提取，自动跳过图片与视频）。
                  </span>
                </div>
              </div>

              {externalSourceCandidates.length === 0 ? (
                <p style={{ margin: 0, fontSize: 12.5, color: "var(--vl-muted)" }}>
                  当前未启用其他外部插件或 MCP 服务。你可以在左侧「插件」市场安装并启用连接器后，回到此处单独勾选只读读取范围。
                </p>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {externalSourceCandidates.map((cand) => {
                    const draft = sourceDrafts[cand.sourceId] ?? {
                      enabled: cand.saved?.enabled ?? false,
                      scopeInstruction: cand.saved?.scopeInstruction ?? "",
                    };
                    return (
                      <div key={cand.sourceId} className="lv2-rule-item">
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                          <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer", fontSize: 13 }}>
                            <input
                              type="checkbox"
                              checked={draft.enabled}
                              onChange={(e) =>
                                setSourceDrafts((prev) => ({
                                  ...prev,
                                  [cand.sourceId]: { ...draft, enabled: e.target.checked },
                                }))
                              }
                            />
                            <strong>{cand.displayName}</strong>
                            <span className="lv2-badge">{cand.sourceType === "mcp" ? "MCP 只读" : "CLI 只读"}</span>
                          </label>
                          <button
                            type="button"
                            className="lv2-btn sm"
                            disabled={busy}
                            onClick={() => handleSaveExternalSource(cand)}
                          >
                            保存配置
                          </button>
                        </div>
                        <input
                          className="lv2-input"
                          placeholder="用自然语言说明读取范围（仅只读），例如：只关注核心项目群的决议和待办更新"
                          value={draft.scopeInstruction}
                          onChange={(e) =>
                            setSourceDrafts((prev) => ({
                              ...prev,
                              [cand.sourceId]: { ...draft, scopeInstruction: e.target.value },
                            }))
                          }
                        />
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Recent Few-Shot Feedback Ledger */}
            <details className="lv2-card">
              <summary style={{ cursor: "pointer", fontSize: 13.5, fontWeight: 600 }}>
                近期审阅反馈台账（最近 {snapshot?.feedbackLedger.length ?? 0} 条）
              </summary>
              {(snapshot?.feedbackLedger.length ?? 0) === 0 ? (
                <p style={{ margin: "8px 0 0", fontSize: 12.5, color: "var(--vl-muted)" }}>
                  暂无审阅反馈记录。你在「待办」中的拍板、改稿授权、忽略与纠偏会自动记录在此。
                </p>
              ) : (
                <table className="lv2-mini-table" style={{ marginTop: 8 }}>
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>类型</th>
                      <th>反馈摘要</th>
                    </tr>
                  </thead>
                  <tbody>
                    {snapshot!.feedbackLedger.map((entry) => (
                      <tr key={entry.feedbackId}>
                        <td style={{ whiteSpace: "nowrap", color: "var(--vl-muted)" }}>{formatDate(entry.createdAt)}</td>
                        <td style={{ whiteSpace: "nowrap" }}>
                          <span className="lv2-badge">{FEEDBACK_KIND_LABEL[entry.kind] ?? entry.kind}</span>
                          {entry.factOnly && (
                            <span className="lv2-badge" style={{ marginLeft: 4 }}>
                              仅事实调整
                            </span>
                          )}
                        </td>
                        <td>{entry.summary}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </details>
          </div>
        </div>
      )}

      {/* Selected Doc Viewer & Editor (opened directly from left sidebar doc list or Star Map) */}
      {subView === "docs" && activeDoc && (
        <div className="lv2-scroll-body">
          <div className="lv2-center-column">
            <section className="lv2-card">
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                  <div className="lv2-chip-row" style={{ alignItems: "center" }}>
                    <span className="lv2-badge tone-blue">{ROLE_LABEL[activeDoc.index.role]}</span>
                    <div className="lv2-segmented" role="group" aria-label="文档阅读或编辑模式" style={{ width: "auto" }}>
                      <button
                        type="button"
                        aria-pressed={docViewMode === "preview"}
                        style={{ padding: "0 10px", display: "inline-flex", alignItems: "center", gap: 4 }}
                        onClick={() => setDocViewMode("preview")}
                      >
                        <Eye size={12} />
                        阅读
                      </button>
                      <button
                        type="button"
                        aria-pressed={docViewMode === "edit"}
                        style={{ padding: "0 10px", display: "inline-flex", alignItems: "center", gap: 4 }}
                        onClick={() => setDocViewMode("edit")}
                      >
                        <Pencil size={12} />
                        编辑
                      </button>
                    </div>
                  </div>

                  <div className="lv2-action-group">
                    {onAskHere && (
                      <button
                        type="button"
                        className="lv2-btn sm"
                        onClick={() => {
                          const title = docTitleBuf || activeDoc.index.title;
                          const excerpt = docBodyBuf.trim().slice(0, 1800);
                          onAskHere(
                            `关于脉络文档「${title}」（${ROLE_LABEL[activeDoc.index.role]}）：\n\n${excerpt}`,
                            title
                          );
                        }}
                      >
                        <Sparkles size={13} />
                        在此询问
                      </button>
                    )}
                    <button
                      type="button"
                      className="lv2-btn sm"
                      onClick={() => setShowLensDrawer((v) => !v)}
                    >
                      {showLensDrawer ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                      摘要与段落锚点
                    </button>
                    <button
                      type="button"
                      className="lv2-btn sm danger"
                      disabled={busy}
                      onClick={() => setDocDeleteConfirmOpen((v) => !v)}
                    >
                      <Trash2 size={13} />
                      删除文档
                    </button>
                    {docViewMode === "edit" && (
                      <>
                        {docDirty && (
                          <button
                            type="button"
                            className="lv2-btn sm"
                            disabled={busy}
                            onClick={() => {
                              setDocTitleBuf(activeDoc.index.title);
                              setDocBodyBuf(activeDoc.body);
                              setDocDirty(false);
                              setDocViewMode("preview");
                            }}
                          >
                            取消
                          </button>
                        )}
                        <button
                          type="button"
                          className="lv2-btn sm primary"
                          disabled={busy || !docDirty}
                          onClick={handleSavePureDoc}
                        >
                          <Save size={13} />
                          保存正文修订
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {docDeleteConfirmOpen && (
                  <div className="lv2-inline-confirm">
                    <span>
                      确定删除「{activeDoc.index.title}」吗？引用该文档的推演会标为来源缺失，依赖它的待授权草稿将自动失效。
                    </span>
                    <div className="lv2-action-group">
                      <button type="button" className="lv2-btn sm" onClick={() => setDocDeleteConfirmOpen(false)}>
                        取消
                      </button>
                      <button type="button" className="lv2-btn sm danger" disabled={busy} onClick={handleDeletePureDoc}>
                        确认删除
                      </button>
                    </div>
                  </div>
                )}

                {docViewMode === "preview" ? (
                  <article className="lv2-doc-reader">
                    <h1 className="lv2-doc-title">{docTitleBuf || activeDoc.index.title}</h1>
                    <MarkdownView
                      content={stripLeadingDuplicateHeading(docBodyBuf, docTitleBuf || activeDoc.index.title)}
                      className="lv2-doc-markdown"
                      projectRoot={project.path}
                    />
                  </article>
                ) : (
                  <>
                    <input
                      className="lv2-input"
                      style={{ fontSize: 15, fontWeight: 600, height: 38 }}
                      value={docTitleBuf}
                      onChange={(e) => {
                        setDocTitleBuf(e.target.value);
                        setDocDirty(true);
                      }}
                    />

                    <div className="lv2-callout">
                      <div className="lv2-callout-body">
                        <span>
                          你手工修订后的段落将进入 {LOOM_HUMAN_EDIT_CONFLICT_THRESHOLD} 次证据碰撞软保护：新证据冲突 ≤ {LOOM_HUMAN_EDIT_CONFLICT_THRESHOLD} 次时保留你的原文并在推演中明示冲突，超过 {LOOM_HUMAN_EDIT_CONFLICT_THRESHOLD} 次允许 AI 按最新事实更新。
                        </span>
                      </div>
                    </div>

                    <textarea
                      className="lv2-textarea mono"
                      value={docBodyBuf}
                      onChange={(e) => {
                        setDocBodyBuf(e.target.value);
                        setDocDirty(true);
                      }}
                    />
                  </>
                )}

                {/* Default-collapsed Hidden Semantic & Index Layer Lens */}
                {showLensDrawer && (
                  <div className="lv2-drawer-panel" aria-label="摘要与段落锚点">
                    <div className="lv2-thought-block">
                      <span className="lv2-thought-label">隐形语义摘要</span>
                      <div className="lv2-thought-text">
                        {activeDoc.semantics.semanticSummary || "（暂无语义摘要）"}
                      </div>
                      {activeDoc.semantics.openQuestions.length > 0 && (
                        <div className="lv2-chip-row" style={{ marginTop: 4 }}>
                          {activeDoc.semantics.openQuestions.map((q, i) => (
                            <span key={i} className="lv2-badge tone-warn">
                              待解问题：{q}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>

                    <div>
                      <strong style={{ fontSize: 12.5 }}>
                        段落级锚点（{activeDoc.semantics.sectionAnchors.length} 个 — 在星图中动态投影为行星或彗星）
                      </strong>
                      <table className="lv2-mini-table" style={{ marginTop: 6 }}>
                        <thead>
                          <tr>
                            <th>段落标题</th>
                            <th>摘要</th>
                            <th>人工软保护状态</th>
                          </tr>
                        </thead>
                        <tbody>
                          {activeDoc.semantics.sectionAnchors.map((anc) => {
                            const hi = highlightedAnchorId === anc.anchorId;
                            return (
                              <tr
                                key={anc.anchorId}
                                style={hi ? { background: "var(--vl-accent-blue-soft)" } : undefined}
                              >
                                <td style={{ fontWeight: 500, whiteSpace: "nowrap" }}>{anc.sectionHeading}</td>
                                <td>{anc.excerpt}</td>
                                <td style={{ whiteSpace: "nowrap" }}>
                                  {anc.humanEditedAt ? (
                                    <span className={`lv2-badge ${anc.conflictHitCount > 0 ? "tone-warn" : "tone-blue"}`}>
                                      已修订 · 冲突 {anc.conflictHitCount}/{LOOM_HUMAN_EDIT_CONFLICT_THRESHOLD}
                                    </span>
                                  ) : (
                                    <span style={{ color: "var(--vl-muted)" }}>AI 维护</span>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                    {activeDoc.semantics.claims.length > 0 && (
                      <div>
                        <strong style={{ fontSize: 12.5 }}>
                          关键事实断言（{activeDoc.semantics.claims.length} 条）
                        </strong>
                        <table className="lv2-mini-table" style={{ marginTop: 6 }}>
                          <thead>
                            <tr>
                              <th>主题槽位</th>
                              <th>陈述</th>
                              <th>来源层级</th>
                            </tr>
                          </thead>
                          <tbody>
                            {activeDoc.semantics.claims.map((c) => (
                              <tr key={c.claimId}>
                                <td style={{ fontFamily: "var(--mono)", fontSize: 11.5 }}>{c.slotKey}</td>
                                <td>{c.statement}</td>
                                <td style={{ whiteSpace: "nowrap" }}>
                                  <span className="lv2-badge">
                                    {c.authority === "owner"
                                      ? "本人"
                                      : c.authority === "stakeholder"
                                        ? "相关方"
                                        : c.authority === "system"
                                          ? "系统"
                                          : "推断"}
                                  </span>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}

                    <div className="lv2-preview-table">
                      <span className="lv2-preview-key">关联实体键</span>
                      <span className="lv2-preview-val">{activeDoc.index.entityKeys.join("、") || "—"}</span>
                      <span className="lv2-preview-key">标签</span>
                      <span className="lv2-preview-val">{activeDoc.index.tags.join("、") || "—"}</span>
                      <span className="lv2-preview-key">事实时间</span>
                      <span className="lv2-preview-val">{formatDate(activeDoc.index.eventAt)}</span>
                      <span className="lv2-preview-key">可见范围 / 敏感度</span>
                      <span className="lv2-preview-val">
                        {activeDoc.semantics.audienceScope} / {activeDoc.semantics.sensitivity}
                      </span>
                      <span className="lv2-preview-key">正文校验哈希</span>
                      <span className="lv2-preview-val" style={{ fontFamily: "var(--mono)", fontSize: 11.5 }}>
                        {activeDoc.index.bodyHash.slice(0, 16)}
                      </span>
                    </div>
                  </div>
                )}
              </section>
          </div>
        </div>
      )}
    </div>
  );
}
