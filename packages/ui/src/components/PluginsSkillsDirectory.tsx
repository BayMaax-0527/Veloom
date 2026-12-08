import React, { useEffect, useMemo, useState } from "react";
import {
  Check,
  FolderOpen,
  FolderPlus,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import type { SkillInfo } from "../../../shared/src/Types.js";
import type { InstalledPluginEntry } from "./PluginsSidebar.js";

const SKILL_PREVIEW_LIMIT = 6;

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

export type SkillCategoryTab = "personal" | "plugin" | "project";

export interface DirectorySkillItem {
  key: string;
  name: string;
  displayName: string;
  description: string;
  path?: string;
  category: SkillCategoryTab;
  sourceLabel?: string;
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
  installedEntries: InstalledPluginEntry[]
): {
  all: DirectorySkillItem[];
  personal: DirectorySkillItem[];
  plugin: DirectorySkillItem[];
  project: DirectorySkillItem[];
} {
  const personal: DirectorySkillItem[] = [];
  const project: DirectorySkillItem[] = [];
  const plugin: DirectorySkillItem[] = [];
  const seenPluginKeys = new Set<string>();

  for (const s of skills) {
    const item: DirectorySkillItem = {
      key: `${s.scope}:${s.path || s.name}`,
      name: s.name,
      displayName: formatSkillTitle(s.name),
      description: s.description || "标准 SKILL.md 能力规范",
      path: s.path,
      category: s.scope === "project" ? "project" : s.scope === "plugin" ? "plugin" : "personal",
      sourceLabel: s.sourceName,
    };
    if (s.scope === "project") {
      project.push(item);
    } else if (s.scope === "plugin") {
      const dedupeKey = (s.path || s.name).toLowerCase();
      if (!seenPluginKeys.has(dedupeKey)) {
        seenPluginKeys.add(dedupeKey);
        plugin.push(item);
      }
    } else {
      personal.push(item);
    }
  }

  for (const entry of installedEntries) {
    if (!entry.enabled || !entry.skills?.length) continue;
    for (const sk of entry.skills) {
      const dedupeKey = (sk.path || `${entry.key}:${sk.name}`).toLowerCase();
      const nameOnlyKey = `name:${sk.name.trim().toLowerCase()}`;
      if (seenPluginKeys.has(dedupeKey) || seenPluginKeys.has(nameOnlyKey)) continue;
      seenPluginKeys.add(dedupeKey);
      seenPluginKeys.add(nameOnlyKey);
      plugin.push({
        key: `plugin:${entry.key}:${sk.path || sk.name}`,
        name: sk.name,
        displayName: formatSkillTitle(sk.name),
        description: sk.description || `来自「${entry.displayName}」插件的标准技能`,
        path: sk.path,
        category: "plugin",
        sourceLabel: entry.displayName,
      });
    }
  }

  const sortByTitle = (a: DirectorySkillItem, b: DirectorySkillItem) =>
    a.displayName.localeCompare(b.displayName, "zh-Hans-CN", { sensitivity: "base" });

  personal.sort(sortByTitle);
  project.sort(sortByTitle);
  plugin.sort(sortByTitle);

  const allSeen = new Set<string>();
  const all: DirectorySkillItem[] = [];
  // Prioritize user-owned personal & project skills ahead of plugin-bundled skills so
  // the default top "已安装" preview highlights personal skills while the lower "插件" tab shows plugin skills without duplication.
  for (const item of [...personal, ...project, ...plugin]) {
    const id = (item.path || `${item.category}:${item.name}`).toLowerCase();
    if (allSeen.has(id)) continue;
    allSeen.add(id);
    all.push(item);
  }

  return { all, personal, plugin, project };
}

function SkillEmblem({ name }: { name: string }) {
  const low = name.toLowerCase();

  if (/(?:agent[-_ ]?reach|search|aisearch|web|fetch|rss|browser|globe)/.test(low)) {
    return (
      <svg viewBox="0 0 28 28" width="22" height="22" fill="none" aria-hidden="true">
        <circle cx="14" cy="14" r="9.5" stroke="#334155" strokeWidth="1.9" />
        <ellipse cx="14" cy="14" rx="4.5" ry="9.5" stroke="#334155" strokeWidth="1.6" />
        <path d="M5 14h18M6.5 9.5h15M6.5 18.5h15" stroke="#334155" strokeWidth="1.4" />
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
        <path d="M4.5 7.5C4.5 6.4 5.4 5.5 6.5 5.5H11.5C12.9 5.5 14 6.6 14 8V21.5C14 20.4 12.9 19.5 11.5 19.5H6.5C5.4 19.5 4.5 18.6 4.5 17.5V7.5Z" fill="#FFF7ED" stroke="#C2410C" strokeWidth="1.7" />
        <path d="M23.5 7.5C23.5 6.4 22.6 5.5 21.5 5.5H16.5C15.1 5.5 14 6.6 14 8V21.5C14 20.4 15.1 19.5 16.5 19.5H21.5C22.6 19.5 23.5 18.6 23.5 17.5V7.5Z" fill="#FFEDD5" stroke="#C2410C" strokeWidth="1.7" />
      </svg>
    );
  }

  if (/(?:debug|a11y|cookie|lcp|memory|troubleshoot|devtools|code[-_ ]?review|review[-_ ]?agent|security)/.test(low)) {
    return (
      <svg viewBox="0 0 28 28" width="22" height="22" fill="none" aria-hidden="true">
        <ellipse cx="14" cy="15.5" rx="5.5" ry="6.8" fill="#E2E8F0" stroke="#334155" strokeWidth="1.8" />
        <path d="M11 9.5C11 7.8 12.3 6.5 14 6.5C15.7 6.5 17 7.8 17 9.5" stroke="#334155" strokeWidth="1.8" />
        <path d="M14 9.5V22M8.5 13.5H5.5M8.8 17.8H6M19.5 13.5H22.5M19.2 17.8H22" stroke="#334155" strokeWidth="1.7" strokeLinecap="round" />
      </svg>
    );
  }

  if (/(?:mail|gmail)/.test(low)) {
    return (
      <svg viewBox="0 0 28 28" width="22" height="22" fill="none" aria-hidden="true">
        <rect x="3.5" y="6" width="21" height="16" rx="4" fill="#3B82F6" />
        <path d="M5.5 8.5L14 15.2L22.5 8.5" stroke="#FFFFFF" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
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
        <path d="M6 19.5L17.8 7.7C18.6 6.9 19.9 6.9 20.7 7.7L21.8 8.8C22.6 9.6 22.6 10.9 21.8 11.7L10 23.5L5 24.5L6 19.5Z" fill="#FACC15" stroke="#CA8A04" strokeWidth="1.5" strokeLinejoin="round" />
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
  if (expanded) return "收起列表";
  const hidden = items.slice(SKILL_PREVIEW_LIMIT);
  const preview = hidden
    .slice(0, 2)
    .map((s) => s.displayName)
    .join(", ");
  const rest = hidden.length - 2;
  if (rest > 0) return `查看 ${preview}，另有 ${rest} 项`;
  return `查看 ${preview}`;
}

export interface PluginsSkillsDirectoryProps {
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
  const directory = useMemo(
    () => collectDirectorySkills(skills, installedEntries),
    [skills, installedEntries]
  );

  const [installedExpanded, setInstalledExpanded] = useState(false);
  const [categoryExpanded, setCategoryExpanded] = useState(false);
  const [userPickedCategory, setUserPickedCategory] = useState(false);
  const [activeCategory, setActiveCategory] = useState<SkillCategoryTab>(() =>
    directory.plugin.length > 0 ? "plugin" : directory.personal.length > 0 ? "personal" : "project"
  );

  useEffect(() => {
    setCategoryExpanded(false);
  }, [activeCategory]);

  useEffect(() => {
    if (!userPickedCategory && activeCategory !== "plugin" && directory.plugin.length > 0) {
      setActiveCategory("plugin");
    }
  }, [userPickedCategory, activeCategory, directory.plugin.length]);

  useEffect(() => {
    if (activeCategory === "project" && !hasProject && directory.project.length === 0) {
      setActiveCategory(directory.plugin.length > 0 ? "plugin" : "personal");
    }
  }, [activeCategory, hasProject, directory.plugin.length, directory.project.length]);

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
    const tabs: Array<{ id: SkillCategoryTab; label: string; count: number }> = [
      { id: "personal", label: "个人", count: directory.personal.length },
      { id: "plugin", label: "插件", count: directory.plugin.length },
    ];
    if (hasProject || directory.project.length > 0) {
      tabs.push({ id: "project", label: "项目", count: directory.project.length });
    }
    return tabs;
  }, [directory.personal.length, directory.plugin.length, directory.project.length, hasProject]);

  const activeCategoryItems =
    activeCategory === "personal"
      ? directory.personal
      : activeCategory === "project"
        ? directory.project
        : directory.plugin;

  const visibleInstalled = installedExpanded
    ? directory.all
    : directory.all.slice(0, SKILL_PREVIEW_LIMIT);

  const visibleCategoryItems = categoryExpanded
    ? activeCategoryItems
    : activeCategoryItems.slice(0, SKILL_PREVIEW_LIMIT);

  function renderSkillCard(skill: DirectorySkillItem) {
    const canReveal = Boolean(skill.path);
    const titleTooltip = skill.sourceLabel
      ? `${skill.name} · 来自「${skill.sourceLabel}」`
      : skill.name;

    return (
      <article
        key={skill.key}
        className={`vl-skill-card ${canReveal ? "is-clickable" : ""}`}
        aria-label={skill.displayName}
      >
        <span className="vl-skill-icon-tile">
          <SkillEmblem name={skill.name} />
        </span>

        <div className="vl-skill-card-body">
          {canReveal ? (
            <button
              type="button"
              className="vl-skill-card-title vl-market-card-open"
              title={`${titleTooltip}（点击在 Finder 中查看 SKILL.md）`}
              onClick={() => void window.veloom.extensions.revealExtensionPath(skill.path!)}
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
      <div className="vl-catalog-toolbar" role="toolbar" aria-label="技能目录">
        <div className="vl-catalog-start">
          <h1 tabIndex={-1} className="vl-capsule-pill vl-capsule-identity">
            <Sparkles size={15} />
            <span className="vl-capsule-title">技能</span>
            <span className="vl-capsule-count">{directory.all.length} 项</span>
          </h1>
        </div>
        <div className="vl-catalog-actions">
          <div className="vl-capsule-search">
            <Search size={15} className="vl-capsule-search-icon" />
            <input
              type="text"
              value={skillSearch}
              onChange={(e) => onSkillSearchChange(e.target.value)}
              aria-label="搜索技能"
              placeholder="搜索技能"
            />
            {skillSearch && (
              <button
                type="button"
                className="vl-capsule-search-clear"
                title="清除技能搜索"
                aria-label="清除技能搜索"
                onClick={() => onSkillSearchChange("")}
              >
                <X size={13} />
              </button>
            )}
          </div>
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-primary"
            disabled={busyKeys.has("import-skill")}
            onClick={() =>
              void runAction("import-skill", async () => {
                const res = await window.veloom.extensions.importSkillFolder();
                if (res.ok) {
                  await onReloadExtensions();
                  showNotice("已导入本地技能目录。");
                } else if (res.error) {
                  showNotice(res.error, "error");
                }
              })
            }
          >
            <FolderPlus size={15} />
            <span>导入技能</span>
          </button>
        </div>
      </div>

      <div className="vl-plugins-container vl-skills-container">
        {query ? (
          searchResults.length === 0 ? (
            <div className="vl-mp-empty">
              <Sparkles size={22} />
              <span>未匹配到与「{skillSearch.trim()}」相关的技能</span>
            </div>
          ) : (
            <section className="vl-skills-section">
              <div className="vl-skills-section-head">
                <h2>搜索结果</h2>
                <span className="vl-skills-section-meta">{searchResults.length} 项</span>
              </div>
              <div className="vl-mp-grid">{searchResults.map(renderSkillCard)}</div>
            </section>
          )
        ) : directory.all.length === 0 ? (
          <div className="vl-mp-empty">
            <Sparkles size={22} />
            <span>尚未发现任何本地或插件技能</span>
          </div>
        ) : (
          <div className="vl-skills-sections">
            <section className="vl-skills-section" aria-label="已安装技能">
              <div className="vl-skills-section-head">
                <h2>已安装</h2>
                {installedExpanded && directory.all.length > SKILL_PREVIEW_LIMIT && (
                  <button
                    type="button"
                    className="vl-skills-head-action"
                    onClick={() => setInstalledExpanded(false)}
                  >
                    收起
                  </button>
                )}
              </div>
              <div className="vl-mp-grid">{visibleInstalled.map(renderSkillCard)}</div>
              {directory.all.length > SKILL_PREVIEW_LIMIT && (
                <button
                  type="button"
                  className="vl-skill-disclosure-btn"
                  aria-expanded={installedExpanded}
                  onClick={() => setInstalledExpanded((prev) => !prev)}
                >
                  {buildDisclosureText(directory.all, installedExpanded)}
                </button>
              )}
            </section>

            <section className="vl-skills-section" aria-label="按分类浏览技能">
              <div className="vl-skills-category-bar">
                <div className="vl-skills-category-tabs" role="tablist" aria-label="技能归类切换">
                  {categoryTabs.map((tab) => {
                    const active = activeCategory === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        className={`vl-skills-tab-pill ${active ? "active" : ""}`}
                        onClick={() => {
                          setUserPickedCategory(true);
                          setActiveCategory(tab.id);
                        }}
                      >
                        <span>{tab.label}</span>
                      </button>
                    );
                  })}
                </div>
                {categoryExpanded && activeCategoryItems.length > SKILL_PREVIEW_LIMIT && (
                  <button
                    type="button"
                    className="vl-skills-head-action"
                    onClick={() => setCategoryExpanded(false)}
                  >
                    收起
                  </button>
                )}
              </div>

              {activeCategoryItems.length === 0 ? (
                <div className="vl-skills-empty-inline">
                  {activeCategory === "project"
                    ? "当前项目目录暂无 .agents/skills 技能，可在项目内新增或点击右上角「导入技能」。"
                    : activeCategory === "plugin"
                      ? "当前启用的插件暂未提供附带技能，可在插件市场启用或安装带技能的连接器。"
                      : "暂无个人全局技能，可点击右上角「导入技能」或放入 ~/.agents/skills。"}
                </div>
              ) : (
                <>
                  <div className="vl-mp-grid">{visibleCategoryItems.map(renderSkillCard)}</div>
                  {activeCategoryItems.length > SKILL_PREVIEW_LIMIT && (
                    <button
                      type="button"
                      className="vl-skill-disclosure-btn"
                      aria-expanded={categoryExpanded}
                      onClick={() => setCategoryExpanded((prev) => !prev)}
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
    </>
  );
}
