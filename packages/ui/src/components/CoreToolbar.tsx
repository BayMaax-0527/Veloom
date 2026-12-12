import React from "react";
import { BookOpen, Inbox, RefreshCw, Search, Settings2, Square, X } from "lucide-react";
import type { CoreDocument } from "../../../shared/src/LoomCoreTypes.js";
import { CoreExport } from "./CoreExport.js";
import { LoomGraphIcon } from "./LoomGraphIcon.js";
import { ViewFilterStrip } from "./ViewFilterStrip.js";

interface Props {
  documents: CoreDocument[];
  list: boolean;
  graph: boolean;
  search: string;
  setSearch(value: string): void;
  navigate(view: "docs" | "graph"): void;
  settings(): void;
  busy: boolean;
  canRun: boolean;
  refresh(): void;
  stop(): void;
}

export function CoreToolbar(props: Props) {
  const { documents, graph, navigate, busy, search, setSearch } = props;
  return <div className="vl-catalog-toolbar lc-catalog" role="toolbar" aria-label="脉络操作">
    <div className="vl-catalog-start">
      <ViewFilterStrip ariaLabel="脉络视图" items={[
        { id: "graph", label: "全景", icon: LoomGraphIcon, active: graph, onSelect: () => navigate("graph") },
        { id: "docs", label: "事项", icon: BookOpen, count: documents.length,
          active: !graph, onSelect: () => navigate("docs") },
      ]}/>
    </div>
    <div className="vl-catalog-actions">
      {props.list && <>
        <div className="vl-capsule-search">
          <Search size={15} className="vl-capsule-search-icon"/>
          <input className="vl-matter-search" type="text" aria-label="搜索事项" placeholder="搜索事项"
            title="搜索标题、正文或判断" value={search} onChange={e => setSearch(e.target.value)}/>
          {search && <button className="vl-capsule-search-clear" title="清空搜索"
            aria-label="清空搜索" onClick={() => setSearch("")}><X size={13}/></button>}
        </div>
        <CoreExport documents={documents} toolbar disabled={busy}/>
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
