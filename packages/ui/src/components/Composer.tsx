import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowUp,
  AtSign,
  Check,
  ChevronDown,
  FileText,
  FolderOpen,
  GitBranch,
  Layers,
  Paperclip,
  Plus,
  Search,
  Slash,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import type {
  AvailableCommandItem,
  EnterKeyMode,
  FileEntry,
  LoomDocSummaryCard,
  LoomOverview,
  PromptAttachment,
  ProviderConfigState,
  ProviderId,
  ProviderInfo,
  SkillInfo,
} from "../../../shared/src/types.js";
import { ChatDropOverlay, ComposerAttachmentRail, installDocumentDropEvents } from "./ChatAttachments.js";
import { EnginePicker } from "./EnginePicker.js";

const MAX_IMAGES_PER_MESSAGE = 10;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

interface ComposerProps {
  variant?: "hero" | "docked";
  quickMode?: "bar" | "panel";
  quickSourcesSlot?: React.ReactNode;
  quickOptionsSlot?: React.ReactNode;
  quickCollapseSlot?: React.ReactNode;
  autoFocus?: boolean;
  placeholder?: string;
  showContextBar?: boolean;
  acceptDocumentDrop?: boolean;
  value: string;
  onChange: (value: string) => void;
  attachments: PromptAttachment[];
  onChangeAttachments: (next: PromptAttachment[]) => void;
  projectRoot: string | null;
  projectName: string | null;
  onPickProject?: () => void;
  loomEnabled: boolean;
  loomOverview: LoomOverview | null;
  loomSpaceDir?: string | null;
  loomDocs?: LoomDocSummaryCard[];
  loomReferenceEnabled?: boolean;
  onToggleLoomReference?: () => void;
  availableCommands: AvailableCommandItem[];
  skills: SkillInfo[];
  providers: ProviderInfo[];
  providerId: ProviderId;
  config: ProviderConfigState | null;
  selectedModelId: string | null;
  selectedThoughtLevel: string | null;
  loadingConfig: boolean;
  isStreaming: boolean;
  sending?: boolean;
  hasContext?: boolean;
  enterKeyMode?: EnterKeyMode;
  onSelectProvider: (id: ProviderId) => void;
  onSelectModel: (modelId: string) => void;
  onSelectThoughtLevel: (level: string) => void;
  onSend: () => void;
  onCancel: () => void;
}

interface MentionOption {
  id: string;
  kind: "file" | "loom_note";
  name: string;
  subtitle: string;
  path: string;
  relativePath: string;
}

interface SlashOption {
  name: string;
  description: string;
  source: "acp" | "skill";
}

const LOOM_ROLE_LABELS: Record<string, string> = {
  entity: "人物与组织",
  matter: "事项与项目",
  domain: "领域与知识",
  case: "案例与复盘",
  method: "方法与套路",
};

function formatLoomRoleLabel(role: string): string {
  return LOOM_ROLE_LABELS[role] ?? role;
}

function readFileAsImageAttachment(file: File): Promise<PromptAttachment | null> {
  if (!file.type.startsWith("image/")) return Promise.resolve(null);
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      const dataBase64 = comma >= 0 ? result.slice(comma + 1) : "";
      if (!dataBase64) {
        resolve(null);
        return;
      }
      resolve({
        id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        kind: "image",
        name: file.name || "粘贴的图片.png",
        mimeType: file.type || "image/png",
        dataBase64,
      });
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

function detectAtTrigger(text: string, caretPos: number): { start: number; query: string } | null {
  const before = text.slice(0, caretPos);
  const match = /(?:^|\s)@([^\s@]*)$/.exec(before);
  if (!match) return null;
  const query = match[1] ?? "";
  const start = caretPos - query.length - 1;
  return { start, query };
}

function detectSlashTrigger(text: string, caretPos: number): { query: string } | null {
  const before = text.slice(0, caretPos);
  const match = /^\/([^\s/]*)$/.exec(before);
  if (!match) return null;
  return { query: match[1] ?? "" };
}

export function Composer({
  variant = "docked",
  quickMode,
  quickSourcesSlot,
  quickOptionsSlot,
  quickCollapseSlot,
  autoFocus = false,
  placeholder,
  showContextBar = false,
  acceptDocumentDrop = true,
  value,
  onChange,
  attachments,
  onChangeAttachments,
  projectRoot,
  projectName,
  onPickProject,
  loomEnabled,
  loomOverview,
  loomSpaceDir = null,
  loomDocs = [],
  loomReferenceEnabled = false,
  onToggleLoomReference,
  availableCommands,
  skills,
  providers,
  providerId,
  config,
  selectedModelId,
  selectedThoughtLevel,
  loadingConfig,
  isStreaming,
  sending = false,
  hasContext = false,
  enterKeyMode = "enter",
  onSelectProvider,
  onSelectModel,
  onSelectThoughtLevel,
  onSend,
  onCancel,
}: ComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const isQuickBar = quickMode === "bar";
  const isQuickPanel = quickMode === "panel";

  useEffect(() => {
    if (!autoFocus) return;
    const id = window.requestAnimationFrame(() => {
      textareaRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(id);
  }, [autoFocus]);

  useEffect(() => {
    if (!isQuickBar) return;
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(112, Math.max(28, el.scrollHeight))}px`;
  }, [value, isQuickBar]);
  const [caretPos, setCaretPos] = useState(0);
  const [projectFiles, setProjectFiles] = useState<FileEntry[]>([]);
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [popoverDismissed, setPopoverDismissed] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [toast, setToast] = useState<{ seq: number; text: string } | null>(null);
  const toastSeqRef = useRef(0);
  const toastTimerRef = useRef<number | null>(null);
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const [addOpen, setAddOpen] = useState(false);
  const addRef = useRef<HTMLDivElement>(null);
  const [refMenuOpen, setRefMenuOpen] = useState(false);
  const [refQuery, setRefQuery] = useState("");
  const [refCategory, setRefCategory] = useState<"all" | "file" | "loom_note">("all");
  const refMenuRef = useRef<HTMLDivElement>(null);
  const refSearchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!addOpen) return;
    const close = (event: PointerEvent) => {
      if (!addRef.current?.contains(event.target as Node)) setAddOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setAddOpen(false);
        addRef.current?.querySelector("button")?.focus();
      }
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", escape);
    };
  }, [addOpen]);

  useEffect(() => {
    if (!refMenuOpen) {
      setRefQuery("");
      setRefCategory("all");
      return;
    }
    const close = (event: PointerEvent) => {
      if (!refMenuRef.current?.contains(event.target as Node)) setRefMenuOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setRefMenuOpen(false);
        refMenuRef.current?.querySelector<HTMLButtonElement>(".vl-context-chip")?.focus();
      }
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", escape);
    };
  }, [refMenuOpen]);

  const atTrigger = useMemo(
    () => (popoverDismissed ? null : detectAtTrigger(value, caretPos)),
    [value, caretPos, popoverDismissed]
  );
  const slashTrigger = useMemo(
    () => (popoverDismissed || atTrigger ? null : detectSlashTrigger(value, caretPos)),
    [value, caretPos, popoverDismissed, atTrigger]
  );

  // Refresh project file index whenever project changes, @ opens, or ReferencePicker opens
  useEffect(() => {
    if (!projectRoot) {
      setProjectFiles([]);
      return;
    }
    let cancelled = false;
    void window.veloom.files.listProjectFiles(projectRoot).then((list) => {
      if (!cancelled) setProjectFiles(list);
    });
    return () => {
      cancelled = true;
    };
  }, [projectRoot]);

  useEffect(() => {
    if ((!atTrigger && !refMenuOpen) || !projectRoot) return;
    let current = true;
    void window.veloom.files.listProjectFiles(projectRoot).then(list => { if (current) setProjectFiles(list); });
    return () => { current = false; };
  }, [Boolean(atTrigger), refMenuOpen, projectRoot]);

  const allLoomCandidates = useMemo<MentionOption[]>(() => {
    if (loomDocs.length > 0 && loomSpaceDir) {
      return loomDocs.map((doc) => {
        const rel = `docs/${doc.slug}.md`;
        return {
          id: `loom2:${doc.docId}`,
          kind: "loom_note" as const,
          name: doc.title,
          subtitle: `空间脉络 · ${formatLoomRoleLabel(doc.role)}`,
          path: `${loomSpaceDir}/${rel}`,
          relativePath: rel,
        };
      });
    }
    if (loomEnabled && loomOverview) {
      return [
        {
          id: "loom:SUMMARY.md",
          kind: "loom_note" as const,
          name: "SUMMARY.md（核心摘要）",
          subtitle: `脉络 · ${loomOverview.loomName || "默认脉络"}`,
          path: loomOverview.summary.path,
          relativePath: "SUMMARY.md",
        },
        ...loomOverview.notes.map((n) => ({
          id: `loom:${n.relativePath}`,
          kind: "loom_note" as const,
          name: n.title,
          subtitle: `脉络 · ${n.relativePath}`,
          path: n.path,
          relativePath: n.relativePath,
        })),
      ];
    }
    return [];
  }, [loomDocs, loomSpaceDir, loomEnabled, loomOverview]);

  const allFileCandidates = useMemo<MentionOption[]>(() => {
    return projectFiles
      .filter((f) => !f.isDirectory)
      .map((f) => ({
        id: `file:${f.path}`,
        kind: "file" as const,
        name: f.name,
        subtitle: f.relativePath,
        path: f.path,
        relativePath: f.relativePath,
      }));
  }, [projectFiles]);

  const mentionOptions = useMemo<MentionOption[]>(() => {
    if (!atTrigger) return [];
    const q = atTrigger.query.trim().toLowerCase();
    const out: MentionOption[] = [];

    for (const item of allLoomCandidates) {
      if (
        !q ||
        item.name.toLowerCase().includes(q) ||
        item.relativePath.toLowerCase().includes(q)
      ) {
        out.push(item);
      }
    }

    for (const f of allFileCandidates) {
      if (
        !q ||
        f.name.toLowerCase().includes(q) ||
        f.relativePath.toLowerCase().includes(q)
      ) {
        out.push({ ...f, subtitle: `空间 · ${f.relativePath}` });
      }
      if (out.length >= 14) break;
    }

    return out.slice(0, 12);
  }, [atTrigger, allLoomCandidates, allFileCandidates]);

  const refAttachments = useMemo(
    () => attachments.filter((a) => !a.isExternal && (a.kind === "file" || a.kind === "loom_note")),
    [attachments]
  );

  const referenceSummary = useMemo(() => {
    if (refAttachments.length === 0) return "引用来源";
    if (refAttachments.length === 1) return refAttachments[0].name;
    return `${refAttachments[0].name} 等 ${refAttachments.length} 项`;
  }, [refAttachments]);

  const filteredRefLoom = useMemo(() => {
    if (refCategory === "file") return [];
    const q = refQuery.trim().toLowerCase();
    if (!q) return allLoomCandidates;
    return allLoomCandidates.filter(
      (item) => item.name.toLowerCase().includes(q) || item.relativePath.toLowerCase().includes(q)
    );
  }, [allLoomCandidates, refCategory, refQuery]);

  const filteredRefFiles = useMemo(() => {
    if (refCategory === "loom_note") return [];
    const q = refQuery.trim().toLowerCase();
    if (!q) return allFileCandidates.slice(0, 80);
    return allFileCandidates
      .filter((item) => item.name.toLowerCase().includes(q) || item.relativePath.toLowerCase().includes(q))
      .slice(0, 80);
  }, [allFileCandidates, refCategory, refQuery]);

  const totalRefCandidates = allLoomCandidates.length + allFileCandidates.length;

  function isReferenceSelected(opt: MentionOption): boolean {
    return attachments.some((a) => a.kind === opt.kind && a.path === opt.path);
  }

  function handleToggleReference(opt: MentionOption) {
    const exists = isReferenceSelected(opt);
    if (exists) {
      onChangeAttachments(attachments.filter((a) => !(a.kind === opt.kind && a.path === opt.path)));
    } else {
      onChangeAttachments([
        ...attachments,
        {
          id: opt.id,
          kind: opt.kind,
          name: opt.name,
          path: opt.path,
          relativePath: opt.relativePath,
        },
      ]);
    }
  }

  function handleClearReferences() {
    onChangeAttachments(attachments.filter((a) => a.kind === "image" || Boolean(a.isExternal)));
  }

  const slashOptions = useMemo<SlashOption[]>(() => {
    if (!slashTrigger) return [];
    const q = slashTrigger.query.trim().toLowerCase();
    const map = new Map<string, SlashOption>();

    for (const cmd of availableCommands) {
      const cleanName = cmd.name.replace(/^\/+/, "");
      if (!cleanName) continue;
      map.set(cleanName.toLowerCase(), {
        name: cleanName,
        description: cmd.description || "ACP 引擎内置命令",
        source: "acp",
      });
    }

    for (const sk of skills) {
      const key = sk.name.toLowerCase();
      if (!map.has(key)) {
        map.set(key, {
          name: sk.name,
          description: sk.description || `Agent Skill (${sk.scope})`,
          source: "skill",
        });
      }
    }

    return Array.from(map.values())
      .filter((item) => !q || item.name.toLowerCase().includes(q) || item.description.toLowerCase().includes(q))
      .slice(0, 12);
  }, [slashTrigger, availableCommands, skills]);

  const activePopoverMode: "at" | "slash" | null = atTrigger
    ? "at"
    : slashTrigger
      ? "slash"
      : null;

  useEffect(() => {
    setHighlightIdx(0);
  }, [activePopoverMode, atTrigger?.query, slashTrigger?.query]);

  const showToast = useCallback((text: string) => {
    const clean = text.trim();
    if (!clean) return;
    toastSeqRef.current += 1;
    setToast({ seq: toastSeqRef.current, text: clean });
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 4200);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  const canAcceptDrop = Boolean(projectRoot) && !isStreaming && !sending;

  const mergeIncomingAttachments = useCallback(
    (incoming: PromptAttachment[], warnings: string[] = []) => {
      const current = attachmentsRef.current;
      const existingImages = current.filter((a) => a.kind === "image").length;
      let nextImages = existingImages;
      const existingPaths = new Set(
        current
          .filter((a) => a.kind !== "image" && a.path)
          .map((a) => `${a.kind}:${a.path}`)
      );

      const added: PromptAttachment[] = [];
      const extraWarnings = [...warnings];

      for (const att of incoming) {
        if (att.kind === "image") {
          if (nextImages >= MAX_IMAGES_PER_MESSAGE) {
            extraWarnings.push(`一条消息最多添加 ${MAX_IMAGES_PER_MESSAGE} 张图片`);
            continue;
          }
          nextImages += 1;
          added.push(att);
        } else {
          const key = att.path ? `${att.kind}:${att.path}` : att.id;
          if (existingPaths.has(key)) continue;
          existingPaths.add(key);
          added.push(att);
        }
      }

      if (added.length > 0) {
        onChangeAttachments([...current, ...added]);
        requestAnimationFrame(() => textareaRef.current?.focus());
      }
      if (extraWarnings.length > 0) {
        showToast(extraWarnings[0]);
      }
    },
    [onChangeAttachments, showToast]
  );

  const intakeFiles = useCallback(
    async (files: FileList | File[]) => {
      const arr = Array.from(files ?? []);
      if (arr.length === 0) return;
      if (!canAcceptDrop) {
        showToast("当前无法添加文件或图片");
        return;
      }

      if (typeof window.veloom?.files?.resolveDroppedFiles === "function") {
        try {
          const res = await window.veloom.files.resolveDroppedFiles(arr, projectRoot);
          mergeIncomingAttachments(res.attachments ?? [], res.warnings ?? []);
          return;
        } catch (err) {
          showToast(err instanceof Error ? err.message : "添加文件失败，请重试");
          return;
        }
      }

      // Fallback when running outside Electron preload
      const added: PromptAttachment[] = [];
      const warnings: string[] = [];
      for (const file of arr) {
        if (file.type.startsWith("image/")) {
          if (file.size > MAX_IMAGE_BYTES) {
            warnings.push(`图片 ${file.name} 超过 15 MB`);
            continue;
          }
          const att = await readFileAsImageAttachment(file);
          if (att) added.push(att);
        } else {
          warnings.push(`无法获取「${file.name || "文件"}」的本地路径`);
        }
      }
      mergeIncomingAttachments(added, warnings);
    },
    [canAcceptDrop, mergeIncomingAttachments, projectRoot, showToast]
  );

  const handlePickLocalFiles = useCallback(async () => {
    if (!canAcceptDrop) {
      showToast("当前无法添加文件或图片");
      return;
    }
    if (typeof window.veloom?.files?.pickLocalAttachments === "function") {
      try {
        const res = await window.veloom.files.pickLocalAttachments(projectRoot);
        if (res && (res.attachments.length > 0 || res.warnings.length > 0)) {
          mergeIncomingAttachments(res.attachments, res.warnings);
        }
        return;
      } catch (err) {
        showToast(err instanceof Error ? err.message : "选择本地文件失败");
        return;
      }
    }
    fileInputRef.current?.click();
  }, [canAcceptDrop, mergeIncomingAttachments, projectRoot, showToast]);

  useEffect(() => {
    return installDocumentDropEvents({
      enabled: acceptDocumentDrop,
      canAcceptDrop,
      onDropFiles: (files) => {
        void intakeFiles(files);
      },
      setDragActive,
    });
  }, [acceptDocumentDrop, canAcceptDrop, intakeFiles]);

  function handleSelectMention(opt: MentionOption) {
    if (!atTrigger) return;
    const before = value.slice(0, atTrigger.start);
    const after = value.slice(caretPos);
    const nextText = `${before}${after}`;
    onChange(nextText);

    const exists = attachments.some((a) => a.kind === opt.kind && a.path === opt.path);
    if (!exists) {
      onChangeAttachments([
        ...attachments,
        {
          id: opt.id,
          kind: opt.kind,
          name: opt.name,
          path: opt.path,
          relativePath: opt.relativePath,
        },
      ]);
    }
    setCaretPos(before.length);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(before.length, before.length);
    });
  }

  function handleSelectSlash(opt: SlashOption) {
    const nextText = `/${opt.name} `;
    onChange(nextText);
    setCaretPos(nextText.length);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(nextText.length, nextText.length);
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
    if (e.nativeEvent.isComposing) return;

    if (activePopoverMode) {
      const listLen = activePopoverMode === "at" ? mentionOptions.length : slashOptions.length;
      if (listLen > 0) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setHighlightIdx((i) => (i + 1) % listLen);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setHighlightIdx((i) => (i - 1 + listLen) % listLen);
          return;
        }
        if (e.key === "Enter" || e.key === "Tab") {
          e.preventDefault();
          if (activePopoverMode === "at") {
            const picked = mentionOptions[highlightIdx];
            if (picked) handleSelectMention(picked);
          } else {
            const picked = slashOptions[highlightIdx];
            if (picked) handleSelectSlash(picked);
          }
          return;
        }
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setPopoverDismissed(true);
        return;
      }
    }

    if (e.key === "Enter") {
      const shouldSend =
        enterKeyMode === "cmd_enter"
          ? e.metaKey || e.ctrlKey
          : !e.shiftKey && !e.altKey;
      if (shouldSend) {
        e.preventDefault();
        if (!sending && !isStreaming && (value.trim() || attachments.length > 0 || hasContext)) {
          onSend();
        }
      }
    }
  }

  function handlePaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    const items = e.clipboardData?.items;
    const files: File[] = [];
    if (items && items.length > 0) {
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (item.kind === "file") {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
    } else if (e.clipboardData?.files && e.clipboardData.files.length > 0) {
      files.push(...Array.from(e.clipboardData.files));
    }
    if (files.length > 0) {
      e.preventDefault();
      void intakeFiles(files);
    }
  }

  function handleBoxDrop(e: React.DragEvent<HTMLDivElement>) {
    if (acceptDocumentDrop) return;
    if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
    e.preventDefault();
    setDragActive(false);
    if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
      void intakeFiles(e.dataTransfer.files);
    }
  }

  const canSend = !sending && Boolean(projectRoot) && (Boolean(value.trim()) || attachments.length > 0 || hasContext);

  return (
    <div className={`composer-wrap ${variant === "hero" ? "is-hero" : ""}`}>
      {showContextBar && (
        <div className="vl-composer-context">
          {!projectRoot ? (
            <button
              type="button"
              className="vl-context-chip"
              onClick={onPickProject}
              disabled={!onPickProject}
            >
              <FolderOpen size={15} />
              <span className="vl-context-chip-label">选择空间…</span>
              <ChevronDown size={12} className="vl-context-chevron" />
            </button>
          ) : (
            <div className="vl-ref-anchor" ref={refMenuRef}>
              <button
                type="button"
                className={`vl-context-chip${refAttachments.length > 0 ? " has-selection" : ""}`}
                aria-haspopup="menu"
                aria-expanded={refMenuOpen}
                aria-label={refAttachments.length > 0 ? `引用来源：${referenceSummary}` : "选择引用来源"}
                title={
                  refAttachments.length > 0
                    ? `已选引用来源：${refAttachments.map((a) => a.name).join("、")}`
                    : projectName
                      ? `从「${projectName}」选择要引用的文件或脉络文档`
                      : "选择引用来源"
                }
                disabled={isStreaming}
                onClick={() => {
                  setAddOpen(false);
                  setRefMenuOpen((v) => {
                    const next = !v;
                    if (next && totalRefCandidates > 6) {
                      requestAnimationFrame(() => refSearchInputRef.current?.focus());
                    }
                    return next;
                  });
                }}
              >
                <FolderOpen size={15} />
                <span className="vl-context-chip-label">{referenceSummary}</span>
                <ChevronDown size={12} className="vl-context-chevron" />
              </button>

              {refMenuOpen && (
                <div
                  className={`vl-ref-menu ${variant === "hero" ? "is-below" : "is-above"}`}
                  role="menu"
                  aria-label="选择引用来源"
                >
                  <div className="vl-ref-menu-head">
                    <span>引用来源 · 可多选</span>
                    {refAttachments.length > 0 && (
                      <span className="vl-ref-menu-badge">已选 {refAttachments.length} 项</span>
                    )}
                  </div>

                  {totalRefCandidates > 6 && (
                    <div className="vl-ref-menu-search">
                      <Search size={13} className="vl-ref-menu-search-ico" />
                      <input
                        ref={refSearchInputRef}
                        type="text"
                        value={refQuery}
                        onChange={(e) => setRefQuery(e.target.value)}
                        placeholder="筛选空间文件或脉络文档…"
                        aria-label="筛选引用来源"
                      />
                      {refQuery && (
                        <button
                          type="button"
                          className="vl-ref-menu-search-clear"
                          aria-label="清除筛选"
                          onClick={() => setRefQuery("")}
                        >
                          <X size={12} />
                        </button>
                      )}
                    </div>
                  )}

                  {allLoomCandidates.length > 0 && allFileCandidates.length > 0 && (
                    <div className="vl-ref-menu-tabs" role="tablist" aria-label="来源分类">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={refCategory === "all"}
                        className={refCategory === "all" ? "is-active" : undefined}
                        onClick={() => setRefCategory("all")}
                      >
                        全部
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={refCategory === "file"}
                        className={refCategory === "file" ? "is-active" : undefined}
                        onClick={() => setRefCategory("file")}
                      >
                        空间文件 ({allFileCandidates.length})
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={refCategory === "loom_note"}
                        className={refCategory === "loom_note" ? "is-active" : undefined}
                        onClick={() => setRefCategory("loom_note")}
                      >
                        脉络文档 ({allLoomCandidates.length})
                      </button>
                    </div>
                  )}

                  <div className="vl-ref-menu-list">
                    {filteredRefLoom.length === 0 && filteredRefFiles.length === 0 ? (
                      <div className="vl-ref-menu-empty">
                        {refQuery.trim()
                          ? "没有匹配的文件或脉络文档"
                          : "当前空间暂无可引用的文件或脉络文档"}
                      </div>
                    ) : (
                      <>
                        {filteredRefLoom.length > 0 && (
                          <>
                            {refCategory === "all" && filteredRefFiles.length > 0 && (
                              <div className="vl-ref-menu-group">脉络文档</div>
                            )}
                            {filteredRefLoom.map((opt) => {
                              const checked = isReferenceSelected(opt);
                              return (
                                <button
                                  key={opt.id}
                                  type="button"
                                  role="menuitemcheckbox"
                                  aria-checked={checked}
                                  className={`vl-ref-menu-item${checked ? " is-selected" : ""}`}
                                  onClick={() => handleToggleReference(opt)}
                                >
                                  <span className="vl-ref-menu-ico">
                                    <Layers size={13} />
                                  </span>
                                  <span className="vl-ref-menu-texts">
                                    <span className="vl-ref-menu-title">{opt.name}</span>
                                    <span className="vl-ref-menu-sub">{opt.subtitle}</span>
                                  </span>
                                  <span className="vl-ref-menu-check" aria-hidden="true">
                                    {checked && <Check size={14} />}
                                  </span>
                                </button>
                              );
                            })}
                          </>
                        )}
                        {filteredRefFiles.length > 0 && (
                          <>
                            {refCategory === "all" && filteredRefLoom.length > 0 && (
                              <div className="vl-ref-menu-group">空间文件</div>
                            )}
                            {filteredRefFiles.map((opt) => {
                              const checked = isReferenceSelected(opt);
                              return (
                                <button
                                  key={opt.id}
                                  type="button"
                                  role="menuitemcheckbox"
                                  aria-checked={checked}
                                  className={`vl-ref-menu-item${checked ? " is-selected" : ""}`}
                                  onClick={() => handleToggleReference(opt)}
                                >
                                  <span className="vl-ref-menu-ico">
                                    {opt.name.endsWith(".vmap") ? (
                                      <GitBranch size={13} />
                                    ) : (
                                      <FileText size={13} />
                                    )}
                                  </span>
                                  <span className="vl-ref-menu-texts">
                                    <span className="vl-ref-menu-title">{opt.name}</span>
                                    <span className="vl-ref-menu-sub">{opt.relativePath}</span>
                                  </span>
                                  <span className="vl-ref-menu-check" aria-hidden="true">
                                    {checked && <Check size={14} />}
                                  </span>
                                </button>
                              );
                            })}
                          </>
                        )}
                      </>
                    )}
                  </div>

                  <div className="vl-ref-menu-footer">
                    <button
                      type="button"
                      className="vl-ref-footer-btn"
                      disabled={refAttachments.length === 0}
                      onClick={handleClearReferences}
                    >
                      清除引用
                    </button>
                    <button
                      type="button"
                      className="vl-ref-footer-btn is-done"
                      onClick={() => setRefMenuOpen(false)}
                    >
                      {refAttachments.length > 0 ? `完成（${refAttachments.length} 项）` : "完成"}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {dragActive && acceptDocumentDrop && (
        <ChatDropOverlay
          disabled={!canAcceptDrop}
          title={canAcceptDrop ? "文件或图片拖动到此处即可添加" : "当前无法添加文件或图片"}
          desc={`支持任意本地文件、文件夹及图片；图片最多 ${MAX_IMAGES_PER_MESSAGE} 张，单张不超过 15 MB`}
        />
      )}

      {toast && (
        <div className="vl-composer-toast" role="alert" key={toast.seq}>
          <AlertCircle size={14} />
          <span>{toast.text}</span>
          <button
            type="button"
            className="vl-composer-toast-close"
            aria-label="关闭提示"
            onClick={() => setToast(null)}
          >
            <X size={12} />
          </button>
        </div>
      )}

      <div
        className={`composer-box${isQuickBar ? " is-quick-bar" : ""}${isQuickPanel ? " is-quick-panel" : ""}${!acceptDocumentDrop && dragActive ? " drag-active" : ""}`}
        onDragOver={(e) => {
          if (acceptDocumentDrop) return;
          if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
          e.preventDefault();
          if (!dragActive) setDragActive(true);
        }}
        onDragLeave={(e) => {
          if (acceptDocumentDrop) return;
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          setDragActive(false);
        }}
        onDrop={handleBoxDrop}
      >
        {activePopoverMode && (
          <div className="composer-popover" role="listbox">
            <div className="composer-popover-head">
              {activePopoverMode === "at"
                ? "引用空间文件或脉络笔记（↑↓ 选择，Enter 确认）"
                : "执行 ACP 命令或 Agent Skill（↑↓ 选择，Enter 确认）"}
            </div>
            <div className="composer-popover-list">
              {activePopoverMode === "at" ? (
                mentionOptions.length > 0 ? (
                  mentionOptions.map((opt, idx) => (
                    <button
                      key={opt.id}
                      type="button"
                      className={`composer-popover-item ${idx === highlightIdx ? "active" : ""}`}
                      onMouseEnter={() => setHighlightIdx(idx)}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        handleSelectMention(opt);
                      }}
                    >
                      <span className="composer-popover-icon">
                        {opt.kind === "loom_note" ? (
                          <Layers size={13} />
                        ) : opt.name.endsWith(".vmap") ? (
                          <GitBranch size={13} />
                        ) : (
                          <FileText size={13} />
                        )}
                      </span>
                      <span className="composer-popover-texts">
                        <span className="composer-popover-title">{opt.name}</span>
                        <span className="composer-popover-sub">{opt.subtitle}</span>
                      </span>
                    </button>
                  ))
                ) : (
                  <div className="composer-popover-empty">当前空间暂无匹配的文件或脉络文档</div>
                )
              ) : slashOptions.length > 0 ? (
                slashOptions.map((opt, idx) => (
                  <button
                    key={opt.name}
                    type="button"
                    className={`composer-popover-item ${idx === highlightIdx ? "active" : ""}`}
                    onMouseEnter={() => setHighlightIdx(idx)}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      handleSelectSlash(opt);
                    }}
                  >
                    <span className="composer-popover-icon">
                      <Sparkles size={13} />
                    </span>
                    <span className="composer-popover-texts">
                      <span className="composer-popover-title">/{opt.name}</span>
                      <span className="composer-popover-sub">{opt.description}</span>
                    </span>
                    <span className="composer-popover-tag">
                      {opt.source === "acp" ? "命令" : "Skill"}
                    </span>
                  </button>
                ))
              ) : (
                <div className="composer-popover-empty">当前引擎暂无匹配的技能或命令</div>
              )}
            </div>
          </div>
        )}

        {quickSourcesSlot}

        <ComposerAttachmentRail
          attachments={attachments}
          onRemove={(id) => onChangeAttachments(attachments.filter((a) => a.id !== id))}
        />

        {isQuickBar ? (
          <div className="vl-quick-bar-row">
            <div className="composer-add" ref={addRef}>
              <button
                type="button"
                className="vl-quick-bar-icon-btn"
                title="添加文件或调用指令"
                aria-label="添加文件或调用指令"
                aria-haspopup="menu"
                aria-expanded={addOpen}
                disabled={!projectRoot || isStreaming}
                onClick={() => {
                  setRefMenuOpen(false);
                  setAddOpen((v) => !v);
                }}
              >
                <Plus size={18} />
              </button>
              {addOpen && (
                <div className="composer-add-menu" role="menu" aria-label="添加内容">
                  <div className="composer-add-section">添加</div>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setAddOpen(false);
                      void handlePickLocalFiles();
                    }}
                  >
                    <Paperclip size={14} />
                    <span>添加本地文件或图片</span>
                  </button>
                  <div className="composer-add-section">快捷入口</div>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setAddOpen(false);
                      triggerShortcutPrefix("@");
                    }}
                  >
                    <AtSign size={14} />
                    <span>引用空间文件或脉络</span>
                    <kbd>@</kbd>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setAddOpen(false);
                      triggerShortcutPrefix("/");
                    }}
                  >
                    <Slash size={14} />
                    <span>选择技能或命令</span>
                    <kbd>/</kbd>
                  </button>
                </div>
              )}
            </div>

            <textarea
              ref={textareaRef}
              rows={1}
              className="composer-textarea vl-quick-bar-input"
              aria-label="快捷对话输入"
              placeholder={placeholder ?? (projectRoot ? "继续提问，或描述你想完成的任务…" : "选择空间后开始对话…")}
              value={value}
              onChange={(e) => {
                setPopoverDismissed(false);
                onChange(e.target.value);
                setCaretPos(e.target.selectionStart ?? e.target.value.length);
              }}
              onSelect={(e) => {
                setCaretPos((e.target as HTMLTextAreaElement).selectionStart ?? 0);
              }}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
            />

            <div className="vl-quick-bar-actions">
              {quickOptionsSlot}
              {isStreaming ? (
                <button
                  type="button"
                  className="composer-send-circle vl-quick-bar-send is-stop"
                  title="停止生成"
                  aria-label="停止生成"
                  onClick={onCancel}
                >
                  <Square size={11} fill="currentColor" />
                </button>
              ) : (
                <button
                  type="button"
                  className="composer-send-circle vl-quick-bar-send"
                  title={enterKeyMode === "cmd_enter" ? "发送 (⌘+Enter)" : "发送 (Enter)"}
                  aria-label="发送"
                  disabled={!canSend}
                  onClick={onSend}
                >
                  <ArrowUp size={15} strokeWidth={2.2} />
                </button>
              )}
              {quickCollapseSlot}
            </div>
          </div>
        ) : (
          <>
            <textarea
              ref={textareaRef}
              className="composer-textarea"
              aria-label="对话输入"
              placeholder={placeholder ?? (projectRoot ? "描述任务，@ 引用文件，/ 选择技能…" : "选择空间后开始对话…")}
              value={value}
              onChange={(e) => {
                setPopoverDismissed(false);
                onChange(e.target.value);
                setCaretPos(e.target.selectionStart ?? e.target.value.length);
              }}
              onSelect={(e) => {
                setCaretPos((e.target as HTMLTextAreaElement).selectionStart ?? 0);
              }}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
            />

            <div className="composer-footer">
              <div className="composer-tools-left">
                <div className="composer-add" ref={addRef}>
                  <button
                    type="button"
                    className="composer-tool-btn is-primary-add"
                    title="添加文件或调用指令"
                    aria-label="添加文件或调用指令"
                    aria-haspopup="menu"
                    aria-expanded={addOpen}
                    disabled={!projectRoot || isStreaming}
                    onClick={() => {
                      setRefMenuOpen(false);
                      setAddOpen((v) => !v);
                    }}
                  >
                    <Plus size={15} />
                  </button>
                  {addOpen && (
                    <div className="composer-add-menu" role="menu" aria-label="添加内容">
                      <div className="composer-add-section">添加</div>
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setAddOpen(false);
                          void handlePickLocalFiles();
                        }}
                      >
                        <Paperclip size={14} />
                        <span>添加本地文件或图片</span>
                      </button>
                      <div className="composer-add-section">快捷入口</div>
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setAddOpen(false);
                          triggerShortcutPrefix("@");
                        }}
                      >
                        <AtSign size={14} />
                        <span>引用空间文件或脉络</span>
                        <kbd>@</kbd>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setAddOpen(false);
                          triggerShortcutPrefix("/");
                        }}
                      >
                        <Slash size={14} />
                        <span>选择技能或命令</span>
                        <kbd>/</kbd>
                      </button>
                    </div>
                  )}
                </div>
                {onToggleLoomReference && (
                  <button
                    type="button"
                    className={`lv2-composer-loom-pill${loomReferenceEnabled ? " is-active" : ""}`}
                    aria-pressed={loomReferenceEnabled}
                    disabled={!projectRoot || isStreaming}
                    title={
                      loomReferenceEnabled
                        ? "已开启「脉络引用」：本会话按需只读查阅空间脉络，对话结束后自动将新增记录与衍生品摘要沉淀进脉络"
                        : "点击开启「脉络引用」：当前为纯临时对话，不查脉络也不自动沉淀"
                    }
                    onClick={onToggleLoomReference}
                  >
                    <Layers size={13} />
                    <span>脉络引用</span>
                  </button>
                )}
                {!acceptDocumentDrop && dragActive && <span className="composer-path">松开鼠标以添加文件</span>}
              </div>

              <div className="composer-controls-right">
                <EnginePicker
                  providers={providers}
                  providerId={providerId}
                  config={config}
                  selectedModelId={selectedModelId}
                  selectedThoughtLevel={selectedThoughtLevel}
                  loadingConfig={loadingConfig}
                  disabled={isStreaming}
                  onSelectProvider={onSelectProvider}
                  onSelectModel={onSelectModel}
                  onSelectThoughtLevel={onSelectThoughtLevel}
                />

                {isStreaming ? (
                  <button
                    type="button"
                    className="composer-send-circle is-stop"
                    title="停止生成"
                    aria-label="停止生成"
                    onClick={onCancel}
                  >
                    <Square size={12} fill="currentColor" />
                  </button>
                ) : (
                  <button
                    type="button"
                    className="composer-send-circle"
                    title={enterKeyMode === "cmd_enter" ? "发送 (⌘+Enter)" : "发送 (Enter)"}
                    aria-label="发送"
                    disabled={!canSend}
                    onClick={onSend}
                  >
                    <ArrowUp size={16} strokeWidth={2.2} />
                  </button>
                )}
              </div>
            </div>
          </>
        )}

        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files && e.target.files.length > 0) {
              void intakeFiles(e.target.files);
            }
            e.target.value = "";
          }}
        />
      </div>
    </div>
  );
}
