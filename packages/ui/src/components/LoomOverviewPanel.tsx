import React, { useEffect, useState } from "react";
import { BookOpen, ChevronRight, ClipboardList, FilePenLine, FileText, ListTree, MessageSquare } from "lucide-react";
import type { CanvasDraftRecord, LoomOverview, LoomTodoItem, ProjectRecord } from "../../../shared/src/types.js";
import { canReviewDraftFile } from "./editorDrafts.js";

interface OverviewProps {
  overview: LoomOverview;
  loomId: string;
  project: ProjectRecord | null;
  drafts?: CanvasDraftRecord[];
  onReviewDraft?: (draft: CanvasDraftRecord) => void;
  onSelectFile: (relativePath: string) => void;
  onPrepareTodo: (todo: LoomTodoItem) => void;
}

function ProjectDrafts({ project, drafts, overview, onReview }: {
  project: ProjectRecord;
  drafts: CanvasDraftRecord[];
  overview: LoomOverview;
  onReview: (draft: CanvasDraftRecord) => void;
}) {
  const root = project.path;
  const separator = !root.startsWith("/") && root.includes("\\") ? "\\" : "/";
  const prefix = root.endsWith(separator) ? root : root + separator;
  const pending = drafts.filter((draft) => draft.status === "pending"
    && (!draft.projectRoot || draft.projectRoot === root)
    && typeof draft.filePath === "string"
    && draft.filePath.startsWith(prefix));
  const pathsKey = JSON.stringify([...new Set(pending.map((draft) => draft.filePath))].sort());
  const [verified, setVerified] = useState<{ root: string; pathsKey: string; overview: LoomOverview; files: Set<string> } | null>(null);

  useEffect(() => {
    const paths: string[] = JSON.parse(pathsKey);
    if (!paths.length) { setVerified(null); return; }
    let current = true;
    const parents = new Set(paths.map((path) => path.slice(0, path.lastIndexOf(separator) + 1)));
    void Promise.all([...parents].map((dir) => window.veloom.files.list(dir, root, true).catch(() => []))).then((groups) => {
      if (!current) return;
      const wanted = new Set(paths);
      const files = new Set(groups.flat()
        .filter((entry) => wanted.has(entry.path) && !entry.isDirectory && canReviewDraftFile(entry.ext))
        .map((entry) => entry.path));
      setVerified({ root, pathsKey, overview, files });
    });
    return () => { current = false; };
  }, [root, pathsKey, separator, overview]);

  if (verified?.root !== root || verified.pathsKey !== pathsKey || verified.overview !== overview) return null;
  const available = pending.filter((draft) => verified.files.has(draft.filePath));
  if (!available.length) return null;
  return (
    <section className="loom-collection" aria-label="项目待审草稿">
      <div className="loom-collection-heading"><h2>项目待审草稿</h2><span>{project.name}</span></div>
      <ul className="loom-records">
        {available.map((draft) => (
          <li key={draft.draftId}>
            <button type="button" className="loom-record" onClick={() => onReview(draft)}>
              <FilePenLine size={17} />
              <span className="loom-record-copy">
                <strong>{draft.filePath.slice(prefix.length)}</strong>
                {draft.rationale && <small>{draft.rationale}</small>}
              </span>
              <span className="loom-record-link">审阅 <ChevronRight size={13} /></span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

type ScanState = { items: LoomTodoItem[] } | { error: string } | null;

export function LoomOverviewPanel({ overview, loomId, project, drafts, onReviewDraft, onSelectFile, onPrepareTodo }: OverviewProps) {
  const [scan, setScan] = useState<ScanState>(null);
  const [attempt, setAttempt] = useState(0);
  const [allTodos, setAllTodos] = useState(false);
  const [allNotes, setAllNotes] = useState(false);
  useEffect(() => {
    let current = true;
    setScan(null);
    void window.veloom.loom.scanTodos(loomId)
      .then((items) => { if (current) setScan({ items: items.filter((todo) => !todo.done) }); })
      .catch((error: unknown) => { if (current) setScan({ error: error instanceof Error ? error.message : String(error) }); });
    return () => { current = false; };
  }, [loomId, overview, attempt]);

  const todos = scan && "items" in scan ? scan.items : [];
  const visibleTodos = allTodos ? todos : todos.slice(0, 6);
  const visibleNotes = allNotes ? overview.notes : overview.notes.slice(0, 6);
  const hasSummary = overview.summary.updatedAt !== null;
  const hasIndex = overview.index.updatedAt !== null;
  return (
    <div className="loom-overview-scroll">
      <div className="loom-overview-content">
        <section className="loom-collection" aria-labelledby="loom-todo-heading">
          <div className="loom-collection-heading">
            <h2 id="loom-todo-heading">待处理事项</h2>
            {scan && "items" in scan && <span>{todos.length} 项</span>}
          </div>
          {!scan ? <p className="loom-list-notice" role="status">正在读取总纲和专题中的待办…</p>
            : "error" in scan ? <div className="loom-list-notice" role="alert">
              <span>未能读取待办。{scan.error}</span>
              <button type="button" className="btn-ghost" onClick={() => setAttempt((v) => v + 1)}>重试</button>
            </div>
              : !todos.length ? <p className="loom-list-notice">总纲和专题里还没有未勾选的待办。</p>
                : (
                  <ul className="loom-records">
                    {visibleTodos.map((todo) => (
                      <li key={todo.id} className="loom-task-row">
                        <button type="button" className="loom-record" title={todo.relativePath} onClick={() => onSelectFile(todo.relativePath)}>
                          <ClipboardList size={17} />
                          <span className="loom-record-copy">
                            <strong>{todo.text}</strong>
                            <small>来源 · {todo.noteTitle} · 第 {todo.lineNumber} 行</small>
                          </span>
                        </button>
                        <button type="button" className="loom-row-action" aria-label={`将待办「${todo.text}」填入完整对话`}
                          title="将这项待办和来源填入完整对话" onClick={() => onPrepareTodo(todo)}>
                          <MessageSquare size={14} /><span>填入对话</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
          {todos.length > 6 && <button type="button" className="loom-more-records" aria-expanded={allTodos} onClick={() => setAllTodos(!allTodos)}>
            {allTodos ? "收起待办" : `查看全部 ${todos.length} 项待办`}
          </button>}
        </section>

        {project && drafts && onReviewDraft && <ProjectDrafts project={project} drafts={drafts} overview={overview} onReview={onReviewDraft} />}

        <section className="loom-collection" aria-labelledby="loom-notes-heading">
          <div className="loom-collection-heading">
            <h2 id="loom-notes-heading">专题资料</h2><span>{overview.notes.length} 篇</span>
          </div>
          {!visibleNotes.length ? <p className="loom-list-notice">可从侧栏新建第一篇专题。</p> : (
            <ul className="loom-records">
              {visibleNotes.map((note) => (
                <li key={note.relativePath}>
                  <button type="button" className="loom-record" title={note.relativePath} onClick={() => onSelectFile(note.relativePath)}>
                    <FileText size={17} />
                    <span className="loom-record-copy">
                      <strong>{note.title}</strong>
                      {note.summary && <small>{note.summary}</small>}
                      {note.tags.length > 0 && <span className="loom-record-tags">{note.tags.map((tag) => `#${tag}`).join("  ")}</span>}
                    </span>
                    <time className="loom-record-date" dateTime={note.updatedAt}>{note.updatedAt}</time>
                    <ChevronRight size={14} />
                  </button>
                </li>
              ))}
            </ul>
          )}
          {overview.notes.length > 6 && <button type="button" className="loom-more-records" aria-expanded={allNotes} onClick={() => setAllNotes(!allNotes)}>
            {allNotes ? "收起专题" : `查看全部 ${overview.notes.length} 篇专题`}
          </button>}
        </section>

        {(hasSummary || hasIndex) && (
          <section className="loom-collection" aria-label="总纲与索引">
            <div className="loom-collection-heading"><h2>总纲与索引</h2></div>
            <ul className="loom-records">
              {hasSummary && <li><button type="button" className="loom-record" onClick={() => onSelectFile("SUMMARY.md")}>
                <BookOpen size={17} /><span className="loom-record-copy"><strong>L3 总纲</strong><small>SUMMARY.md</small></span><ChevronRight size={14} />
              </button></li>}
              {hasIndex && <li><button type="button" className="loom-record" onClick={() => onSelectFile("INDEX.md")}>
                <ListTree size={17} /><span className="loom-record-copy"><strong>L2 索引</strong><small>INDEX.md</small></span><ChevronRight size={14} />
              </button></li>}
            </ul>
          </section>
        )}
      </div>
    </div>
  );
}
