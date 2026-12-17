import { useState } from "react";
import { BellOff, ChevronDown, ChevronRight, History, ListChecks, PanelRight, X } from "lucide-react";
import type { LiteWorkView } from "@veloom/shared/LoomLite";
import { unfinished } from "../app/UseProactiveAgent.js";
import { Popover } from "../primitives/Popover.js";
import { AgentHistory } from "./AgentDelivery.js";
import { VeloAvatar } from "./VeloAvatar.js";
import { VeloAppearancePicker } from "./VeloAppearancePicker.js";
import { VeloScope } from "./VeloScope.js";
import { openCard, Risk } from "./VeloProducts.js";
import type { VeloProps } from "./ProactiveAgentView.js";
import styles from "./VeloHeader.module.css";

const clock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit" });
const date = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric" });
export function stamp(at: number) {
  const then = new Date(at),
    now = new Date();
  const today = then.toDateString() === now.toDateString();
  now.setDate(now.getDate() - 1);
  return (
    (today ? "今天" : then.toDateString() === now.toDateString() ? "昨天" : date.format(then)) +
    " " +
    clock.format(then)
  );
}
function Close({ close }: { close: () => void }) {
  return (
    <button className="vl-icon-button" aria-label="关闭" type="button" onClick={close}>
      <X size={15} />
    </button>
  );
}

type FaceProps = Pick<VeloProps, "agent" | "snapshot" | "veloAppearance" | "onUpdateVeloAppearance"> & {
  busy: boolean;
  empty?: boolean;
};

export function VeloFace({
  agent,
  snapshot,
  veloAppearance,
  onUpdateVeloAppearance,
  busy,
  empty,
}: FaceProps) {
  const paused = snapshot?.background?.pausedUntil;
  const enabled = snapshot?.options.enabled;
  const unread = agent.view?.turns.some((turn) => turn.unread);
  const state = busy || agent.pending === "chat" ? "thinking" : unread ? "alert" : "idle";
  const status =
    state === "thinking" ? "正在处理" : paused ? "已暂停" : enabled === false ? "未启用" : "Velo";
  const face = (
    <>
      <VeloAvatar appearance={veloAppearance} state={state} size={empty ? 108 : 60} />
      {!empty && (
        <span className={styles.status}>
          <span className={styles.dot} data-active={(enabled && !paused) || undefined} />
          {status}
          {onUpdateVeloAppearance && <ChevronDown size={12} />}
        </span>
      )}
    </>
  );
  if (!onUpdateVeloAppearance) return <div className={styles.face}>{face}</div>;
  return (
    <Popover
      align="center"
      ariaLabel="Velo 形象"
      panelClassName={empty ? styles.profile + " " + styles.center : styles.profile}
      trigger={({ toggle, open: _, ...props }) => (
        <button
          type="button"
          {...props}
          onClick={toggle}
          className={styles.face}
          aria-label="自定义 Velo 形象"
          aria-description={empty ? undefined : status}
        >
          {face}
        </button>
      )}
    >
      <VeloAppearancePicker value={veloAppearance} onChange={onUpdateVeloAppearance} />
    </Popover>
  );
}

export function VeloHeader({
  agent,
  veloAppearance,
  onUpdateVeloAppearance,
  rightPaneOpen,
  onToggleRightPane,
  onSettings,
  onRefresh,
  scopeRequest,
  snapshot,
  busy,
  changing,
  run,
  empty,
}: VeloProps & { busy: boolean; changing: boolean; run: (op?: "pause" | "resume") => void; empty: boolean }) {
  const { view, filter, setFilter } = agent;
  const [activityOpen, setActivityOpen] = useState(false);
  const list = (view?.work ?? []).filter(unfinished);
  const groups = {
    owner_todo: list.filter((w) => w.kind === "owner_todo"),
    awaiting_other: list.filter((w) => w.kind === "awaiting_other"),
  };
  const count = groups.owner_todo.length + groups.awaiting_other.length;
  const current = filter === "all" ? "owner_todo" : filter;
  function follow(work: LiteWorkView) {
    const card = view?.cards.find(
      (c) => c.workId === work.id && (c.state === "open" || c.state === "prepared")
    );
    const due = work.dueLabel || card?.dueLabel || (work.dueAt && stamp(work.dueAt));
    const title = card?.title || work.title;
    const summary = card?.preparedSummary || work.note || card?.statusBadge;
    return (
      <button
        type="button"
        className={styles.work}
        key={work.id}
        onClick={() => {
          setFilter("all");
          agent.focusWork(work.id);
        }}
      >
        <span>
          <b>{title}</b>
          {summary && summary !== title && <small title={summary}>{summary}</small>}
        </span>
        <span>
          {due && <time>{due}</time>}
          {work.muted && <BellOff size={12} aria-label="已静音" />}
          {work.domain === "personal" && <small>个人</small>}
          <Risk compact risk={card?.facets.sensitive || work.sensitive} />
        </span>
        <ChevronRight size={14} />
      </button>
    );
  }
  return (
    <header className={styles.bar} data-empty={empty || undefined}>
      {!empty && (
        <VeloFace
          agent={agent}
          busy={busy}
          snapshot={snapshot}
          veloAppearance={veloAppearance}
          onUpdateVeloAppearance={onUpdateVeloAppearance}
        />
      )}
      <div className={styles.tools}>
        <Popover
          open={filter !== "all"}
          onOpenChange={(open) => {
            if (open) setActivityOpen(false);
            setFilter(open ? (groups.owner_todo.length || !count ? "owner_todo" : "awaiting_other") : "all");
          }}
          ariaLabel="跟进"
          panelClassName={styles.fly}
          align="end"
          trigger={({ open: _, toggle, ...props }) => (
            <button
              type="button"
              className={styles.tool}
              {...props}
              onClick={toggle}
              aria-label={"跟进 " + count}
              data-tooltip="待跟进事项"
              data-tooltip-align="end"
            >
              <ListChecks size={15} strokeWidth={1.75} aria-hidden />
              <span className={styles.label}>跟进</span>
              <span className={styles.count}>{count}</span>
            </button>
          )}
        >
          {({ close }) => (
            <>
              <div className={styles.title}>
                <b>跟进</b>
                <Close close={close} />
              </div>
              <div className={styles.tabs}>
                {(["owner_todo", "awaiting_other"] as const).map((id) => (
                  <button key={id} type="button" aria-pressed={current === id} onClick={() => setFilter(id)}>
                    {id === "owner_todo" ? "未完成" : "等待回复"} {groups[id].length}
                  </button>
                ))}
              </div>
              {groups[current].length ? (
                groups[current].map(follow)
              ) : (
                <p>{current === "owner_todo" ? "没有未完成的工作" : "没有正在等待的回复"}</p>
              )}
            </>
          )}
        </Popover>

        <Popover
          open={activityOpen}
          onOpenChange={(open) => {
            if (open && filter !== "all") setFilter("all");
            setActivityOpen(open);
          }}
          ariaLabel="活动"
          panelClassName={styles.fly}
          align="end"
          trigger={({ open: _, toggle, ...props }) => (
            <button
              type="button"
              className={styles.tool}
              {...props}
              onClick={toggle}
              aria-label="活动"
              data-tooltip="草稿与交付活动"
              data-tooltip-align="end"
            >
              <History size={15} strokeWidth={1.75} aria-hidden />
              <span className={styles.label}>活动</span>
            </button>
          )}
        >
          {({ close }) => (
            <>
              <div className={styles.title}>
                <b>活动</b>
                <Close close={close} />
              </div>
              <AgentHistory
                cards={view?.cards ?? []}
                refresh={agent.refresh}
                onOpen={(card, id) => {
                  close();
                  openCard(agent, card, id);
                }}
              />
            </>
          )}
        </Popover>

        <VeloScope
          snapshot={snapshot}
          busy={busy}
          changing={changing}
          run={run}
          onRefresh={onRefresh}
          onSettings={onSettings}
          request={scopeRequest}
          buttonClassName={styles.tool}
          labelClassName={styles.label}
        />

        {onToggleRightPane && (
          <>
            <span className={styles.sep} aria-hidden="true" />
            <button
              type="button"
              className={`vl-icon-button ${styles.paneBtn}`}
              data-active={rightPaneOpen || undefined}
              data-tooltip={rightPaneOpen ? "折叠右侧栏 (⌘\\)" : "展开右侧栏 (⌘\\)"}
              data-tooltip-align="end"
              aria-label={rightPaneOpen ? "折叠右侧栏" : "展开右侧栏"}
              aria-expanded={Boolean(rightPaneOpen)}
              onClick={onToggleRightPane}
            >
              <PanelRight size={16} strokeWidth={1.75} />
            </button>
          </>
        )}
      </div>
    </header>
  );
}
