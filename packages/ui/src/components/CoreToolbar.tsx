import type React from "react";
import { BookOpen, Layers, RefreshCw, Search, Settings2, Square, X } from "lucide-react";
import type { CoreDocument } from "@veloom/shared/LoomCoreTypes";
import { useT } from "../app/UseLocale.js";
import { CoreExport } from "./CoreExport.js";
import { LoomGraphIcon } from "./LoomGraphIcon.js";
import { ViewFilterStrip } from "./ViewFilterStrip.js";

interface Props {
  documents: CoreDocument[];
  list: boolean;
  actions?: React.ReactNode;
  view: "graph" | "matters" | "docs";
  matterCount: number;
  libraryCount: number;
  search: string;
  setSearch(value: string): void;
  navigate(view: "docs" | "graph" | "matters"): void;
  settings(): void;
  busy: boolean;
  canRun: boolean;
  refresh(): void;
  stop(): void;
}

export function CoreNavigation(props: Pick<Props, "view" | "matterCount" | "libraryCount" | "navigate">) {
  const { t } = useT();
  const { view, navigate } = props;
  return (
    <ViewFilterStrip
      ariaLabel={t("lt.toolbar.navAria")}
      items={[
        {
          id: "graph",
          label: t("lt.toolbar.panorama"),
          title: t("lt.toolbar.panoramaTitle"),
          icon: LoomGraphIcon,
          active: view === "graph",
          onSelect: () => navigate("graph"),
        },
        {
          id: "matters",
          label: t("lt.toolbar.matters"),
          icon: Layers,
          count: props.matterCount,
          active: view === "matters",
          onSelect: () => navigate("matters"),
        },
        {
          id: "docs",
          label: t("lt.toolbar.docs"),
          icon: BookOpen,
          count: props.libraryCount,
          active: view === "docs",
          onSelect: () => navigate("docs"),
        },
      ]}
    />
  );
}

export function CoreToolbar(props: Props) {
  const { t } = useT();
  const { documents, view, busy, search, setSearch } = props;
  const searchLabel = view === "docs" ? t("lt.toolbar.searchDocs") : t("lt.toolbar.searchMatters");
  return (
    <div className="vl-catalog-toolbar lc-catalog" role="toolbar" aria-label={t("lt.toolbar.actionsAria")}>
      <div className="vl-catalog-start">
        <CoreNavigation {...props} />
      </div>
      <div className="vl-catalog-actions">
        {props.actions}
        {props.list && (
          <>
            <div className="vl-capsule-search">
              <Search size={15} className="vl-capsule-search-icon" />
              <input
                type="text"
                aria-label={searchLabel}
                placeholder={searchLabel}
                title={view === "docs" ? t("lt.toolbar.searchDocsTitle") : t("lt.toolbar.searchMattersTitle")}
                value={search}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setSearch("");
                }}
                onChange={(e) => setSearch(e.target.value)}
              />
              {search && (
                <button
                  type="button"
                  className="vl-capsule-search-clear"
                  title={t("lt.common.clearSearch")}
                  aria-label={t("lt.common.clearSearch")}
                  onClick={() => setSearch("")}
                >
                  <X size={13} />
                </button>
              )}
            </div>
            {!!documents.length && <CoreExport documents={documents} toolbar disabled={busy} />}
          </>
        )}
        {view === "graph" && !props.actions && (
          <>
            <button
              type="button"
              aria-label={t("lt.toolbar.loomSettings")}
              title={t("lt.toolbar.loomSettings")}
              className="vl-capsule-pill vl-capsule-neutral"
              onClick={props.settings}
            >
              <Settings2 size={15} />
              {t("lt.toolbar.scope")}
            </button>
          </>
        )}
        {busy ? (
          <button type="button" className="vl-capsule-pill vl-capsule-neutral" onClick={props.stop}>
            <Square size={13} />
            {t("lt.common.stop")}
          </button>
        ) : (
          view === "graph" &&
          props.canRun && (
            <button type="button" className="vl-capsule-pill vl-capsule-primary" onClick={props.refresh}>
              <RefreshCw size={14} />
              {t("lt.toolbar.refreshLoom")}
            </button>
          )
        )}
      </div>
    </div>
  );
}
