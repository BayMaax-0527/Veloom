import type { ManagedPersonalSkill, ReadPersonalSkillResult, SkillInfo } from "@veloom/shared";
import { getActiveLocale, t as translate } from "@veloom/shared/I18n.js";
import {
  Check,
  FolderOpen,
  FolderPlus,
  Pencil,
  Plus,
  Power,
  Search,
  ShieldCheck,
  Sparkles,
  TableProperties,
  Trash2,
  X,
} from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient, tryGetVeloomClient } from "../services/VeloomClient.js";
import { confirmAction } from "./ConfirmDialog.js";
import { PersonalSkillEditorModal } from "./PersonalSkillEditorModal.js";
import modalStyles from "./PersonalSkillEditorModal.module.css";
import type { InstalledPluginEntry } from "./PluginsSidebar.js";

const SKILL_PREVIEW_LIMIT = 12;

const ACRONYMS = new Set([
  "AI",
  "API",
  "A11Y",
  "CLI",
  "CSS",
  "HTML",
  "IM",
  "JSON",
  "LCP",
  "MCP",
  "OCR",
  "PDF",
  "RSS",
  "SDK",
  "SQL",
  "TTS",
  "UI",
  "URL",
  "UX",
]);

export type SkillCategoryTab = "personal" | "reference" | "plugin" | "project";
type SkillFilterTab = "all" | SkillCategoryTab;

export interface DirectorySkillItem {
  key: string;
  name: string;
  displayName: string;
  description: string;
  path?: string;
  category: SkillCategoryTab;
  sourceLabel?: string;
  managedPersonal?: ManagedPersonalSkill;
}

export function formatSkillTitle(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) return "Skill";
  if (/[\u4e00-\u9fff]/.test(trimmed)) return trimmed;
  return trimmed
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => {
      const upper = part.toUpperCase();
      if (ACRONYMS.has(upper)) return upper;
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(" ");
}

export function collectDirectorySkills(
  skills: SkillInfo[],
  installedEntries: InstalledPluginEntry[],
  managedPersonalSkills: ManagedPersonalSkill[] = []
): {
  all: DirectorySkillItem[];
  personal: DirectorySkillItem[];
  reference: DirectorySkillItem[];
  plugin: DirectorySkillItem[];
  project: DirectorySkillItem[];
} {
  const personal: DirectorySkillItem[] = [];
  const reference: DirectorySkillItem[] = [];
  const project: DirectorySkillItem[] = [];
  const plugin: DirectorySkillItem[] = [];
  const seenPluginKeys = new Set<string>();
  const managedByPath = new Map(managedPersonalSkills.map((item) => [item.path, item]));
  const managedById = new Map(managedPersonalSkills.map((item) => [item.id, item]));
  const matchedManagedIds = new Set<string>();

  for (const s of skills) {
    const managed =
      (s.managedPersonalId && managedById.get(s.managedPersonalId)) || managedByPath.get(s.path);
    if (managed) {
      if (matchedManagedIds.has(managed.id)) continue;
      matchedManagedIds.add(managed.id);
    }
    // Both legacy SKILL.md entries and new REFERENCE.md entries have the same kind.
    const record = managed ?? s;
    if (record.kind === "replication") {
      reference.push({
        key: `reference:${managed?.id ?? s.managedPersonalId ?? s.path}`,
        name: record.name,
        displayName: record.name,
        description: record.description || translate("pc.references.defaultDesc"),
        path: record.path,
        category: "reference",
        managedPersonal: managed,
      });
      continue;
    }
    const item: DirectorySkillItem = {
      key: `${s.scope}:${s.path || s.name}`,
      name: s.name,
      displayName: formatSkillTitle(s.name),
      description: s.description || translate("pc.skills.defaultDesc"),
      path: s.path,
      category: s.scope === "project" ? "project" : s.scope === "plugin" ? "plugin" : "personal",
      sourceLabel: s.sourceName,
      managedPersonal: managed,
    };
    if (s.scope === "project") {
      project.push(item);
    } else if (s.scope === "plugin") {
      const dedupeKey = s.path || `${s.sourceName ?? s.scope}:${s.name.toLowerCase()}`;
      if (!seenPluginKeys.has(dedupeKey)) {
        seenPluginKeys.add(dedupeKey);
        plugin.push(item);
      }
    } else {
      personal.push(item);
    }
  }

  for (const managed of managedPersonalSkills) {
    if (matchedManagedIds.has(managed.id)) continue;
    const isTable = managed.kind === "replication";
    const section = isTable ? reference : personal;
    section.push({
      key: `managed:${managed.id}`,
      name: managed.name,
      displayName: isTable ? managed.name : formatSkillTitle(managed.name),
      description:
        managed.description || translate(isTable ? "pc.references.defaultDesc" : "pc.skills.defaultDesc"),
      path: managed.path,
      category: isTable ? "reference" : "personal",
      managedPersonal: managed,
    });
  }

  for (const entry of installedEntries) {
    if (!entry.enabled || !entry.skills?.length) continue;
    for (const sk of entry.skills) {
      const dedupeKey = sk.path || `${entry.key}:${sk.name.toLowerCase()}`;
      if (seenPluginKeys.has(dedupeKey)) continue;
      seenPluginKeys.add(dedupeKey);
      plugin.push({
        key: `plugin:${entry.key}:${sk.path || sk.name}`,
        name: sk.name,
        displayName: formatSkillTitle(sk.name),
        description: sk.description || translate("pc.skills.pluginDefaultDesc", { name: entry.displayName }),
        path: sk.path,
        category: "plugin",
        sourceLabel: entry.displayName,
      });
    }
  }

  const collationLocale = getActiveLocale() === "zh-CN" ? "zh-Hans-CN" : "en-US";
  const sortByTitle = (a: DirectorySkillItem, b: DirectorySkillItem) =>
    a.displayName.localeCompare(b.displayName, collationLocale, { sensitivity: "base" });

  personal.sort(sortByTitle);
  reference.sort(sortByTitle);
  project.sort(sortByTitle);
  plugin.sort(sortByTitle);

  const allSeen = new Set<string>();
  const all: DirectorySkillItem[] = [];
  // Prioritize user-owned personal & project skills ahead of plugin-bundled skills so
  // the default top "已安装" preview highlights personal skills while the lower "插件" tab shows plugin skills without duplication.
  for (const item of [...personal, ...reference, ...project, ...plugin]) {
    const id = item.path || item.key;
    if (allSeen.has(id)) continue;
    allSeen.add(id);
    all.push(item);
  }

  return { all, personal, reference, plugin, project };
}

function SkillEmblem({ name }: { name: string }) {
  const low = name.toLowerCase();

  if (/(?:agent[-_ ]?reach|search|aisearch|web|fetch|rss|browser|globe)/.test(low)) {
    return (
      <svg viewBox="0 0 28 28" width="22" height="22" fill="none" aria-hidden="true">
        <circle cx="14" cy="14" r="9.5" stroke="currentColor" strokeWidth="1.9" />
        <ellipse cx="14" cy="14" rx="4.5" ry="9.5" stroke="currentColor" strokeWidth="1.6" />
        <path d="M5 14h18M6.5 9.5h15M6.5 18.5h15" stroke="currentColor" strokeWidth="1.4" />
      </svg>
    );
  }

  if (/(?:image|media|video|design|impeccable|ui|card|aicard|genie|omni|canvas)/.test(low)) {
    return (
      <svg viewBox="0 0 28 28" width="22" height="22" fill="none" aria-hidden="true">
        <rect x="3" y="4" width="22" height="20" rx="5.5" fill="#38BDF8" />
        <circle cx="10" cy="10.5" r="2.6" fill="#FEF08A" />
        <path d="M4.5 21.5L11 14.5L15.8 19L19.5 15.2L24.5 21.5H4.5Z" fill="#FDE047" />
        <path d="M3 20.5C6.5 18.5 11.5 19 15 21.5H25V24H3V20.5Z" fill="#0284C7" fillOpacity="0.35" />
      </svg>
    );
  }

  if (/(?:doc|wiki|guide|minutes|markdown|loom|note|book|read)/.test(low)) {
    return (
      <svg viewBox="0 0 28 28" width="22" height="22" fill="none" aria-hidden="true">
        <path
          d="M4.5 7.5C4.5 6.4 5.4 5.5 6.5 5.5H11.5C12.9 5.5 14 6.6 14 8V21.5C14 20.4 12.9 19.5 11.5 19.5H6.5C5.4 19.5 4.5 18.6 4.5 17.5V7.5Z"
          fill="#FFF7ED"
          stroke="#C2410C"
          strokeWidth="1.7"
        />
        <path
          d="M23.5 7.5C23.5 6.4 22.6 5.5 21.5 5.5H16.5C15.1 5.5 14 6.6 14 8V21.5C14 20.4 15.1 19.5 16.5 19.5H21.5C22.6 19.5 23.5 18.6 23.5 17.5V7.5Z"
          fill="#FFEDD5"
          stroke="#C2410C"
          strokeWidth="1.7"
        />
      </svg>
    );
  }

  if (
    /(?:debug|a11y|cookie|lcp|memory|troubleshoot|devtools|code[-_ ]?review|review[-_ ]?agent|security)/.test(
      low
    )
  ) {
    return (
      <svg viewBox="0 0 28 28" width="22" height="22" fill="none" aria-hidden="true">
        <ellipse
          cx="14"
          cy="15.5"
          rx="5.5"
          ry="6.8"
          fill="var(--vl-surface)"
          stroke="currentColor"
          strokeWidth="1.8"
        />
        <path
          d="M11 9.5C11 7.8 12.3 6.5 14 6.5C15.7 6.5 17 7.8 17 9.5"
          stroke="currentColor"
          strokeWidth="1.8"
        />
        <path
          d="M14 9.5V22M8.5 13.5H5.5M8.8 17.8H6M19.5 13.5H22.5M19.2 17.8H22"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  if (/(?:mail|gmail)/.test(low)) {
    return (
      <svg viewBox="0 0 28 28" width="22" height="22" fill="none" aria-hidden="true">
        <rect x="3.5" y="6" width="21" height="16" rx="4" fill="#3B82F6" />
        <path
          d="M5.5 8.5L14 15.2L22.5 8.5"
          stroke="#FFFFFF"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  if (/(?:calendar|todo|schedule|automation)/.test(low)) {
    return (
      <svg viewBox="0 0 28 28" width="22" height="22" fill="none" aria-hidden="true">
        <rect x="4" y="6" width="20" height="18" rx="4.5" fill="#F8FAFC" stroke="#CBD5E1" strokeWidth="1.5" />
        <path d="M4 10.5C4 8 6 6 8.5 6H19.5C22 6 24 8 24 10.5V12H4V10.5Z" fill="#EF4444" />
        <rect x="8.5" y="15" width="4" height="3.5" rx="1" fill="#EF4444" />
        <rect x="15.5" y="15" width="4" height="3.5" rx="1" fill="#94A3B8" />
      </svg>
    );
  }

  if (/(?:creator|installer|migrate|plugin|custom|workflow)/.test(low)) {
    return (
      <svg viewBox="0 0 28 28" width="22" height="22" fill="none" aria-hidden="true">
        <path
          d="M6 19.5L17.8 7.7C18.6 6.9 19.9 6.9 20.7 7.7L21.8 8.8C22.6 9.6 22.6 10.9 21.8 11.7L10 23.5L5 24.5L6 19.5Z"
          fill="#FACC15"
          stroke="#CA8A04"
          strokeWidth="1.5"
          strokeLinejoin="round"
        />
        <path d="M16.5 9L20.5 13" stroke="#CA8A04" strokeWidth="1.5" />
      </svg>
    );
  }

  if (/(?:drive|table|aitable|file|data)/.test(low)) {
    return (
      <svg viewBox="0 0 28 28" width="22" height="22" fill="none" aria-hidden="true">
        <rect x="4" y="5.5" width="20" height="17" rx="4" fill="#ECFDF5" stroke="#10B981" strokeWidth="1.7" />
        <path d="M4 11.5H24M11 11.5V22.5M17.5 11.5V22.5" stroke="#10B981" strokeWidth="1.6" />
      </svg>
    );
  }

  // Signature isometric colorful skill cube (matching Codex Skills page aesthetic)
  return (
    <svg viewBox="0 0 28 28" width="22" height="22" fill="none" aria-hidden="true">
      <path d="M14 3.5L23 8.6L14 13.7L5 8.6L14 3.5Z" fill="#FB7185" />
      <path d="M5 8.6L14 13.7V24.2L5 19.1V8.6Z" fill="#FBBF24" />
      <path d="M23 8.6L14 13.7V24.2L23 19.1V8.6Z" fill="#8B5CF6" />
    </svg>
  );
}

function buildDisclosureText(items: DirectorySkillItem[], expanded: boolean): string {
  if (expanded) return translate("pc.skills.collapseList");
  const hidden = items.slice(SKILL_PREVIEW_LIMIT);
  const preview = hidden
    .slice(0, 2)
    .map((s) => s.displayName)
    .join(", ");
  const rest = hidden.length - 2;
  if (rest > 0) return translate("pc.skills.showMoreAndRest", { preview, count: rest });
  return translate("pc.skills.showMore", { preview });
}

// Navigation and management use the same records, including disabled tables
// that are intentionally absent from the runtime skill list.
export function useManagedPersonalSkills(skills: SkillInfo[] | undefined) {
  const [managedPersonal, setManagedPersonal] = useState<ManagedPersonalSkill[]>([]);
  const latest = useRef(0);
  const refreshManagedPersonal = useCallback(async () => {
    const fn = tryGetVeloomClient()?.extensions?.listPersonalSkills;
    if (!fn) return;
    const request = ++latest.current;
    try {
      const result = await fn();
      if (request === latest.current) setManagedPersonal(result);
    } catch {
      // ignore if unavailable in older test harnesses
    }
  }, []);

  useEffect(() => {
    if (skills) void refreshManagedPersonal();
  }, [refreshManagedPersonal, skills]);

  return { records: managedPersonal, refreshManagedPersonal };
}

export interface PluginsSkillsDirectoryProps {
  managed?: ReturnType<typeof useManagedPersonalSkills>;
  navCapsule?: React.ReactNode;
  skills: SkillInfo[];
  installedEntries: InstalledPluginEntry[];
  hasProject: boolean;
  skillSearch: string;
  onSkillSearchChange: (value: string) => void;
  busyKeys: ReadonlySet<string>;
  runAction: (key: string, action: () => Promise<void>) => Promise<void>;
  onReloadExtensions: () => Promise<void>;
  showNotice: (text: string, kind?: "info" | "error") => void;
}

export function PluginsSkillsDirectory({
  managed,
  navCapsule,
  skills,
  installedEntries,
  hasProject,
  skillSearch,
  onSkillSearchChange,
  busyKeys,
  runAction,
  onReloadExtensions,
  showNotice,
}: PluginsSkillsDirectoryProps) {
  const { t, locale } = useT();
  const local = useManagedPersonalSkills(managed ? undefined : skills);
  const { records: managedPersonal, refreshManagedPersonal } = managed ?? local;
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingSkill, setEditingSkill] = useState<ReadPersonalSkillResult>();

  const directory = useMemo(() => {
    void locale;
    return collectDirectorySkills(skills, installedEntries, managedPersonal);
  }, [skills, installedEntries, managedPersonal, locale]);

  const [expandedCategory, setExpandedCategory] = useState<SkillFilterTab | null>(null);
  const [activeCategory, setActiveCategory] = useState<SkillFilterTab>("all");
  const categoryExpanded = expandedCategory === activeCategory;
  const hasTables = directory.reference.length > 0;

  useEffect(() => {
    if (
      (activeCategory === "project" && !hasProject && directory.project.length === 0) ||
      (activeCategory === "reference" && !hasTables)
    ) {
      setActiveCategory("all");
    }
  }, [activeCategory, hasProject, directory.project.length, hasTables]);

  const query = skillSearch.trim().toLowerCase();
  const searchResults = useMemo(() => {
    if (!query) return [];
    return directory.all.filter(
      (s) =>
        s.name.toLowerCase().includes(query) ||
        s.displayName.toLowerCase().includes(query) ||
        s.description.toLowerCase().includes(query) ||
        (s.sourceLabel?.toLowerCase().includes(query) ?? false)
    );
  }, [directory.all, query]);

  const categoryTabs = useMemo(() => {
    const tabs: Array<{ id: SkillFilterTab; label: string; count: number }> = [
      { id: "all", label: t("pc.common.all"), count: directory.all.length },
      { id: "personal", label: t("common.personal"), count: directory.personal.length },
    ];
    if (directory.reference.length)
      tabs.push({ id: "reference", label: t("pc.references.category"), count: directory.reference.length });
    tabs.push({ id: "plugin", label: t("nav.plugins"), count: directory.plugin.length });
    if (hasProject || directory.project.length > 0) {
      tabs.push({ id: "project", label: t("pc.skills.tabProject"), count: directory.project.length });
    }
    return tabs;
  }, [
    directory.all.length,
    directory.personal.length,
    directory.reference.length,
    directory.plugin.length,
    directory.project.length,
    hasProject,
    t,
  ]);

  const activeCategoryItems = directory[activeCategory];

  const visibleCategoryItems = categoryExpanded
    ? activeCategoryItems
    : activeCategoryItems.slice(0, SKILL_PREVIEW_LIMIT);

  function renderSkillCard(skill: DirectorySkillItem) {
    const isTable = skill.category === "reference";
    const canReveal = Boolean(skill.path);
    const titleTooltip = skill.sourceLabel
      ? t("pc.skills.fromSource", { name: skill.name, source: skill.sourceLabel })
      : skill.name;

    return (
      <article
        key={skill.key}
        className={`vl-skill-card ${canReveal ? "is-clickable" : ""}`}
        aria-label={skill.displayName}
      >
        <span className="vl-skill-icon-tile">
          {isTable ? <TableProperties size={22} aria-hidden /> : <SkillEmblem name={skill.name} />}
        </span>

        <div className="vl-skill-card-body">
          {canReveal ? (
            <button
              type="button"
              className="vl-skill-card-title vl-market-card-open"
              title={t(isTable ? "pc.references.revealTitle" : "pc.skills.revealTitle", {
                tooltip: titleTooltip,
              })}
              onClick={() => void getVeloomClient().extensions.revealExtensionPath(skill.path!)}
            >
              {skill.displayName}
            </button>
          ) : (
            <div className="vl-skill-card-title" title={titleTooltip}>
              {skill.displayName}
            </div>
          )}
          <p className="vl-skill-card-desc" title={skill.description}>
            {skill.description}
          </p>
          {isTable && !skill.managedPersonal && (
            <span className={modalStyles.managedTag}>{t("pc.references.category")}</span>
          )}
          {skill.managedPersonal && (
            <div className={modalStyles.managedRow}>
              <span className={modalStyles.managedTag}>
                {t(isTable ? "pc.references.category" : "pc.skills.managedBadge")}
              </span>
              {skill.managedPersonal.pendingRestoreApproval && (
                <span className={`${modalStyles.managedTag} ${modalStyles.managedTagWarn}`}>
                  {t("pc.skills.pendingRestoreBadge")}
                </span>
              )}
              {skill.managedPersonal.externallyModified && (
                <span className={`${modalStyles.managedTag} ${modalStyles.managedTagWarn}`}>
                  {t("pc.skills.modifiedBadge")}
                </span>
              )}
              {!skill.managedPersonal.enabled && !skill.managedPersonal.pendingRestoreApproval && (
                <span className={modalStyles.managedTag}>{t("pc.skills.disabledBadge")}</span>
              )}
              <button
                type="button"
                className={modalStyles.managedActionBtn}
                disabled={busyKeys.has(`ps-edit:${skill.managedPersonal.id}`)}
                onClick={() => {
                  const target = skill.managedPersonal!;
                  void runAction(`ps-edit:${target.id}`, async () => {
                    const res = await getVeloomClient().extensions.readPersonalSkill?.(target.id);
                    if (res?.ok && res.data) {
                      setEditingSkill(res.data);
                      setEditorOpen(true);
                    } else if (res?.error) {
                      showNotice(res.error, "error");
                    }
                  });
                }}
              >
                <Pencil size={11} />
                <span>{t("pc.skills.editBtn")}</span>
              </button>
              {skill.managedPersonal.pendingRestoreApproval ? (
                <button
                  type="button"
                  className={modalStyles.managedActionBtn}
                  disabled={busyKeys.has(`ps-approve:${skill.managedPersonal.id}`)}
                  onClick={() => {
                    const target = skill.managedPersonal!;
                    void runAction(`ps-approve:${target.id}`, async () => {
                      const res = await getVeloomClient().extensions.approveRestoredPersonalSkill?.(
                        target.id
                      );
                      if (res?.ok) {
                        await refreshManagedPersonal();
                        await onReloadExtensions();
                        showNotice(
                          isTable
                            ? t("pc.references.restoredNotice", { name: target.name })
                            : t("pc.skills.restoredNotice")
                        );
                      } else if (res?.error) {
                        showNotice(res.error, "error");
                      }
                    });
                  }}
                >
                  <ShieldCheck size={11} />
                  <span>{t("pc.skills.approveRestoreBtn")}</span>
                </button>
              ) : (
                <button
                  type="button"
                  className={modalStyles.managedActionBtn}
                  disabled={busyKeys.has(`ps-toggle:${skill.managedPersonal.id}`)}
                  onClick={() => {
                    const target = skill.managedPersonal!;
                    void runAction(`ps-toggle:${target.id}`, async () => {
                      const res = await getVeloomClient().extensions.togglePersonalSkill?.(
                        target.id,
                        !target.enabled
                      );
                      if (res?.ok) {
                        await refreshManagedPersonal();
                        await onReloadExtensions();
                        showNotice(
                          isTable
                            ? t(
                                target.enabled
                                  ? "pc.references.disabledNotice"
                                  : "pc.references.enabledNotice",
                                { name: target.name }
                              )
                            : t("pc.skills.toggledNotice")
                        );
                      } else if (res?.error) {
                        showNotice(res.error, "error");
                      }
                    });
                  }}
                >
                  <Power size={11} />
                  <span>
                    {skill.managedPersonal.enabled ? t("pc.skills.disableBtn") : t("pc.skills.enableBtn")}
                  </span>
                </button>
              )}
              <button
                type="button"
                className={`${modalStyles.managedActionBtn} ${modalStyles.managedActionDanger}`}
                disabled={busyKeys.has(`ps-trash:${skill.managedPersonal.id}`)}
                onClick={() => {
                  const target = skill.managedPersonal!;
                  void confirmAction({
                    title: t("pc.skills.deleteConfirmTitle", { name: target.name }),
                    description: t("pc.skills.deleteConfirmDesc"),
                    confirmLabel: t("pc.common.delete"),
                    tone: "danger",
                  }).then((ok) => {
                    if (!ok) return;
                    void runAction(`ps-trash:${target.id}`, async () => {
                      const res = await getVeloomClient().extensions.removePersonalSkill?.(target.id);
                      if (res?.ok) {
                        await refreshManagedPersonal();
                        await onReloadExtensions();
                        showNotice(
                          t(isTable ? "pc.references.trashedNotice" : "pc.skills.trashedNotice", {
                            name: target.name,
                          })
                        );
                      } else if (res?.error) {
                        showNotice(res.error, "error");
                      }
                    });
                  });
                }}
              >
                <Trash2 size={11} />
                <span>{t("pc.skills.trashBtn")}</span>
              </button>
            </div>
          )}
        </div>

        <span className="vl-skill-card-trailing" aria-hidden="true">
          <Check size={15} className="vl-skill-check-icon" />
          {canReveal && <FolderOpen size={14} className="vl-skill-reveal-icon" />}
        </span>
      </article>
    );
  }

  return (
    <>
      <div
        className="vl-catalog-toolbar"
        role="toolbar"
        aria-label={t(hasTables ? "pc.references.title" : "pc.skills.toolbarAria")}
      >
        <div className="vl-catalog-start">
          {navCapsule ?? (
            <h1 tabIndex={-1} className="vl-capsule-pill vl-capsule-identity">
              <Sparkles size={15} />
              <span className="vl-capsule-title">
                {t(hasTables ? "pc.references.title" : "pc.nav.skills")}
              </span>
              <span className="vl-capsule-count">
                {t("pc.common.countItems", { count: directory.all.length })}
              </span>
            </h1>
          )}
        </div>
        <div className="vl-catalog-actions">
          <div className="vl-capsule-search">
            <Search size={15} className="vl-capsule-search-icon" />
            <input
              type="text"
              value={skillSearch}
              onChange={(e) => onSkillSearchChange(e.target.value)}
              aria-label={t(hasTables ? "pc.references.search" : "pc.skills.searchPlaceholder")}
              placeholder={t(hasTables ? "pc.references.search" : "pc.skills.searchPlaceholder")}
            />
            {skillSearch && (
              <button
                type="button"
                className="vl-capsule-search-clear"
                title={t(hasTables ? "pc.references.clearSearch" : "pc.skills.clearSearch")}
                aria-label={t(hasTables ? "pc.references.clearSearch" : "pc.skills.clearSearch")}
                onClick={() => onSkillSearchChange("")}
              >
                <X size={13} />
              </button>
            )}
          </div>
          {Boolean(tryGetVeloomClient()?.extensions?.savePersonalSkill) && (
            <button
              type="button"
              className="vl-capsule-pill"
              onClick={() => {
                setEditingSkill(undefined);
                setEditorOpen(true);
              }}
            >
              <Plus size={15} />
              <span>{t("pc.skills.newPersonalBtn")}</span>
            </button>
          )}
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-primary"
            disabled={busyKeys.has("import-skill")}
            onClick={() =>
              void runAction("import-skill", async () => {
                const res = await getVeloomClient().extensions.importSkillFolder();
                if (res.ok) {
                  await onReloadExtensions();
                  showNotice(t("pc.skills.importSuccess"));
                } else if (res.error) {
                  showNotice(res.error, "error");
                }
              })
            }
          >
            <FolderPlus size={15} />
            <span>{t("pc.skills.importBtn")}</span>
          </button>
        </div>
      </div>

      <div className="vl-plugins-container">
        {query ? (
          searchResults.length === 0 ? (
            <div className="vl-mp-empty">
              <Sparkles size={22} />
              <span>
                {t(hasTables ? "pc.references.noSearchMatch" : "pc.skills.noSearchMatch", {
                  query: skillSearch.trim(),
                })}
              </span>
            </div>
          ) : (
            <section className="vl-skills-section">
              <div className="vl-skills-section-head">
                <h2>{t("pc.common.searchResults")}</h2>
                <span className="vl-skills-section-meta">
                  {t("pc.common.countItems", { count: searchResults.length })}
                </span>
              </div>
              <div className="vl-mp-grid">{searchResults.map(renderSkillCard)}</div>
            </section>
          )
        ) : directory.all.length === 0 ? (
          <div className="vl-mp-empty">
            <Sparkles size={22} />
            <span>{t("pc.skills.emptyAll")}</span>
          </div>
        ) : (
          <div className="vl-skills-sections">
            <section
              className="vl-skills-section"
              aria-label={t(hasTables ? "pc.references.title" : "pc.skills.browseByCategoryAria")}
            >
              <div className="vl-skills-category-bar">
                <div
                  className="vl-skills-category-tabs"
                  role="tablist"
                  aria-label={t(hasTables ? "pc.references.categoryTabsAria" : "pc.skills.categoryTabsAria")}
                >
                  {categoryTabs.map((tab) => {
                    const active = activeCategory === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        className={`vl-skills-tab-pill ${active ? "active" : ""}`}
                        onClick={() => setActiveCategory(tab.id)}
                      >
                        <span>{tab.label}</span>
                        <span className="vl-skills-tab-count">{tab.count}</span>
                      </button>
                    );
                  })}
                </div>
                {categoryExpanded && activeCategoryItems.length > SKILL_PREVIEW_LIMIT && (
                  <button
                    type="button"
                    className="vl-skills-head-action"
                    onClick={() => setExpandedCategory(null)}
                  >
                    {t("common.collapse")}
                  </button>
                )}
              </div>

              {activeCategoryItems.length === 0 ? (
                <div className="vl-skills-empty-inline">
                  {activeCategory === "project"
                    ? t("pc.skills.emptyProject")
                    : activeCategory === "plugin"
                      ? t("pc.skills.emptyPlugin")
                      : t("pc.skills.emptyPersonal")}
                </div>
              ) : (
                <>
                  <div className="vl-mp-grid">{visibleCategoryItems.map(renderSkillCard)}</div>
                  {activeCategoryItems.length > SKILL_PREVIEW_LIMIT && (
                    <button
                      type="button"
                      className="vl-skill-disclosure-btn"
                      aria-expanded={categoryExpanded}
                      onClick={() =>
                        setExpandedCategory((prev) => (prev === activeCategory ? null : activeCategory))
                      }
                    >
                      {buildDisclosureText(activeCategoryItems, categoryExpanded)}
                    </button>
                  )}
                </>
              )}
            </section>
          </div>
        )}
      </div>

      <PersonalSkillEditorModal
        open={editorOpen}
        editingSkill={editingSkill?.skill}
        initialBody={editingSkill?.body}
        initialShards={editingSkill?.shards}
        changedShards={editingSkill?.changedShards}
        bodyChanged={editingSkill?.bodyChanged}
        onClose={() => setEditorOpen(false)}
        onSubmit={async (input) => {
          const res = await getVeloomClient().extensions.savePersonalSkill?.(input);
          const isTable = input.kind === "replication";
          if (!res?.ok) return res?.error ?? t(isTable ? "pc.references.saveFailed" : "pc.skills.saveFailed");
          await refreshManagedPersonal();
          await onReloadExtensions();
          showNotice(
            t(isTable ? "pc.references.savedNotice" : "pc.skills.savedNotice", { name: input.name })
          );
          return null;
        }}
      />
    </>
  );
}
