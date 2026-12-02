import React, { useEffect, useMemo, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import {
  BookOpen,
  Check,
  ChevronDown,
  FileText,
  FolderOpen,
  Layers,
  LayoutDashboard,
  ListTree,
  Pencil,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react";
import type {
  LoomOverview,
  LoomProfile,
  LoomRegistryState,
  LoomSearchHit,
} from "../../../shared/src/types.js";

export const LOOM_OVERVIEW_PATH = "__overview__";

interface Props {
  enabled: boolean;
  registry: LoomRegistryState;
  overview: LoomOverview | null;
  selectedRelPath: string;
  onSelectLoom: (loomId: string) => Promise<void>;
  onCreateLoom: (input: { name: string; description?: string; dir?: string }) => Promise<void>;
  onRenameLoom: (loomId: string, name: string, description?: string) => Promise<void>;
  onRemoveLoom: (loomId: string) => Promise<void>;
  onSelectFile: (relativePath: string) => void;
  onCreateNote: (input: { title: string; tags: string[] }) => Promise<void>;
  onDeleteNote: (slug: string, relPath: string) => Promise<void>;
}

export function LoomSidebar({
  enabled,
  registry,
  overview,
  selectedRelPath,
  onSelectLoom,
  onCreateLoom,
  onRenameLoom,
  onRemoveLoom,
  onSelectFile,
  onCreateNote,
  onDeleteNote,
}: Props) {
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [searchResult, setSearchResult] = useState<{ query: string; loomId: string; hits: LoomSearchHit[] } | null>(null);
  const [creatingNote, setCreatingNote] = useState(false);
  const [newNoteTitle, setNewNoteTitle] = useState("");
  const [newNoteTags, setNewNoteTags] = useState("");
  const [createNoteError, setCreateNoteError] = useState<string | null>(null);

  // Create / Rename Loom dialog
  const [loomModal, setLoomModal] = useState<{ mode: "create" | "edit"; target?: LoomProfile } | null>(null);
  const [loomName, setLoomName] = useState("");
  const [loomDesc, setLoomDesc] = useState("");
  const [loomDir, setLoomDir] = useState("");

  const activeLoom = useMemo(
    () =>
      registry.looms.find((l) => l.id === registry.activeLoomId) ??
      registry.looms[0] ??
      null,
    [registry]
  );

  useEffect(() => {
    setSelectedTag(null);
    setSearchQuery("");
    setSearchResult(null);
    setCreatingNote(false);
    setNewNoteTitle("");
    setNewNoteTags("");
    setCreateNoteError(null);
  }, [activeLoom?.id]);

  // Real backend full-text search across L1 notes when typing
  useEffect(() => {
    const q = searchQuery.trim();
    const loomId = activeLoom?.id;
    if (!enabled || !loomId || !q) {
      setSearchResult(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void window.veloom.loom
        .search(q, loomId)
        .then((hits) => {
          if (!cancelled) setSearchResult({ query: q, loomId, hits });
        })
        .catch(() => {
          if (!cancelled) setSearchResult(null);
        });
    }, 160);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [enabled, searchQuery, activeLoom?.id]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if ((e.target as HTMLElement | null)?.closest("[data-loom-switcher]")) return;
      setSwitcherOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSwitcherOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  const topTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const note of overview?.notes ?? []) {
      for (const tag of note.tags) {
        const clean = tag.trim();
        if (clean) counts.set(clean, (counts.get(clean) ?? 0) + 1);
      }
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 12);
  }, [overview]);

  const filteredNotes = useMemo(() => {
    const notes = overview?.notes ?? [];
    const q = searchQuery.trim().toLowerCase();
    return notes.filter((n) => {
      if (selectedTag && !n.tags.includes(selectedTag)) return false;
      if (!q) return true;
      return (
        n.title.toLowerCase().includes(q) ||
        n.summary.toLowerCase().includes(q) ||
        n.tags.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [overview, searchQuery, selectedTag]);

  const displayedHits = useMemo(() => {
    if (!searchResult || searchResult.loomId !== activeLoom?.id || searchResult.query !== searchQuery.trim()) return null;
    return selectedTag ? searchResult.hits.filter((hit) => hit.tags.includes(selectedTag)) : searchResult.hits;
  }, [searchResult, activeLoom?.id, searchQuery, selectedTag]);

  async function submitLoomModal() {
    if (!loomModal || !loomName.trim()) return;
    if (loomModal.mode === "create") {
      await onCreateLoom({
        name: loomName.trim(),
        description: loomDesc.trim() || undefined,
        dir: loomDir.trim() || undefined,
      });
    } else if (loomModal.target) {
      await onRenameLoom(loomModal.target.id, loomName.trim(), loomDesc.trim());
    }
    setLoomModal(null);
  }

  async function submitCreateNote() {
    const title = newNoteTitle.trim();
    if (!title) return;
    const tags = newNoteTags
      .split(/[,，\s]+/)
      .map((t) => t.trim())
      .filter(Boolean);
    try {
      await onCreateNote({ title, tags });
    } catch (error) {
      setCreateNoteError(error instanceof Error ? error.message : String(error));
      return;
    }
    setCreateNoteError(null);
    setCreatingNote(false);
    setNewNoteTitle("");
    setNewNoteTags("");
  }

  return (
    <aside className="vl-context loom-sidebar" aria-label="脉络导航">
      {/* Multi-Loom Switcher (matching ProjectSwitcher style) */}
      <div className="vl-context-project" data-loom-switcher>
        <button
          type="button"
          className="vl-project-switcher"
          aria-expanded={switcherOpen}
          onClick={() => setSwitcherOpen((v) => !v)}
        >
          <Layers size={17} />
          <span>
            <strong>{activeLoom ? activeLoom.name : "脉络"}</strong>
          </span>
          <ChevronDown size={14} />
        </button>

        {switcherOpen && (
          <div className="vl-menu vl-menu-project">
            <div className="vl-menu-label">切换脉络（选中即生效）</div>
            {registry.looms.map((loom) => {
              const isActive = loom.id === activeLoom?.id;
              return (
                <div className="vl-menu-project-row" key={loom.id}>
                  <button
                    type="button"
                    className={`vl-menu-item ${isActive ? "selected" : ""}`}
                    onClick={() => {
                      setSwitcherOpen(false);
                      void onSelectLoom(loom.id);
                    }}
                  >
                    <Layers size={14} />
                    <span className="vl-menu-item-text">{loom.name}</span>
                    {isActive && <Check size={13} />}
                  </button>
                  <button
                    type="button"
                    className="vl-menu-row-close"
                    title="重命名脉络"
                    onClick={(e) => {
                      e.stopPropagation();
                      setSwitcherOpen(false);
                      setLoomName(loom.name);
                      setLoomDesc(loom.description);
                      setLoomDir(loom.dir);
                      setLoomModal({ mode: "edit", target: loom });
                    }}
                  >
                    <Pencil size={11} />
                  </button>
                  {registry.looms.length > 1 && (
                    <button
                      type="button"
                      className="vl-menu-row-close"
                      title="移出列表（保留本地文件）"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (window.confirm(`确定将脉络「${loom.name}」移出列表吗？（本地文件夹保留不删除）`)) {
                          void onRemoveLoom(loom.id);
                        }
                      }}
                    >
                      <X size={12} />
                    </button>
                  )}
                </div>
              );
            })}
            <div className="vl-menu-sep" />
            <button
              type="button"
              className="vl-menu-item"
              onClick={() => {
                setSwitcherOpen(false);
                setLoomName("");
                setLoomDesc("");
                setLoomDir("");
                setLoomModal({ mode: "create" });
              }}
            >
              <Plus size={14} />
              <span>新建脉络…</span>
            </button>
          </div>
        )}
      </div>

      {!enabled ? (
        <p className="vl-sidebar-note" style={{ marginTop: 4 }}>
          开启后可在这里切换脉络、创建和查找专题。
        </p>
      ) : (
        <>
          <nav className="vl-context-nav">
            <button
              type="button"
              className="vl-nav-row"
              aria-current={selectedRelPath === LOOM_OVERVIEW_PATH ? "page" : undefined}
              onClick={() => onSelectFile(LOOM_OVERVIEW_PATH)}
            >
              <LayoutDashboard size={15} />
              <span className="vl-nav-label-flex">
                <span>脉络总览</span>
              </span>
            </button>
            <button
              type="button"
              className="vl-nav-row"
              aria-current={selectedRelPath === "SUMMARY.md" ? "page" : undefined}
              onClick={() => onSelectFile("SUMMARY.md")}
            >
              <BookOpen size={15} />
              <span className="vl-nav-label-flex">
                <span>L3 总纲</span>
                <small>SUMMARY.md</small>
              </span>
            </button>
            <button
              type="button"
              className="vl-nav-row"
              aria-current={selectedRelPath === "INDEX.md" ? "page" : undefined}
              onClick={() => onSelectFile("INDEX.md")}
            >
              <ListTree size={15} />
              <span className="vl-nav-label-flex">
                <span>L2 索引</span>
                <small>INDEX.md</small>
              </span>
            </button>
          </nav>

          <div className="vl-sidebar-section-heading loom-topic-nav-heading">
            <span>L1 专题 ({displayedHits ? displayedHits.length : filteredNotes.length})</span>
            <button type="button" className="vl-icon-button" aria-label="新建专题" title="新建专题"
              aria-expanded={creatingNote} onClick={() => setCreatingNote((open) => !open)}>
              <Plus size={15} />
            </button>
          </div>

          {creatingNote && (
            <div className="loom-create-box">
              <input
                className="text-input mm-input"
                aria-label="专题名称"
                placeholder="专题名称"
                value={newNoteTitle}
                onChange={(e) => { setCreateNoteError(null); setNewNoteTitle(e.target.value); }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) void submitCreateNote();
                  if (e.key === "Escape") setCreatingNote(false);
                }}
                autoFocus
              />
              {createNoteError && <div role="alert" className="error-banner">{createNoteError}</div>}
              <input
                className="text-input mm-input"
                aria-label="专题标签"
                placeholder="标签（可选，逗号分隔）"
                value={newNoteTags}
                onChange={(e) => setNewNoteTags(e.target.value)}
              />
              <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
                <button
                  type="button"
                  className="btn-ghost mm-tool-btn"
                  onClick={() => setCreatingNote(false)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="btn-primary mm-tool-btn"
                  disabled={!newNoteTitle.trim()}
                  onClick={() => void submitCreateNote()}
                >
                  创建
                </button>
              </div>
            </div>
          )}

          <div className="vl-sidebar-search" style={{ margin: "0 2px 6px" }}>
            <Search size={12} className="vl-search-icon" />
            <input
              className="vl-search-input"
              style={{ height: 28, fontSize: 12 }}
              aria-label="检索专题、正文或标签"
              placeholder="检索专题、正文或标签…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="vl-search-clear"
                aria-label="清除检索"
                onClick={() => setSearchQuery("")}
              >
                <X size={11} />
              </button>
            )}
          </div>

          {topTags.length > 0 && (
            <div className="loom-tag-filter-row">
              {topTags.map(([tag, count]) => (
                <button
                  key={tag}
                  type="button"
                  className={`loom-tag-pill ${selectedTag === tag ? "active" : ""}`}
                  aria-pressed={selectedTag === tag}
                  onClick={() => setSelectedTag((cur) => (cur === tag ? null : tag))}
                >
                  #{tag}
                  <span>{count}</span>
                </button>
              ))}
            </div>
          )}

          <div className="vl-session-list">
            {displayedHits ? (
              displayedHits.length === 0 ? (
                <p className="vl-sidebar-empty">未搜到匹配的专题正文</p>
              ) : (
                displayedHits.map((hit) => {
                  const isSelected = selectedRelPath === hit.relativePath;
                  return (
                    <div
                      className={`loom-note-row ${isSelected ? "active" : ""}`}
                      key={hit.slug}
                    >
                      <button
                        type="button"
                        className="loom-note-open"
                        aria-current={isSelected ? "page" : undefined}
                        onClick={() => onSelectFile(hit.relativePath)}
                      >
                        <FileText size={13} style={{ flexShrink: 0, marginTop: 2 }} />
                        <span className="loom-note-meta">
                          <strong>{hit.title}</strong>
                          <small className="loom-hit-snippet">{hit.snippet || hit.updatedAt}</small>
                        </span>
                      </button>
                    </div>
                  );
                })
              )
            ) : filteredNotes.length === 0 ? (
              <p className="vl-sidebar-empty">暂无匹配专题</p>
            ) : (
              filteredNotes.map((note) => {
                const isSelected = selectedRelPath === note.relativePath;
                return (
                  <div
                    className={`loom-note-row ${isSelected ? "active" : ""}`}
                    key={note.slug}
                  >
                    <button
                      type="button"
                      className="loom-note-open"
                      aria-current={isSelected ? "page" : undefined}
                      onClick={() => onSelectFile(note.relativePath)}
                    >
                      <FileText size={13} style={{ flexShrink: 0, marginTop: 2 }} />
                      <span className="loom-note-meta">
                        <strong>{note.title}</strong>
                        <small>
                          {note.updatedAt}
                          {note.tags.length > 0 ? ` · ${note.tags.slice(0, 2).map((t) => `#${t}`).join(" ")}` : ""}
                        </small>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="loom-note-del"
                      title="移至废纸篓"
                      onClick={() => {
                        if (window.confirm(`确定将专题「${note.title}」移至废纸篓吗？`)) {
                          void onDeleteNote(note.slug, note.relativePath);
                        }
                      }}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </>
      )}

      {/* Create / Edit Loom Profile Dialog */}
      <Dialog.Root open={loomModal !== null} onOpenChange={(o) => !o && setLoomModal(null)}>
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content className="vl-dialog-content">
            <Dialog.Title className="vl-dialog-title">
              {loomModal?.mode === "create" ? "新建脉络" : "编辑脉络信息"}
            </Dialog.Title>
            <Dialog.Description className="vl-dialog-desc">
              每个脉络对应独立的开放本地文件夹（包含自己的 L3 总纲、L2 索引与 L1 专题）。
            </Dialog.Description>

            <div className="sched-field">
              <label className="sched-label">脉络名称（必填）</label>
              <input
                className="text-input"
                autoFocus
                placeholder="例如：工作脉络 / 投资研究 / 某重点客户"
                value={loomName}
                onChange={(e) => setLoomName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && loomName.trim()) void submitLoomModal();
                }}
              />
            </div>

            <div className="sched-field">
              <label className="sched-label">用途说明（可选）</label>
              <input
                className="text-input"
                placeholder="简要说明这个脉络记录什么领域"
                value={loomDesc}
                onChange={(e) => setLoomDesc(e.target.value)}
              />
            </div>

            {loomModal?.mode === "create" && (
              <div className="sched-field">
                <label className="sched-label">存储目录（可选，留空自动在默认目录下创建子文件夹）</label>
                <div style={{ display: "flex", gap: 6 }}>
                  <input
                    className="text-input"
                    style={{ fontFamily: "var(--mono)", fontSize: 12 }}
                    placeholder="自动创建于 ~/Documents/VeloomLoom/looms/..."
                    value={loomDir}
                    onChange={(e) => setLoomDir(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn-ghost"
                    style={{ flexShrink: 0 }}
                    onClick={async () => {
                      const picked = await window.veloom.loom.pickNewLoomDir();
                      if (picked) setLoomDir(picked);
                    }}
                  >
                    <FolderOpen size={13} />
                    <span>选择</span>
                  </button>
                </div>
              </div>
            )}

            <div className="vl-dialog-footer">
              <button type="button" className="btn-ghost" onClick={() => setLoomModal(null)}>
                取消
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={!loomName.trim()}
                onClick={() => void submitLoomModal()}
              >
                {loomModal?.mode === "create" ? "创建并切换" : "保存"}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </aside>
  );
}
