import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AtSign,
  BarChart3,
  Check,
  ChevronDown,
  FileText,
  Folder,
  FolderOpen,
  GitBranch,
  MessageSquare,
  Paperclip,
  Plug,
  Plus,
  ScrollText,
  Search,
  Sparkles,
  SquareSlash,
  Terminal,
  X,
} from "lucide-react";
import { LoomGraphIcon } from "./LoomGraphIcon.js";
import { isChartFileName, isMindMapFileName } from "../../../shared/src/AttachmentTypes.js";
import type { PromptAttachment } from "../../../shared/src/Types.js";
import { attachmentDedupKey, type MentionOption, type SlashOption } from "./ComposerHelpers.js";

export interface ComposerContextBarProps {
  variant: "hero" | "docked";
  projectRoot: string | null;
  projectName: string | null;
  onPickProject?: () => void;
  isStreaming: boolean;
  attachments: PromptAttachment[];
  onChangeAttachments: (next: PromptAttachment[]) => void;
  allLoomCandidates: MentionOption[];
  allFileCandidates: MentionOption[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onBeforeOpen: () => void;
}

export function ComposerContextBar({
  variant,
  projectRoot,
  projectName,
  onPickProject,
  isStreaming,
  attachments,
  onChangeAttachments,
  allLoomCandidates,
  allFileCandidates,
  open,
  onOpenChange,
  onBeforeOpen,
}: ComposerContextBarProps) {
  const [refQuery, setRefQuery] = useState("");
  const [refCategory, setRefCategory] = useState<"all" | "file" | "loom_note">("all");
  const refMenuRef = useRef<HTMLDivElement>(null);
  const refSearchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) {
      setRefQuery("");
      setRefCategory("all");
      return;
    }
    const close = (event: PointerEvent) => {
      if (!refMenuRef.current?.contains(event.target as Node)) onOpenChange(false);
    };
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onOpenChange(false);
        refMenuRef.current?.querySelector<HTMLButtonElement>(".vl-context-chip")?.focus();
      }
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", onEscape);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", onEscape);
    };
  }, [open, onOpenChange]);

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
      (item) => item.name.toLowerCase().includes(q) || (item.relativePath ?? "").toLowerCase().includes(q)
    );
  }, [allLoomCandidates, refCategory, refQuery]);

  const filteredRefFiles = useMemo(() => {
    if (refCategory === "loom_note") return [];
    const q = refQuery.trim().toLowerCase();
    if (!q) return allFileCandidates.slice(0, 80);
    return allFileCandidates
      .filter(
        (item) => item.name.toLowerCase().includes(q) || (item.relativePath ?? "").toLowerCase().includes(q)
      )
      .slice(0, 80);
  }, [allFileCandidates, refCategory, refQuery]);

  const totalRefCandidates = allLoomCandidates.length + allFileCandidates.length;

  function isReferenceSelected(opt: MentionOption): boolean {
    return attachments.some((a) => attachmentDedupKey(a) === attachmentDedupKey(opt));
  }

  function handleToggleReference(opt: MentionOption) {
    const exists = isReferenceSelected(opt);
    if (exists) {
      onChangeAttachments(attachments.filter((a) => attachmentDedupKey(a) !== attachmentDedupKey(opt)));
    } else {
      onChangeAttachments([
        ...attachments,
        {
          id: opt.id,
          kind: opt.kind,
          name: opt.name,
          library: opt.library,
          sourceLabel: opt.sourceLabel,
          path: opt.path,
          relativePath: opt.relativePath,
        },
      ]);
    }
  }

  function handleClearReferences() {
    onChangeAttachments(attachments.filter((a) => !refAttachments.includes(a)));
  }

  return (
    <div className="vl-composer-context">
      {!projectRoot ? (
        <button type="button" className="vl-context-chip" onClick={onPickProject} disabled={!onPickProject}>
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
            aria-expanded={open}
            aria-label={refAttachments.length > 0 ? `引用来源：${referenceSummary}` : "选择引用来源"}
            title={
              refAttachments.length > 0
                ? `已选引用来源：${refAttachments.map((a) => a.name).join("、")}`
                : projectName
                  ? `从「${projectName}」选择要引用的文件或 Loomi 资料`
                  : "选择引用来源"
            }
            disabled={isStreaming}
            onClick={() => {
              onBeforeOpen();
              const next = !open;
              onOpenChange(next);
              if (next && totalRefCandidates > 6) {
                requestAnimationFrame(() => refSearchInputRef.current?.focus());
              }
            }}
          >
            <FolderOpen size={15} />
            <span className="vl-context-chip-label">{referenceSummary}</span>
            <ChevronDown size={12} className="vl-context-chevron" />
          </button>

          {open && (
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
                    placeholder="筛选空间文件或 Loomi 资料…"
                    aria-label="筛选引用来源"
                  />
                  {refQuery && (
                    <button
                      type="button"
                      className="vl-ref-menu-search-clear"
                      title="清除筛选"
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
                    Loomi 资料 ({allLoomCandidates.length})
                  </button>
                </div>
              )}

              <div className="vl-ref-menu-list">
                {filteredRefLoom.length === 0 && filteredRefFiles.length === 0 ? (
                  <div className="vl-ref-menu-empty">
                    {refQuery.trim()
                      ? "没有匹配的文件或 Loomi 资料"
                      : "当前空间暂无可引用的文件或 Loomi 资料"}
                  </div>
                ) : (
                  <>
                    {filteredRefLoom.length > 0 && (
                      <>
                        {refCategory === "all" && filteredRefFiles.length > 0 && (
                          <div className="vl-ref-menu-group">Loomi 资料</div>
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
                                <LoomGraphIcon size={13} />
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
                                {isMindMapFileName(opt.name) ? (
                                  <GitBranch size={13} />
                                ) : isChartFileName(opt.name) ? (
                                  <BarChart3 size={13} />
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
                  onClick={() => onOpenChange(false)}
                >
                  {refAttachments.length > 0 ? `完成（${refAttachments.length} 项）` : "完成"}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export interface ComposerAutocompletePopoverProps {
  mode: "at" | "slash";
  mentionOptions: MentionOption[];
  slashOptions: SlashOption[];
  highlightIdx: number;
  onHighlightChange: (idx: number) => void;
  onSelectMention: (opt: MentionOption) => void;
  onSelectSlash: (opt: SlashOption) => void;
}

export function ComposerAutocompletePopover({
  mode,
  mentionOptions,
  slashOptions,
  highlightIdx,
  onHighlightChange,
  onSelectMention,
  onSelectSlash,
}: ComposerAutocompletePopoverProps) {
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const active = listRef.current?.querySelector<HTMLElement>(".composer-popover-item.active");
    active?.scrollIntoView({ block: "nearest" });
  }, [highlightIdx, mode]);

  const mentionSections = useMemo(() => {
    if (mode !== "at") return [];
    const order: Array<{ kind: MentionOption["kind"]; label: string }> = [
      { kind: "loom_note", label: "Loomi 资料" },
      { kind: "rule", label: "规则" },
      { kind: "plugin", label: "插件与 MCP" },
      { kind: "conversation", label: "历史对话" },
      { kind: "file", label: "工作区" },
    ];
    return order
      .map((sec) => ({
        ...sec,
        entries: mentionOptions.map((opt, idx) => ({ opt, idx })).filter(({ opt }) => opt.kind === sec.kind),
      }))
      .filter((sec) => sec.entries.length > 0);
  }, [mode, mentionOptions]);

  const slashSections = useMemo(() => {
    if (mode !== "slash") return [];
    const commands = slashOptions
      .map((opt, idx) => ({ opt, idx }))
      .filter(({ opt }) => opt.category === "command");
    const skillItems = slashOptions
      .map((opt, idx) => ({ opt, idx }))
      .filter(({ opt }) => opt.category === "skill");
    const templateItems = slashOptions
      .map((opt, idx) => ({ opt, idx }))
      .filter(({ opt }) => opt.category === "template");
    const sections: Array<{ key: string; label: string; entries: Array<{ opt: SlashOption; idx: number }> }> =
      [];
    if (commands.length > 0) sections.push({ key: "command", label: "引擎内置命令", entries: commands });
    if (skillItems.length > 0) sections.push({ key: "skill", label: "技能", entries: skillItems });
    if (templateItems.length > 0)
      sections.push({ key: "template", label: "常用提示词模板", entries: templateItems });
    return sections;
  }, [mode, slashOptions]);

  const renderMentionIcon = (opt: MentionOption) => {
    if (opt.kind === "loom_note") return <LoomGraphIcon size={14} />;
    if (opt.kind === "rule") return <ScrollText size={14} />;
    if (opt.kind === "plugin") return <Plug size={14} />;
    if (opt.kind === "conversation") return <MessageSquare size={14} />;
    if (opt.isDirectory) return <Folder size={14} />;
    if (isMindMapFileName(opt.name)) return <GitBranch size={14} />;
    if (isChartFileName(opt.name)) return <BarChart3 size={14} />;
    return <FileText size={14} />;
  };

  const renderMentionRow = (opt: MentionOption, idx: number) => (
    <button
      key={opt.id}
      type="button"
      role="option"
      aria-selected={idx === highlightIdx}
      className={`composer-popover-item ${idx === highlightIdx ? "active" : ""}`}
      onMouseEnter={() => onHighlightChange(idx)}
      onMouseDown={(e) => {
        e.preventDefault();
        onSelectMention(opt);
      }}
    >
      <span className="composer-popover-icon">{renderMentionIcon(opt)}</span>
      <span className="composer-popover-title">{opt.isDirectory ? `${opt.name}/` : opt.name}</span>
      {opt.subtitle && opt.subtitle !== opt.name && (
        <span className="composer-popover-sub">{opt.subtitle}</span>
      )}
      {opt.sourceLabel && (opt.kind === "rule" || opt.kind === "plugin") && (
        <span className="composer-popover-tag">{opt.sourceLabel}</span>
      )}
    </button>
  );

  return (
    <div className="composer-popover" role="listbox" aria-label={mode === "at" ? "引用上下文" : "技能与命令"}>
      <div className="composer-popover-list" ref={listRef}>
        {mode === "at" ? (
          mentionSections.length > 0 ? (
            mentionSections.map((section) => (
              <React.Fragment key={section.kind}>
                <div className="composer-popover-group">{section.label}</div>
                {section.entries.map(({ opt, idx }) => renderMentionRow(opt, idx))}
              </React.Fragment>
            ))
          ) : (
            <div className="composer-popover-empty">暂无匹配的 Loomi、规则、插件、对话或工作区文件</div>
          )
        ) : slashSections.length > 0 ? (
          slashSections.map((section) => (
            <React.Fragment key={section.key}>
              {slashSections.length > 1 && <div className="composer-popover-group">{section.label}</div>}
              {section.entries.map(({ opt, idx }) => (
                <button
                  key={`${opt.category}:${opt.template?.id ?? opt.name}`}
                  type="button"
                  role="option"
                  aria-selected={idx === highlightIdx}
                  className={`composer-popover-item ${idx === highlightIdx ? "active" : ""}`}
                  onMouseEnter={() => onHighlightChange(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    onSelectSlash(opt);
                  }}
                >
                  <span className="composer-popover-icon">
                    {opt.category === "command" ? (
                      <Terminal size={14} />
                    ) : opt.category === "template" ? (
                      <FileText size={14} />
                    ) : (
                      <Sparkles size={14} />
                    )}
                  </span>
                  <span className="composer-popover-title">{opt.displayName}</span>
                  {opt.hint && <span className="composer-popover-hint">{opt.hint}</span>}
                  {opt.description && <span className="composer-popover-sub">{opt.description}</span>}
                  {opt.sourceLabel && <span className="composer-popover-tag">{opt.sourceLabel}</span>}
                </button>
              ))}
            </React.Fragment>
          ))
        ) : (
          <div className="composer-popover-empty">当前引擎暂无匹配的技能、模板或命令</div>
        )}
      </div>
    </div>
  );
}

export interface ComposerAddMenuProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onBeforeOpen: () => void;
  disabled: boolean;
  buttonClassName: string;
  iconSize: number;
  onPickLocalFiles: () => void;
  onTriggerShortcut: (prefix: "@" | "/") => void;
}

export function ComposerAddMenu({
  open,
  onOpenChange,
  onBeforeOpen,
  disabled,
  buttonClassName,
  iconSize,
  onPickLocalFiles,
  onTriggerShortcut,
}: ComposerAddMenuProps) {
  const addRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => {
      if (!addRef.current?.contains(event.target as Node)) onOpenChange(false);
    };
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onOpenChange(false);
        addRef.current?.querySelector("button")?.focus();
      }
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", onEscape);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", onEscape);
    };
  }, [open, onOpenChange]);

  return (
    <div className="composer-add" ref={addRef}>
      <button
        type="button"
        className={buttonClassName}
        title="添加上下文或调用技能"
        aria-label="添加上下文或调用技能"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => {
          onBeforeOpen();
          onOpenChange(!open);
        }}
      >
        <Plus size={iconSize} />
      </button>
      {open && (
        <div className="composer-add-menu" role="menu" aria-label="添加上下文">
          <div className="composer-add-section">添加上下文</div>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onOpenChange(false);
              onPickLocalFiles();
            }}
          >
            <Paperclip size={15} />
            <span>文件或文件夹</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onOpenChange(false);
              onTriggerShortcut("@");
            }}
          >
            <AtSign size={15} />
            <span>引用</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onOpenChange(false);
              onTriggerShortcut("/");
            }}
          >
            <SquareSlash size={15} />
            <span>技能与命令</span>
          </button>
        </div>
      )}
    </div>
  );
}
