import {
  Archive,
  Check,
  Clock,
  Folder,
  FolderPlus,
  List,
  MoreHorizontal,
  Pencil,
  Plus,
  Search,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import { createPortal } from "react-dom";
import type { ConversationGroup, ConversationOrganization } from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";
import { confirmAction } from "./ConfirmDialog.js";
import type { PortalMenuPosition } from "./UnifiedSidebarSessionRow.js";

export interface UnifiedSidebarOrgMenuProps {
  hasActiveProject: boolean;
  organization: ConversationOrganization;
  searchOpen: boolean;
  searchQuery: string;
  orgMenuOpen: boolean;
  onPickProject: () => void;
  onToggleSearch: () => void;
  onToggleOrgMenu: () => void;
  onCloseOrgMenu: () => void;
  onUpdateOrganization: (
    patch: Partial<Pick<ConversationOrganization, "grouped" | "order" | "archive">>
  ) => Promise<void>;
  onOpenCreateGroup: () => void;
  onOpenEditGroup: (group: ConversationGroup) => void;
}

export function UnifiedSidebarOrgMenu({
  hasActiveProject,
  organization,
  searchOpen,
  searchQuery,
  orgMenuOpen,
  onPickProject,
  onToggleSearch,
  onToggleOrgMenu,
  onCloseOrgMenu,
  onUpdateOrganization,
  onOpenCreateGroup,
  onOpenEditGroup,
}: UnifiedSidebarOrgMenuProps) {
  const { t } = useT();

  return (
    <div className="vl-sidebar-header-actions" data-popover-root>
      <button
        type="button"
        className="vl-icon-button vl-icon-button-xs"
        title={t("nav.openProject")}
        aria-label={t("nav.openProject")}
        onClick={onPickProject}
      >
        <Plus size={14} />
      </button>

      <button
        type="button"
        className={`vl-icon-button vl-icon-button-xs ${searchOpen || searchQuery ? "active" : ""}`}
        title={t("nav.searchConversations")}
        aria-label={t("nav.searchConversations")}
        disabled={!hasActiveProject}
        onClick={onToggleSearch}
      >
        <Search size={13} />
      </button>

      <div className="vl-popover-anchor">
        <button
          type="button"
          className={`vl-icon-button vl-icon-button-xs ${orgMenuOpen ? "active" : ""}`}
          title={t("sidebar.orgTooltip")}
          aria-label={t("sidebar.orgTooltip")}
          aria-haspopup="menu"
          aria-expanded={orgMenuOpen}
          disabled={!hasActiveProject}
          onClick={onToggleOrgMenu}
        >
          <SlidersHorizontal size={13} />
        </button>

        {orgMenuOpen && (
          <div className="vl-menu vl-menu-end">
            <div className="vl-menu-label">{t("sidebar.groupHeading")}</div>
            <button
              type="button"
              className="vl-menu-item"
              onClick={() => {
                onCloseOrgMenu();
                void onUpdateOrganization({ grouped: true });
              }}
            >
              <Folder size={14} />
              <span className="vl-menu-item-text">{t("sidebar.groupBy")}</span>
              {organization.grouped && <Check size={13} />}
            </button>
            <button
              type="button"
              className="vl-menu-item"
              onClick={() => {
                onCloseOrgMenu();
                void onUpdateOrganization({ grouped: false });
              }}
            >
              <List size={14} />
              <span className="vl-menu-item-text">{t("sidebar.flatList")}</span>
              {!organization.grouped && <Check size={13} />}
            </button>
            <button
              type="button"
              className="vl-menu-item"
              onClick={() => {
                onCloseOrgMenu();
                onOpenCreateGroup();
              }}
            >
              <FolderPlus size={14} />
              <span className="vl-menu-item-text">{t("sidebar.newGroup")}</span>
            </button>
            {organization.groups.map((g) => (
              <button
                key={g.id}
                type="button"
                className="vl-menu-item"
                onClick={() => {
                  onCloseOrgMenu();
                  onOpenEditGroup(g);
                }}
              >
                <Pencil size={13} />
                <span className="vl-menu-item-text">{t("sidebar.manageGroup", { name: g.name })}</span>
              </button>
            ))}

            <div className="vl-menu-sep" />
            <div className="vl-menu-label">{t("sidebar.sortHeading")}</div>
            <button
              type="button"
              className="vl-menu-item"
              onClick={() => {
                onCloseOrgMenu();
                void onUpdateOrganization({ order: "updated" });
              }}
            >
              <Clock size={14} />
              <span className="vl-menu-item-text">{t("sidebar.sortUpdated")}</span>
              {organization.order === "updated" && <Check size={13} />}
            </button>
            <button
              type="button"
              className="vl-menu-item"
              onClick={() => {
                onCloseOrgMenu();
                void onUpdateOrganization({ order: "manual" });
              }}
            >
              <SlidersHorizontal size={14} />
              <span className="vl-menu-item-text">{t("sidebar.sortManual")}</span>
              {organization.order === "manual" && <Check size={13} />}
            </button>

            <div className="vl-menu-sep" />
            <div className="vl-menu-label">{t("sidebar.archiveHeading")}</div>
            {(
              [
                ["hide", t("sidebar.archiveHide")],
                ["show", t("sidebar.archiveShow")],
                ["only", t("sidebar.archiveOnly")],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className="vl-menu-item"
                onClick={() => {
                  onCloseOrgMenu();
                  void onUpdateOrganization({ archive: key });
                }}
              >
                <Archive size={14} />
                <span className="vl-menu-item-text">{label}</span>
                {organization.archive === key && <Check size={13} />}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export interface UnifiedSidebarGroupMenuProps {
  sectionId: string;
  group: ConversationGroup;
  openGroupMenu: PortalMenuPosition | null;
  onToggleGroupMenu: (triggerEl: HTMLElement, sectionId: string) => void;
  onCloseGroupMenu: () => void;
  onOpenEditGroup: (group: ConversationGroup) => void;
  onRemoveGroup: (groupId: string) => Promise<void>;
}

export function UnifiedSidebarGroupMenu({
  sectionId,
  group,
  openGroupMenu,
  onToggleGroupMenu,
  onCloseGroupMenu,
  onOpenEditGroup,
  onRemoveGroup,
}: UnifiedSidebarGroupMenuProps) {
  const { t } = useT();
  const isOpen = openGroupMenu?.id === sectionId;

  return (
    <div className="vl-popover-anchor">
      <button
        type="button"
        className="vl-icon-button vl-icon-button-xs"
        title={t("sidebar.groupActions")}
        aria-label={t("sidebar.groupActions")}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        onClick={(e) => {
          e.stopPropagation();
          onToggleGroupMenu(e.currentTarget, sectionId);
        }}
      >
        <MoreHorizontal size={13} />
      </button>
      {isOpen &&
        openGroupMenu &&
        createPortal(
          <div
            className="vl-menu vl-menu-portal"
            data-popover-root
            style={{
              top: openGroupMenu.top,
              bottom: openGroupMenu.bottom,
              left: openGroupMenu.left,
            }}
          >
            <button
              type="button"
              className="vl-menu-item"
              onClick={() => {
                onCloseGroupMenu();
                onOpenEditGroup(group);
              }}
            >
              <Pencil size={13} />
              <span>{t("sidebar.renameGroup")}</span>
            </button>
            <button
              type="button"
              className="vl-menu-item danger"
              onClick={() => {
                onCloseGroupMenu();
                void (async () => {
                  const confirmed = await confirmAction({
                    title: t("sidebar.deleteGroupConfirmTitle", { name: group.name }),
                    description: t("sidebar.deleteGroupConfirmDesc"),
                    confirmLabel: t("sidebar.deleteGroup"),
                    tone: "danger",
                  });
                  if (!confirmed) return;
                  await onRemoveGroup(group.id);
                })();
              }}
            >
              <Trash2 size={13} />
              <span>{t("sidebar.deleteGroup")}</span>
            </button>
          </div>,
          document.body
        )}
    </div>
  );
}
