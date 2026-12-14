import type React from "react";
import { BookOpen, Inbox, Layers, RefreshCw, Search, Settings2, Square, X } from "lucide-react";
import { t } from "@veloom/shared";
import type { CoreDocument } from "@veloom/shared/LoomCoreTypes";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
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
  const { view, navigate } = props;
  return (
    <ViewFilterStrip
      ariaLabel="脉络视图"
      items={[
        {
          id: "graph",
          label: "全景",
          title: "脉络星图与近期进展",
          icon: LoomGraphIcon,
          active: view === "graph",
          onSelect: () => navigate("graph"),
        },
        {
          id: "matters",
          label: "事项",
          icon: Layers,
          count: props.matterCount,
          active: view === "matters",
          onSelect: () => navigate("matters"),
        },
        {
          id: "docs",
          label: "文档",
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
  const { documents, view, busy, search, setSearch } = props;
  const searchLabel = view === "docs" ? "搜索文档" : "搜索事项";
  return (
    <div className="vl-catalog-toolbar lc-catalog" role="toolbar" aria-label="脉络操作">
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
                className="vl-matter-search"
                type="text"
                aria-label={searchLabel}
                placeholder={searchLabel}
                title={view === "docs" ? "搜索标题或正文" : "搜索标题、进展或决定"}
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
                  title="清空搜索"
                  aria-label="清空搜索"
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
              aria-label={t("loom.quickCapture")}
              title={t("loom.quickCapture")}
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              onClick={() => tryGetVeloomClient()?.quickInbox.openWindow()}
            >
              <Inbox size={16} />
            </button>
            <button
              type="button"
              aria-label="脉络设置"
              title="脉络设置"
              className="vl-capsule-pill vl-capsule-neutral"
              onClick={props.settings}
            >
              <Settings2 size={15} />
              范围
            </button>
          </>
        )}
        {busy ? (
          <button type="button" className="vl-capsule-pill vl-capsule-neutral" onClick={props.stop}>
            <Square size={13} />
            停止
          </button>
        ) : (
          view === "graph" &&
          props.canRun && (
            <button type="button" className="vl-capsule-pill vl-capsule-primary" onClick={props.refresh}>
              <RefreshCw size={14} />
              更新脉络
            </button>
          )
        )}
      </div>
    </div>
  );
}
