import type { MarketplaceCatalogResponse, ProjectRecord } from "@veloom/shared";
import { t, type VeloomLocale } from "@veloom/shared/I18n.js";
import { SPACE_INBOX_DIR_NAME } from "@veloom/shared/SpaceInbox.js";
import { toPosixSlashes } from "@veloom/shared/WorkspacePath.js";
import type { InstalledPluginEntry, PluginsNavView } from "../components/PluginsSidebar.js";
import type { SpaceCategory } from "../components/SpaceView.js";
import { type AppNavTab, getNavLabel, type SpaceLocation } from "./AppTypes.js";

export interface TitlebarBreadcrumbItem {
  id: string;
  label: string;
  title?: string;
  onClick?: () => void;
}

export interface TitlebarBreadcrumbModel {
  ariaLabel: string;
  items: TitlebarBreadcrumbItem[];
}

export interface BuildTitlebarBreadcrumbsInput {
  navTab: Exclude<AppNavTab, "chat">;
  locale?: VeloomLocale;
  activeProject: Pick<ProjectRecord, "name" | "path"> | null;
  spaceCategory: SpaceCategory;
  spaceLocation: SpaceLocation;
  pluginsNavView: PluginsNavView;
  installedPluginEntries: ReadonlyArray<Pick<InstalledPluginEntry, "key" | "displayName">>;
  marketplaceCatalog: Pick<MarketplaceCatalogResponse, "items"> | null;
  onBrowseSpaceBreadcrumb: (path: string, category?: SpaceCategory) => void;
  onOpenPluginHome: () => void;
}

/**
 * Builds concise, non-redundant top-bar breadcrumbs for every non-chat module:
 * - Root / peer views (whose filters and tabs live directly below in the capsule toolbar)
 *   display a single quiet module title without repeating filter or workspace names.
 * - Drilled-down child views (folders, files, detail pages, editors, create forms)
 *   display a true clickable hierarchy from the module root down to the active leaf.
 */
export function buildTitlebarBreadcrumbs(input: BuildTitlebarBreadcrumbsInput): TitlebarBreadcrumbModel {
  const {
    navTab,
    locale,
    activeProject,
    spaceCategory,
    spaceLocation,
    pluginsNavView,
    installedPluginEntries,
    marketplaceCatalog,
    onBrowseSpaceBreadcrumb,
    onOpenPluginHome,
  } = input;

  if (navTab === "space") {
    const spaceLabel = getNavLabel("space", locale);
    const spaceAria = t("titlebar.bcSpace", undefined, locale);
    const normalizedSpacePath = toPosixSlashes(spaceLocation.path);
    const pathParts = normalizedSpacePath.split("/").filter(Boolean);
    if (pathParts.length === 0) {
      return {
        ariaLabel: spaceAria,
        items: [
          {
            id: "space-root",
            label: spaceLabel,
            title: activeProject?.path,
          },
        ],
      };
    }

    const items: TitlebarBreadcrumbItem[] = [
      {
        id: "space-root",
        label: spaceLabel,
        title: activeProject?.path,
        onClick: () => onBrowseSpaceBreadcrumb("", spaceCategory),
      },
    ];

    pathParts.forEach((part, index) => {
      const isLast = index === pathParts.length - 1;
      const joinedPath = pathParts.slice(0, index + 1).join("/");
      items.push({
        id: `space-seg-${index}`,
        label: part,
        title: isLast ? spaceLocation.path : joinedPath,
        onClick: isLast
          ? undefined
          : joinedPath === SPACE_INBOX_DIR_NAME
            ? () => onBrowseSpaceBreadcrumb("", "inbox")
            : () => onBrowseSpaceBreadcrumb(joinedPath),
      });
    });

    return { ariaLabel: spaceAria, items };
  }

  if (navTab === "todo") {
    return {
      ariaLabel: t("titlebar.bcTodo", undefined, locale),
      items: [{ id: "todo-root", label: getNavLabel("todo", locale) }],
    };
  }

  if (navTab === "loom") {
    return {
      ariaLabel: t("titlebar.bcLoom", undefined, locale),
      items: [{ id: "loom-root", label: getNavLabel("loom", locale) }],
    };
  }

  if (navTab === "schedules") {
    return {
      ariaLabel: t("titlebar.bcSchedules", undefined, locale),
      items: [{ id: "schedules-root", label: getNavLabel("schedules", locale) }],
    };
  }

  // navTab === "plugins"
  const pluginsLabel = getNavLabel("plugins", locale);
  const pluginsAria = t("titlebar.bcPlugins", undefined, locale);
  if (pluginsNavView.kind === "marketplace" && pluginsNavView.category) {
    return {
      ariaLabel: pluginsAria,
      items: [
        { id: "plugins-root", label: pluginsLabel, onClick: onOpenPluginHome },
        { id: "plugins-category", label: pluginsNavView.category, title: pluginsNavView.category },
      ],
    };
  }
  if (pluginsNavView.kind === "detail") {
    const detailTitle =
      installedPluginEntries.find((entry) => entry.key === pluginsNavView.itemKey)?.displayName ??
      marketplaceCatalog?.items.find((item) => item.id === pluginsNavView.itemKey)?.displayName ??
      t("titlebar.bcPluginDetail", undefined, locale);
    return {
      ariaLabel: pluginsAria,
      items: [
        { id: "plugins-root", label: pluginsLabel, onClick: onOpenPluginHome },
        { id: "plugins-detail", label: detailTitle, title: detailTitle },
      ],
    };
  }
  return {
    ariaLabel: pluginsAria,
    items: [{ id: "plugins-root", label: pluginsLabel }],
  };
}
