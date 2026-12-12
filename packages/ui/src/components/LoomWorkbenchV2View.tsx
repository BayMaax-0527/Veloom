import { CoreToolbar } from "./CoreToolbar.js";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronRight, LoaderCircle, RefreshCw } from "lucide-react";
import type { ProjectRecord } from "../../../shared/src/Types.js";
import type { CoreProgress, CoreState } from "../../../shared/src/LoomCoreTypes.js";
import { flushAllAutoSaves } from "./AutoSaveRegistry.js";
import { hasSourceGap, isSensitiveMatter, judgmentText, pendingJudgment, progressText, progressWarning, type LoomWorkspaceSnapshot } from "./CoreOverview.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { saveBeforeLoomScopeChange } from "./LoomEditorSaves.js";
import { LoomConfigModal } from "./LoomConfigModal.js";
import { LoomGraphIcon } from "./LoomGraphIcon.js";
import { LoomSidebarV2, type LoomDocCategoryFilter, type LoomSidebarV2Props } from "./LoomSidebarV2.js";
import { LoomStarMapCanvas, shortTime } from "./LoomStarMapCanvas.js";
import { LoomWorkbenchV2DocDetail } from "./LoomWorkbenchV2DocDetail.js";
import { unavailableDocument } from "./CoreDocumentAccess.js";
import "./LoomCore.css";
import "./CorePanorama.css";

export { LoomSidebarV2 };
export type { LoomDocCategoryFilter, LoomSidebarV2Props, LoomWorkspaceSnapshot };
export type LoomSubView = "graph" | "situation" | "docs";

export interface LoomWorkbenchV2ViewProps {
  project: ProjectRecord | null;
  snapshot: LoomWorkspaceSnapshot | null;
  subView: LoomSubView;
  activeRoleFilter: LoomDocCategoryFilter;
  searchQuery: string;
  docReturnTarget: "graph" | "list";
  starMapMode: "panorama" | "focus";
  focusedCoreId: string | null;
  selectedDocId: string | null;
  highlightedAnchorId: string | null;
  refreshSignal: number;
  loading?: boolean;
  runningCycle: boolean;
  cycleFeedback?: { tone: "info" | "error"; text: string } | null;
  onClearCycleFeedback?: () => void;
  onSearchQueryChange: (query: string) => void;
  onPickProject: () => void;
  onOpenPlugins?: () => void;
  onSubViewChange: (view: LoomSubView) => void;
  onOpenStarMap?: () => void;
  onSelectRoleFilter?: (role: LoomDocCategoryFilter) => void;
  onStarMapModeChange: (mode: "panorama" | "focus", coreId?: string | null) => void;
  onSelectDoc: (docId: string | null, anchorId?: string | null, returnTarget?: "graph" | "list") => void;
  onOpenTodoAction: (actionId: string) => void;
  onRefreshAll: () => Promise<void>;
  onRunFastCycle: () => Promise<void>;
  loadError?: string;
  onAskHere?: (prompt: string, label?: string) => void;
  inboxRequest?: { date: string } | null;
  onInboxRequestHandled?: () => void;
}

const statusText = { pending: "未读取", complete: "已读", partial: "有缺口", failed: "失败", disabled: "未启用" };
function Coverage({ state, retry }: { state: CoreState; retry?:(sources:string[])=>void }) {
  const { coverage, progress, options } = state;
  const gaps = coverage.filter(hasSourceGap);
  const count = coverage.reduce((n,c) => n + c.received, 0);
  const calls = progress?.calls ?? [];
  const tokens = calls.reduce((n,c) => n + (c.tokens ?? 0), 0);
  const unknown = calls.some(c => c.tokens == null);
  return <details className="lc-coverage" id="lc-coverage">
    <summary>{gaps.length ? gaps.length + " 处范围未核实" : "读取与处理范围"} · {count} 条原件
      {progress && " · " + shortTime(progress.finishedAt || progress.startedAt)}</summary>
    <p className="lc-secondary">深读近 7 天，概览第 8 至 30 天。仅统计已授权来源与支持的格式，邮件附件不参与判断。</p>
    {coverage.map(c => <div className="lc-source-row" key={c.source}>
      <div className="lc-bar"><b>{c.label}</b>
        {c.paused ? <small>已暂停 · 显示上次核实结果</small> : c.retained && <small>沿用上次核实结果</small>}
        <span>{statusText[c.status]} · {c.received} 条 · 已归纳 {c.processed}/{c.blocks} 段</span>
      </div>
      {c.from && <small>{shortTime(c.from)} 至 {shortTime(c.until)}</small>}
      {c.gaps.map((g,i) => <p key={i}>{g}</p>)}
      {c.next && <small>还有下一页，更新时继续</small>}
    </div>)}
    {!!retry && gaps.some(c=>!c.paused) && <button className="vl-modal-pill-btn" onClick={()=>retry(gaps.filter(c=>!c.paused).map(c=>c.source))}>
      <RefreshCw size={13}/>只重试有缺口的来源</button>}
    {progress?.issues.map((issue,i) => <p className="lc-alert" key={i}>{issue}</p>)}
    <div className="lc-source-row">
      <span>{options.provider} · {options.model || "未设置"}</span>
      {!!progress && <p>最近一次共 {calls.length} 次调用 · {unknown ? "已知用量 " : ""}{tokens.toLocaleString()} tokens</p>}
      {calls.map((call,i) => <small key={i}>
        {call.stage} · {call.reported || "未返回型号"} · {Math.round(call.elapsedMs / 100) / 10} 秒
        {call.attempt > 1 && " · 重试"}{call.error && " · " + call.error}
      </small>)}
    </div>
  </details>;
}

export function LoomWorkbenchV2View(props: LoomWorkbenchV2ViewProps) {
  const { snapshot: s, selectedDocId, subView, onRefreshAll, runningCycle, onRunFastCycle, searchQuery } = props;
  const [settings, setSettings] = useState<"sources" | "records" | null>(null);
  const [date, setDate] = useState<string>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [live, setLive] = useState<CoreProgress>();
  const [editingId, setEditingId] = useState<string>();
  const scroll = useRef<HTMLDivElement>(null);
  const visibleActions = useMemo(() => new Set(s?.actions.filter(a => a.origin === "ai").map(a => a.actionId)), [s?.actions]);
  useEffect(() => window.veloom.loom2.onProgress(p => setLive(p.status==="running" ? p : undefined)), []);
  useEffect(() => { if (!runningCycle) setLive(undefined); }, [runningCycle, s?.progress?.status,s?.progress?.runId]);
  useEffect(() => {
    if (subView === "situation") { setSettings("sources"); props.onSubViewChange("graph"); }
    if (props.inboxRequest) {
      setDate(props.inboxRequest.date);
      setSettings("records");
      props.onInboxRequestHandled?.();
    }
  }, [subView, props.inboxRequest]);
  useEffect(() => { if (scroll.current) scroll.current.scrollTop = 0; }, [subView, selectedDocId, props.focusedCoreId]);

  // Losing access between typing and autosave must not unmount the only copy
  // of the owner's input. Never retain an old snapshot to achieve this.
  const busy = runningCycle || live?.status === "running" || s?.progress?.status === "running";
  const id = editingId ?? (subView === "docs" ? selectedDocId : null);
  const visible = s?.options.enabled && s.coverage.length && id ? s.documents.find(d => d.id === id) : undefined;
  const detail = visible ?? (editingId ? unavailableDocument(editingId) : undefined);
  const editor = detail && <LoomWorkbenchV2DocDetail key={detail.id} doc={detail} scopeRevision={s?.options.revision}
    highlight={props.highlightedAnchorId} busy={busy}
    run={onRunFastCycle} onSaved={onRefreshAll} retryRead={onRefreshAll} onDirtyChange={dirty => setEditingId(dirty ? detail.id : undefined)}
    goBack={() => navigate(props.docReturnTarget === "graph" ? "graph" : "docs")}/>;
  if (!s && editor) return <div className="lv2-page vl-management-page lc lc-screen">
    <div key="content" className="lc-scroll" ref={scroll}><div className="lc-wrap">{editor}</div></div>
  </div>;
  if (!s) return <div className="lc lc-center">{props.loadError || "正在读取脉络…"}
    {props.loadError && <button className="vl-modal-pill-btn" onClick={onRefreshAll}>重试</button>}</div>;
  const { options, coverage, documents } = s;
  const enabled = options.enabled;
  const progress = live || s.progress;
  const inList = subView === "docs" && !detail;
  const q = searchQuery.trim().toLowerCase();
  const items = documents.filter(d => !q || [d.title, d.body, d.conclusion, d.group].join(" ").toLowerCase().includes(q));
  const attention = !busy && enabled ? coverage.length ? progressWarning(s) : options.scopeIssue : "";
  function seeCoverage() {
    const target = scroll.current?.querySelector<HTMLDetailsElement>("#lc-coverage");
    if (target) {
      target.open = true;
      target.querySelector("summary")?.focus({ preventScroll: true });
      target.scrollIntoView({ block: "start" });
    }
  }
  async function stop() {
    try { await window.veloom.loom2.core.cancel(); }
    catch (e) { setError(formatIpcError(e, "停止更新失败")); }
    finally { await onRefreshAll(); }
  }
  const canRun = enabled && !options.unavailable && coverage.some(c=>!c.paused);
  async function retry(sources:string[]) {
    if (pending || busy || !(await flushAllAutoSaves("loom"))) return;
    setPending(true);
    setError("");
    try { await window.veloom.loom2.core.retry(sources); }
    catch (e) { setError(formatIpcError(e, "重新核对失败")); }
    finally { setPending(false); setLive(undefined); await onRefreshAll(); }
  }
  function inspect(id: string, anchor?: string) {
    props.onSelectDoc(id, anchor ?? null, inList ? "list" : "graph");
    props.onSubViewChange("docs");
  }
  async function navigate(view: LoomSubView) {
    if (!(await flushAllAutoSaves("loom"))) return;
    props.onSelectDoc(null);
    props.onSubViewChange(view);
    if (view === "graph") props.onStarMapModeChange("panorama");
  }
  async function toggle() {
    setPending(true);
    setError("");
    try {
      if (enabled && !(await saveBeforeLoomScopeChange())) return;
      await window.veloom.extensions.togglePlugin("veloom.context-loom", !enabled);
      await onRefreshAll();
    } catch (e) { setError(formatIpcError(e, "无法更改启用状态")); }
    finally { setPending(false); }
  }
  const openSettings = async () => {
    if (await flushAllAutoSaves("loom")) setSettings("sources");
  };
  return <div className="lv2-page vl-management-page lc lc-screen">
    <CoreToolbar documents={documents} graph={subView !== "docs"} list={inList && enabled && !!coverage.length}
      search={searchQuery} setSearch={props.onSearchQueryChange} busy={busy} canRun={canRun}
      navigate={navigate} settings={openSettings} refresh={onRunFastCycle} stop={stop}/>
    {busy && <div className="lc-status" role="status"><LoaderCircle size={15} className="lc-rotate"/>
      {progress?.status === "running" ? progressText(progress) : "准备更新…"}</div>}
    {attention && <div className="lc-status lc-gap" role="status">
      <span>{attention}</span>
      {options.scopeIssue && <button onClick={openSettings}>核对范围</button>}
      {!!coverage.length && <button onClick={seeCoverage}>查看详情</button>}
    </div>}
    <div key="content" className="lc-scroll" ref={scroll}>
      <div className="lc-wrap">
        {error && <div role="alert" className="lc-alert">{error}</div>}
        {enabled && options.unavailable && <div className="lc-alert">{options.unavailable}</div>}
        {editor}
        {!enabled || !coverage.length ? !editor && <div className="lc-empty">
          <LoomGraphIcon size={40}/>
          <h1>{enabled ? "从你最近的工作开始" : "让脉络认识你的工作"}</h1>
          <p>把邮件、工作区和速记中的同一件事串起来，核实谁在负责、哪些变化值得留意，提前准备需要你审阅的内容。</p>
          <p>默认手动更新，可按需开启定期或变化更新。文档保存在本机数据库，发送和修改原件需单独签发。</p>
          <button className="vl-capsule-pill vl-capsule-primary" disabled={pending} onClick={enabled ? openSettings : toggle}>
            {enabled ? "选择读取范围" : "启用脉络"}<ChevronRight size={15}/>
          </button>
        </div> : <>
          {!detail && <>
            <div className="lc-bar lc-byline">
              <span>{[options.selection.name || "未设置本人姓名", options.selection.role].filter(Boolean).join(" · ")}</span>
              {progress && !busy ? attention ?
                <small>上次检查 · {shortTime(progress.finishedAt || progress.startedAt)}</small> :
                <span>{progress.status === "completed" && <Check size={13}/>}{progressText(progress)}</span>
                : <small>{options.model}</small>}
            </div>
            {inList ? <div>
              <div className="lc-list lc-matters">
                {!!items.length && <div className="lc-list-labels"><span>事项与当前判断</span><span>最近更新</span></div>}
                {items.map(d => <button key={d.id} onClick={() => inspect(d.id)}>
                <span><b>{d.title}</b>
                  <small>{isSensitiveMatter(d) && <span className="lc-urgent">可能含敏感信息 · </span>}
                    {d.status === "history" ? "历史" : pendingJudgment(d) || judgmentText(d)}</small>
                </span><small>{shortTime(d.createdAt)}</small><ChevronRight size={15}/>
              </button>)}</div>
              {!items.length && <p className="lc-secondary">{q ? "没有匹配的事项" : "更新后可以在这里查看事项。"}</p>}
            </div> : <LoomStarMapCanvas documents={documents} sources={coverage} open={inspect}
              progress={s.progress} scopeRevision={options.revision} owner={options.selection.name} visibleActions={visibleActions}
              focused={props.starMapMode === "focus" ? props.focusedCoreId : null}
              focus={id => props.onStarMapModeChange(id ? "focus" : "panorama", id)}/>}
          </>}
          <Coverage state={s} retry={!pending && canRun && !busy ? retry : undefined}/>
        </>}
        {enabled && !detail && <div className="lc-footnote"><span>{options.provider} · {options.model}</span>
          <button className="vl-modal-text-btn" disabled={pending} onClick={toggle}>停用脉络</button></div>}
      </div>
    </div>
    {settings && <LoomConfigModal state={s} section={settings} date={date} onSaved={onRefreshAll}
      refreshSignal={props.refreshSignal} close={() => { setDate(undefined); setSettings(null); }}/>}
  </div>;
}
