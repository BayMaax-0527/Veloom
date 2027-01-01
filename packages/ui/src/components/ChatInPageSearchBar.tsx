import type { MessageRecord } from "@veloom/shared";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";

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
  const { t } = useT();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [debouncedQuery, setDebouncedQuery] = useState(query);
  useEffect(() => {
    if (!open || !query.trim()) {
      setDebouncedQuery("");
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedQuery(query);
    }, 120);
    return () => window.clearTimeout(timer);
  }, [open, query]);
  const matchedIds = useMemo(
    () => findMatchingChatMessageIds(messages, debouncedQuery),
    [messages, debouncedQuery]
  );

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
    <div className="vl-chat-find-bar" role="search" aria-label={t("cm.find.barAria")}>
      <Search size={14} className="vl-chat-find-icon" aria-hidden="true" />
      <input
        ref={inputRef}
        type="text"
        className="vl-chat-find-input"
        placeholder={t("cm.find.placeholder")}
        aria-label={t("cm.find.barAria")}
        value={query}
        onChange={(e) => {
          onChangeQuery(e.target.value);
          onChangeActiveIndex(0);
        }}
        onKeyDown={(e) => {
          if (isImeComposing(e)) return;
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
            : t("cm.find.noResults")
          : ""}
      </span>
      <button
        type="button"
        className="icon-btn-sm"
        title={t("cm.find.prevTitle")}
        aria-label={t("cm.find.prevAria")}
        disabled={matchedIds.length === 0}
        onClick={() => step(-1)}
      >
        <ChevronUp size={14} />
      </button>
      <button
        type="button"
        className="icon-btn-sm"
        title={t("cm.find.nextTitle")}
        aria-label={t("cm.find.nextAria")}
        disabled={matchedIds.length === 0}
        onClick={() => step(1)}
      >
        <ChevronDown size={14} />
      </button>
      <button
        type="button"
        className="icon-btn-sm"
        title={t("cm.find.closeTitle")}
        aria-label={t("cm.find.closeAria")}
        onClick={onClose}
      >
        <X size={14} />
      </button>
    </div>
  );
}
