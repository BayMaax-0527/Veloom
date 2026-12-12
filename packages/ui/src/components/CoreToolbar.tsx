import React from "react";
import { BookOpen, CheckSquare, Inbox, Layers, RefreshCw, Search, Settings2, Square, X } from "lucide-react";
import type { CoreDocument } from "../../../shared/src/LoomCoreTypes.js";
import { CoreExport } from "./CoreExport.js";
import { LoomGraphIcon } from "./LoomGraphIcon.js";
import { ViewFilterStrip } from "./ViewFilterStrip.js";

interface Props {
  documents: CoreDocument[];
  list: boolean;
  view: "graph" | "matters" | "docs" | "todo";
  matterCount: number;
  libraryCount: number;
  openTodos(): void;
  search: string;
  setSearch(value: string): void;
  navigate(view: "docs" | "graph" | "matters"): void;
  settings(): void;
  busy: boolean;
  canRun: boolean;
  refresh(): void;
  stop(): void;
}

export function CoreToolbar(props: Props) {
  const { documents, view, navigate, busy, search, setSearch } = props;
  const searchLabel = view === "docs" ? "搜索文档" : "搜索事项";
  return <div className="vl-catalog-toolbar lc-catalog" role="toolbar" aria-label="脉络操作">
    <div className="vl-catalog-start">
      <ViewFilterStrip ariaLabel="脉络视图" items={[
        { id: "graph", label: "全景", title: "脉络星图与近期进展", icon: LoomGraphIcon, active: view === "graph", onSelect: () => navigate("graph") },
        { id: "todo", label: "待办", icon: CheckSquare, active: view === "todo", onSelect: props.openTodos },
        { id: "matters", label: "事项", icon: Layers, count: props.matterCount,
          active: view === "matters", onSelect: () => navigate("matters") },
        { id: "docs", label: "文档", icon: BookOpen, count: props.libraryCount,
          active: view === "docs", onSelect: () => navigate("docs") },
      ]}/>
    </div>
    <div className="vl-catalog-actions">
      {props.list && <>
        <div className="vl-capsule-search">
          <Search size={15} className="vl-capsule-search-icon"/>
          <input className="vl-matter-search" type="text" aria-label={searchLabel} placeholder={searchLabel}
            title={view === "docs" ? "搜索标题或正文" : "搜索标题、进展或决定"} value={search}
            onKeyDown={e => { if (e.key === "Escape") setSearch(""); }}
            onChange={e => setSearch(e.target.value)}/>
          {search && <button className="vl-capsule-search-clear" title="清空搜索"
            aria-label="清空搜索" onClick={() => setSearch("")}><X size={13}/></button>}
        </div>
        {!!documents.length && <CoreExport documents={documents} toolbar disabled={busy}/>}
      </>}
      <button aria-label="快速收集" title="快速收集" className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
        onClick={() => window.veloom.quickInbox.openWindow()}><Inbox size={16}/></button>
      <button aria-label="脉络设置" title="脉络设置" className="vl-capsule-pill vl-capsule-neutral"
        onClick={props.settings}><Settings2 size={15}/>范围</button>
      {busy ? <button className="vl-capsule-pill vl-capsule-neutral" onClick={props.stop}>
        <Square size={13}/>停止</button> :
        props.canRun && <button className="vl-capsule-pill vl-capsule-primary" onClick={props.refresh}>
          <RefreshCw size={14}/>更新脉络</button>}
    </div>
  </div>;
}
