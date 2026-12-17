import { useState } from "react";
import {
  BellOff,
  ChevronDown,
  ChevronRight,
  History,
  ListChecks,
  NotebookText,
  Pause,
  Play,
  RefreshCw,
  Settings2,
  Square,
  X,
} from "lucide-react";
import type { LiteWorkView } from "@veloom/shared/LoomLite";
import { unfinished } from "../app/UseProactiveAgent.js";
import { Popover } from "../primitives/Popover.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogBody } from "../primitives/Dialog.js";
import { AgentHistory } from "./AgentDelivery.js";
import { VeloAvatar } from "./VeloAvatar.js";
import { VeloAppearancePicker } from "./VeloAppearancePicker.js";
import { FileMenuButton } from "./FileActionMenu.js";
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
export function VeloHeader({
  agent,
  veloAppearance,
  onUpdateVeloAppearance,
  onSettings,
  snapshot,
  busy,
  changing,
  run,
  empty,
}: VeloProps & { busy: boolean; changing: boolean; run: (op?: "pause" | "resume") => void; empty: boolean }) {
  const { view, filter, setFilter } = agent;
  const [appearance, setAppearance] = useState(false);
  const list = (view?.work ?? []).filter(unfinished);
  const groups = {
    owner_todo: list.filter((w) => w.kind === "owner_todo"),
    awaiting_other: list.filter((w) => w.kind === "awaiting_other"),
  };
  const count = groups.owner_todo.length + groups.awaiting_other.length;
  const current = filter === "all" ? "owner_todo" : filter;
  const enabled = snapshot?.options.enabled;
  const paused = snapshot?.background?.pausedUntil;
  const unread = view?.turns.some((t) => t.unread);
  const state = busy || agent.pending === "chat" ? "thinking" : unread ? "alert" : "idle";
  const avatar = (
    <VeloAvatar
      appearance={veloAppearance}
      state={state}
      size={empty ? 116 : 72}
      animated={state === "thinking"}
    />
  );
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
        <Popover
          align="center"
          ariaLabel="Velo 形象"
          panelClassName={styles.profile}
          trigger={({ toggle, open: _, ...props }) => (
            <button
              type="button"
              {...props}
              onClick={toggle}
              className={styles.face}
              aria-label="自定义 Velo 形象"
            >
              {avatar}
              <span>
                {state === "thinking" ? "正在处理" : paused ? "已暂停" : "Velo"}
                <ChevronDown size={12} />
              </span>
            </button>
          )}
        >
          {({ close }) => (
            <>
              <div className={styles.title}>
                <div>
                  <b>Velo</b>
                  <small>
                    {paused
                      ? "暂停至 " + stamp(Date.parse(paused))
                      : snapshot?.background?.lastScan
                        ? "上次更新于 " + stamp(Date.parse(snapshot.background.lastScan))
                        : enabled
                          ? "已启用"
                          : "未启用"}
                  </small>
                </div>
                <Close close={close} />
              </div>
              {onUpdateVeloAppearance && (
                <>
                  <VeloAppearancePicker
                    variant="popover"
                    value={veloAppearance}
                    onChange={onUpdateVeloAppearance}
                  />
                  <button
                    className={styles.more}
                    type="button"
                    onClick={() => {
                      close();
                      setAppearance(true);
                    }}
                  >
                    表情与侧栏图标 <ChevronRight size={14} />
                  </button>
                </>
              )}
            </>
          )}
        </Popover>
      )}
      {appearance && onUpdateVeloAppearance && (
        <Dialog open onOpenChange={setAppearance}>
          <DialogContent size="md">
            <DialogHeader>
              <DialogTitle>Velo 形象</DialogTitle>
            </DialogHeader>
            <DialogBody>
              <VeloAppearancePicker
                variant="settings"
                value={veloAppearance}
                onChange={onUpdateVeloAppearance}
              />
            </DialogBody>
          </DialogContent>
        </Dialog>
      )}
      <div className={styles.tools}>
        {busy && (
          <button type="button" className={styles.tool} onClick={() => run()} aria-label="停止" title="停止">
            <Square size={13} />
            <span className={styles.label}>停止</span>
          </button>
        )}
        <Popover
          open={filter !== "all"}
          onOpenChange={(open) =>
            setFilter(open ? (groups.owner_todo.length || !count ? "owner_todo" : "awaiting_other") : "all")
          }
          ariaLabel="跟进"
          panelClassName={styles.fly}
          align="end"
          trigger={({ open: _, toggle, ...props }) => (
            <button
              type="button"
              className={styles.tool}
              {...props}
              onClick={toggle}
              aria-label={count ? "跟进 " + count : "跟进"}
              title="跟进"
            >
              <ListChecks size={16} />
              <span className={styles.label}>跟进</span>
              {count > 0 && <span>{count}</span>}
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
          ariaLabel="活动"
          align="end"
          panelClassName={styles.fly}
          trigger={({ toggle, open: _, ...props }) => (
            <button
              type="button"
              className={styles.tool}
              {...props}
              onClick={toggle}
              aria-label="活动"
              title="活动"
            >
              <History size={16} />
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
        <FileMenuButton
          label="更多"
          className={styles.tool}
          items={[
            !busy
              ? {
                  label: enabled ? "检查更新" : "启用 Velo",
                  icon: <RefreshCw size={15} />,
                  disabled: changing || !!agent.pending || !!paused,
                  run: () => run(),
                }
              : null,
            ...(empty && onUpdateVeloAppearance
              ? [
                  {
                    label: "伙伴形象",
                    icon: <VeloAvatar size={16} showShadow={false} appearance={veloAppearance} />,
                    run: () => setAppearance(true),
                  },
                ]
              : []),
            ...(enabled
              ? [
                  {
                    label: paused ? "恢复自动更新" : "暂停自动更新 1 小时",
                    icon: paused ? <Play size={15} /> : <Pause size={15} />,
                    disabled: changing || !!agent.pending,
                    run: () => run(paused ? "resume" : "pause"),
                  },
                ]
              : []),
            null,
            { label: "本机记录", icon: <NotebookText size={15} />, run: () => onSettings("records") },
            { label: "Velo 设置", icon: <Settings2 size={15} />, run: () => onSettings("sources") },
          ]}
        />
      </div>
    </header>
  );
}
