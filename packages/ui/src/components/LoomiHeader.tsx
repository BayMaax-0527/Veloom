import { getLoomiDisplayName } from "@veloom/shared";
import { formatLocaleDateTime, t as translate, type VeloomLocale } from "@veloom/shared/I18n.js";
import type { LiteDomain, LiteUpcomingMeetingSummary } from "@veloom/shared/LoomLite.js";
import { ChevronDown, PanelRight } from "lucide-react";
import { useEffect, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { Popover } from "../primitives/Popover.js";
import type { LoomiProps } from "./ProactiveAgentView.js";
import { LoomiAppearancePicker } from "./LoomiAppearancePicker.js";
import { LoomiAvatar } from "./LoomiAvatar.js";
import styles from "./LoomiHeader.module.css";
import { collectLoomiMatters } from "./LoomiMattersPanel.js";
import { LoomiMemoryDrawer } from "./LoomiMemoryDrawer.js";
import { LoomiPreMeetingSheet } from "./LoomiPreMeetingSheet.js";
import { LoomiScope } from "./LoomiScope.js";

export function stamp(at: number, locale?: VeloomLocale) {
  const then = new Date(at),
    now = new Date();
  const today = then.toDateString() === now.toDateString();
  now.setDate(now.getDate() - 1);
  const dayLabel = today
    ? translate("loomi.today", undefined, locale)
    : then.toDateString() === now.toDateString()
      ? translate("loomi.yesterday", undefined, locale)
      : formatLocaleDateTime(then, { month: "numeric", day: "numeric" }, locale);
  return dayLabel + " " + formatLocaleDateTime(then, { hour: "2-digit", minute: "2-digit" }, locale);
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
  const { t } = useT();
  const paused = snapshot?.background?.pausedUntil;
  const enabled = snapshot?.options.enabled;
  const unread = agent.view?.turns.some((turn) => turn.unread);
  const loomiName = getLoomiDisplayName(loomiAppearance);
  const state =
    busy || agent.pending === "chat" || agent.view?.executions?.length
      ? "thinking"
      : unread
        ? "alert"
        : "idle";
  const status =
    state === "thinking"
      ? t("loomi.statusThinking")
      : paused
        ? t("loomi.statusPaused")
        : enabled === false
          ? t("loomi.statusDisabled")
          : loomiName;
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
      ariaLabel={t("loomi.avatarAria", { loomiName })}
      panelClassName={empty ? styles.profile + " " + styles.center : styles.profile}
      trigger={({ toggle, open: _, ...props }) => (
        <button
          type="button"
          {...props}
          onClick={toggle}
          className={styles.face}
          aria-label={t("loomi.customizeAvatarAria", { loomiName })}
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
  const { t } = useT();
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [briefOpen, setBriefOpen] = useState(false);
  const matterCount = collectLoomiMatters(agent.view).length;
  const loomiName = getLoomiDisplayName(loomiAppearance);
  const upcomingMeeting = agent.view?.upcomingMeetings?.[0] ?? null;

  useEffect(() => {
    const onOpenMemory = () => setMemoryOpen(true);
    const onOpenBrief = () => setBriefOpen(true);
    window.addEventListener("veloom:open-loomi-memory", onOpenMemory);
    window.addEventListener("veloom:open-loomi-brief", onOpenBrief);
    return () => {
      window.removeEventListener("veloom:open-loomi-memory", onOpenMemory);
      window.removeEventListener("veloom:open-loomi-brief", onOpenBrief);
    };
  }, []);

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
          onOpenMemoryDrawer={() => setMemoryOpen(true)}
          onOpenPreMeetingBrief={() => setBriefOpen(true)}
          request={scopeRequest}
          buttonClassName={styles.tool}
          loomiName={loomiName}
        />

        {onToggleRightPane && !rightPaneOpen && (
          <button
            type="button"
            className={styles.tool}
            data-tooltip={
              matterCount > 0
                ? t("loomi.expandRightWithCount", { count: matterCount })
                : t("loomi.expandRight")
            }
            data-tooltip-align="end"
            aria-label={t("titlebar.expandRightPane")}
            aria-expanded={false}
            onClick={onToggleRightPane}
          >
            <PanelRight size={16} strokeWidth={1.75} />
            {matterCount > 0 && <span className={styles.badgeDot} aria-hidden="true" />}
          </button>
        )}
      </div>

      <LoomiMemoryDrawer
        open={memoryOpen}
        onOpenChange={setMemoryOpen}
        loomiName={loomiName}
        onChanged={() => void onRefresh()}
      />
      <LoomiPreMeetingSheet
        open={briefOpen}
        onOpenChange={setBriefOpen}
        domain={
          (upcomingMeeting as (LiteUpcomingMeetingSummary & { domain?: LiteDomain }) | null)?.domain ?? "work"
        }
        initialMeeting={upcomingMeeting}
      />
    </header>
  );
}
