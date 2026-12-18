import { getVeloDisplayName } from "@veloom/shared";
import { ChevronDown, PanelRight } from "lucide-react";
import { Popover } from "../primitives/Popover.js";
import type { VeloProps } from "./ProactiveAgentView.js";
import { VeloAppearancePicker } from "./VeloAppearancePicker.js";
import { VeloAvatar } from "./VeloAvatar.js";
import styles from "./VeloHeader.module.css";
import { collectVeloMatters } from "./VeloMattersPanel.js";
import { VeloScope } from "./VeloScope.js";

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
  const veloName = getVeloDisplayName(veloAppearance);
  const state =
    busy || agent.pending === "chat" || Boolean(agent.view?.executions?.length)
      ? "thinking"
      : unread
        ? "alert"
        : "idle";
  const status =
    state === "thinking" ? "正在处理" : paused ? "已暂停" : enabled === false ? "未启用" : veloName;
  const face = (
    <>
      <VeloAvatar
        appearance={veloAppearance}
        state={state}
        size={empty ? 108 : 60}
        showShadow={Boolean(empty)}
      />
      {!empty && (
        <span className={styles.status}>
          <span className={styles.dot} data-active={(enabled && !paused) || undefined} />
          <span className={styles.statusLabel}>{status}</span>
          {onUpdateVeloAppearance && <ChevronDown size={12} />}
        </span>
      )}
    </>
  );
  if (!onUpdateVeloAppearance) return <div className={styles.face}>{face}</div>;
  return (
    <Popover
      align="center"
      ariaLabel={`${veloName} 形象`}
      panelClassName={empty ? styles.profile + " " + styles.center : styles.profile}
      trigger={({ toggle, open: _, ...props }) => (
        <button
          type="button"
          {...props}
          onClick={toggle}
          className={styles.face}
          aria-label={`自定义 ${veloName} 形象`}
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
  project,
  veloAppearance,
  onUpdateVeloAppearance,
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
}: VeloProps & { busy: boolean; changing: boolean; run: (op?: "pause" | "resume") => void; empty: boolean }) {
  const matterCount = collectVeloMatters(agent.view).length;
  const veloName = getVeloDisplayName(veloAppearance);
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
        <VeloScope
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
          veloName={veloName}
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
