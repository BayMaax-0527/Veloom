import { SPACE_INBOX_DIR_NAME } from "@veloom/shared/SpaceInbox.js";
import { t, type VeloomLocale } from "@veloom/shared/I18n.js";
import type { MarketplaceCatalogResponse, ProjectRecord } from "../../../shared/src/Types.js";
import { safeCaption } from "../../../shared/src/LibraryAccess.js";
import type { LoomSubView, LoomWorkspaceSnapshot } from "../components/LoomWorkbenchV2View.js";
import type { InstalledPluginEntry, PluginsNavView } from "../components/PluginsSidebar.js";
import type { SpaceCategory } from "../components/SpaceView.js";
import { getNavLabel, type AppNavTab, type SpaceLocation } from "./AppTypes.js";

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
  loomSubView?: LoomSubView;
  loom2Snapshot?:
    | (Pick<LoomWorkspaceSnapshot, "docs"> & Partial<Pick<LoomWorkspaceSnapshot, "libraryCards" | "matters">>)
    | null;
  loomSelectedDocId?: string | null;
  todoSelectedTitle?: string | null;
  todoCreating?: boolean;
  onBrowseSpaceBreadcrumb: (path: string, category?: SpaceCategory) => void;
  onReturnTodoList?: () => void;
  onReturnLoomHome?: () => void;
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
    loomSubView,
    loom2Snapshot,
    loomSelectedDocId,
    todoSelectedTitle,
    todoCreating,
    onBrowseSpaceBreadcrumb,
    onReturnTodoList,
    onReturnLoomHome,
    onOpenPluginHome,
  } = input;

  if (navTab === "space") {
    const spaceLabel = getNavLabel("space", locale);
    const spaceAria = t("titlebar.bcSpace", undefined, locale);
    const pathParts = spaceLocation.path.split("/").filter(Boolean);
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
    const todoLabel = getNavLabel("todo", locale);
    const todoAria = t("titlebar.bcTodo", undefined, locale);
    if (todoCreating) {
      return {
        ariaLabel: todoAria,
        items: [
          { id: "todo-root", label: todoLabel, onClick: onReturnTodoList },
          { id: "todo-create", label: t("titlebar.bcTodoCreate", undefined, locale) },
        ],
      };
    }
    if (todoSelectedTitle) {
      const title = safeCaption(todoSelectedTitle, t("titlebar.bcTodoSensitive", undefined, locale));
      return {
        ariaLabel: todoAria,
        items: [
          { id: "todo-root", label: todoLabel, onClick: onReturnTodoList },
          { id: "todo-detail", label: title, title },
        ],
      };
    }
    return {
      ariaLabel: todoAria,
      items: [{ id: "todo-root", label: todoLabel }],
    };
  }

  if (navTab === "loom") {
    const loomLabel = getNavLabel("loom", locale);
    const loomAria = t("titlebar.bcLoom", undefined, locale);
    const loomDetailFallback = t("titlebar.bcLoomDetail", undefined, locale);
    if ((loomSubView === "docs" || loomSubView === "matters") && loomSelectedDocId) {
      const rawTitle =
        loom2Snapshot?.libraryCards?.find((d) => d.docId === loomSelectedDocId)?.title ??
        loom2Snapshot?.matters?.find((m) => m.id === loomSelectedDocId)?.title ??
        loom2Snapshot?.docs.find((doc) => doc.docId === loomSelectedDocId)?.title ??
        loomDetailFallback;
      const docTitle = safeCaption(rawTitle, loomDetailFallback);
      return {
        ariaLabel: loomAria,
        items: [
          { id: "loom-root", label: loomLabel, onClick: onReturnLoomHome },
          { id: "loom-doc", label: docTitle, title: docTitle },
        ],
      };
    }
    return {
      ariaLabel: loomAria,
      items: [{ id: "loom-root", label: loomLabel }],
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
