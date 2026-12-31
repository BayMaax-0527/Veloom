import { getLoomiDisplayName, modelSupportsVision } from "@veloom/shared";
import type { LiteView } from "@veloom/shared/LoomLite";
import { expandPromptTemplate, type PromptTemplateItem } from "@veloom/shared/PromptTemplates.js";
import { type ReplayItem, replaySelection } from "@veloom/shared/Replication.js";
import type { ExternalSelectionSnapshot } from "@veloom/shared/Types.js";
import { isPluginCompatibleWithEngine } from "@veloom/shared/Types.js";
import {
  ArrowUp,
  Check,
  ChevronDown,
  FileText,
  MessageSquareText,
  NotebookPen,
  Paperclip,
  X,
} from "lucide-react";
import { type MutableRefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import type { LoomiAttachment } from "../app/UseLoomiDrafts.js";
import type { AgentController } from "../app/UseProactiveAgent.js";
import { useVeloomClient } from "../services/VeloomClient.js";
import {
  computeNextQuickBarExpanded,
  detectAtTrigger,
  detectSlashTrigger,
  extractExplicitSelectionFromAttachments,
  normalizeSlashCommandKey,
  resolveDirectTemplateEnter,
  type TemplateUndoSnapshot,
} from "./ComposerHelpers.js";
import {
  buildExternalSelectionChatAttachment,
  buildExternalSelectionRecordText,
  buildExternalSelectionTodoTitle,
} from "./ExternalSelectionCard.js";
import { FileMenuButton } from "./FileActionMenu.js";
import { pushFloatingToast } from "./FloatingToast.js";
import { disposeImageAnnotateDraft } from "./ImageAnnotateTypes.js";
import styles from "./LoomiComposer.module.css";
import {
  attachFiles,
  isHeicImageFile,
  type LoomiComposerDrafts,
  readLoomiPastedImage as readImage,
  setFileRole,
  useLoomiReplicationInputs,
} from "./LoomiComposerAttachments.js";
import { LoomiComposerImageChip } from "./LoomiComposerImageChip.js";
import {
  buildLoomiComposerMenuItems,
  LoomiComposerMenu,
  type LoomiComposerMenuItem,
} from "./LoomiComposerMenu.js";
import { useLoomiModel } from "./LoomiModelChoice.js";
import type { LoomiProps } from "./ProactiveAgentView.js";
import { useReplaySearch } from "./ReplayMenu.js";
import replicationStyles from "./ReplicationComposer.module.css";
import { ReplicationRole } from "./ReplicationRole.js";
import { SelectionQuoteBar } from "./SelectionQuoteBar.js";
import { SpeechInlineOverlays, SpeechMicButton, SpeechVoiceCapsule } from "./SpeechVoiceBar.js";
import { SurfaceReferenceBar } from "./surface/SurfaceReferenceBar.js";
import { loomiScope, references, removeReferences, withReferences } from "./surface/SurfaceReferences.js";
import { useSpeechRecorder } from "./UseSpeechRecorder.js";

export { attachFiles };

type Conversation = LoomiComposerDrafts &
  Partial<
    Pick<
      AgentController,
      | "card"
      | "work"
      | "setBrief"
      | "create"
      | "setFilter"
      | "product"
      | "focus"
      | "chatPending"
      | "submittingChatKey"
      | "setSubmittingChatKey"
    >
  > &
  Pick<AgentController, "run">;
type ComposerProps = Pick<
  LoomiProps,
  "enterKeyMode" | "defaultDomain" | "project" | "loomiAppearance" | "promptTemplates"
> & {
  agent: Conversation;
  enabled: boolean;
  readsRecords?: boolean;
  models?: LiteView["models"];
  defaultProviderId?: string | null;
  defaultModelId?: string | null;
  skills?: ReplayItem[];
  supplement?: "replicate" | "replay";
  listProjectFiles?: () => Promise<Array<{ name: string; relativePath: string }>>;
  unavailable?: boolean;
  onSpeechActiveChange?: (active: boolean) => void;
  cancelSpeechRef?: MutableRefObject<(() => void) | null>;
  onPickingFilesChange?: (picking: boolean) => void;
  externalSelection?: ExternalSelectionSnapshot | null;
  onConsumeExternalSelection?: () => void;
};

export function LoomiComposer({
  agent,
  enabled,
  readsRecords,
  models,
  defaultProviderId,
  defaultModelId,
  skills: propSkills,
  supplement,
  promptTemplates = [],
  listProjectFiles,
  unavailable,
  defaultDomain,
  enterKeyMode,
  project,
  loomiAppearance,
  onSpeechActiveChange,
  cancelSpeechRef,
  onPickingFilesChange,
  externalSelection = null,
  onConsumeExternalSelection,
}: ComposerProps) {
  const { locale, t } = useT();
  const loomiName = getLoomiDisplayName(loomiAppearance);
  const { brief, card, work } = agent;
  const client = useVeloomClient();
  const { quickInbox } = client;
  const area = useRef<HTMLTextAreaElement>(null);
  const templateUndoRef = useRef<TemplateUndoSnapshot | null>(null);
  const { saving, setSaving, locked } = agent;
  const [reading, setReading] = useState(0);
  const [localSubmittingChatKey, setLocalSubmittingChatKey] = useState<string | null>(null);
  const submittingChatKey = agent.setSubmittingChatKey
    ? (agent.submittingChatKey ?? null)
    : localSubmittingChatKey;
  const setSubmittingChatKey = agent.setSubmittingChatKey ?? setLocalSubmittingChatKey;
  const [expanded, setExpanded] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [caretPos, setCaretPos] = useState(0);
  const [menuDismissed, setMenuDismissed] = useState(false);
  const [menuIndex, setMenuIndex] = useState(0);
  const [projectFiles, setProjectFiles] = useState<Array<{ name: string; relativePath: string }>>([]);
  const [loadedSkills, setLoadedSkills] = useState<ReplayItem[]>([]);
  const filesLoadedForRef = useRef<string | null>(null);
  const collapsedWidthRef = useRef<number>(0);
  const measureCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const { mode: current, key, draft } = agent.current(enabled);
  const submittingChat = submittingChatKey === key;
  const { text: input, attachments, copies } = draft;
  const { roles, fileLabel, ready } = useLoomiReplicationInputs(agent, enabled, project?.id, supplement);
  const paths = attachments.flatMap((item) => (item.kind === "file" ? [item.path] : []));
  const images = attachments.filter((item) => item.kind === "image");
  const chat = current === "chat",
    todo = current === "todo",
    record = current === "record";
  const focused = chat && (brief || agent.selection);
  const domain = (focused && agent.focusedDomain) || draft.domain || defaultDomain;
  const setDomain = (value: typeof domain) => {
    if (value !== domain) agent.edit(key, { domain: value });
  };
  const setInput = (text: string) => agent.edit(key, { text, domain });
  const remove = (item: LoomiAttachment) => {
    if (item.kind === "image") disposeImageAnnotateDraft(item.id);
    agent.edit(key, (prev) => ({
      attachments: prev.attachments.filter((a) => a.id !== item.id),
      copies: item.kind === "file" ? { ...prev.copies, [item.path]: "" } : prev.copies,
    }));
  };
  const chatBusy = Boolean(agent.chatPending || agent.pending === "chat");
  const pending = saving || (chat ? chatBusy : Boolean(agent.pending)) || (!!focused && !agent.focusedDomain);
  const speech = useSpeechRecorder({
    value: input,
    onChange: setInput,
    scopeKey: key,
    readScopedValue: (owner) => agent.read(owner).text,
    onChangeScopedValue: (owner, text) =>
      agent.edit(owner, (old) => ({ text, domain: old.domain ?? (owner === key ? domain : undefined) })),
    textareaRef: area,
    disabled: pending,
    onNotice: (message) => pushFloatingToast(message),
  });
  useEffect(() => {
    onSpeechActiveChange?.(speech.active);
  }, [speech.active, onSpeechActiveChange]);
  useEffect(() => {
    if (!cancelSpeechRef) return;
    cancelSpeechRef.current = () => {
      if (speech.active) void speech.cancel();
    };
    return () => {
      cancelSpeechRef.current = null;
    };
  }, [cancelSpeechRef, speech]);
  const busy = pending || speech.active || reading > 0;
  const loomiTaskKey = `loomi:${card?.id || work?.id || brief?.id || agent.product?.id || "general"}`;
  const model = useLoomiModel(
    models,
    busy,
    agent.setError,
    loomiName,
    defaultProviderId,
    defaultModelId,
    project?.id,
    loomiTaskKey,
    project?.path ?? project?.name ?? null
  );
  const effectiveModelId = model.choice?.modelId || defaultModelId || null;
  const atTrigger = useMemo(
    () => (chat && !menuDismissed && project ? detectAtTrigger(input, caretPos) : null),
    [chat, menuDismissed, project, input, caretPos]
  );
  const compatibleSkills = useMemo(() => {
    const source = propSkills ?? loadedSkills;
    return source.filter((skill) =>
      isPluginCompatibleWithEngine(
        skill.engineScope,
        model.choice?.providerId || defaultProviderId || "unknown"
      )
    );
  }, [propSkills, loadedSkills, model.choice?.providerId, defaultProviderId]);
  const slashTrigger =
    chat && !menuDismissed && !atTrigger ? detectSlashTrigger(input, caretPos, compatibleSkills) : null;
  const atMenuOpen = Boolean(atTrigger);
  const slashMenuOpen = Boolean(slashTrigger);
  useEffect(() => {
    if (!atMenuOpen || !project) return;
    if (filesLoadedForRef.current === project.path) return;
    let active = true;
    const loader = listProjectFiles
      ? listProjectFiles()
      : client.files?.listProjectFiles?.(project.path, false)?.then((list) =>
          list
            .filter((entry) => !entry.isDirectory)
            .slice(0, 160)
            .map((entry) => ({ name: entry.name, relativePath: entry.relativePath }))
        );
    void Promise.resolve(loader)
      .then((list) => {
        if (active && Array.isArray(list)) {
          filesLoadedForRef.current = project.path;
          setProjectFiles(list);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [atMenuOpen, project, listProjectFiles, client.files]);
  useEffect(() => {
    if (!slashMenuOpen || propSkills) return;
    let active = true;
    void Promise.resolve(client.extensions?.listSkills?.(project?.path))
      .then((list) => {
        if (active && Array.isArray(list)) {
          setLoadedSkills(list);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [slashMenuOpen, propSkills, project?.path, client.extensions]);
  const loomiConflictKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const sk of compatibleSkills) {
      if (sk.kind === "replication") continue;
      const k = normalizeSlashCommandKey(sk.name);
      if (k) keys.add(k);
    }
    return keys;
  }, [compatibleSkills]);

  const menuKind: "file" | "skill" | null = atTrigger ? "file" : slashTrigger ? "skill" : null;
  const search = useReplaySearch(slashTrigger?.query, compatibleSkills);
  const menuItems = buildLoomiComposerMenuItems({
    atTrigger,
    slashTrigger,
    projectFiles,
    compatibleSkills,
    promptTemplates,
    conflictKeys: loomiConflictKeys,
    search,
    locale,
  });
  useEffect(() => {
    setMenuIndex(0);
  }, [menuKind, atTrigger?.query, slashTrigger?.query]);

  function expandTemplateIntoDraft(template: PromptTemplateItem, trailingText: string) {
    const attachmentSelection = extractExplicitSelectionFromAttachments(attachments);
    const usedExternalSelection =
      !attachmentSelection && Boolean(externalSelection?.text) && template.body.includes("{{selection}}");
    const expanded = expandPromptTemplate(template, {
      trailingText,
      projectName: project?.name ?? null,
      explicitSelection: attachmentSelection ?? externalSelection?.text ?? null,
    });
    if (usedExternalSelection) onConsumeExternalSelection?.();
    templateUndoRef.current = {
      scopeKey: key,
      expandedText: expanded.text,
      previousText: input,
      previousCaret: caretPos,
    };
    setInput(expanded.text);
    setCaretPos(expanded.selectionStart);
    setMenuDismissed(true);
    requestAnimationFrame(() => {
      const el = area.current;
      if (el) {
        el.focus();
        el.setSelectionRange(expanded.selectionStart, expanded.selectionEnd);
      }
    });
  }

  function applyMenuItem(item: LoomiComposerMenuItem) {
    if (item.kind === "template" && item.template && slashTrigger) {
      expandTemplateIntoDraft(item.template, input.slice(caretPos));
      return;
    }
    let nextText = input;
    let nextCaret = caretPos;
    if (atTrigger) {
      nextText = input.slice(0, atTrigger.start) + item.insertText + input.slice(caretPos);
      nextCaret = atTrigger.start + item.insertText.length;
    } else if (slashTrigger) {
      nextText =
        item.insertText +
        (item.replay ? input.slice(item.replayEnd ?? caretPos).trimStart() : input.slice(caretPos));
      nextCaret = item.insertText.length;
    }
    if (item.replay) agent.edit(key, { text: nextText, domain, replay: item.replay });
    else setInput(nextText);
    setCaretPos(nextCaret);
    setMenuDismissed(item.id !== "command:replay");
    requestAnimationFrame(() => {
      const el = area.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCaret, nextCaret);
      }
    });
  }
  const blocked = busy || !(input.trim() || attachments.length || externalSelection);
  const hasLeading = enabled || (!chat && Boolean(agent.create));
  const lastSignal = useRef(0);
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    if (agent.recordSignal !== lastSignal.current) {
      lastSignal.current = agent.recordSignal;
      el.focus();
    }
    const cs = window.getComputedStyle(el);
    const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    const lineH = parseFloat(cs.lineHeight) || 20;
    const singleLineHeight = Math.max(32, Math.round(lineH + padY));
    if (!expanded) {
      const usable = Math.max(0, el.clientWidth - padX);
      if (usable > 40) collapsedWidthRef.current = usable;
    }

    el.style.height = "auto";
    const scrollH = el.scrollHeight;

    let measuredTextWidth: number | null = null;
    if (expanded && input && !input.includes("\n")) {
      if (!measureCanvasRef.current) {
        measureCanvasRef.current = document.createElement("canvas");
      }
      const ctx = measureCanvasRef.current.getContext("2d");
      if (ctx) {
        ctx.font = cs.font || `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
        measuredTextWidth = ctx.measureText(input).width;
      }
    }

    const fallbackCollapsedWidth = Math.max(0, el.clientWidth - 220);
    const effectiveCollapsedWidth = expanded
      ? collapsedWidthRef.current > 0
        ? Math.min(collapsedWidthRef.current, Math.max(100, fallbackCollapsedWidth))
        : fallbackCollapsedWidth
      : collapsedWidthRef.current;

    const nextExpanded = computeNextQuickBarExpanded({
      currentlyExpanded: expanded,
      value: input,
      scrollHeight: scrollH,
      singleLineHeightThreshold: singleLineHeight + 6,
      measuredTextWidth,
      collapsedInnerWidth: effectiveCollapsedWidth,
    });

    if (nextExpanded !== expanded) {
      setExpanded(nextExpanded);
      return;
    }

    if (input) {
      el.style.height = `${Math.min(160, Math.max(singleLineHeight, scrollH))}px`;
    } else {
      el.style.height = "";
    }
  }, [input, current, hasLeading, expanded, agent.recordSignal]);
  function change(next: typeof current) {
    if (busy || current === next) return;
    agent.setMode(next, domain);
    area.current?.focus();
  }
  async function paste(event: React.ClipboardEvent) {
    if (busy || todo) return;
    const allFiles = Array.from(event.clipboardData.items)
      .filter((item) => item.type.startsWith("image/") || item.kind === "file")
      .map((item) => item.getAsFile())
      .filter((f): f is File => !!f);
    const files = allFiles.filter((f) => f.type.startsWith("image/") || isHeicImageFile(f));
    const nonImages = allFiles.filter((f) => !f.type.startsWith("image/") && !isHeicImageFile(f));
    const droppedPaths = nonImages.length ? quickInbox.getDroppedFilePaths(nonImages) : [];
    if (!droppedPaths.length && !files.length) return;
    event.preventDefault();
    if (droppedPaths.length) attachFiles(agent, droppedPaths, enabled, defaultDomain);
    if (!files.length) return;
    if (record && (files.length + images.length > 6 || files.some((f) => f.size > 15 * 1024 * 1024))) {
      agent.setError(t("lc.comp.recordImgLimit"));
      return;
    }
    if (chat && files.some((f) => f.size > 15 * 1024 * 1024)) {
      agent.setError(t("lc.comp.chatImgLimit"));
      return;
    }
    if (chat && effectiveModelId && !modelSupportsVision(effectiveModelId)) {
      pushFloatingToast(t("lc.comp.noVisionToast", { model: effectiveModelId }), { tone: "info" });
    }
    if (record && !droppedPaths.length) agent.openRecord();
    setReading((n) => n + 1);
    try {
      // Read in clipboard order, with only a single FileReader in flight.
      const batch: LoomiAttachment[] = [];
      for (const file of files) batch.push(await readImage(file, project?.path));
      agent.edit(key, (prev) => ({
        attachments: [...prev.attachments, ...batch],
        domain: prev.domain ?? domain,
      }));
    } catch (err) {
      agent.setError(formatIpcError(err, t("lc.readImageFailed")));
    } finally {
      setReading((n) => n - 1);
    }
  }
  function transfer(mode: "record" | "todo") {
    if (mode === "todo" && (paths.length > 40 || images.length))
      return agent.setError(t("lc.comp.transferTodoLimit"));
    if (
      mode === "record" &&
      (paths.length > 8 || images.length > 6 || images.some((image) => image.size > 15 * 1024 * 1024))
    )
      return agent.setError(t("lc.comp.transferRecordLimit"));
    agent.transfer(mode, domain);
  }
  async function send() {
    if (blocked || locked.current) return;
    locked.current = true;
    setSaving(true);
    try {
      agent.setError("");
      if (record) {
        const recordText = externalSelection
          ? buildExternalSelectionRecordText(input, externalSelection)
          : input.trim();
        const result = await quickInbox.submit({
          projectId: project?.id,
          domainScope: domain,
          text: recordText,
          images: images.map(({ name, mimeType, dataBase64 }) => ({ fileName: name, mimeType, dataBase64 })),
          files: paths.map((path) => ({ path, copyToProject: !!project && copies[path] === project.id })),
        });
        if (!result.ok) throw Error(result.error || t("lc.comp.recordNotSaved"));
        pushFloatingToast(
          readsRecords && enabled ? t("lc.comp.savedLocalAuto", { loomiName }) : t("lc.comp.savedLocal"),
          { tone: "success" }
        );
      } else if (todo) {
        if (input.trim().length > 500) return agent.setError(t("lc.comp.todoMaxChars"));
        const title = externalSelection
          ? buildExternalSelectionTodoTitle(input, externalSelection)
          : input.trim() ||
            (paths.length === 1
              ? t("lc.comp.handleFile", { name: paths[0].split(/[\\/]/).at(-1) ?? paths[0] })
              : t("lc.comp.handleFiles", { count: paths.length }));
        if (!(await agent.create?.(title, domain, paths))) return;
        agent.setFilter?.("owner_todo");
      } else {
        agent.setFilter?.("all");
        if (model.missing) return agent.setError(t("lc.comp.modelUnavailable"));
        if (agent.selection?.cardId && !card) return agent.setError(t("lc.comp.cardUnavailable"));
        if (agent.selection?.productId && !agent.product)
          return agent.setError(t("lc.comp.productUnavailable"));
        const scope = loomiScope(key, domain);
        const items = references(scope);
        const prompt =
          input.trim() ||
          (externalSelection ? t("lc.comp.defaultSelectionPrompt") : t("lc.comp.defaultAttachPrompt"));
        const text = items.length ? await withReferences(prompt, items, scope) : prompt;
        const pendingFiles = ready();
        const prepared = Array.isArray(pendingFiles) ? pendingFiles : await pendingFiles;
        if (!input.trim() && !prepared.length && !externalSelection) return;
        setSubmittingChatKey(key);
        const sendAttachments = externalSelection
          ? [...prepared, buildExternalSelectionChatAttachment(externalSelection)]
          : prepared;
        if (!model.accessUnchanged()) throw new Error(t("ah.send.targetChanged"));
        const replay = replaySelection(text, draft.replay, compatibleSkills);
        const ok = await agent.run({
          ...(replay ? { selectedSkillId: replay.selectedSkillId } : {}),
          op: "chat",
          requestId: crypto.randomUUID(),
          text,
          ...(sendAttachments.length ? { attachments: sendAttachments } : {}),
          ...(project ? { projectId: project.id } : {}),
          ...(agent.product ? { productId: agent.product.id, productRevision: agent.product.revision } : {}),
          ...model.choice,
          ...model.permission,
          ...(card ? { focusedCardId: card.id } : {}),
          ...(work ? { workId: work.id } : {}),
          ...(brief ? { focusedTurnId: brief.id, focusedCardIds: brief.cardIds } : {}),
          domain,
        });
        if (!ok) {
          setSubmittingChatKey(null);
          return;
        }
        removeReferences(scope, items);
        model.reset();
        if (brief) agent.setBrief?.((old) => (old === brief ? undefined : old));
      }
      if (externalSelection) onConsumeExternalSelection?.();
      agent.finish(key, draft);
      setSubmittingChatKey(null);
      if (!chat && enabled) agent.setMode("chat");
      if (!chat) area.current?.focus();
    } catch (error) {
      setSubmittingChatKey(null);
      agent.setError(formatIpcError(error, t("error.saveFailed")));
    } finally {
      locked.current = false;
      setSaving(false);
    }
  }
  const placeholder = record
    ? t("loomi.composer.recordPlaceholder")
    : todo
      ? t("loomi.composer.todoPlaceholder")
      : chat && attachments.length > 0
        ? t("loomi.composer.attachPlaceholder")
        : brief
          ? t("loomi.composer.briefPlaceholder")
          : focused
            ? t("loomi.composer.focusPlaceholder")
            : unavailable && !models?.length
              ? t("loomi.composer.searchPlaceholder")
              : t("loomi.composer.defaultPlaceholder", { loomiName });
  const scope = domain === "personal" ? t("common.personal") : t("common.work");
  return (
    <footer className={styles.wrap}>
      {roles && <span className={replicationStyles.mode}>{t("ac.replicate.label")}</span>}
      <SpeechInlineOverlays speech={speech} compact />
      <div
        className={`${styles.box}${expanded ? ` ${styles.boxExpanded}` : ""}${dragActive ? ` ${styles.dragActive}` : ""}`}
        onDragOver={(e) => {
          if (busy || !e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          if (!dragActive) setDragActive(true);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          if (dragActive) setDragActive(false);
        }}
        onDrop={() => {
          if (dragActive) setDragActive(false);
        }}
      >
        {chat && !submittingChat && <SurfaceReferenceBar scope={loomiScope(key, domain)} />}
        {chat && !submittingChat && (
          <SelectionQuoteBar
            items={attachments.flatMap((a) => (a.kind === "quote" ? [{ id: a.id, quote: a.quote }] : []))}
            disabled={busy}
            onRemove={(id) =>
              agent.edit(key, (prev) => ({ attachments: prev.attachments.filter((a) => a.id !== id) }))
            }
          />
        )}
        {menuKind && menuItems.length > 0 && (
          <LoomiComposerMenu
            kind={menuKind}
            items={menuItems}
            activeIndex={menuIndex}
            onHover={setMenuIndex}
            onSelect={applyMenuItem}
          />
        )}
        {chat && brief && (
          <div className={styles.context}>
            <span>{t("lc.arrangeTogether", { count: brief.cardIds.length })}</span>
            <button
              aria-label={t("lc.comp.detachContext")}
              type="button"
              className="vl-icon-button"
              onClick={() => agent.setBrief?.(undefined)}
            >
              <X size={14} />
            </button>
          </div>
        )}
        {chat && !submittingChat && (draft.legacy || agent.product) && (
          <div className={styles.context}>
            {draft.legacy && <span>{t("lc.comp.restoredLegacy")}</span>}
            {agent.product && (
              <button
                type="button"
                disabled={busy}
                className={styles.scope}
                aria-label={t("lc.comp.detachProduct")}
                onClick={() => agent.focus?.()}
              >
                <span className={styles.focusLabel}>
                  {agent.product.title}
                  {agent.product.revision !== undefined ? " · v" + agent.product.revision : ""}
                </span>
                <X size={12} />
              </button>
            )}
            {agent.selection?.inWorkbench && agent.product && (
              <button
                className={styles.scope}
                disabled={busy}
                type="button"
                onClick={() => agent.focus?.({ ...agent.selection, inWorkbench: false })}
              >
                {t("lc.comp.returnProduct")}
              </button>
            )}
          </div>
        )}
        {!submittingChat && attachments.some((item) => item.kind !== "quote") && (
          <div className={styles.files}>
            {chat && (
              <span>
                {t("lc.comp.usedThisTurn")}
                {project && !focused ? " · " + project.name : ""}
              </span>
            )}
            {attachments.map((item) => {
              if (item.kind === "quote") return null;
              if (item.kind === "image")
                return (
                  <LoomiComposerImageChip
                    key={item.id}
                    item={item}
                    disabled={busy}
                    onRemove={remove}
                    onUpdate={(id, edited) =>
                      agent.edit(key, (prev) => ({
                        attachments: prev.attachments.map((att) =>
                          att.kind === "image" && att.id === id ? { ...att, ...edited } : att
                        ),
                      }))
                    }
                  />
                );
              const { path } = item;
              const inside =
                project &&
                path
                  .replaceAll("\\", "/")
                  .startsWith(project.path.replaceAll("\\", "/").replace(/\/+$/, "") + "/");
              const copy = project && copies[path] === project.id;
              return (
                <div className={styles.file} key={path}>
                  <FileText size={14} />
                  <span title={path}>{fileLabel(item)}</span>
                  {roles && (
                    <ReplicationRole
                      name={fileLabel(item)}
                      role={roles.get(item.id)}
                      disabled={busy}
                      onChange={(role) => setFileRole(agent, key, item.id, role)}
                    />
                  )}
                  {record && project && !inside && (
                    <button
                      type="button"
                      disabled={busy}
                      aria-pressed={!!copy}
                      title={t("lc.comp.copyToProject", { name: project.name })}
                      onClick={() =>
                        agent.edit(key, { copies: { ...copies, [path]: copy ? "" : project.id } })
                      }
                    >
                      {copy ? t("lc.comp.copyToProject", { name: project.name }) : t("lc.comp.keepInPlace")}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={t("lc.comp.removeItem", { name: path })}
                    onClick={() => remove(item)}
                  >
                    <X size={13} />
                  </button>
                </div>
              );
            })}
            {chat && attachments.some((item) => item.kind !== "quote") && (
              <>
                {agent.create && !images.length && (
                  <button type="button" disabled={busy} onClick={() => transfer("todo")}>
                    {t("lc.comp.convertToTodo")}
                  </button>
                )}
                <button type="button" disabled={busy} onClick={() => transfer("record")}>
                  {t("lc.comp.saveLocalOnly")}
                </button>
              </>
            )}
          </div>
        )}
        <div
          className={`${styles.line}${!hasLeading ? ` ${styles.lineNoLeading}` : ""}${expanded ? ` ${styles.lineExpanded}` : ""}`}
        >
          {hasLeading && (
            <div className={styles.leading}>
              {enabled && (
                <button
                  className={styles.mode}
                  type="button"
                  disabled={busy}
                  data-tooltip={chat ? t("lc.quickNote") : t("lc.comp.backToChat")}
                  aria-label={chat ? t("lc.quickNote") : t("lc.comp.backToChat")}
                  onClick={() => change(chat ? "record" : "chat")}
                >
                  {chat ? <NotebookPen size={16} /> : <MessageSquareText size={16} />}
                </button>
              )}
              {!chat && agent.create && (
                <FileMenuButton
                  className={styles.choose}
                  label={t("lc.comp.recordModeLabel")}
                  items={[
                    {
                      label: t("lc.quickNote"),
                      checked: record,
                      disabled: busy,
                      run: () => change("record"),
                    },
                    { label: t("lc.comp.newTodo"), checked: todo, disabled: busy, run: () => change("todo") },
                  ]}
                >
                  <span>{todo ? t("nav.todo") : t("lc.record")}</span>
                  <ChevronDown size={12} />
                </FileMenuButton>
              )}
            </div>
          )}
          <textarea
            id="agent-input"
            aria-label={
              chat
                ? t("lc.comp.messageLoomiAria", { loomiName })
                : todo
                  ? t("lc.comp.recordTodoAria")
                  : t("lc.quickNote")
            }
            placeholder={placeholder}
            ref={area}
            rows={1}
            value={chat && submittingChat ? "" : input}
            readOnly={pending || speech.active}
            onPaste={paste}
            onSelect={(e) => setCaretPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
            onChange={(e) => {
              if (!enabled && record && !draft.source) agent.setMode("record");
              setMenuDismissed(false);
              setCaretPos(e.target.selectionStart ?? e.target.value.length);
              setInput(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "z") {
                const snap = templateUndoRef.current;
                if (snap && snap.scopeKey === key && input === snap.expandedText) {
                  e.preventDefault();
                  templateUndoRef.current = null;
                  setInput(snap.previousText);
                  setCaretPos(snap.previousCaret);
                  requestAnimationFrame(() => {
                    const el = area.current;
                    if (el) {
                      el.focus();
                      el.setSelectionRange(snap.previousCaret, snap.previousCaret);
                    }
                  });
                  return;
                }
              }
              if (menuKind && menuItems.length > 0) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setMenuIndex((idx) => (idx + 1) % menuItems.length);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setMenuIndex((idx) => (idx - 1 + menuItems.length) % menuItems.length);
                  return;
                }
                if (e.key === "Enter" || e.key === "Tab") {
                  e.preventDefault();
                  const chosen = menuItems[menuIndex];
                  if (chosen) applyMenuItem(chosen);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setMenuDismissed(true);
                  return;
                }
              }
              if (chat && e.key === "Enter" && !e.shiftKey && !e.altKey) {
                const direct = resolveDirectTemplateEnter(input, promptTemplates, loomiConflictKeys);
                if (direct.kind === "expand") {
                  e.preventDefault();
                  expandTemplateIntoDraft(direct.template, direct.trailing);
                  return;
                }
                if (direct.kind === "conflict") {
                  e.preventDefault();
                  setMenuDismissed(false);
                  setCaretPos(direct.tokenEnd);
                  requestAnimationFrame(() => {
                    const el = area.current;
                    if (el) {
                      el.focus();
                      el.setSelectionRange(direct.tokenEnd, direct.tokenEnd);
                    }
                  });
                  return;
                }
              }
              if (
                e.key === "Enter" &&
                !e.shiftKey &&
                !e.altKey &&
                (enterKeyMode === "enter" || e.metaKey || e.ctrlKey)
              ) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <div className={styles.trailing}>
            {speech.active ? (
              <SpeechVoiceCapsule speech={speech} size="panel" />
            ) : (
              <>
                <button
                  className={styles.mode}
                  type="button"
                  aria-label={t("lc.comp.addFiles")}
                  data-tooltip={t("lc.comp.addFiles")}
                  disabled={busy}
                  onClick={async () => {
                    onPickingFilesChange?.(true);
                    try {
                      attachFiles(agent, await quickInbox.pickFiles(), enabled, defaultDomain);
                    } catch (err) {
                      agent.setError(formatIpcError(err, t("lc.comp.pickFilesFailed")));
                    } finally {
                      onPickingFilesChange?.(false);
                    }
                  }}
                >
                  <Paperclip size={16} />
                </button>
                {chat && model.menu}
                <SpeechMicButton speech={speech} disabled={busy} />
                {!focused ? (
                  <FileMenuButton
                    className={styles.scope}
                    label={t("lc.comp.chooseScopeAria", { scope })}
                    items={(
                      [
                        { value: "work", label: t("common.work") },
                        { value: "personal", label: t("common.personal") },
                      ] as const
                    ).map(({ value, label }) => ({
                      label,
                      checked: domain === value,
                      disabled: busy,
                      run: () => setDomain(value),
                    }))}
                  >
                    {scope}
                    <ChevronDown size={12} />
                  </FileMenuButton>
                ) : (
                  <span className={styles.scope}>{agent.focusedDomain ? scope : t("lc.pendingConfirm")}</span>
                )}
                <button
                  type="button"
                  disabled={blocked}
                  className={styles.send}
                  aria-label={
                    chat
                      ? t("lc.comp.sendToLoomiAria", { loomiName })
                      : todo
                        ? t("lc.comp.saveTodoAria")
                        : t("lc.comp.saveRecordAria")
                  }
                  onClick={() => void send()}
                >
                  {chat ? <ArrowUp size={16} strokeWidth={2.2} /> : <Check size={16} strokeWidth={2.2} />}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </footer>
  );
}
