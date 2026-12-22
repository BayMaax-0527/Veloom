import { SurfaceReferenceBar } from "./surface/SurfaceReferenceBar.js";
import { loomiScope, references, removeReferences, withReferences } from "./surface/SurfaceReferences.js";
import { isPluginCompatibleWithEngine, type SkillInfo } from "@veloom/shared/Types.js";
import { getLoomiDisplayName, modelSupportsVision } from "@veloom/shared";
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
import type { AgentController } from "../app/UseProactiveAgent.js";
import type { LiteView } from "@veloom/shared/LoomLite";
import type { LoomiAttachment, useLoomiDrafts } from "../app/UseLoomiDrafts.js";
import { expandPromptTemplate, type PromptTemplateItem } from "@veloom/shared/PromptTemplates.js";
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
import { FileMenuButton } from "./FileActionMenu.js";
import { pushFloatingToast } from "./FloatingToast.js";
import type { LoomiProps } from "./ProactiveAgentView.js";
import { SpeechInlineOverlays, SpeechMicButton, SpeechVoiceCapsule } from "./SpeechVoiceBar.js";
import { useSpeechRecorder } from "./UseSpeechRecorder.js";
import styles from "./LoomiComposer.module.css";
import {
  buildLoomiComposerMenuItems,
  LoomiComposerMenu,
  type LoomiComposerMenuItem,
} from "./LoomiComposerMenu.js";
import { useLoomiModel } from "./LoomiModelChoice.js";
import {
  buildExternalSelectionChatAttachment,
  buildExternalSelectionRecordText,
  buildExternalSelectionTodoTitle,
} from "./ExternalSelectionCard.js";
import { SelectionQuoteBar } from "./SelectionQuoteBar.js";
import { WebSearchControl } from "./WebSearchControl.js";
import { useWebSearchState } from "../app/UseWebSearchState.js";
import type { ExternalSelectionSnapshot } from "@veloom/shared/Types.js";

type Drafts = ReturnType<typeof useLoomiDrafts> &
  Pick<AgentController, "setError" | "pending"> &
  Partial<Pick<AgentController, "focusedDomain" | "selection" | "brief">>;
type Conversation = Drafts &
  Partial<
    Pick<AgentController, "card" | "work" | "setBrief" | "create" | "setFilter" | "product" | "focus">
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
  skills?: Array<Pick<SkillInfo, "name" | "description" | "engineScope">>;
  listProjectFiles?: () => Promise<Array<{ name: string; relativePath: string }>>;
  unavailable?: boolean;
  onSpeechActiveChange?: (active: boolean) => void;
  cancelSpeechRef?: MutableRefObject<(() => void) | null>;
  onPickingFilesChange?: (picking: boolean) => void;
  externalSelection?: ExternalSelectionSnapshot | null;
  onConsumeExternalSelection?: () => void;
};

export function attachFiles(
  agent: Drafts,
  paths: string[],
  enabled: boolean,
  defaultDomain: LoomiProps["defaultDomain"]
) {
  if (!paths.length || agent.locked.current) return;
  const { mode: effectiveMode, key, draft } = agent.current(enabled);
  const todo = effectiveMode === "todo";
  const chat = effectiveMode === "chat";
  if (chat && (agent.selection || agent.brief) && !agent.focusedDomain)
    return agent.setError("尚未确认当前事项的范围，请稍后重试。");
  const present = new Set(draft.attachments.flatMap((a) => (a.kind === "file" ? [a.path] : [])));
  const additions = [...new Set(paths)].filter((path) => !present.has(path));
  if (!additions.length) return;
  if (!chat && additions.length + present.size > (todo ? 40 : 8))
    return agent.setError(todo ? "一条待办最多关联 40 个文件。" : "一条记录最多附带 8 个文件。");
  const files = additions.map(
    (path): LoomiAttachment => ({
      id: crypto.randomUUID(),
      kind: "file",
      path,
      isExternal: true,
      name: path.split(/[\\/]/).at(-1) || path,
    })
  );
  agent.edit(key, (prev) => ({
    attachments: [...prev.attachments, ...files],
    domain: prev.domain ?? ((chat && agent.focusedDomain) || defaultDomain),
  }));
  if (!chat && !todo) agent.openRecord();
}

function readImage(file: File): Promise<LoomiAttachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const dataBase64 = typeof reader.result === "string" ? reader.result.split(",")[1] : undefined;
      if (!dataBase64) return reject(Error("无法读取图片，请重新粘贴。"));
      resolve({
        id: crypto.randomUUID(),
        kind: "image",
        name: file.name || "截图.png",
        mimeType: file.type,
        dataBase64,
        size: file.size,
      });
    };
    reader.readAsDataURL(file);
  });
}

export function LoomiComposer({
  agent,
  enabled,
  readsRecords,
  models,
  defaultProviderId,
  defaultModelId,
  skills: propSkills,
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
  const { t } = useT();
  const loomiName = getLoomiDisplayName(loomiAppearance);
  const { brief, card, work } = agent;
  const client = useVeloomClient();
  const { quickInbox } = client;
  const area = useRef<HTMLTextAreaElement>(null);
  const templateUndoRef = useRef<TemplateUndoSnapshot | null>(null);
  const { saving, setSaving, locked } = agent;
  const [reading, setReading] = useState(0);
  const [submittingChatKey, setSubmittingChatKey] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [caretPos, setCaretPos] = useState(0);
  const [menuDismissed, setMenuDismissed] = useState(false);
  const [menuIndex, setMenuIndex] = useState(0);
  const [projectFiles, setProjectFiles] = useState<Array<{ name: string; relativePath: string }>>([]);
  const [loadedSkills, setLoadedSkills] = useState<
    Array<Pick<SkillInfo, "name" | "description" | "engineScope">>
  >([]);
  const filesLoadedForRef = useRef<string | null>(null);
  const skillsLoadedForRef = useRef<string | null>(null);
  const collapsedWidthRef = useRef<number>(0);
  const measureCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const { mode: current, key, draft } = agent.current(enabled);
  const submittingChat = submittingChatKey === key;
  const { text: input, attachments, copies } = draft;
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
    agent.edit(key, (prev) => ({
      attachments: prev.attachments.filter((a) => a.id !== item.id),
      copies: item.kind === "file" ? { ...prev.copies, [item.path]: "" } : prev.copies,
    }));
  };
  const pending = saving || !!agent.pending || (!!focused && !agent.focusedDomain);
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
  const model = useLoomiModel(models, busy, agent.setError, loomiName);
  const effectiveProviderId = model.choice?.providerId || defaultProviderId || "unknown";
  const effectiveModelId = model.choice?.modelId || defaultModelId || null;
  const webSearch = useWebSearchState(
    `loomi:${key}`,
    project?.id ?? null,
    effectiveProviderId,
    effectiveModelId
  );
  const atTrigger = useMemo(
    () => (chat && !menuDismissed && project ? detectAtTrigger(input, caretPos) : null),
    [chat, menuDismissed, project, input, caretPos]
  );
  const slashTrigger = useMemo(
    () => (chat && !menuDismissed && !atTrigger ? detectSlashTrigger(input, caretPos) : null),
    [chat, menuDismissed, atTrigger, input, caretPos]
  );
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
    if (!slashMenuOpen) return;
    if (propSkills) {
      setLoadedSkills(propSkills);
      return;
    }
    const keyScope = project?.path ?? "__global__";
    if (skillsLoadedForRef.current === keyScope) return;
    let active = true;
    void Promise.resolve(client.extensions?.listSkills?.(project?.path))
      .then((list) => {
        if (active && Array.isArray(list)) {
          skillsLoadedForRef.current = keyScope;
          setLoadedSkills(list);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [slashMenuOpen, propSkills, project?.path, client.extensions]);
  const compatibleSkills = useMemo(() => {
    const source = propSkills ?? loadedSkills;
    return source.filter((skill) =>
      isPluginCompatibleWithEngine(
        skill.engineScope,
        model.choice?.providerId || defaultProviderId || "unknown"
      )
    );
  }, [propSkills, loadedSkills, model.choice?.providerId, defaultProviderId]);

  const loomiConflictKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const sk of compatibleSkills) {
      const k = normalizeSlashCommandKey(sk.name);
      if (k) keys.add(k);
    }
    return keys;
  }, [compatibleSkills]);

  const menuKind: "file" | "skill" | null = atTrigger ? "file" : slashTrigger ? "skill" : null;
  const menuItems = useMemo<LoomiComposerMenuItem[]>(
    () =>
      buildLoomiComposerMenuItems({
        atTrigger,
        slashTrigger,
        projectFiles,
        compatibleSkills,
        promptTemplates,
        conflictKeys: loomiConflictKeys,
      }),
    [atTrigger, slashTrigger, projectFiles, compatibleSkills, promptTemplates, loomiConflictKeys]
  );
  useEffect(() => {
    setMenuIndex(0);
  }, [menuKind, atTrigger?.query, slashTrigger?.query]);

  function expandTemplateIntoDraft(template: PromptTemplateItem, trailingText: string) {
    const expanded = expandPromptTemplate(template, {
      trailingText,
      projectName: project?.name ?? null,
      explicitSelection:
        extractExplicitSelectionFromAttachments(attachments) ?? externalSelection?.text ?? null,
    });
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
      nextText = item.insertText + input.slice(caretPos);
      nextCaret = item.insertText.length;
    }
    setInput(nextText);
    setCaretPos(nextCaret);
    setMenuDismissed(true);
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
    agent.setMode(next);
    area.current?.focus();
  }
  async function paste(event: React.ClipboardEvent) {
    if (busy || todo) return;
    const allFiles = Array.from(event.clipboardData.items)
      .filter((item) => item.type.startsWith("image/") || item.kind === "file")
      .map((item) => item.getAsFile())
      .filter((f): f is File => !!f);
    const files = allFiles.filter((f) => f.type.startsWith("image/"));
    const nonImages = allFiles.filter((f) => !f.type.startsWith("image/"));
    if (nonImages.length && !files.length) {
      const droppedPaths = quickInbox.getDroppedFilePaths(nonImages);
      if (droppedPaths.length) {
        event.preventDefault();
        attachFiles(agent, droppedPaths, enabled, defaultDomain);
        return;
      }
    }
    if (!files.length) return;
    event.preventDefault();
    if (record && (files.length + images.length > 6 || files.some((f) => f.size > 15 * 1024 * 1024))) {
      agent.setError("每条记录最多 6 张图片，每张不超过 15 MB。");
      return;
    }
    if (chat && files.some((f) => f.size > 15 * 1024 * 1024)) {
      agent.setError("单张图片不超过 15 MB。");
      return;
    }
    if (chat && effectiveModelId && !modelSupportsVision(effectiveModelId)) {
      pushFloatingToast(`当前模型（${effectiveModelId}）不支持直接看图，建议切换多模态模型`, {
        tone: "info",
      });
    }
    if (record) agent.openRecord();
    setReading((n) => n + 1);
    try {
      // Read in clipboard order, with only a single FileReader in flight.
      const batch: LoomiAttachment[] = [];
      for (const file of files) batch.push(await readImage(file));
      agent.edit(key, (prev) => ({
        attachments: [...prev.attachments, ...batch],
        domain: prev.domain ?? domain,
      }));
    } catch (err) {
      agent.setError(formatIpcError(err, "无法读取图片，请重新粘贴。"));
    } finally {
      setReading((n) => n - 1);
    }
  }
  function transfer(mode: "record" | "todo") {
    if (mode === "todo" && (paths.length > 40 || images.length))
      return agent.setError("待办最多关联 40 个文件，请先移除粘贴的图片。");
    if (
      mode === "record" &&
      (paths.length > 8 || images.length > 6 || images.some((image) => image.size > 15 * 1024 * 1024))
    )
      return agent.setError("一条记录最多附带 8 个文件、6 张图片，每张不超过 15 MB。");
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
        if (!result.ok) throw Error(result.error || "记录未保存");
        pushFloatingToast(
          readsRecords && enabled ? `已记在本机，${loomiName} 会按授权范围整理` : "已记在本机",
          {
            tone: "success",
          }
        );
      } else if (todo) {
        if (input.trim().length > 500) return agent.setError("一条待办最多 500 字。");
        const title = externalSelection
          ? buildExternalSelectionTodoTitle(input, externalSelection)
          : input.trim() ||
            (paths.length === 1
              ? "处理文件 " + paths[0].split(/[\\/]/).at(-1)
              : "处理 " + paths.length + " 份文件");
        if (!(await agent.create?.(title, domain, paths))) return;
        agent.setFilter?.("owner_todo");
      } else {
        agent.setFilter?.("all");
        if (model.missing) return agent.setError("所选前台模型不可用，请选择其他模型或恢复默认设置。");
        if (agent.selection?.cardId && !card) return agent.setError("当前卡片已不可用，请重新选择。");
        if (agent.selection?.productId && !agent.product)
          return agent.setError("这份成果已不可用，请重新选择。");
        setSubmittingChatKey(key);
        const scope = loomiScope(key, domain);
        const items = references(scope);
        const prompt =
          input.trim() ||
          (externalSelection ? "请查看带入的选区内容，概括主要信息。" : "请查看这些材料，概括主要内容。");
        const text = items.length ? await withReferences(prompt, items, scope) : prompt;
        const webSearchPayload = webSearch.consumeWebSearchForTurn();
        const sendAttachments = externalSelection
          ? [...attachments, buildExternalSelectionChatAttachment(externalSelection)]
          : attachments;
        const ok = await agent.run({
          op: "chat",
          requestId: crypto.randomUUID(),
          text,
          ...(sendAttachments.length ? { attachments: sendAttachments } : {}),
          ...(project ? { projectId: project.id } : {}),
          ...(agent.product ? { productId: agent.product.id, productRevision: agent.product.revision } : {}),
          ...model.choice,
          ...(webSearchPayload ? { webSearch: webSearchPayload } : {}),
          focusedCardId: card?.id,
          workId: work?.id,
          focusedTurnId: brief?.id,
          focusedCardIds: brief?.cardIds,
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
      agent.setError(formatIpcError(error, "保存失败"));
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
            <span>一起安排这 {brief.cardIds.length} 项</span>
            <button
              aria-label="取消关联"
              type="button"
              className="vl-icon-button"
              onClick={() => agent.setBrief?.(undefined)}
            >
              <X size={14} />
            </button>
          </div>
        )}
        {chat && !submittingChat && (draft.legacy || model.hint || agent.product) && (
          <div className={styles.context}>
            {draft.legacy && <span>已恢复旧问题。如需读取原文件，请重新选择。</span>}
            {agent.product && (
              <button
                type="button"
                disabled={busy}
                className={styles.scope}
                aria-label="取消关联成果"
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
                返回成果
              </button>
            )}
            {model.hint && <span>{model.hint}</span>}
          </div>
        )}
        {!submittingChat && attachments.some((item) => item.kind !== "quote") && (
          <div className={styles.files}>
            {chat && <span>本轮使用{project && !focused ? " · " + project.name : ""}</span>}
            {attachments.map((item) => {
              if (item.kind === "quote") return null;
              if (item.kind === "image")
                return (
                  <button
                    type="button"
                    key={item.id}
                    aria-label={"移除 " + item.name}
                    disabled={busy}
                    onClick={() => remove(item)}
                  >
                    <img src={"data:" + item.mimeType + ";base64," + item.dataBase64} alt={item.name} />
                    <X size={13} />
                  </button>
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
                  <span title={path}>{path.split(/[\\/]/).at(-1)}</span>
                  {record && project && !inside && (
                    <button
                      type="button"
                      disabled={busy}
                      aria-pressed={!!copy}
                      title={"复制到 " + project.name}
                      onClick={() =>
                        agent.edit(key, { copies: { ...copies, [path]: copy ? "" : project.id } })
                      }
                    >
                      {copy ? "复制到 " + project.name : "保留原位"}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={"移除 " + path}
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
                    转为待办
                  </button>
                )}
                <button type="button" disabled={busy} onClick={() => transfer("record")}>
                  仅记本机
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
                  data-tooltip={chat ? "记一条" : "回到对话"}
                  aria-label={chat ? "记一条" : "回到对话"}
                  onClick={() => change(chat ? "record" : "chat")}
                >
                  {chat ? <NotebookPen size={16} /> : <MessageSquareText size={16} />}
                </button>
              )}
              {!chat && agent.create && (
                <FileMenuButton
                  className={styles.choose}
                  label="记录方式"
                  items={[
                    { label: "记一条", checked: record, disabled: busy, run: () => change("record") },
                    { label: "新建待办", checked: todo, disabled: busy, run: () => change("todo") },
                  ]}
                >
                  <span>{todo ? "待办" : "记录"}</span>
                  <ChevronDown size={12} />
                </FileMenuButton>
              )}
            </div>
          )}
          <textarea
            id="agent-input"
            aria-label={chat ? `给 ${loomiName} 发消息` : todo ? "记录待办" : "记一条"}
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
                  aria-label="添加文件"
                  data-tooltip="添加文件"
                  disabled={busy}
                  onClick={async () => {
                    onPickingFilesChange?.(true);
                    try {
                      attachFiles(agent, await quickInbox.pickFiles(), enabled, defaultDomain);
                    } catch (err) {
                      agent.setError(formatIpcError(err, "无法选择文件"));
                    } finally {
                      onPickingFilesChange?.(false);
                    }
                  }}
                >
                  <Paperclip size={16} />
                </button>
                {chat && (
                  <WebSearchControl
                    compact
                    align="right"
                    sessionId={`loomi:${key}`}
                    projectId={project?.id ?? null}
                    providerId={effectiveProviderId}
                    modelId={effectiveModelId}
                    value={webSearch.webSearchRequest}
                    onChange={webSearch.setWebSearchRequest}
                    disabled={busy}
                  />
                )}
                {chat && model.menu}
                <SpeechMicButton speech={speech} disabled={busy} />
                {!focused ? (
                  <FileMenuButton
                    className={styles.scope}
                    label={"选择范围，当前为" + scope}
                    items={(
                      [
                        { value: "work", label: "工作" },
                        { value: "personal", label: "个人" },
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
                  <span className={styles.scope}>{agent.focusedDomain ? scope : "待确认"}</span>
                )}
                <button
                  type="button"
                  disabled={blocked}
                  className={styles.send}
                  aria-label={chat ? `发送给 ${loomiName}` : todo ? "保存待办" : "保存记录"}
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
