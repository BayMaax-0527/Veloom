import type { PromptAttachment } from "@veloom/shared";
import { isChartFileName, isMindMapFileName } from "@veloom/shared/AttachmentTypes.js";
import {
  AtSign,
  BarChart3,
  Check,
  ChevronDown,
  Compass,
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
  Users,
  X,
} from "lucide-react";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { attachmentDedupKey, type MentionOption, type SlashOption } from "./ComposerHelpers.js";
import { LoomGraphIcon } from "./LoomGraphIcon.js";
import { ReplayIcon } from "./ReplayMenu.js";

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
  const { t } = useT();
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
    if (refAttachments.length === 0) return t("cm.menu.refSource");
    if (refAttachments.length === 1) return refAttachments[0].name;
    return t("cm.menu.refSummaryMulti", { name: refAttachments[0].name, count: refAttachments.length });
  }, [refAttachments, t]);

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
    if (opt.kind === "session_ref") return;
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
          <span className="vl-context-chip-label">{t("cm.menu.selectSpace")}</span>
          <ChevronDown size={12} className="vl-context-chevron" />
        </button>
      ) : (
        <div className="vl-ref-anchor" ref={refMenuRef}>
          <button
            type="button"
            className={`vl-context-chip${refAttachments.length > 0 ? " has-selection" : ""}`}
            aria-haspopup="menu"
            aria-expanded={open}
            aria-label={
              refAttachments.length > 0
                ? t("cm.menu.refSourceAria", { summary: referenceSummary })
                : t("cm.menu.selectRefSource")
            }
            title={
              refAttachments.length > 0
                ? t("cm.menu.selectedRefTitle", {
                    names: refAttachments.map((a) => a.name).join(t("cm.common.listSep")),
                  })
                : projectName
                  ? t("cm.menu.selectFromProject", { projectName })
                  : t("cm.menu.selectRefSource")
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
              aria-label={t("cm.menu.selectRefSource")}
            >
              <div className="vl-ref-menu-head">
                <span>{t("cm.menu.refMultiHeader")}</span>
                {refAttachments.length > 0 && (
                  <span className="vl-ref-menu-badge">
                    {t("cm.menu.selectedCount", { count: refAttachments.length })}
                  </span>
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
                    placeholder={t("cm.menu.filterRefPlaceholder")}
                    aria-label={t("cm.menu.filterRefAria")}
                  />
                  {refQuery && (
                    <button
                      type="button"
                      className="vl-ref-menu-search-clear"
                      title={t("cm.menu.clearFilter")}
                      aria-label={t("cm.menu.clearFilter")}
                      onClick={() => setRefQuery("")}
                    >
                      <X size={12} />
                    </button>
                  )}
                </div>
              )}

              {allLoomCandidates.length > 0 && allFileCandidates.length > 0 && (
                <div className="vl-ref-menu-tabs" role="tablist" aria-label={t("cm.menu.sourceCategoryAria")}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={refCategory === "all"}
                    className={refCategory === "all" ? "is-active" : undefined}
                    onClick={() => setRefCategory("all")}
                  >
                    {t("cm.common.all")}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={refCategory === "file"}
                    className={refCategory === "file" ? "is-active" : undefined}
                    onClick={() => setRefCategory("file")}
                  >
                    {t("cm.menu.spaceFilesCount", { count: allFileCandidates.length })}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={refCategory === "loom_note"}
                    className={refCategory === "loom_note" ? "is-active" : undefined}
                    onClick={() => setRefCategory("loom_note")}
                  >
                    {t("cm.menu.loomNotesCount", { count: allLoomCandidates.length })}
                  </button>
                </div>
              )}

              <div className="vl-ref-menu-list">
                {filteredRefLoom.length === 0 && filteredRefFiles.length === 0 ? (
                  <div className="vl-ref-menu-empty">
                    {refQuery.trim() ? t("cm.menu.noMatchingRefs") : t("cm.menu.noAvailableRefs")}
                  </div>
                ) : (
                  <>
                    {filteredRefLoom.length > 0 && (
                      <>
                        {refCategory === "all" && filteredRefFiles.length > 0 && (
                          <div className="vl-ref-menu-group">{t("cm.menu.loomNotes")}</div>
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
                          <div className="vl-ref-menu-group">{t("cm.menu.spaceFiles")}</div>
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
                  {t("cm.menu.clearRefs")}
                </button>
                <button
                  type="button"
                  className="vl-ref-footer-btn is-done"
                  onClick={() => onOpenChange(false)}
                >
                  {refAttachments.length > 0
                    ? t("cm.menu.doneCount", { count: refAttachments.length })
                    : t("cm.common.done")}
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
  const { t } = useT();
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const active = listRef.current?.querySelector<HTMLElement>(".composer-popover-item.active");
    active?.scrollIntoView({ block: "nearest" });
  }, [highlightIdx, mode]);

  const mentionSections = useMemo(() => {
    if (mode !== "at") return [];
    const order: Array<{ key: string; kinds: ReadonlyArray<MentionOption["kind"]>; label: string }> = [
      { key: "loom_note", kinds: ["loom_note"], label: t("cm.menu.loomNotes") },
      { key: "rule", kinds: ["rule"], label: t("cm.common.rule") },
      { key: "plugin", kinds: ["plugin"], label: t("cm.menu.pluginsMcp") },
      { key: "session_ref", kinds: ["session_ref", "conversation"], label: t("ac.sessionRef.sectionLabel") },
      { key: "file", kinds: ["file"], label: t("cm.menu.workspace") },
    ];
    return order
      .map((sec) => ({
        ...sec,
        entries: mentionOptions
          .map((opt, idx) => ({ opt, idx }))
          .filter(({ opt }) => sec.kinds.includes(opt.kind)),
      }))
      .filter((sec) => sec.entries.length > 0);
  }, [mode, mentionOptions, t]);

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
    if (commands.length > 0)
      sections.push({ key: "command", label: t("cm.menu.engineCommands"), entries: commands });
    if (skillItems.length > 0)
      sections.push({ key: "skill", label: t("cm.menu.skills"), entries: skillItems });
    if (templateItems.length > 0)
      sections.push({ key: "template", label: t("cm.menu.promptTemplates"), entries: templateItems });
    return sections;
  }, [mode, slashOptions, t]);

  const renderMentionIcon = (opt: MentionOption) => {
    if (opt.kind === "loom_note") return <LoomGraphIcon size={14} />;
    if (opt.kind === "rule") return <ScrollText size={14} />;
    if (opt.kind === "plugin") return <Plug size={14} />;
    if (opt.kind === "session_ref" || opt.kind === "conversation") return <MessageSquare size={14} />;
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
    <div
      className="composer-popover"
      role="listbox"
      aria-label={mode === "at" ? t("cm.menu.refContextAria") : t("cm.menu.skillsCommands")}
    >
      <div className="composer-popover-list" ref={listRef}>
        {mode === "at" ? (
          mentionSections.length > 0 ? (
            mentionSections.map((section) => (
              <React.Fragment key={section.key}>
                <div className="composer-popover-group">{section.label}</div>
                {section.entries.map(({ opt, idx }) => renderMentionRow(opt, idx))}
              </React.Fragment>
            ))
          ) : (
            <div className="composer-popover-empty">{t("cm.menu.emptyMention")}</div>
          )
        ) : slashSections.length > 0 ? (
          slashSections.map((section) => (
            <React.Fragment key={section.key}>
              {slashSections.length > 1 && <div className="composer-popover-group">{section.label}</div>}
              {section.entries.map(({ opt, idx }) => (
                <button
                  key={opt.replay?.selectedSkillId ?? `${opt.category}:${opt.template?.id ?? opt.name}`}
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
                    {opt.replay ? (
                      <ReplayIcon format={opt.targetFormat} />
                    ) : opt.category === "command" ? (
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
          <div className="composer-popover-empty">{t("cm.menu.emptySlash")}</div>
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
  attachDisabled?: boolean;
  buttonClassName: string;
  iconSize: number;
  onPickLocalFiles: () => void;
  onTriggerShortcut: (prefix: "@" | "/") => void;
  planMode?: boolean;
  onTogglePlanMode?: () => void;
  teamMode?: boolean;
  onToggleTeamMode?: () => void;
}

export function ComposerAddMenu({
  open,
  onOpenChange,
  onBeforeOpen,
  disabled,
  attachDisabled = false,
  buttonClassName,
  iconSize,
  onPickLocalFiles,
  onTriggerShortcut,
  planMode = false,
  onTogglePlanMode,
  teamMode = false,
  onToggleTeamMode,
}: ComposerAddMenuProps) {
  const { t } = useT();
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
        title={t("cm.menu.addOrSkill")}
        aria-label={t("cm.menu.addOrSkill")}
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
        <div className="composer-add-menu" role="menu" aria-label={t("cm.menu.addContext")}>
          <div className="composer-add-section">{t("cm.menu.addContext")}</div>
          <button
            type="button"
            role="menuitem"
            disabled={attachDisabled}
            onClick={() => {
              onOpenChange(false);
              onPickLocalFiles();
            }}
          >
            <Paperclip size={15} />
            <span>{t("cm.menu.filesOrFolders")}</span>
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
            <span>{t("cm.menu.reference")}</span>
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
            <span>{t("cm.menu.skillsCommands")}</span>
          </button>
          {onTogglePlanMode && (
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={planMode}
              onClick={() => {
                onOpenChange(false);
                onTogglePlanMode();
              }}
            >
              <Compass size={15} />
              <span>{t("aw.plan.modeToggleMenu")}</span>
              {planMode && <Check size={14} className="composer-add-check" aria-hidden="true" />}
            </button>
          )}
          {onToggleTeamMode && (
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={teamMode}
              onClick={() => {
                onOpenChange(false);
                onToggleTeamMode();
              }}
            >
              <Users size={15} />
              <span>{t("ac.team.toggleMenu")}</span>
              {teamMode && <Check size={14} className="composer-add-check" aria-hidden="true" />}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
