import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  BarChart3,
  Blocks,
  Clock,
  FileText,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Layers,
  MessageSquare,
  Moon,
  Plus,
  Search,
  Settings,
  Sun,
} from "lucide-react";
import type { GlobalSearchItem } from "../../../shared/src/types.js";

export interface PaletteAction {
  id: string;
  label: string;
  subtitle: string;
  keywords: string;
  icon: "new-chat" | "space" | "images" | "videos" | "loom" | "schedules" | "plugins" | "usage" | "settings" | "theme";
  onRun: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  projectId: string | null;
  theme: "light" | "dark";
  actions: PaletteAction[];
  onOpenSearchItem: (item: GlobalSearchItem) => void;
}

type PaletteEntry =
  | { kind: "action"; id: string; action: PaletteAction }
  | { kind: "search"; id: string; item: GlobalSearchItem };

function ActionIcon({ icon, theme }: { icon: PaletteAction["icon"]; theme: "light" | "dark" }) {
  switch (icon) {
    case "new-chat":
      return <Plus size={14} />;
    case "space":
      return <FolderOpen size={14} />;
    case "images":
      return <ImageIcon size={14} />;
    case "videos":
      return <Film size={14} />;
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
    const timer = window.setTimeout(() => {
      setLoading(true);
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
  }, [open, projectId, query]);

  const entries = useMemo<PaletteEntry[]>(() => {
    const q = query.trim().toLowerCase();
    const matchedActions = actions.filter(
      (a) =>
        !q ||
        a.label.toLowerCase().includes(q) ||
        a.subtitle.toLowerCase().includes(q) ||
        a.keywords.toLowerCase().includes(q)
    );
    const list: PaletteEntry[] = [
      ...searchItems.map((item) => ({ kind: "search" as const, id: item.id, item })),
      ...matchedActions.map((action) => ({ kind: "action" as const, id: `act:${action.id}`, action })),
    ];
    return list;
  }, [actions, query, searchItems]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, entries.length]);

  if (!open) return null;

  function runEntry(entry: PaletteEntry) {
    onClose();
    if (entry.kind === "action") {
      entry.action.onRun();
    } else {
      onOpenSearchItem(entry.item);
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
            ref={inputRef}
            className="cmdk-input"
            placeholder="搜索历史对话、空间文档、脉络笔记，或执行快捷动作…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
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

        <div className="cmdk-list">
          {entries.length === 0 ? (
            <div className="cmdk-empty">{loading ? "检索中…" : "未找到匹配的对话、文档或命令"}</div>
          ) : (
            entries.map((entry, idx) => {
              const isSelected = idx === activeIndex;
              if (entry.kind === "action") {
                return (
                  <button
                    key={entry.id}
                    type="button"
                    className={`cmdk-item ${isSelected ? "active" : ""}`}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => runEntry(entry)}
                  >
                    <span className="cmdk-item-icon">
                      <ActionIcon icon={entry.action.icon} theme={theme} />
                    </span>
                    <span className="cmdk-item-texts">
                      <span className="cmdk-item-title">{entry.action.label}</span>
                      <span className="cmdk-item-sub">{entry.action.subtitle}</span>
                    </span>
                    <span className="cmdk-item-tag">动作</span>
                  </button>
                );
              }

              const { item } = entry;
              return (
                <button
                  key={entry.id}
                  type="button"
                  className={`cmdk-item ${isSelected ? "active" : ""}`}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => runEntry(entry)}
                >
                  <span className="cmdk-item-icon">
                    {item.kind === "session" || item.kind === "message" ? (
                      <MessageSquare size={14} />
                    ) : item.kind === "loom_note" ? (
                      <Layers size={14} />
                    ) : (
                      <FileText size={14} />
                    )}
                  </span>
                  <span className="cmdk-item-texts">
                    <span className="cmdk-item-title">{item.title}</span>
                    <span className="cmdk-item-sub">{item.subtitle}</span>
                    {item.snippet && <span className="cmdk-item-snippet">{item.snippet}</span>}
                  </span>
                  <span className="cmdk-item-tag">
                    {item.kind === "message"
                      ? "消息"
                      : item.kind === "session"
                        ? "对话"
                        : item.kind === "loom_note"
                          ? "脉络"
                          : "空间"}
                  </span>
                </button>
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
