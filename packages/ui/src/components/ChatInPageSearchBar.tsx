import { useEffect, useMemo, useRef } from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import type { MessageRecord } from "../../../shared/src/Types.js";

export interface ChatInPageSearchBarProps {
  open: boolean;
  query: string;
  activeIndex: number;
  messages: MessageRecord[];
  onChangeQuery: (query: string) => void;
  onChangeActiveIndex: (index: number) => void;
  onClose: () => void;
  onJumpToMessage: (messageId: string) => void;
}

export function findMatchingChatMessageIds(messages: MessageRecord[], rawQuery: string): string[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return [];
  const ids: string[] = [];
  for (const m of messages) {
    const content = (m.content || "").toLowerCase();
    const thought = (m.thought || "").toLowerCase();
    const attText = (m.attachments ?? [])
      .map((a) => `${a.name} ${a.previewText ?? ""}`)
      .join(" ")
      .toLowerCase();
    if (content.includes(q) || thought.includes(q) || attText.includes(q)) {
      ids.push(m.id);
    }
  }
  return ids;
}

export function ChatInPageSearchBar({
  open,
  query,
  activeIndex,
  messages,
  onChangeQuery,
  onChangeActiveIndex,
  onClose,
  onJumpToMessage,
}: ChatInPageSearchBarProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const matchedIds = useMemo(() => findMatchingChatMessageIds(messages, query), [messages, query]);

  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  }, [open]);

  useEffect(() => {
    if (!open || matchedIds.length === 0) return;
    const clamped = Math.min(Math.max(0, activeIndex), matchedIds.length - 1);
    if (clamped !== activeIndex) {
      onChangeActiveIndex(clamped);
      return;
    }
    onJumpToMessage(matchedIds[clamped]);
  }, [open, matchedIds, activeIndex, onChangeActiveIndex, onJumpToMessage]);

  if (!open) return null;

  const step = (delta: -1 | 1) => {
    if (matchedIds.length === 0) return;
    const next = (activeIndex + delta + matchedIds.length) % matchedIds.length;
    onChangeActiveIndex(next);
  };

  return (
    <div className="vl-chat-find-bar" role="search" aria-label="在当前对话中查找">
      <Search size={14} className="vl-chat-find-icon" aria-hidden="true" />
      <input
        ref={inputRef}
        type="text"
        className="vl-chat-find-input"
        placeholder="在当前对话中查找…"
        aria-label="在当前对话中查找"
        value={query}
        onChange={(e) => {
          onChangeQuery(e.target.value);
          onChangeActiveIndex(0);
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          } else if (e.key === "Enter") {
            e.preventDefault();
            step(e.shiftKey ? -1 : 1);
          }
        }}
      />
      <span className="vl-chat-find-count">
        {query.trim()
          ? matchedIds.length > 0
            ? `${Math.min(activeIndex + 1, matchedIds.length)} / ${matchedIds.length}`
            : "0 结果"
          : ""}
      </span>
      <button
        type="button"
        className="icon-btn-sm"
        title="上一处 (Shift+Enter)"
        aria-label="上一处"
        disabled={matchedIds.length === 0}
        onClick={() => step(-1)}
      >
        <ChevronUp size={14} />
      </button>
      <button
        type="button"
        className="icon-btn-sm"
        title="下一处 (Enter)"
        aria-label="下一处"
        disabled={matchedIds.length === 0}
        onClick={() => step(1)}
      >
        <ChevronDown size={14} />
      </button>
      <button
        type="button"
        className="icon-btn-sm"
        title="关闭查找 (Esc)"
        aria-label="关闭查找"
        onClick={onClose}
      >
        <X size={14} />
      </button>
    </div>
  );
}
