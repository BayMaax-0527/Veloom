import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  BarChart3,
  Blocks,
  CheckSquare,
  Clock,
  FileText,
  FolderOpen,
  Inbox,
  Layers,
  MessageSquare,
  Moon,
  Plus,
  Search,
  Settings,
  Sun,
} from "lucide-react";
import type { GlobalSearchItem } from "../../../shared/src/Types.js";

export interface PaletteAction {
  id: string;
  label: string;
  subtitle: string;
  keywords: string;
  icon: "new-chat" | "space" | "loom" | "schedules" | "plugins" | "usage" | "settings" | "theme";
  onRun: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  projectId: string | null;
  projectName?: string;
  loomName?: string;
  theme: "light" | "dark";
  actions: PaletteAction[];
  onOpenSearchItem: (item: GlobalSearchItem, query: string) => void;
}

type PaletteEntry =
  | { kind: "action"; id: string; action: PaletteAction }
  | { kind: "search"; id: string; item: GlobalSearchItem };

function resultGroup(entry: PaletteEntry) {
  if (entry.kind === "action") return "快捷动作";
  if (entry.item.kind === "todo") return "决策待办";
  if (entry.item.kind === "file") return "工作区文件";
  if (entry.item.kind === "loom_note") return "个人脉络";
  if (entry.item.kind === "quick_inbox") return "快速收集";
  return "历史对话";
}

function ActionIcon({ icon, theme }: { icon: PaletteAction["icon"]; theme: "light" | "dark" }) {
  switch (icon) {
    case "new-chat":
      return <Plus size={14} />;
    case "space":
      return <FolderOpen size={14} />;
    case "loom":
      return <Layers size={14} />;
    case "schedules":
      return <Clock size={14} />;
    case "plugins":
      return <Blocks size={14} />;
    case "usage":
      return <BarChart3 size={14} />;
    case "settings":
      return <Settings size={14} />;
    case "theme":
      return theme === "light" ? <Moon size={14} /> : <Sun size={14} />;
  }
}

export function CommandPalette({
  open,
  onClose,
  projectId,
  projectName,
  loomName,
  theme,
  actions,
  onOpenSearchItem,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [searchItems, setSearchItems] = useState<GlobalSearchItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIndex(0);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setSearchItems([]);
    setLoading(true);
    const timer = window.setTimeout(() => {
      void window.veloom.search
        .global(projectId, query)
        .then((items) => {
          if (!cancelled) setSearchItems(items);
        })
        .catch(() => {
          if (!cancelled) setSearchItems([]);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, query ? 90 : 0);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, projectId, loomName, query]);

  const entries = useMemo<PaletteEntry[]>(() => {
    const q = query.trim().toLowerCase();
    const matchedActions = actions.filter(
      (a) =>
        !q ||
        a.label.toLowerCase().includes(q) ||
        a.subtitle.toLowerCase().includes(q) ||
        a.keywords.toLowerCase().includes(q)
    );
    const ordered = (["todo", "message", "session", "file", "loom_note", "quick_inbox"] as const)
      .flatMap(kind => searchItems.filter(item => item.kind === kind));
    return [
      ...ordered.map(item => ({ kind: "search" as const, id: item.id, item })),
      ...matchedActions.map(action => ({ kind: "action" as const, id: "act:" + action.id, action })),
    ];
  }, [actions, query, searchItems]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, entries.length]);

  useEffect(() => {
    if (open) document.getElementById("palette-result-" + activeIndex)?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex, entries.length]);

  if (!open) return null;

  function runEntry(entry: PaletteEntry) {
    onClose();
    if (entry.kind === "action") {
      entry.action.onRun();
    } else {
      onOpenSearchItem(entry.item, query.trim());
    }
  }

  return (
    <div className="cmdk-backdrop" onMouseDown={onClose}>
      <div
        className="cmdk-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="全局搜索与命令面板"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="cmdk-input-row">
          <Search size={15} className="cmdk-search-icon" />
          <input
            role="combobox"
            aria-label="搜索工作台"
            aria-expanded="true"
            aria-controls="palette-results"
            aria-activedescendant={entries.length ? "palette-result-" + activeIndex : undefined}
            ref={inputRef}
            className="cmdk-input"
            placeholder="搜索待办、历史对话、工作区文档、个人脉络或执行快捷动作…"
            value={query}
            onChange={e => {
              setQuery(e.target.value);
              setActiveIndex(0);
              setSearchItems([]);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Escape") {
                e.preventDefault();
                onClose();
                return;
              }
              if (e.key === "ArrowDown" && entries.length > 0) {
                e.preventDefault();
                setActiveIndex((i) => (i + 1) % entries.length);
                return;
              }
              if (e.key === "ArrowUp" && entries.length > 0) {
                e.preventDefault();
                setActiveIndex((i) => (i - 1 + entries.length) % entries.length);
                return;
              }
              if (e.key === "Enter" && entries.length > 0) {
                e.preventDefault();
                const picked = entries[activeIndex];
                if (picked) runEntry(picked);
              }
            }}
          />
          <kbd className="cmdk-kbd">Esc</kbd>
        </div>

        <div className="cmdk-scope">
          {projectName ? `工作区 · ${projectName}` : "全局对话"}
          <span>个人脉络 · 待办与文档</span>
        </div>
        <div className="cmdk-list" role="listbox" aria-label="搜索结果" id="palette-results">
          {entries.length === 0 ? (
            <div className="cmdk-empty">{loading ? "检索中…" : "未找到匹配的对话、文档或命令"}</div>
          ) : (
            entries.map((entry, idx) => {
              const isSelected = idx === activeIndex;
              const item = entry.kind === "search" ? entry.item : null;
              const action = entry.kind === "action" ? entry.action : null;
              const group = resultGroup(entry);
              return (
                <React.Fragment key={entry.id}>
                  {(idx === 0 || resultGroup(entries[idx - 1]) !== group) && <div className="cmdk-group" role="presentation">{group}</div>}
                  <button
                    id={"palette-result-" + idx}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    tabIndex={-1}
                    className={`cmdk-item ${isSelected ? "active" : ""}`}
                    onMouseMove={() => setActiveIndex(idx)}
                    onClick={() => runEntry(entry)}
                  >
                    <span className="cmdk-item-icon">
                      {action ? (
                        <ActionIcon icon={action.icon} theme={theme} />
                      ) : item?.kind === "todo" ? (
                        <CheckSquare size={14} />
                      ) : item?.kind === "quick_inbox" ? (
                        <Inbox size={14} />
                      ) : item?.kind === "file" ? (
                        <FileText size={14} />
                      ) : item?.kind === "loom_note" ? (
                        <Layers size={14} />
                      ) : (
                        <MessageSquare size={14} />
                      )}
                    </span>
                    <span className="cmdk-item-texts">
                      <span className="cmdk-item-title">{action?.label ?? item?.title}</span>
                      <span className="cmdk-item-sub">{action?.subtitle ?? item?.subtitle}</span>
                      {item?.snippet && <span className="cmdk-item-snippet">{item.snippet}</span>}
                    </span>
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>

        <div className="cmdk-footer">
          <span>↑↓ 选择 · Enter 打开 · ⌘K 随时呼出</span>
        </div>
      </div>
    </div>
  );
}
