import { getLoomiDisplayName } from "@veloom/shared";
import { ChevronDown, PanelRight } from "lucide-react";
import { Popover } from "../primitives/Popover.js";
import type { LoomiProps } from "./ProactiveAgentView.js";
import { LoomiAppearancePicker } from "./LoomiAppearancePicker.js";
import { LoomiAvatar } from "./LoomiAvatar.js";
import styles from "./LoomiHeader.module.css";
import { collectLoomiMatters } from "./LoomiMattersPanel.js";
import { LoomiScope } from "./LoomiScope.js";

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

type FaceProps = Pick<LoomiProps, "agent" | "snapshot" | "loomiAppearance" | "onUpdateLoomiAppearance"> & {
  busy: boolean;
  empty?: boolean;
};

export function LoomiFace({
  agent,
  snapshot,
  loomiAppearance,
  onUpdateLoomiAppearance,
  busy,
  empty,
}: FaceProps) {
  const paused = snapshot?.background?.pausedUntil;
  const enabled = snapshot?.options.enabled;
  const unread = agent.view?.turns.some((turn) => turn.unread);
  const loomiName = getLoomiDisplayName(loomiAppearance);
  const state =
    busy || agent.pending === "chat" || Boolean(agent.view?.executions?.length)
      ? "thinking"
      : unread
        ? "alert"
        : "idle";
  const status =
    state === "thinking" ? "正在处理" : paused ? "已暂停" : enabled === false ? "未启用" : loomiName;
  const face = (
    <>
      <LoomiAvatar
        appearance={loomiAppearance}
        state={state}
        size={empty ? 108 : 60}
        showShadow={Boolean(empty)}
      />
      {!empty && (
        <span className={styles.status}>
          <span className={styles.dot} data-active={(enabled && !paused) || undefined} />
          <span className={styles.statusLabel}>{status}</span>
          {onUpdateLoomiAppearance && <ChevronDown size={12} />}
        </span>
      )}
    </>
  );
  if (!onUpdateLoomiAppearance) return <div className={styles.face}>{face}</div>;
  return (
    <Popover
      align="center"
      ariaLabel={`${loomiName} 形象`}
      panelClassName={empty ? styles.profile + " " + styles.center : styles.profile}
      trigger={({ toggle, open: _, ...props }) => (
        <button
          type="button"
          {...props}
          onClick={toggle}
          className={styles.face}
          aria-label={`自定义 ${loomiName} 形象`}
          aria-description={empty ? undefined : status}
        >
          {face}
        </button>
      )}
    >
      <LoomiAppearancePicker value={loomiAppearance} onChange={onUpdateLoomiAppearance} />
    </Popover>
  );
}

export function LoomiHeader({
  agent,
  project,
  loomiAppearance,
  onUpdateLoomiAppearance,
  rightPaneOpen,
  onToggleRightPane,
  onSettings,
  onRefresh,
  scopeRequest,
  installedPlugins,
  onOpenPluginDetail,
  snapshot,
  busy,
  changing,
  run,
  empty,
}: LoomiProps & {
  busy: boolean;
  changing: boolean;
  run: (op?: "pause" | "resume") => void;
  empty: boolean;
}) {
  const matterCount = collectLoomiMatters(agent.view).length;
  const loomiName = getLoomiDisplayName(loomiAppearance);
  return (
    <header className={styles.bar} data-empty={empty || undefined}>
      {!empty && (
        <LoomiFace
          agent={agent}
          busy={busy}
          snapshot={snapshot}
          loomiAppearance={loomiAppearance}
          onUpdateLoomiAppearance={onUpdateLoomiAppearance}
        />
      )}
      <div className={styles.tools}>
        <LoomiScope
          grants={agent.view?.grants}
          snapshot={snapshot}
          activeProject={project}
          installedPlugins={installedPlugins}
          onOpenPluginDetail={onOpenPluginDetail}
          busy={busy}
          changing={changing}
          run={run}
          onRefresh={onRefresh}
          onSettings={onSettings}
          request={scopeRequest}
          buttonClassName={styles.tool}
          loomiName={loomiName}
        />

        {onToggleRightPane && !rightPaneOpen && (
          <button
            type="button"
            className={styles.tool}
            data-tooltip={matterCount > 0 ? `展开事项与右侧栏 (${matterCount} 项待处理)` : "展开右侧栏 (⌘\\)"}
            data-tooltip-align="end"
            aria-label="展开右侧栏"
            aria-expanded={false}
            onClick={onToggleRightPane}
          >
            <PanelRight size={16} strokeWidth={1.75} />
            {matterCount > 0 && <span className={styles.badgeDot} aria-hidden="true" />}
          </button>
        )}
      </div>
    </header>
  );
}
