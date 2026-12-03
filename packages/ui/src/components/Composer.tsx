import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  AtSign,
  FileText,
  GitBranch,
  Layers,
  Plus,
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
import { EnginePicker } from "./EnginePicker.js";

interface ComposerProps {
  variant?: "hero" | "docked";
  value: string;
  onChange: (value: string) => void;
  attachments: PromptAttachment[];
  onChangeAttachments: (next: PromptAttachment[]) => void;
  projectRoot: string | null;
  projectName: string | null;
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
  value,
  onChange,
  attachments,
  onChangeAttachments,
  projectRoot,
  projectName,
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
  const [caretPos, setCaretPos] = useState(0);
  const [projectFiles, setProjectFiles] = useState<FileEntry[]>([]);
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [popoverDismissed, setPopoverDismissed] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const addRef = useRef<HTMLDivElement>(null);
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

  const atTrigger = useMemo(
    () => (popoverDismissed ? null : detectAtTrigger(value, caretPos)),
    [value, caretPos, popoverDismissed]
  );
  const slashTrigger = useMemo(
    () => (popoverDismissed || atTrigger ? null : detectSlashTrigger(value, caretPos)),
    [value, caretPos, popoverDismissed, atTrigger]
  );

  // Refresh project file index whenever project changes or @ opens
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
    if (!atTrigger || !projectRoot) return;
    let current = true;
    void window.veloom.files.listProjectFiles(projectRoot).then(list => { if (current) setProjectFiles(list); });
    return () => { current = false; };
  }, [Boolean(atTrigger), projectRoot]);

  const mentionOptions = useMemo<MentionOption[]>(() => {
    if (!atTrigger) return [];
    const q = atTrigger.query.trim().toLowerCase();
    const out: MentionOption[] = [];

    if (loomDocs.length > 0 && loomSpaceDir) {
      for (const doc of loomDocs) {
        const rel = `docs/${doc.slug}.md`;
        const fullPath = `${loomSpaceDir}/${rel}`;
        if (!q || doc.title.toLowerCase().includes(q) || doc.slug.toLowerCase().includes(q)) {
          out.push({
            id: `loom2:${doc.docId}`,
            kind: "loom_note",
            name: doc.title,
            subtitle: `本空间脉络 · ${doc.role}`,
            path: fullPath,
            relativePath: rel,
          });
        }
      }
    } else if (loomEnabled && loomOverview) {
      const loomCandidates: MentionOption[] = [
        {
          id: "loom:SUMMARY.md",
          kind: "loom_note",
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
      for (const item of loomCandidates) {
        if (
          !q ||
          item.name.toLowerCase().includes(q) ||
          item.relativePath.toLowerCase().includes(q)
        ) {
          out.push(item);
        }
      }
    }

    for (const f of projectFiles) {
      if (f.isDirectory) continue;
      if (
        !q ||
        f.name.toLowerCase().includes(q) ||
        f.relativePath.toLowerCase().includes(q)
      ) {
        out.push({
          id: `file:${f.path}`,
          kind: "file",
          name: f.name,
          subtitle: `空间 · ${f.relativePath}`,
          path: f.path,
          relativePath: f.relativePath,
        });
      }
      if (out.length >= 14) break;
    }

    return out.slice(0, 12);
  }, [atTrigger, loomDocs, loomSpaceDir, loomEnabled, loomOverview, projectFiles]);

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

  const activePopoverMode: "at" | "slash" | null =
    atTrigger && mentionOptions.length > 0
      ? "at"
      : slashTrigger && slashOptions.length > 0
        ? "slash"
        : null;

  useEffect(() => {
    setHighlightIdx(0);
  }, [activePopoverMode, atTrigger?.query, slashTrigger?.query]);

  async function addImageFiles(files: FileList | File[]) {
    const arr = Array.from(files);
    const added: PromptAttachment[] = [];
    for (const file of arr) {
      const att = await readFileAsImageAttachment(file);
      if (att) added.push(att);
    }
    if (added.length > 0) {
      onChangeAttachments([...attachments, ...added]);
    }
  }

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
    if (!items) return;
    const imgFiles: File[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const f = item.getAsFile();
        if (f) imgFiles.push(f);
      }
    }
    if (imgFiles.length > 0) {
      e.preventDefault();
      void addImageFiles(imgFiles);
    }
  }

  function handleDrop(e: React.DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragActive(false);
    if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
      void addImageFiles(e.dataTransfer.files);
    }
  }

  const canSend = !sending && Boolean(projectRoot) && (Boolean(value.trim()) || attachments.length > 0 || hasContext);

  return (
    <div className={`composer-wrap ${variant === "hero" ? "is-hero" : ""}`}>
      <div
        className={`composer-box ${dragActive ? "drag-active" : ""}`}
        onDragOver={(e) => {
          e.preventDefault();
          if (!dragActive) setDragActive(true);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          setDragActive(false);
        }}
        onDrop={handleDrop}
      >
        {activePopoverMode && (
          <div className="composer-popover" role="listbox">
            <div className="composer-popover-head">
              {activePopoverMode === "at"
                ? "引用空间文件或脉络笔记（↑↓ 选择，Enter 确认）"
                : "执行 ACP 命令或 Agent Skill（↑↓ 选择，Enter 确认）"}
            </div>
            <div className="composer-popover-list">
              {activePopoverMode === "at"
                ? mentionOptions.map((opt, idx) => (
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
                : slashOptions.map((opt, idx) => (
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
                  ))}
            </div>
          </div>
        )}

        {attachments.length > 0 && (
          <div className="composer-attachments">
            {attachments.map((att) => (
              <div className={`composer-chip kind-${att.kind}`} key={att.id}>
                {att.kind === "image" && att.dataBase64 ? (
                  <img
                    className="composer-chip-thumb"
                    src={`data:${att.mimeType || "image/png"};base64,${att.dataBase64}`}
                    alt={att.name}
                  />
                ) : att.kind === "loom_note" ? (
                  <Layers size={12} />
                ) : (
                  <FileText size={12} />
                )}
                <span className="composer-chip-name" title={att.relativePath || att.name}>
                  {att.name}
                </span>
                <button
                  type="button"
                  className="composer-chip-remove"
                  aria-label="移除附件"
                  onClick={() => onChangeAttachments(attachments.filter((a) => a.id !== att.id))}
                >
                  <X size={11} />
                </button>
              </div>
            ))}
          </div>
        )}

        <textarea
          ref={textareaRef}
          className="composer-textarea"
          aria-label="对话输入"
          placeholder={projectRoot ? "描述任务，@ 引用文件，/ 选择技能…" : "选择项目后开始对话…"}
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

        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files && e.target.files.length > 0) {
              void addImageFiles(e.target.files);
            }
            e.target.value = "";
          }}
        />

        <div className="composer-footer">
          <div className="composer-tools-left">
            <div className="composer-add" ref={addRef}>
              <button
              type="button"
              className="composer-tool-btn is-primary-add"
              title="添加附件、引用或技能"
              aria-label="添加附件、引用或技能"
              aria-expanded={addOpen}
              disabled={!projectRoot || isStreaming}
              onClick={() => setAddOpen(v => !v)}
              >
                <Plus size={15} />
              </button>
              {addOpen && (
                <div className="composer-add-menu">
                  <button type="button" onClick={() => { setAddOpen(false); fileInputRef.current?.click(); }}><Plus size={14} />添加图片</button>
                  <button type="button" onClick={() => { setAddOpen(false); triggerShortcutPrefix("@"); }}><AtSign size={14} />引用文件或脉络</button>
                  <button type="button" onClick={() => { setAddOpen(false); triggerShortcutPrefix("/"); }}><Slash size={14} />命令与技能</button>
                </div>
              )}
            </div>
            <button
              type="button"
              className="composer-tool-btn"
              title="引用空间文件或脉络笔记 (@)"
              aria-label="引用文件或脉络"
              disabled={!projectRoot || isStreaming}
              onClick={() => triggerShortcutPrefix("@")}
            >
              <AtSign size={14} />
            </button>
            <button
              type="button"
              className="composer-tool-btn"
              title="唤起 ACP 命令或 Agent Skill (/)"
              aria-label="唤起命令或技能"
              disabled={!projectRoot || isStreaming}
              onClick={() => triggerShortcutPrefix("/")}
            >
              <Slash size={13} />
            </button>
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
                <Layers size={12.5} />
                <span>脉络引用</span>
              </button>
            )}
            {dragActive && <span className="composer-path">松开鼠标以附加图片</span>}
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
      </div>
    </div>
  );
}
