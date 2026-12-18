import type { MarketplaceCatalogResponse, ProjectRecord } from "../../../shared/src/Types.js";
import { safeCaption } from "../../../shared/src/LibraryAccess.js";
import type { LoomSubView, LoomWorkspaceSnapshot } from "../components/LoomWorkbenchV2View.js";
import type { InstalledPluginEntry, PluginsNavView } from "../components/PluginsSidebar.js";
import type { SpaceCategory } from "../components/SpaceView.js";
import { NAV_LABEL, type AppNavTab, type SpaceLocation } from "./AppTypes.js";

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
    const pathParts = spaceLocation.path.split("/").filter(Boolean);
    if (pathParts.length === 0) {
      return {
        ariaLabel: "文件位置",
        items: [
          {
            id: "space-root",
            label: NAV_LABEL.space,
            title: activeProject?.path,
          },
        ],
      };
    }

    const items: TitlebarBreadcrumbItem[] = [
      {
        id: "space-root",
        label: NAV_LABEL.space,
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
        onClick: isLast ? undefined : () => onBrowseSpaceBreadcrumb(joinedPath),
      });
    });

    return { ariaLabel: "文件位置", items };
  }

  if (navTab === "todo") {
    if (todoCreating) {
      return {
        ariaLabel: "待办位置",
        items: [
          { id: "todo-root", label: NAV_LABEL.todo, onClick: onReturnTodoList },
          { id: "todo-create", label: "新建待办" },
        ],
      };
    }
    if (todoSelectedTitle) {
      const title = safeCaption(todoSelectedTitle, "敏感待办");
      return {
        ariaLabel: "待办位置",
        items: [
          { id: "todo-root", label: NAV_LABEL.todo, onClick: onReturnTodoList },
          { id: "todo-detail", label: title, title },
        ],
      };
    }
    return {
      ariaLabel: "待办位置",
      items: [{ id: "todo-root", label: NAV_LABEL.todo }],
    };
  }

  if (navTab === "loom") {
    if ((loomSubView === "docs" || loomSubView === "matters") && loomSelectedDocId) {
      const rawTitle =
        loom2Snapshot?.libraryCards?.find((d) => d.docId === loomSelectedDocId)?.title ??
        loom2Snapshot?.matters?.find((m) => m.id === loomSelectedDocId)?.title ??
        loom2Snapshot?.docs.find((doc) => doc.docId === loomSelectedDocId)?.title ??
        "Loomi 详情";
      const docTitle = safeCaption(rawTitle, "Loomi 详情");
      return {
        ariaLabel: "Loomi 位置",
        items: [
          { id: "loom-root", label: NAV_LABEL.loom, onClick: onReturnLoomHome },
          { id: "loom-doc", label: docTitle, title: docTitle },
        ],
      };
    }
    return {
      ariaLabel: "Loomi 位置",
      items: [{ id: "loom-root", label: NAV_LABEL.loom }],
    };
  }

  if (navTab === "schedules") {
    return {
      ariaLabel: "定时任务位置",
      items: [{ id: "schedules-root", label: NAV_LABEL.schedules }],
    };
  }

  // navTab === "plugins"
  if (pluginsNavView.kind === "marketplace" && pluginsNavView.category) {
    return {
      ariaLabel: "插件位置",
      items: [
        { id: "plugins-root", label: NAV_LABEL.plugins, onClick: onOpenPluginHome },
        { id: "plugins-category", label: pluginsNavView.category, title: pluginsNavView.category },
      ],
    };
  }
  if (pluginsNavView.kind === "detail") {
    const detailTitle =
      installedPluginEntries.find((entry) => entry.key === pluginsNavView.itemKey)?.displayName ??
      marketplaceCatalog?.items.find((item) => item.id === pluginsNavView.itemKey)?.displayName ??
      "插件详情";
    return {
      ariaLabel: "插件位置",
      items: [
        { id: "plugins-root", label: NAV_LABEL.plugins, onClick: onOpenPluginHome },
        { id: "plugins-detail", label: detailTitle, title: detailTitle },
      ],
    };
  }
  return {
    ariaLabel: "插件位置",
    items: [{ id: "plugins-root", label: NAV_LABEL.plugins }],
  };
}
