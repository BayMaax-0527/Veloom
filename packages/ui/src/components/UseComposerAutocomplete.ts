import { expandPromptTemplate, type PromptTemplateItem } from "@veloom/shared/PromptTemplates.js";
import type {
  AvailableCommandItem,
  EnterKeyMode,
  PromptAttachment,
  SkillInfo,
} from "@veloom/shared/Types.js";
import type React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { isImeComposing } from "../app/ImeGuard.js";
import {
  attachmentDedupKey,
  buildMentionOptions,
  buildSlashOptions,
  detectAtTrigger,
  detectSlashTrigger,
  extractExplicitSelectionFromAttachments,
  formatSessionReferenceToken,
  type MentionCandidateGroups,
  type MentionOption,
  normalizeSlashCommandKey,
  resolveDirectTemplateEnter,
  type SlashOption,
  type TemplateUndoSnapshot,
} from "./ComposerHelpers.js";
import { useReplaySearch } from "./ReplayMenu.js";

export interface UseComposerAutocompleteParams {
  value: string;
  onChange: (value: string, replay?: import("@veloom/shared/Replication.js").ReplaySelection) => void;
  draftScopeKey?: string;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  attachments: PromptAttachment[];
  onChangeAttachments: (next: PromptAttachment[]) => void;
  projectName: string | null;
  mentionCandidates: MentionCandidateGroups;
  providerPluginSkillNames: string[];
  availableCommands: AvailableCommandItem[];
  skills: SkillInfo[];
  promptTemplates: readonly PromptTemplateItem[];
  enterKeyMode: EnterKeyMode;
  isStreaming: boolean;
  canSend: boolean;
  canQueue: boolean;
  busySubmitMode?: "steer" | "queue";
  isSpeechRecording: boolean;
  onCancelSpeech: () => void;
  onSend: () => void;
  onQueueSend?: (modeOverride?: "steer" | "queue") => void;
}

export function useComposerAutocomplete({
  value,
  onChange,
  draftScopeKey,
  textareaRef,
  attachments,
  onChangeAttachments,
  projectName,
  mentionCandidates,
  providerPluginSkillNames,
  availableCommands,
  skills,
  promptTemplates,
  enterKeyMode,
  isStreaming,
  canSend,
  canQueue,
  busySubmitMode,
  isSpeechRecording,
  onCancelSpeech,
  onSend,
  onQueueSend,
}: UseComposerAutocompleteParams) {
  const templateUndoRef = useRef<TemplateUndoSnapshot | null>(null);
  const [caretPos, setCaretPos] = useState(0);
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [popoverDismissed, setPopoverDismissed] = useState(false);

  const atTrigger = useMemo(
    () => (popoverDismissed ? null : detectAtTrigger(value, caretPos)),
    [value, caretPos, popoverDismissed]
  );
  const slashTrigger = useMemo(
    () => (popoverDismissed || atTrigger ? null : detectSlashTrigger(value, caretPos, skills)),
    [value, caretPos, popoverDismissed, atTrigger, skills]
  );

  const mentionOptions = useMemo<MentionOption[]>(
    () => (atTrigger ? buildMentionOptions(atTrigger.query, mentionCandidates) : []),
    [atTrigger, mentionCandidates]
  );

  const search = useReplaySearch(slashTrigger?.query, skills);
  const slashOptions = useMemo<SlashOption[]>(
    () =>
      slashTrigger
        ? buildSlashOptions(
            slashTrigger.query,
            availableCommands,
            skills,
            providerPluginSkillNames,
            promptTemplates,
            search
          )
        : [],
    [slashTrigger, availableCommands, skills, providerPluginSkillNames, promptTemplates, search]
  );

  const slashConflictKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const cmd of availableCommands) {
      const k = normalizeSlashCommandKey(cmd.name);
      if (k) keys.add(k);
    }
    for (const sk of skills) {
      const k = normalizeSlashCommandKey(sk.name);
      if (k) keys.add(k);
    }
    for (const name of providerPluginSkillNames) {
      const k = normalizeSlashCommandKey(name);
      if (k) keys.add(k);
    }
    return keys;
  }, [availableCommands, skills, providerPluginSkillNames]);

  const activePopoverMode: "at" | "slash" | null = atTrigger ? "at" : slashTrigger ? "slash" : null;
  const activeListLen = activePopoverMode === "at" ? mentionOptions.length : slashOptions.length;
  const clampedHighlightIdx = activeListLen > 0 ? Math.min(highlightIdx, activeListLen - 1) : 0;

  useEffect(() => {
    setHighlightIdx(0);
  }, [activePopoverMode, atTrigger?.query, slashTrigger?.query]);

  useEffect(() => {
    if (activeListLen === 0) {
      if (highlightIdx !== 0) setHighlightIdx(0);
    } else if (highlightIdx >= activeListLen) {
      setHighlightIdx(activeListLen - 1);
    }
  }, [activeListLen, highlightIdx]);

  function handleSelectMention(opt: MentionOption) {
    if (!atTrigger) return;
    const before = value.slice(0, atTrigger.start);
    const after = value.slice(caretPos);

    if (opt.kind === "session_ref" && opt.sessionId) {
      const token = formatSessionReferenceToken(opt.name, opt.sessionId);
      const trailingSpace = after.length === 0 || !/^\s/.test(after) ? " " : "";
      const insertion = `${token}${trailingSpace}`;
      const nextText = `${before}${insertion}${after}`;
      const nextCaret = before.length + insertion.length;
      onChange(nextText);
      setCaretPos(nextCaret);
      requestAnimationFrame(() => {
        textareaRef.current?.focus();
        textareaRef.current?.setSelectionRange(nextCaret, nextCaret);
      });
      return;
    }

    const nextText = `${before}${after}`;
    onChange(nextText);

    if (opt.kind === "session_ref") return;

    const nextAttachment: PromptAttachment = {
      id: opt.id,
      kind: opt.kind,
      name: opt.name,
      path: opt.path,
      relativePath: opt.relativePath,
      sessionId: opt.sessionId,
      pluginId: opt.pluginId,
      sourceLabel: opt.sourceLabel,
      library: opt.library,
      previewText: opt.previewText,
      isDirectory: opt.isDirectory,
    };
    const nextKey = attachmentDedupKey(nextAttachment);
    const exists = attachments.some((a) => attachmentDedupKey(a) === nextKey);
    if (!exists) {
      onChangeAttachments([...attachments, nextAttachment]);
    }
    setCaretPos(before.length);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(before.length, before.length);
    });
  }

  function applyExpandedTemplate(template: PromptTemplateItem, trailingText: string) {
    const expanded = expandPromptTemplate(template, {
      trailingText,
      projectName,
      explicitSelection: extractExplicitSelectionFromAttachments(attachments),
    });
    templateUndoRef.current = {
      scopeKey: draftScopeKey ?? "__default__",
      expandedText: expanded.text,
      previousText: value,
      previousCaret: caretPos,
    };
    onChange(expanded.text);
    setCaretPos(expanded.selectionStart);
    setPopoverDismissed(true);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(expanded.selectionStart, expanded.selectionEnd);
    });
  }

  const bypassedConflictTriggerRef = useRef<string | null>(null);

  function handleSelectSlash(opt: SlashOption) {
    if (opt.category === "template" && opt.template) {
      bypassedConflictTriggerRef.current = null;
      applyExpandedTemplate(opt.template, value.slice(caretPos));
      return;
    }
    bypassedConflictTriggerRef.current = opt.name.toLowerCase();
    const after = value.slice(opt.replayEnd ?? caretPos).trimStart();
    const nextText = after ? `/${opt.name} ${after}` : `/${opt.name} `;
    const nextCaret = `/${opt.name} `.length;
    if (opt.replay) onChange(nextText, opt.replay);
    else onChange(nextText);
    setCaretPos(nextCaret);
    setPopoverDismissed(opt.name !== "replay");
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(nextCaret, nextCaret);
    });
  }

  function triggerShortcutPrefix(prefix: "@" | "/") {
    setPopoverDismissed(false);
    const el = textareaRef.current;
    if (prefix === "/") {
      const next = value.startsWith("/") ? value : `/${value}`;
      onChange(next);
      setCaretPos(1);
      requestAnimationFrame(() => {
        el?.focus();
        el?.setSelectionRange(1, 1);
      });
      return;
    }
    const pos = el?.selectionStart ?? value.length;
    const needsSpace = pos > 0 && !/\s/.test(value[pos - 1]);
    const insert = needsSpace ? " @" : "@";
    const next = `${value.slice(0, pos)}${insert}${value.slice(pos)}`;
    const nextCaret = pos + insert.length;
    onChange(next);
    setCaretPos(nextCaret);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(nextCaret, nextCaret);
    });
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (isImeComposing(e)) return;

    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "z") {
      const snap = templateUndoRef.current;
      const scope = draftScopeKey ?? "__default__";
      if (snap && snap.scopeKey === scope && value === snap.expandedText) {
        e.preventDefault();
        templateUndoRef.current = null;
        onChange(snap.previousText);
        setCaretPos(snap.previousCaret);
        requestAnimationFrame(() => {
          textareaRef.current?.focus();
          textareaRef.current?.setSelectionRange(snap.previousCaret, snap.previousCaret);
        });
        return;
      }
    }

    if (activePopoverMode) {
      const listLen = activePopoverMode === "at" ? mentionOptions.length : slashOptions.length;
      if (listLen > 0) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setHighlightIdx((i) => (Math.min(i, listLen - 1) + 1) % listLen);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setHighlightIdx((i) => (Math.min(i, listLen - 1) - 1 + listLen) % listLen);
          return;
        }
        if (e.key === "Enter" || e.key === "Tab") {
          e.preventDefault();
          const safeIdx = Math.min(highlightIdx, listLen - 1);
          if (activePopoverMode === "at") {
            const picked = mentionOptions[safeIdx];
            if (picked) handleSelectMention(picked);
          } else {
            const picked = slashOptions[safeIdx];
            if (picked) handleSelectSlash(picked);
          }
          return;
        }
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setPopoverDismissed(true);
        return;
      }
    }

    if (e.key === "Escape" && isSpeechRecording) {
      e.preventDefault();
      e.stopPropagation();
      onCancelSpeech();
      return;
    }

    if (e.key === "Enter") {
      const isModEnter = (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey;
      const isShiftEnter = e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey;
      const isAltEnter = e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey;
      const isPlainEnter = !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
      const matchesSubmitModifier = enterKeyMode === "cmd_enter" ? isModEnter : isPlainEnter;
      if (matchesSubmitModifier) {
        const direct = resolveDirectTemplateEnter(value, promptTemplates, slashConflictKeys);
        if (direct.kind === "expand") {
          e.preventDefault();
          applyExpandedTemplate(direct.template, direct.trailing);
          return;
        }
        if (direct.kind === "conflict") {
          const leading = /^\/([a-z0-9_-]+)/i.exec(value.trimStart());
          const trigger = leading?.[1]?.toLowerCase() ?? null;
          const bypassed = Boolean(trigger && bypassedConflictTriggerRef.current === trigger);
          const hasTrailingArgs = value.slice(direct.tokenEnd).trim().length > 0;
          if (!bypassed && !hasTrailingArgs) {
            e.preventDefault();
            setPopoverDismissed(false);
            setCaretPos(direct.tokenEnd);
            requestAnimationFrame(() => {
              textareaRef.current?.focus();
              textareaRef.current?.setSelectionRange(direct.tokenEnd, direct.tokenEnd);
            });
            return;
          }
        }
      }
      if (isStreaming) {
        if (busySubmitMode === "queue") {
          // Keep Shift+Enter as newline in queue mode; bind immediate steer to Mod/Alt+Enter.
          if ((enterKeyMode === "enter" && isModEnter) || isAltEnter) {
            if (canQueue) {
              e.preventDefault();
              onQueueSend?.("steer");
            }
            return;
          }
          if (isShiftEnter && enterKeyMode === "cmd_enter") {
            return;
          }
          if (matchesSubmitModifier) {
            e.preventDefault();
            if (canQueue) onQueueSend?.("queue");
          }
          return;
        }
        if (matchesSubmitModifier) {
          e.preventDefault();
          if (canQueue) onQueueSend?.("steer");
        }
        return;
      }
      if (matchesSubmitModifier) {
        e.preventDefault();
        if (canSend) {
          onSend();
        }
      }
    }
  }

  return {
    atTrigger,
    activePopoverMode,
    mentionOptions,
    slashOptions,
    highlightIdx: clampedHighlightIdx,
    setHighlightIdx,
    setCaretPos,
    setPopoverDismissed,
    handleSelectMention,
    handleSelectSlash,
    triggerShortcutPrefix,
    handleKeyDown,
  };
}
