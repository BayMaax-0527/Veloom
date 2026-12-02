import React, { useEffect, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { ArrowLeft, BookOpen, ChevronDown, FileText, FolderOpen, Info, Layers, ListTree, MessageSquare, MoreHorizontal, Pencil, RefreshCw } from "lucide-react";
import type {
  CanvasDraftRecord, LoomNoteFields, LoomNoteMetadataUpdate, LoomOverview, LoomProfile, ProjectRecord,
} from "../../../shared/src/types.js";
import { MarkdownEditor } from "./LazyDocumentEditors.js";
import type { MarkdownEditorMode } from "./MarkdownEditor.js";
import { LoomDriveDialog } from "./LoomDriveDialog.js";
import { LoomOverviewPanel } from "./LoomOverviewPanel.js";
import { LOOM_OVERVIEW_PATH } from "./LoomSidebar.js";
import "./loom-workbench.css";

interface Props {
  enabled: boolean;
  activeProject: ProjectRecord | null;
  activeProfile: LoomProfile | null;
  overview: LoomOverview | null;
  selectedRelPath: string;
  fileContent: string | null;
  fileError: string | null;
  editorMode: MarkdownEditorMode;
  drafts?: CanvasDraftRecord[];
  onReviewDraft?: (draft: CanvasDraftRecord) => void;
  onAskHere?: (prompt: string) => void;
  onEnableLoom: () => Promise<void>;
  onPickDir: () => Promise<boolean>;
  onRefresh: () => Promise<void>;
  onRebuildIndex: () => Promise<boolean>;
  onSelectFile: (relPath: string) => void;
  onSaveFile: (nextContent: string) => Promise<void>;
  onUpdateNoteMeta?: (input: LoomNoteMetadataUpdate) => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
  onAskAiToTidyLoom: (prompt: string, autoSend?: boolean) => void;
}

function excerpt(value: string, limit: number) {
  return value.length > limit ? `${value.slice(0, limit)}\n…（节选）` : value;
}

export function ContextLoomView({
  enabled, activeProject, activeProfile, overview, selectedRelPath, fileContent, fileError, editorMode,
  drafts, onReviewDraft, onAskHere, onEnableLoom, onPickDir, onRefresh, onRebuildIndex, onSelectFile,
  onSaveFile, onUpdateNoteMeta, onDirtyChange, onAskAiToTidyLoom,
}: Props) {
  const [dirty, setDirty] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);
  const [metaBase, setMetaBase] = useState<LoomNoteFields | null>(null);
  const [savingMeta, setSavingMeta] = useState(false);
  const [metaTitle, setMetaTitle] = useState("");
  const [metaTags, setMetaTags] = useState("");
  const [metaSummary, setMetaSummary] = useState("");

  const source = activeProfile && (!overview?.loomId || overview.loomId === activeProfile.id) ? overview : null;
  const isOverview = selectedRelPath === LOOM_OVERVIEW_PATH;
  const isTopic = selectedRelPath.startsWith("notes/");
  const currentNote = source?.notes.find((note) => note.relativePath === selectedRelPath) ?? null;
  const loomName = activeProfile?.name || source?.loomName || "默认脉络";
  const loomDir = source?.dir || activeProfile?.dir || "";
  const filePath = currentNote?.path || (selectedRelPath === "SUMMARY.md" ? source?.summary.path
    : selectedRelPath === "INDEX.md" ? source?.index.path : undefined);
  const sourceReady = Boolean(source && !fileError && (isOverview || (fileContent !== null && filePath)));

  useEffect(() => {
    setDirty(false);
    onDirtyChange?.(false);
    setMetaBase(null);
    setInfoOpen(false);
    setMoreOpen(false);
    setNotice(null);
  }, [activeProfile?.id, selectedRelPath]);

  useEffect(() => {
    if (!notice || notice.error) return;
    const timer = window.setTimeout(() => setNotice(null), 3000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  async function runControl(action: () => Promise<unknown>, success?: string) {
    setMoreOpen(false);
    setBusy(true);
    setNotice(null);
    try {
      const completed = await action();
      if (success && completed !== false) setNotice({ text: success });
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : String(error), error: true });
    } finally {
      setBusy(false);
    }
  }

  function askContext(selected?: string) {
    if (!sourceReady || !source) return "";
    const lines = [`脉络「${loomName}」· 目录 ${source.dir}`];
    if (isOverview) {
      lines.push("引用范围：整套脉络。可用 veloom_loom_read_summary 核对目录、读取总纲与索引，再按问题读取相关专题。");
      if (source.summary.content) lines.push(`已保存的 SUMMARY.md 节选：\n${excerpt(source.summary.content, 1200)}`);
    } else {
      lines.push(`引用文件：${filePath}\n脉络内路径：${selectedRelPath}`);
      if (selected) lines.push(`当前编辑器选区：\n${excerpt(selected, 6000)}`);
      else if (fileContent) lines.push(`已保存的文件节选${dirty ? "（当前正文还有未保存的修改）" : ""}：\n${excerpt(fileContent, 1600)}`);
    }
    return lines.join("\n\n");
  }

  function startEditMeta() {
    if (!currentNote) return;
    setMetaTitle(currentNote.title);
    setMetaTags(currentNote.tags.join(", "));
    setMetaSummary(currentNote.summary);
    setMetaBase({ title: currentNote.title, tags: currentNote.tags, summary: currentNote.summary });
    setNotice(null);
  }

  async function saveMeta() {
    if (!currentNote || !metaBase || !onUpdateNoteMeta || !metaTitle.trim() || savingMeta || dirty) return;
    const tags = metaTags.split(/[,，]+/).map((tag) => tag.trim()).filter(Boolean);
    const changes: Partial<LoomNoteFields> = {};
    if (metaTitle.trim() !== metaBase.title) changes.title = metaTitle.trim();
    if (JSON.stringify(tags) !== JSON.stringify(metaBase.tags)) changes.tags = tags;
    if (metaSummary.trim() !== metaBase.summary) changes.summary = metaSummary.trim();
    setSavingMeta(true);
    try {
      if (Object.keys(changes).length) await onUpdateNoteMeta({ slug: currentNote.slug, base: metaBase, changes });
      setMetaBase(null);
      setNotice({ text: "已保存专题资料" });
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : String(error), error: true });
    } finally {
      setSavingMeta(false);
    }
  }

  if (!enabled) {
    return (
      <div className="ext-page">
        <div className="ext-container">
          <div className="empty-state loom-enable">
            <Layers size={24} /><h2>开启脉络</h2>
            <p>用总纲记录长期判断，用专题保存资料和待办。每套脉络保存在独立的本地文件夹中。</p>
            {loomDir && <p className="loom-disabled-dir">存储目录 · {loomDir}</p>}
            {notice && <div role="alert" className="error-banner">{notice.text}</div>}
            <div className="loom-enable-actions">
              <button type="button" className="btn-primary" disabled={busy} onClick={() => void runControl(onEnableLoom)}>开启脉络</button>
              <button type="button" className="btn-ghost" disabled={busy} onClick={() => void runControl(onPickDir)}>
                <FolderOpen size={14} /><span>选择存储目录</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const layerTitle = isOverview ? "脉络总览" : isTopic ? "专题资料" : selectedRelPath === "SUMMARY.md" ? "L3 总纲" : "L2 索引";
  const LayerIcon = isOverview ? Layers : isTopic ? FileText : selectedRelPath === "SUMMARY.md" ? BookOpen : ListTree;
  return (
    <div className="loom-page loom-workbench">
      <div className="vl-catalog-toolbar loom-catalog-toolbar">
        <div className="vl-catalog-start">
          {!isOverview && <button type="button" className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
            aria-label="返回脉络总览" title="返回脉络总览" onClick={() => onSelectFile(LOOM_OVERVIEW_PATH)}><ArrowLeft size={16} /></button>}
          {currentNote ? (
            <button type="button" className="vl-capsule-pill vl-capsule-identity" aria-expanded={infoOpen}
              aria-controls="loom-topic-info" onClick={() => setInfoOpen(!infoOpen)}>
              <Info size={15} /><span>{layerTitle}</span><ChevronDown size={13} />
            </button>
          ) : (
            <span className="vl-capsule-pill vl-capsule-identity"><LayerIcon size={15} /><span className="vl-capsule-title">{layerTitle}</span></span>
          )}
          {dirty && <span className="loom-dirty" role="status">未保存</span>}
        </div>
        <div className="vl-catalog-actions">
          {isOverview && onAskHere && <button type="button" className="vl-capsule-pill vl-capsule-neutral loom-ask" disabled={!sourceReady}
            aria-label="在此询问" title="在此询问" onClick={() => onAskHere(askContext())}>
            <MessageSquare size={15} /><span>在此询问</span>
          </button>}
          <LoomDriveDialog loomName={loomName} loomDir={loomDir} currentNote={currentNote}
            project={activeProject} disabled={!sourceReady} onChoose={onAskAiToTidyLoom} />
          <Dialog.Root open={moreOpen} onOpenChange={setMoreOpen}>
            <Dialog.Trigger asChild>
              <button type="button" className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon" aria-label="更多脉络操作"
                title="更多脉络操作" disabled={busy}><MoreHorizontal size={17} /></button>
            </Dialog.Trigger>
            <Dialog.Portal>
              <Dialog.Overlay className="vl-dialog-overlay" />
              <Dialog.Content className="vl-dialog-content loom-maintenance">
                <Dialog.Title className="vl-dialog-title">更多脉络操作</Dialog.Title>
                <Dialog.Description className="vl-dialog-desc">{loomName}</Dialog.Description>
                {!isOverview && onAskHere && <button type="button" className="vl-menu-item" disabled={!sourceReady} onClick={() => {
                  setMoreOpen(false);
                  onAskHere(askContext());
                }}><MessageSquare size={15} /><span>在此询问</span></button>}
                <button type="button" className="vl-menu-item" disabled={!sourceReady} onClick={() => {
                  setMoreOpen(false);
                  onAskAiToTidyLoom(askContext(), false);
                }}><MessageSquare size={15} /><span>在完整对话中打开</span></button>
                <button type="button" className="vl-menu-item" onClick={() => void runControl(onRefresh)}>
                  <RefreshCw size={15} /><span>刷新脉络</span>
                </button>
                <button type="button" className="vl-menu-item" disabled={!source || (selectedRelPath === "INDEX.md" && dirty)}
                  onClick={() => void runControl(onRebuildIndex, "已从专题重建索引")}><ListTree size={15} /><span>重建 L2 索引</span></button>
                <div className="loom-directory"><strong>存储目录</strong><span>{loomDir || "尚未选择目录"}</span></div>
                <button type="button" className="vl-menu-item" disabled={!loomDir || !activeProfile}
                  onClick={() => void runControl(() => window.veloom.loom.openInFinder(activeProfile?.id))}>
                  <FolderOpen size={15} /><span>在访达中打开</span>
                </button>
                <button type="button" className="vl-menu-item" onClick={() => void runControl(onPickDir)}>
                  <FolderOpen size={15} /><span>更换存储目录</span>
                </button>
                <div className="vl-dialog-footer"><Dialog.Close asChild><button type="button" className="btn-ghost">关闭</button></Dialog.Close></div>
              </Dialog.Content>
            </Dialog.Portal>
          </Dialog.Root>
        </div>
      </div>

      {fileError && <div role="alert" className="error-banner">{fileError}</div>}
      {notice && <div role={notice.error ? "alert" : "status"} className={notice.error ? "error-banner" : "draft-feedback"}>{notice.text}</div>}

      {currentNote && infoOpen && (
        <section id="loom-topic-info" className="loom-topic-info" aria-label="专题资料">
          {metaBase ? (
            <form className="loom-info-form" onSubmit={(event) => { event.preventDefault(); void saveMeta(); }}>
              <label><span>专题标题</span><input className="text-input" value={metaTitle} required onChange={(event) => setMetaTitle(event.target.value)} /></label>
              <label><span>标签</span><input className="text-input" value={metaTags} placeholder="多个标签以逗号分隔" onChange={(event) => setMetaTags(event.target.value)} /></label>
              <label className="loom-info-summary"><span>摘要</span><textarea className="sched-textarea" rows={2} value={metaSummary} onChange={(event) => setMetaSummary(event.target.value)} /></label>
              <div className="loom-info-form-actions">
                <button type="button" className="btn-ghost" disabled={savingMeta} onClick={() => setMetaBase(null)}>取消</button>
                <button type="submit" className="btn-primary" disabled={dirty || savingMeta || !metaTitle.trim()}>{savingMeta ? "保存中…" : "保存专题资料"}</button>
              </div>
            </form>
          ) : (
            <>
              <dl className="loom-topic-fields">
                <dt>来源文件</dt><dd>{currentNote.relativePath}</dd>
                <dt>更新日期</dt><dd><time dateTime={currentNote.updatedAt}>{currentNote.updatedAt}</time></dd>
                {currentNote.tags.length > 0 && <><dt>标签</dt><dd>{currentNote.tags.map((tag) => `#${tag}`).join("  ")}</dd></>}
                {currentNote.summary && <><dt>摘要</dt><dd>{currentNote.summary}</dd></>}
              </dl>
              {onUpdateNoteMeta && <button type="button" className="btn-ghost" disabled={fileContent === null || dirty || savingMeta}
                title={dirty ? "先保存正文即可编辑资料" : "编辑标题、标签和摘要"} onClick={startEditMeta}>
                <Pencil size={13} /><span>编辑资料</span>
              </button>}
            </>
          )}
        </section>
      )}

      {isOverview ? (
        source && activeProfile ? (
          <LoomOverviewPanel key={activeProfile.id} overview={source} loomId={activeProfile.id} project={activeProject}
            drafts={drafts} onReviewDraft={onReviewDraft} onSelectFile={onSelectFile} onPrepareTodo={(todo) => onAskAiToTidyLoom(
              `请根据脉络「${loomName}」（目录 ${source.dir}）的 ${todo.relativePath} 第 ${todo.lineNumber} 行，提出下一步方案或起草可审阅的结果。\n\n> ${todo.text}`, false
            )} />
        ) : <div className="dp-placeholder" role="status">{fileError ? "请使用更多操作中的刷新重新读取" : "正在读取脉络…"}</div>
      ) : fileContent === null ? (
        <div className="dp-placeholder" role="status">{fileError ? "请使用更多操作中的刷新重新读取" : "正在读取文件…"}</div>
      ) : (
        <MarkdownEditor
          key={`${activeProfile?.id ?? "default"}:${selectedRelPath}`}
          value={fileContent}
          documentTitle={currentNote?.title || selectedRelPath}
          documentFilePath={filePath}
          projectRoot={loomDir || undefined}
          isMarkdown
          separateFrontmatter={isTopic}
          initialMode={editorMode}
          onDirtyChange={(next) => { setDirty(next); onDirtyChange?.(next); }}
          onSave={onSaveFile}
          onAskHere={onAskHere && sourceReady ? (selected: string) => onAskHere(askContext(selected)) : undefined}
          onAskAiForSelection={sourceReady ? (selected, instruction) => {
            const request = instruction ? `改写要求：${instruction}` : "请帮我精炼这段记录。";
            onAskAiToTidyLoom(`${askContext(selected)}\n\n${request} 请用脉络工具核对原文，再按要求归并更新。`, false);
          } : undefined}
        />
      )}
    </div>
  );
}
