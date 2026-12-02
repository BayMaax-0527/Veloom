import React, { useEffect, useMemo, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import {
  BookOpen,
  CheckSquare,
  ExternalLink,
  FilePenLine,
  FileText,
  FolderOpen,
  GitBranch,
  Layers,
  ListChecks,
  Mail,
  Play,
  RefreshCw,
  Send,
  Sparkles,
  Tag,
  Wand2,
} from "lucide-react";
import type {
  LoomOverview,
  LoomNoteFields,
  LoomNoteMetadataUpdate,
  LoomProfile,
  LoomTodoItem,
  ProjectRecord,
} from "../../../shared/src/types.js";
import { MarkdownEditor } from "./LazyDocumentEditors.js";
import { LOOM_OVERVIEW_PATH } from "./LoomSidebar.js";
import type { MarkdownEditorMode } from "./MarkdownEditor.js";
import { MarkdownView } from "./MarkdownView.js";

type DriveActionKind =
  | "todo_doc"
  | "todo_execute"
  | "weekly_report"
  | "proposal_draft"
  | "comm_draft"
  | "mindmap_playbook";

interface DrivePreset {
  id: DriveActionKind;
  label: string;
  desc: string;
  icon: React.ComponentType<{ size?: number }>;
}

const DRIVE_PRESETS: DrivePreset[] = [
  {
    id: "todo_doc",
    label: "生成行动待办清单（写入空间文档）",
    desc: "扫描显式复选框与隐含承诺/卡点，去重分级并直接生成可勾选的 Markdown 清单。",
    icon: ListChecks,
  },
  {
    id: "todo_execute",
    label: "提取待办并交 AI 拆解推进",
    desc: "提炼最紧急的 3–5 项待办，在对话中给出执行方案并直接启动可代办项。",
    icon: Play,
  },
  {
    id: "weekly_report",
    label: "直接生成进展汇报 / 周报草稿",
    desc: "严格遵循 L3 个人表达分寸与 L1 事实，直接落盘一份可修订的汇报文档草稿。",
    icon: FilePenLine,
  },
  {
    id: "proposal_draft",
    label: "直接生成推进方案草稿",
    desc: "综合脉络背景、约束与决策原则，在项目空间产出结构化方案文档。",
    icon: FileText,
  },
  {
    id: "comm_draft",
    label: "生成沟通邮件 / 同步提纲草稿",
    desc: "贴合你的个人口径起草可直接发送的沟通稿、会议议程或对齐要点。",
    icon: Mail,
  },
  {
    id: "mindmap_playbook",
    label: "生成思维导图行动剧本（.mindmap.json）",
    desc: "把脉络目标与行动路径拆成结构化导图，后续可直接挂载到定时任务执行。",
    icon: GitBranch,
  },
];

interface Props {
  enabled: boolean;
  activeProject: ProjectRecord | null;
  activeProfile: LoomProfile | null;
  overview: LoomOverview | null;
  selectedRelPath: string;
  fileContent: string | null;
  fileError: string | null;
  editorMode: MarkdownEditorMode;
  onEnableLoom: () => Promise<void>;
  onPickDir: () => Promise<void>;
  onRefresh: () => Promise<void>;
  onRebuildIndex: () => Promise<void>;
  onSelectFile: (relPath: string) => void;
  onSaveFile: (nextContent: string) => Promise<void>;
  onUpdateNoteMeta?: (input: LoomNoteMetadataUpdate) => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
  onAskAiToTidyLoom: (prompt: string, autoSend?: boolean) => void;
}

function buildDrivePrompt(params: {
  action: DriveActionKind;
  scope: "current" | "all";
  loomName: string;
  relPath: string;
  noteTitle: string;
  projectName: string | null;
  extra: string;
}): string {
  const { action, scope, loomName, relPath, noteTitle, projectName, extra } = params;
  const today = new Date().toISOString().slice(0, 10);
  const scopeInstruction =
    scope === "current" && relPath !== LOOM_OVERVIEW_PATH
      ? `请先通过脉络工具读取「${loomName}」的 L3 总纲（veloom_loom_read_summary）与当前专题 \`${relPath}\`（${noteTitle}，veloom_loom_read_note），严格基于其中的真实事实与个人口径执行。`
      : `请先调用 veloom_loom_read_summary 查看脉络「${loomName}」的 L3 总纲与 L2 索引，再按需用 veloom_loom_read_note 读取相关 L1 专题，严格基于真实记录执行。`;

  const targetHint = projectName ? `当前项目「${projectName}」` : "当前工作区";
  const extraLine = extra.trim() ? `\n\n额外要求：${extra.trim()}` : "";

  switch (action) {
    case "todo_doc":
      return `${scopeInstruction}\n\n请从中提取并去重所有显式 \`- [ ]\` 待办，以及隐含的承诺、阻塞卡点、待决策事项。按「P0 紧急推进 / P1 本周跟进 / P2 待观察」分组，每条标注来源专题，直接写入${targetHint}的 Markdown 文档 \`待办清单-${today}.md\`（使用标准 \`- [ ]\` 复选框格式），方便我直接勾选与安排执行。${extraLine}`;
    case "todo_execute":
      return `${scopeInstruction}\n\n请从中提炼当前最值得立刻推进的 3–5 项高优待办（区分：AI 可直接交付型 / AI 起草待确认型 / 需人工沟通型），每条写明来源专题与下一步动作；并先询问或直接为第一项可代办任务产出初稿。${extraLine}`;
    case "weekly_report":
      return `${scopeInstruction}\n\n请结合我的个人表达风格，在${targetHint}中直接生成一份结构清晰的工作进展/周报草稿 \`进展汇报-${today}.md\`（含核心进展、关键决策、风险卡点与下阶段计划），所有数据与事实均须有脉络依据。${extraLine}`;
    case "proposal_draft":
      return `${scopeInstruction}\n\n请基于相关背景、目标约束与历史判断原则，在${targetHint}中直接起草一份结构化推进方案草稿 \`方案草稿-${today}.md\`（含背景判断、目标方案、关键路径、风险预案与待确认问题）。${extraLine}`;
    case "comm_draft":
      return `${scopeInstruction}\n\n请贴合我的沟通分寸与口径，在${targetHint}中生成一份可直接发送的沟通稿/同步提纲 \`沟通草稿-${today}.md\`，并在对话里给出核心要点摘要。${extraLine}`;
    case "mindmap_playbook":
      return `${scopeInstruction}\n\n请将其中核心主线、关键任务与检查点拆解为一份标准的思维导图文件 \`行动剧本-${today}.mindmap.json\` 写入${targetHint}（符合 Veloom MindMap JSON 格式），以便我在脑图里审阅并挂载到定时任务。${extraLine}`;
  }
}

export function ContextLoomView({
  enabled,
  activeProject,
  activeProfile,
  overview,
  selectedRelPath,
  fileContent,
  fileError,
  editorMode,
  onEnableLoom,
  onPickDir,
  onRefresh,
  onRebuildIndex,
  onSelectFile,
  onSaveFile,
  onUpdateNoteMeta,
  onDirtyChange,
  onAskAiToTidyLoom,
}: Props) {
  const [todos, setTodos] = useState<LoomTodoItem[]>([]);
  const [rebuilding, setRebuilding] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  // Drive AI Dialog state
  const [driveOpen, setDriveOpen] = useState(false);
  const [driveAction, setDriveAction] = useState<DriveActionKind>("todo_doc");
  const [driveScope, setDriveScope] = useState<"current" | "all">("all");
  const [driveExtra, setDriveExtra] = useState("");

  // Inline L1 metadata editor
  const [metaBase, setMetaBase] = useState<LoomNoteFields | null>(null);
  const [savingMeta, setSavingMeta] = useState(false);
  const [metaTitle, setMetaTitle] = useState("");
  const [metaTags, setMetaTags] = useState("");
  const [metaSummary, setMetaSummary] = useState("");

  const currentNote = useMemo(
    () => overview?.notes.find((n) => n.relativePath === selectedRelPath) ?? null,
    [overview, selectedRelPath]
  );

  useEffect(() => {
    setDirty(false);
    onDirtyChange?.(false);
    setMetaBase(null);
  }, [activeProfile?.id, selectedRelPath]);

  useEffect(() => {
    if (!enabled) {
      setTodos([]);
      return;
    }
    let current = true;
    void window.veloom.loom.scanTodos(activeProfile?.id)
      .then((items) => { if (current) setTodos(items); })
      .catch(() => { if (current) setTodos([]); });
    return () => { current = false; };
  }, [enabled, activeProfile?.id, overview]);

  if (!enabled) {
    return (
      <div className="ext-page">
        <div className="ext-container">
          <div className="empty-state" style={{ marginTop: 56, maxWidth: 520 }}>
            <span className="empty-badge">
              <Layers size={12} />
              <span>随包内置可选插件 · 当前未开启</span>
            </span>
            <h2>脉络：属于你自己的三层长期记忆</h2>
            <p>
              支持按领域新建多套独立脉络。每套脉络都在你指定的开放本地目录维护{" "}
              <strong>L3 总纲（SUMMARY.md）</strong>、<strong>L2 索引（INDEX.md）</strong> 与{" "}
              <strong>L1 专题（notes/*.md）</strong>，让各家引擎跨会话共享你的工作口径与长期判断。
            </p>
            <div className="plugin-path-pill" style={{ marginTop: 2 }}>
              当前脉络目录：{activeProfile?.dir || "~/Documents/VeloomLoom"}
            </div>
            <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
              <button type="button" className="btn-primary" onClick={() => void onEnableLoom()}>
                <Layers size={14} />
                <span>开启脉络</span>
              </button>
              <button
                type="button"
                className="btn-ghost"
                onClick={async () => {
                  await onPickDir();
                  await onEnableLoom();
                }}
              >
                <FolderOpen size={14} />
                <span>自选本地目录并开启</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const isOverview = selectedRelPath === LOOM_OVERVIEW_PATH;
  const layerBadge = isOverview
    ? "脉络总览"
    : selectedRelPath === "SUMMARY.md"
      ? "L3 总纲"
      : selectedRelPath === "INDEX.md"
        ? "L2 索引"
        : "L1 专题";

  const loomName = activeProfile?.name || overview?.loomName || "默认脉络";
  const loomDir = overview?.dir || activeProfile?.dir || "";
  const openTodos = todos.filter((t) => !t.done);
  const allTagCount = new Set((overview?.notes ?? []).flatMap((n) => n.tags)).size;

  function openDriveModal(preset: DriveActionKind = "todo_doc") {
    setDriveAction(preset);
    setDriveScope(currentNote ? "current" : "all");
    setDriveExtra("");
    setDriveOpen(true);
  }

  function triggerDrive(autoSend: boolean) {
    const prompt = buildDrivePrompt({
      action: driveAction,
      scope: driveScope,
      loomName,
      relPath: selectedRelPath,
      noteTitle: currentNote?.title ?? layerBadge,
      projectName: activeProject?.name ?? null,
      extra: driveExtra,
    });
    setDriveOpen(false);
    onAskAiToTidyLoom(prompt, autoSend);
  }

  async function handleRebuildIndexClick() {
    setRebuilding(true);
    try {
      await onRebuildIndex();
      setStatusNotice("已从全部 L1 专题重建 L2 索引（INDEX.md）");
      window.setTimeout(() => setStatusNotice(null), 2600);
    } finally {
      setRebuilding(false);
    }
  }

  function startEditMeta() {
    if (!currentNote) return;
    setMetaTitle(currentNote.title);
    setMetaTags(currentNote.tags.join(", "));
    setMetaSummary(currentNote.summary);
    setMetaBase({ title: currentNote.title, tags: currentNote.tags, summary: currentNote.summary });
    setStatusNotice(null);
  }

  async function saveMeta() {
    if (!currentNote || !metaBase || !onUpdateNoteMeta || !metaTitle.trim() || savingMeta || dirty) return;
    const tags = metaTags.split(/[,，]+/).map((t) => t.trim()).filter(Boolean);
    const changes: Partial<LoomNoteFields> = {};
    if (metaTitle.trim() !== metaBase.title) changes.title = metaTitle.trim();
    if (JSON.stringify(tags) !== JSON.stringify(metaBase.tags)) changes.tags = tags;
    if (metaSummary.trim() !== metaBase.summary) changes.summary = metaSummary.trim();
    setSavingMeta(true);
    try {
      if (Object.keys(changes).length) await onUpdateNoteMeta({ slug: currentNote.slug, base: metaBase, changes });
      setMetaBase(null);
      setStatusNotice("已保存专题元信息");
      window.setTimeout(() => setStatusNotice(null), 2400);
    } catch (error) {
      setStatusNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setSavingMeta(false);
    }
  }

  return (
    <div className="loom-page">
      <div className="vl-catalog-toolbar vl-asset-toolbar">
        <div className="vl-catalog-start">
          <div className="vl-capsule-pill vl-capsule-identity" title={selectedRelPath}>
            <Layers size={15} />
            <span className="vl-capsule-title">
              {isOverview ? loomName : currentNote ? currentNote.title : selectedRelPath}
              {dirty && <span className="dp-dirty-dot" title="有未保存修改"> ●</span>}
            </span>
            <span className="vl-capsule-count">{layerBadge}</span>
          </div>
          {loomDir && (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral loom-dir-capsule"
              title={`在访达中打开：${loomDir}`}
              onClick={() => void window.veloom.loom.openInFinder(activeProfile?.id)}
            >
              <FolderOpen size={14} />
              <span className="loom-dir-capsule-text">{loomDir}</span>
              <ExternalLink size={12} />
            </button>
          )}
        </div>

        <div className="vl-catalog-actions">
          {currentNote && onUpdateNoteMeta && (
            <button
              type="button"
              className={`vl-capsule-pill vl-capsule-neutral ${metaBase ? "is-active" : ""}`}
              disabled={fileContent === null || dirty || savingMeta}
              title="编辑当前专题的标题、标签与摘要"
              onClick={() => (metaBase ? setMetaBase(null) : startEditMeta())}
            >
              <Tag size={14} />
              <span>元信息</span>
            </button>
          )}
          {(selectedRelPath === "INDEX.md" || isOverview) && (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral"
              disabled={rebuilding}
              title="重新扫描全部 L1 专题并生成最新的 INDEX.md"
              onClick={() => void handleRebuildIndexClick()}
            >
              <RefreshCw size={14} className={rebuilding ? "spin" : ""} />
              <span>重建索引</span>
            </button>
          )}
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral"
            title="更换当前脉络的本地存储目录"
            onClick={() => void onPickDir()}
          >
            <FolderOpen size={14} />
            <span>目录</span>
          </button>
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
            title="刷新当前脉络"
            onClick={() => void onRefresh()}
          >
            <RefreshCw size={15} />
          </button>
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral"
            onClick={() =>
              onAskAiToTidyLoom(
                `请先调用 veloom_loom_read_summary 检查我当前脉络「${loomName}」的 L3 总纲（SUMMARY.md）和 L2 索引（INDEX.md），告诉我目前有哪些专题需要补充、合并或精简。`
              )
            }
          >
            <Sparkles size={14} />
            <span>AI 梳理</span>
          </button>
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-primary"
            onClick={() => openDriveModal("todo_doc")}
          >
            <Wand2 size={14} />
            <span>驱动 AI 产出</span>
          </button>
        </div>
      </div>

      {fileError && <div role="alert" className="error-banner">{fileError}</div>}
      {statusNotice && <div className="draft-feedback">{statusNotice}</div>}

      {/* Inline Metadata Editor Bar for L1 Notes */}
      {metaBase && currentNote && (
        <div className="loom-meta-bar">
          <div className="form-grid" style={{ flex: 1 }}>
            <input
              className="text-input"
              placeholder="专题标题"
              value={metaTitle}
              onChange={(e) => setMetaTitle(e.target.value)}
            />
            <input
              className="text-input"
              placeholder="标签（逗号分隔，如：产品, 决策, Q4）"
              value={metaTags}
              onChange={(e) => setMetaTags(e.target.value)}
            />
            <input
              className="text-input"
              style={{ gridColumn: "1 / -1" }}
              placeholder="一句话摘要（供 L2 索引与 AI 路由检索）"
              value={metaSummary}
              onChange={(e) => setMetaSummary(e.target.value)}
            />
          </div>
          <div style={{ display: "flex", gap: 6, alignSelf: "flex-end" }}>
            <button type="button" className="btn-ghost mm-tool-btn" onClick={() => setMetaBase(null)}>
              取消
            </button>
            <button type="button" className="btn-primary mm-tool-btn" disabled={dirty || savingMeta} onClick={() => void saveMeta()}>
              保存元信息
            </button>
          </div>
        </div>
      )}

      {/* L1 Tag Chips strip (read-only quick glance) */}
      {!metaBase && currentNote && currentNote.tags.length > 0 && (
        <div className="loom-note-tags-strip">
          {currentNote.tags.map((tag) => (
            <span className="pill-tag" key={tag}>
              #{tag}
            </span>
          ))}
          {currentNote.summary && (
            <span className="loom-note-summary-inline">{currentNote.summary}</span>
          )}
        </div>
      )}

      {isOverview ? (
        <div className="ext-page">
          <div className="ext-container loom-overview-grid">
            {/* Top KPI & Quick AI Drive Strip */}
            <div className="loom-stat-strip">
              <div className="loom-stat-card">
                <span className="loom-stat-num">{overview?.notes.length ?? 0}</span>
                <span className="loom-stat-label">L1 专题数</span>
              </div>
              <div className="loom-stat-card">
                <span className="loom-stat-num">{allTagCount}</span>
                <span className="loom-stat-label">主题标签</span>
              </div>
              <div className="loom-stat-card">
                <span className="loom-stat-num">{openTodos.length}</span>
                <span className="loom-stat-label">未勾选待办</span>
              </div>
              <div className="loom-stat-actions">
                <button
                  type="button"
                  className="btn-primary mm-tool-btn"
                  onClick={() => openDriveModal("todo_doc")}
                >
                  <ListChecks size={13} />
                  <span>从脉络提取待办</span>
                </button>
                <button
                  type="button"
                  className="btn-ghost mm-tool-btn"
                  onClick={() => openDriveModal("proposal_draft")}
                >
                  <FilePenLine size={13} />
                  <span>直接生成文档草稿</span>
                </button>
                <button
                  type="button"
                  className="btn-ghost mm-tool-btn"
                  onClick={() => openDriveModal("mindmap_playbook")}
                >
                  <GitBranch size={13} />
                  <span>生成行动脑图</span>
                </button>
              </div>
            </div>

            {/* Explicit Todos Scanned from Loom Notes */}
            <div className="ext-card">
              <div className="ext-card-top">
                <div className="ext-card-title">
                  <CheckSquare size={15} color="var(--icon-active)" />
                  <span>脉络内显式待办（{openTodos.length} 项待处理）</span>
                </div>
                <button
                  type="button"
                  className="btn-ghost mm-tool-btn"
                  onClick={() => openDriveModal("todo_execute")}
                >
                  <Sparkles size={12} />
                  <span>AI 提炼并拆解执行</span>
                </button>
              </div>
              {openTodos.length === 0 ? (
                <div style={{ fontSize: 12.5, color: "var(--vl-muted)" }}>
                  暂未扫描到显式 <code>- [ ]</code> 复选框；你仍可点击右上角「AI 提炼并拆解执行」，让 AI 从专题纪要与承诺中语义提取隐含待办。
                </div>
              ) : (
                <div className="loom-todo-list">
                  {openTodos.slice(0, 14).map((todo) => (
                    <div className="loom-todo-row" key={todo.id}>
                      <button
                        type="button"
                        className="loom-todo-main"
                        title={`打开来源：${todo.relativePath} 第 ${todo.lineNumber} 行`}
                        onClick={() => onSelectFile(todo.relativePath)}
                      >
                        <span className="loom-todo-box" />
                        <span className="loom-todo-text">{todo.text}</span>
                        <span className="pill-tag">{todo.noteTitle}</span>
                      </button>
                      <button
                        type="button"
                        className="btn-ghost mm-tool-btn"
                        title="交由 AI 直接处理此待办"
                        onClick={() =>
                          onAskAiToTidyLoom(
                            `请基于脉络「${loomName}」（来源：\`${todo.relativePath}\` 第 ${todo.lineNumber} 行）帮我推进以下待办，直接给出可执行方案或产出草稿：\n\n> ${todo.text}`,
                            false
                          )
                        }
                      >
                        <Play size={11} />
                        <span>交 AI</span>
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* L3 Summary Card */}
            <div className="ext-card">
              <div className="ext-card-top">
                <div className="ext-card-title">
                  <BookOpen size={15} color="var(--icon-active)" />
                  <span>L3 总纲速览（SUMMARY.md）</span>
                </div>
                <button
                  type="button"
                  className="btn-ghost mm-tool-btn"
                  onClick={() => onSelectFile("SUMMARY.md")}
                >
                  <span>打开编辑</span>
                </button>
              </div>
              <div className="loom-summary-preview">
                <MarkdownView content={(overview?.summary.content ?? "").slice(0, 1800) || "暂无总纲内容"} />
              </div>
            </div>

            {/* Recent L1 Topic Cards */}
            <div className="ext-card">
              <div className="ext-card-top">
                <div className="ext-card-title">
                  <FileText size={15} color="var(--icon-active)" />
                  <span>专题脉络速览（{overview?.notes.length ?? 0}）</span>
                </div>
                <button
                  type="button"
                  className="btn-ghost mm-tool-btn"
                  onClick={() => onSelectFile("INDEX.md")}
                >
                  <span>查看 L2 索引</span>
                </button>
              </div>
              {(overview?.notes.length ?? 0) === 0 ? (
                <div style={{ fontSize: 12.5, color: "var(--vl-muted)" }}>
                  还没有 L1 专题脉络，可在左侧新建专题或通过定时任务 / 对话「沉淀到脉络」自动积累。
                </div>
              ) : (
                <div className="loom-notes-card-grid">
                  {(overview?.notes ?? []).slice(0, 12).map((note) => (
                    <button
                      type="button"
                      key={note.slug}
                      className="loom-topic-card"
                      onClick={() => onSelectFile(note.relativePath)}
                    >
                      <div className="loom-topic-card-title">{note.title}</div>
                      {note.summary && <div className="loom-topic-card-sum">{note.summary}</div>}
                      <div className="loom-topic-card-foot">
                        <span>{note.updatedAt}</span>
                        {note.tags.length > 0 && (
                          <span>{note.tags.slice(0, 2).map((t) => `#${t}`).join(" ")}</span>
                        )}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      ) : fileContent === null ? (
        <div className="dp-placeholder">{fileError ? "可使用刷新重新读取" : "正在读取专题…"}</div>
      ) : (
        <MarkdownEditor
          key={`${activeProfile?.id ?? "default"}:${selectedRelPath}`}
          value={fileContent}
          documentTitle={`${loomName} - ${selectedRelPath}`}
          documentFilePath={loomDir ? `${loomDir.replace(/\/+$/, "")}/${selectedRelPath}` : undefined}
          projectRoot={loomDir || undefined}
          isMarkdown
          initialMode={editorMode}
          onDirtyChange={(next) => {
            setDirty(next);
            onDirtyChange?.(next);
          }}
          onSave={async (nextContent) => {
            await onSaveFile(nextContent);
            setDirty(false);
            onDirtyChange?.(false);
          }}
          onAskAiForSelection={(selected, instruction) => {
            const request = instruction
              ? `改写要求：${instruction}\n请按要求修订，并用 veloom_loom_* 工具归并更新：`
              : "请帮我精炼这段记录，并用 veloom_loom_* 工具归并更新：";
            onAskAiToTidyLoom(
              `针对脉络「${loomName}」中的 \`${selectedRelPath}\` 选中片段：\n> ${selected.slice(0, 400)}\n\n${request}`
            );
          }}
        />
      )}

      {/* Loom -> AI Drive Modal (Todos / Drafts / Playbooks) */}
      <Dialog.Root open={driveOpen} onOpenChange={setDriveOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content className="vl-dialog-content" style={{ maxWidth: 560 }}>
            <Dialog.Title className="vl-dialog-title">从「{loomName}」驱动 AI 产出</Dialog.Title>
            <Dialog.Description className="vl-dialog-desc">
              携带当前脉络的个人判断口径与事实背景，一键提取行动待办或直接在
              {activeProject ? `项目「${activeProject.name}」` : "当前工作区"}生成可审阅草稿。
            </Dialog.Description>

            <div className="sched-field">
              <label className="sched-label">上下文范围</label>
              <div className="vl-media-presets" style={{ alignSelf: "flex-start" }}>
                <button
                  type="button"
                  className="vl-media-preset-btn"
                  aria-pressed={driveScope === "all"}
                  onClick={() => setDriveScope("all")}
                >
                  整套脉络（L3 + L2 + 相关专题）
                </button>
                {currentNote && (
                  <button
                    type="button"
                    className="vl-media-preset-btn"
                    aria-pressed={driveScope === "current"}
                    onClick={() => setDriveScope("current")}
                  >
                    仅当前专题：{currentNote.title}
                  </button>
                )}
              </div>
            </div>

            <div className="loom-drive-options">
              {DRIVE_PRESETS.map((preset) => {
                const Icon = preset.icon;
                const active = driveAction === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    className={`loom-drive-card ${active ? "active" : ""}`}
                    onClick={() => setDriveAction(preset.id)}
                  >
                    <Icon size={15} />
                    <span>
                      <strong>{preset.label}</strong>
                      <small>{preset.desc}</small>
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="sched-field">
              <label className="sched-label">补充要求（可选）</label>
              <textarea
                className="sched-textarea"
                rows={2}
                placeholder="例如：重点聚焦本周交付风险；或指定收件人对象与输出篇幅…"
                value={driveExtra}
                onChange={(e) => setDriveExtra(e.target.value)}
              />
            </div>

            <div className="vl-dialog-footer">
              <button type="button" className="btn-ghost" onClick={() => setDriveOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => triggerDrive(false)}
              >
                填入对话微调
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={() => triggerDrive(true)}
              >
                <Send size={12} />
                <span>立即驱动执行</span>
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
