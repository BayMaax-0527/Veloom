import type { PromptTemplateItem } from "@veloom/shared";
import type React from "react";
import { isImeComposing } from "../app/ImeGuard.js";
import { resolveDirectTemplateEnter } from "./ComposerHelpers.js";

export interface LoomiTemplateUndoSnapshot {
  scopeKey: string;
  previousText: string;
  previousCaret: number;
  expandedText: string;
}

export interface LoomiComposerKeyDownContext<TItem> {
  e: React.KeyboardEvent<HTMLTextAreaElement>;
  scopeKey: string;
  input: string;
  setInput: (value: string) => void;
  setCaretPos: (pos: number) => void;
  areaRef: React.RefObject<HTMLTextAreaElement | null>;
  templateUndoRef: React.MutableRefObject<LoomiTemplateUndoSnapshot | null>;
  menuKind: string | null;
  menuItems: readonly TItem[];
  menuIndex: number;
  setMenuIndex: React.Dispatch<React.SetStateAction<number>>;
  setMenuDismissed: (dismissed: boolean) => void;
  applyMenuItem: (item: TItem) => void;
  chat: boolean;
  enterKeyMode: "enter" | "cmd_enter";
  promptTemplates: readonly PromptTemplateItem[];
  conflictKeys: ReadonlySet<string>;
  bypassedConflictTrigger?: string | null;
  expandTemplateIntoDraft: (template: PromptTemplateItem, trailing: string) => void;
  onSend: () => void | Promise<void>;
}

export function handleLoomiComposerKeyDown<TItem>(ctx: LoomiComposerKeyDownContext<TItem>): void {
  const { e } = ctx;
  if (isImeComposing(e)) return;

  if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "z") {
    const snap = ctx.templateUndoRef.current;
    if (snap && snap.scopeKey === ctx.scopeKey && ctx.input === snap.expandedText) {
      e.preventDefault();
      ctx.templateUndoRef.current = null;
      ctx.setInput(snap.previousText);
      ctx.setCaretPos(snap.previousCaret);
      requestAnimationFrame(() => {
        const el = ctx.areaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(snap.previousCaret, snap.previousCaret);
        }
      });
      return;
    }
  }

  if (ctx.menuKind && ctx.menuItems.length > 0) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      ctx.setMenuIndex((idx) => (idx + 1) % ctx.menuItems.length);
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      ctx.setMenuIndex((idx) => (idx - 1 + ctx.menuItems.length) % ctx.menuItems.length);
      return;
    }
    if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      const chosen = ctx.menuItems[ctx.menuIndex];
      if (chosen) ctx.applyMenuItem(chosen);
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      ctx.setMenuDismissed(true);
      return;
    }
  }

  const isSubmitShortcut =
    ctx.enterKeyMode === "cmd_enter"
      ? e.key === "Enter" && !e.shiftKey && !e.altKey && (e.metaKey || e.ctrlKey)
      : e.key === "Enter" && !e.shiftKey && !e.altKey;

  if (ctx.chat && isSubmitShortcut) {
    const direct = resolveDirectTemplateEnter(ctx.input, ctx.promptTemplates, ctx.conflictKeys);
    if (direct.kind === "expand") {
      e.preventDefault();
      ctx.expandTemplateIntoDraft(direct.template, direct.trailing);
      return;
    }
    if (direct.kind === "conflict") {
      const leading = /^\/([a-z0-9_-]+)/i.exec(ctx.input.trimStart());
      const trigger = leading?.[1]?.toLowerCase() ?? null;
      const bypassed = Boolean(trigger && ctx.bypassedConflictTrigger === trigger);
      const hasTrailingArgs = ctx.input.slice(direct.tokenEnd).trim().length > 0;
      if (!bypassed && !hasTrailingArgs) {
        e.preventDefault();
        ctx.setMenuDismissed(false);
        ctx.setCaretPos(direct.tokenEnd);
        requestAnimationFrame(() => {
          const el = ctx.areaRef.current;
          if (el) {
            el.focus();
            el.setSelectionRange(direct.tokenEnd, direct.tokenEnd);
          }
        });
        return;
      }
    }
  }

  if (isSubmitShortcut) {
    e.preventDefault();
    void ctx.onSend();
  }
}
