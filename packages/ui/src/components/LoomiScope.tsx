import type { ConnectorReadGrant } from "@veloom/shared/ConnectorReadTypes";
import type { ProjectRecord } from "@veloom/shared/CoreTypes";
import type { CoreAutomation, CoreSelection, CoreState, LoomDomain } from "@veloom/shared/LoomCoreTypes";
import {
  ArrowUpRight,
  CalendarDays,
  ChevronDown,
  CircleDot,
  Folder,
  Inbox,
  Mail,
  MessagesSquare,
  Pause,
  Play,
  Plug,
  Plus,
  RefreshCw,
  Square,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { saveLoomiSelection } from "../app/SaveLoomiSelection.js";
import { useT } from "../app/UseLocale.js";
import { Popover } from "../primitives/Popover.js";
import { Switch } from "../primitives/Switch.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { hasSourceGap } from "./CoreOverview.js";
import {
  chooseAccountGrants,
  chooseAutoProjectChats,
  chooseCalendar,
  chooseProject,
  manualOnly,
  selectId,
} from "./CoreSettingsScope.js";
import { cleanConnectorLabel, type ScopeCategory } from "./CoreSettingsSources.js";
import type { InstalledPluginEntry } from "./PluginsSidebar.js";
import styles from "./LoomiScope.module.css";
import { summarizeAddableSources, LoomiScopeAddDrawer } from "./LoomiScopeAddDrawer.js";
import { scopeTime } from "./LoomiScopeDetails.js";
import { permissionReview, sourceSummary } from "./LoomiScopePermissions.js";
import {
  flushEditors,
  type LoomiScopeChange as Change,
  type LoomiScopeRefresh as Refresh,
  QuickReviewCard,
  useLoomiChanges,
} from "./LoomiScopeReview.js";

export { useLoomiChanges };

type ScopeProps = {
  grants?: import("@veloom/shared/LoomLite").LiteGrant[];
  snapshot: CoreState | null;
  activeProject?: Pick<ProjectRecord, "id" | "path" | "name"> | null;
  installedPlugins?: readonly InstalledPluginEntry[];
  onOpenPluginDetail?: (itemKey: string) => void;
  busy: boolean;
  changing: boolean;
  run: (op?: "pause" | "resume") => void;
  onRefresh: Refresh;
  onSettings: (tab?: "models" | "sources" | "manage" | "updates" | "records" | "plugins") => void;
  onOpenMemoryDrawer?: () => void;
  onOpenPreMeetingBrief?: () => void;
  request?: number;
  buttonClassName: string;
  labelClassName?: string;
  loomiName?: string;
};

const ALL_CATEGORIES: ScopeCategory[] = ["workspace", "chat", "capture", "mail", "calendar", "plugins"];
const CAPTURE_MODES = ["text", "local", "vision"] as const;
const CAPTURE_LABEL_KEYS = {
  text: "lc.textOnly",
  local: "lc.scope.cap.local",
  vision: "lc.scope.cap.vision",
} as const;
const CADENCE_ITEMS = [
  { value: "manual" as CoreAutomation["cadence"], labelKey: "lc.scope.cadence.manual" },
  { value: "daily" as CoreAutomation["cadence"], labelKey: "lc.scope.cadence.daily" },
  { value: "weekly" as CoreAutomation["cadence"], labelKey: "lc.scope.cadence.weekly" },
] as const;

export function LoomiScope({
  grants,
  snapshot,
  activeProject,
  installedPlugins,
  onOpenPluginDetail,
  busy,
  changing,
  run,
  onRefresh,
  onSettings,
  onOpenMemoryDrawer,
  onOpenPreMeetingBrief,
  request,
  buttonClassName,
  loomiName = "Loomi",
}: ScopeProps) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const [addingOpen, setAddingOpen] = useState(false);
  const [writeOnlyInstances, setWriteOnlyInstances] = useState<ReadonlySet<string>>(() => new Set());
  const [change, setChange] = useState<Change>();
  const changes = useLoomiChanges(onRefresh);
  const consumed = useRef<number>(0);

  const options = snapshot?.options;
  const enabled = Boolean(options?.enabled);
  const background = snapshot?.background;
  const paused = background?.pausedUntil;
  const rows = ALL_CATEGORIES.map((key) => ({
    key,
    ...(options ? sourceSummary(options, key) : { active: false, status: "" }),
  }));
  const count = !options ? "…" : !enabled ? t("lc.scope.offShort") : rows.filter((r) => r.active).length;
  const missingSources = snapshot?.coverage.filter(hasSourceGap) ?? [];
  const automation = options?.selection.automation ?? manualOnly;
  const ready =
    enabled &&
    !options?.unavailable &&
    Boolean(options?.sources?.some((s) => !s.paused) || snapshot?.coverage.some((c) => !c.paused));
  const locked = changes.saving || changing || changes.outdated;

  function settings(tab?: Parameters<ScopeProps["onSettings"]>[0]) {
    setOpen(false);
    onSettings(tab);
  }

  useEffect(() => {
    if (!request) {
      consumed.current = 0;
    } else if (consumed.current !== request) {
      consumed.current = request;
      setChange(undefined);
      setOpen(true);
    }
  }, [request]);

  useEffect(() => {
    if (!enabled || !open) {
      setChange(undefined);
      if (!open) setAddingOpen(false);
    }
  }, [enabled, open]);

  const addSummary = options
    ? summarizeAddableSources(options, installedPlugins, writeOnlyInstances)
    : { addableCount: 0, restrictedCount: 0 };

  function patch(value: Partial<CoreSelection>) {
    if (!options || !enabled || locked) return;
    const review = permissionReview(options, value);
    if (review || options.scopeIssue) setChange({ options, patch: value, review });
    else void changes.save(options, value);
  }

  function retryGaps() {
    if (!options || !missingSources.length) return;
    const ids = missingSources.slice(0, 160).map((c) => c.source);
    return changes.commit(async () => {
      await flushEditors();
      await getVeloomClient().loom2.core.retry(ids);
    });
  }

  const form = options?.selection;
  const canQuickAddCurrentProject = Boolean(
    enabled &&
      activeProject &&
      options?.projects.some((p) => p.id === activeProject.id) &&
      !form?.projectIds.includes(activeProject.id)
  );

  // Group already-authorized plugin grants cleanly by (instance, account) — zero unconfigured raw hex hashes!
  const authorizedPluginAccounts = (() => {
    if (!options || !form?.connectors?.length) return [];
    const map = new Map<
      string,
      { key: string; title: string; domain: LoomDomain; grants: ConnectorReadGrant[] }
    >();
    for (const g of form.connectors) {
      const k = `${g.instance}::${g.account}`;
      const existing = map.get(k);
      if (existing) {
        existing.grants.push(g);
        if (g.domain !== "personal") existing.domain = "work";
      } else {
        const rawLabel = options.connectors?.find((c) => c.instance === g.instance)?.label ?? g.account;
        const baseName = cleanConnectorLabel(rawLabel);
        const title = baseName && baseName !== g.account ? `${baseName} · ${g.account}` : g.account;
        map.set(k, { key: k, title, domain: g.domain, grants: [g] });
      }
    }
    return [...map.values()];
  })();

  const hasExternalRows = Boolean(
    options &&
      (options.mail.length > 0 || (options.calendars?.length ?? 0) > 0 || authorizedPluginAccounts.length > 0)
  );

  const statusLabel = !enabled
    ? t("common.disabled")
    : paused
      ? t("lc.scope.pausedUntil", { time: scopeTime(paused) })
      : busy
        ? t("lc.scope.organizing")
        : background?.running
          ? t("common.running")
          : t("lc.scope.idle");

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      align="end"
      ariaLabel={t("lc.scope.title", { loomiName })}
      panelClassName={styles.panel}
      trigger={({ toggle, open: visible, ...aria }) => (
        <button
          type="button"
          className={buttonClassName}
          onClick={toggle}
          aria-label={t("lc.scope.triggerAria", { count })}
          data-active={visible || undefined}
          data-tooltip={
            !options
              ? t("lc.scope")
              : !enabled
                ? t("lc.scope.tipDisabled")
                : t("lc.scope.tipCount", { count })
          }
          data-tooltip-align="end"
          {...aria}
        >
          <CircleDot size={16} strokeWidth={1.75} aria-hidden />
        </button>
      )}
    >
      <div className={styles.head}>
        <div className={styles.titleWrap}>
          <h3>{t("lc.scope.title", { loomiName })}</h3>
          {options && (
            <span className={styles.statusBadge}>
              <span
                className={styles.statusDot}
                data-active={Boolean(enabled && !paused && (busy || background?.running)) || undefined}
              />
              <span>{statusLabel}</span>
            </span>
          )}
        </div>

        <div className={styles.headActions}>
          {options && enabled && (background?.running || (paused && background?.userPaused)) && (
            <button
              type="button"
              className={styles.iconBtn}
              disabled={locked}
              onClick={() => run(paused ? "resume" : "pause")}
              aria-label={paused ? t("lc.resumeAutoUpdate") : t("lc.scope.pause1hAria")}
              data-tooltip={paused ? t("lc.resumeAutoUpdate") : t("lc.scope.pause1hTip")}
            >
              {paused ? <Play size={13} aria-hidden /> : <Pause size={13} aria-hidden />}
            </button>
          )}
          {options && enabled && (
            <button
              type="button"
              className={styles.iconBtn}
              disabled={!busy && (locked || !ready)}
              onClick={() => run()}
              aria-label={busy ? t("lc.stopUpdate") : t("lc.updateNow")}
              data-tooltip={busy ? t("lc.stopUpdate") : t("lc.updateNow")}
            >
              {busy ? <Square size={12} aria-hidden /> : <RefreshCw size={13} aria-hidden />}
            </button>
          )}
          <Switch
            size="sm"
            aria-label={t("lc.scope.enableAria", { loomiName })}
            checked={enabled}
            disabled={!options || locked || busy}
            onCheckedChange={(next) => {
              if (next) run();
              else
                void changes.commit(async () => {
                  await flushEditors();
                  await getVeloomClient().loom2.core.setEnabled(false);
                });
            }}
          />
        </div>
      </div>

      {changes.error && (
        <div role="alert" className={styles.alertStrip}>
          <span className={styles.noticeText}>{changes.error}</span>
          <button
            type="button"
            className={styles.stripAction}
            onClick={changes.refresh}
            disabled={changes.saving}
          >
            {t("loomi.refresh")}
          </button>
        </div>
      )}

      {!options || !snapshot || !form ? (
        <button
          type="button"
          className={styles.footerLink}
          onClick={changes.refresh}
          disabled={changes.saving}
        >
          {t("lc.scope.reload")}
        </button>
      ) : (
        <>
          {ready && options.automationReview && !options.scopeIssue && (
            <div className={styles.noticeStrip}>
              <span className={styles.noticeText}>
                <span className={styles.warnDot} />
                <span>{t("lc.scope.modelChangedNotice")}</span>
              </span>
              <button
                type="button"
                className={styles.stripAction}
                disabled={locked}
                onClick={() =>
                  setChange({
                    options,
                    patch: {},
                    approvedPlan: options.automationReview,
                    review: {
                      title: t("lc.scope.resumeAutoTitle"),
                      detail: t("lc.scope.resumeAutoDetail"),
                    },
                  })
                }
              >
                {t("lc.scope.checkAndResume")}
              </button>
            </div>
          )}

          {enabled && options.scopeIssue && (
            <div className={styles.alertStrip}>
              <span className={styles.noticeText}>{options.scopeIssue}</span>
              <button
                type="button"
                className={styles.stripAction}
                disabled={locked}
                onClick={() => patch({})}
              >
                {t("lc.check")}
              </button>
            </div>
          )}

          {enabled && options.unavailable && (
            <div className={styles.alertStrip}>
              <span className={styles.noticeText}>{options.unavailable}</span>
              <button type="button" className={styles.stripAction} onClick={() => settings("models")}>
                {t("lc.scope.modelSettings")}
              </button>
            </div>
          )}

          {enabled && missingSources.length > 0 && (
            <div className={styles.noticeStrip}>
              <span className={styles.noticeText}>
                <span className={styles.warnDot} />
                <span>{t("lc.scope.gapsNotice", { count: missingSources.length })}</span>
              </span>
              <button
                type="button"
                className={styles.stripAction}
                disabled={busy || locked || Boolean(options.unavailable)}
                aria-label={t("lc.scope.retryGapsAria", { count: Math.min(missingSources.length, 160) })}
                onClick={() => void retryGaps()}
              >
                {t("lc.scope.retryGaps")}
              </button>
            </div>
          )}

          {enabled && grants?.length ? (
            <details className={styles.grants}>
              <summary>{t("lc.scope.grantsSummary", { count: grants.length })}</summary>
              {grants.map(({ id, kind, title, domain, detail, until }) => {
                const action = kind === "temporary" ? t("lc.scope.stopWatch") : t("lc.scope.revokeGrant");
                return (
                  <div className={styles.row} key={id}>
                    <div className={styles.grantInfo}>
                      <span>{title}</span>
                      <small>{detail}</small>
                      <small>
                        {domain === "work" ? t("common.work") : t("common.personal")} ·{" "}
                        {until <= Date.now()
                          ? t("lc.scope.wrappingUp")
                          : t("lc.scope.untilTime", { time: scopeTime(new Date(until).toISOString()) })}
                      </small>
                    </div>
                    <button
                      type="button"
                      className={styles.stripAction}
                      aria-label={action + " " + title}
                      disabled={changes.saving}
                      onClick={() =>
                        void changes.commit(async () => {
                          await getVeloomClient().loom2.core.lite({ op: "revokeGrant", id, kind, domain });
                        })
                      }
                    >
                      {action}
                    </button>
                  </div>
                );
              })}
            </details>
          ) : null}

          {enabled && change && (
            <QuickReviewCard
              change={change}
              locked={locked}
              stale={
                options.revision !== change.options.revision ||
                options.scopeIssue !== change.options.scopeIssue ||
                options.automationReview !== change.options.automationReview
              }
              onCancel={() => setChange(undefined)}
              onConfirm={(chosenDomain) => {
                const extra =
                  chosenDomain && change.review?.setDomain ? change.review.setDomain(chosenDomain) : {};
                if (change.approvedPlan) {
                  void changes.commit(
                    () => saveLoomiSelection(change.options, {}, false, change.approvedPlan),
                    () => setChange(undefined)
                  );
                } else {
                  void changes.save(change.options, { ...change.patch, ...extra }, true, () =>
                    setChange(undefined)
                  );
                }
              }}
            />
          )}

          {!enabled ? (
            <div className={styles.disabledHint}>{t("lc.scope.disabledHint", { loomiName })}</div>
          ) : (
            <fieldset className={styles.details} disabled={locked}>
              {canQuickAddCurrentProject && activeProject && (
                <div className={styles.quickStrip}>
                  <span className={styles.noticeText}>
                    {t("lc.scope.quickAddProject", { name: activeProject.name })}
                  </span>
                  <button
                    type="button"
                    className={styles.stripAction}
                    onClick={() => patch(chooseProject(form, activeProject.id, true))}
                  >
                    {t("lc.scope.addToScope")}
                  </button>
                </div>
              )}

              <div className={styles.cardGroup}>
                {options.projects.map((p) => {
                  const checked = form.projectIds.includes(p.id);
                  const office = Boolean(form.officeProjectIds?.includes(p.id));
                  const isPersonal = Boolean(form.personalProjectIds?.includes(p.id));
                  return (
                    <div key={p.id} className={styles.row} data-on={checked || undefined}>
                      <div className={styles.rowLead} title={p.path}>
                        <Folder size={15} className={styles.rowIcon} aria-hidden />
                        <span className={styles.rowTitle}>{p.name}</span>
                      </div>
                      <div className={styles.rowTrail}>
                        {checked && (
                          <>
                            <button
                              type="button"
                              className={styles.microTag}
                              aria-pressed={office}
                              aria-label={t("lc.scope.officeAria", { name: p.name })}
                              data-tooltip={office ? t("lc.scope.officeOnTip") : t("lc.scope.officeOffTip")}
                              onClick={() =>
                                patch({
                                  officeProjectIds: selectId(form.officeProjectIds, p.id, !office),
                                })
                              }
                            >
                              {t("lc.document")}
                            </button>
                            <button
                              type="button"
                              className={styles.microTag}
                              data-lit="true"
                              aria-label={t("lc.scope.itemDomainAria", { name: p.name })}
                              data-tooltip={t("lc.toggleDomainTip")}
                              onClick={() =>
                                patch({
                                  personalProjectIds: selectId(form.personalProjectIds, p.id, !isPersonal),
                                })
                              }
                            >
                              {isPersonal ? t("common.personal") : t("common.work")}
                            </button>
                          </>
                        )}
                        <Switch
                          size="sm"
                          aria-label={p.name}
                          checked={checked}
                          onCheckedChange={(next) => patch(chooseProject(form, p.id, next))}
                        />
                      </div>
                    </div>
                  );
                })}

                <div className={styles.row} data-on={form.captures || undefined}>
                  <div className={styles.rowLead} title={t("lc.scope.capturesTip")}>
                    <Inbox size={15} className={styles.rowIcon} aria-hidden />
                    <span className={styles.rowTitle}>{t("lc.scope.capturesTitle")}</span>
                  </div>
                  <div className={styles.rowTrail}>
                    {form.captures && (
                      <button
                        type="button"
                        className={styles.microTag}
                        data-lit="true"
                        aria-label={t("lc.scope.captureModeAria", { loomiName })}
                        data-tooltip={t("lc.scope.captureModeTip")}
                        onClick={() => {
                          const cur = form.captureAttachments ?? "text";
                          const nextMode =
                            CAPTURE_MODES[(CAPTURE_MODES.indexOf(cur) + 1) % CAPTURE_MODES.length]!;
                          patch({
                            captureAttachments: nextMode === "text" ? undefined : nextMode,
                          });
                        }}
                      >
                        {t(CAPTURE_LABEL_KEYS[form.captureAttachments ?? "text"])}
                      </button>
                    )}
                    <Switch
                      size="sm"
                      aria-label={t("lc.scope.capturesSwitchAria")}
                      checked={form.captures}
                      onCheckedChange={(next) => patch({ captures: next, captureAttachments: undefined })}
                    />
                  </div>
                </div>

                <div className={styles.row} data-on={Boolean(form.autoProjectChats) || undefined}>
                  <div className={styles.rowLead} title={t("lc.scope.autoChatsTip", { loomiName })}>
                    <MessagesSquare size={15} className={styles.rowIcon} aria-hidden />
                    <span className={styles.rowTitle}>{t("lc.scope.autoChatsTitle")}</span>
                  </div>
                  <div className={styles.rowTrail}>
                    <Switch
                      size="sm"
                      aria-label={t("lc.autoProjectChatsTitle")}
                      checked={Boolean(form.autoProjectChats)}
                      onCheckedChange={(next) => patch(chooseAutoProjectChats(form, next))}
                    />
                  </div>
                </div>
              </div>

              {hasExternalRows && (
                <div className={styles.cardGroup}>
                  {options.mail.map((m) => {
                    const checked = !m.unavailable && form.mailIds.includes(m.id);
                    return (
                      <div key={m.id} className={styles.row} data-on={checked || undefined}>
                        <div className={styles.rowLead} title={m.unavailable || m.email}>
                          <Mail size={15} className={styles.rowIcon} aria-hidden />
                          <span className={styles.rowTitle}>{m.name}</span>
                        </div>
                        <div className={styles.rowTrail}>
                          <Switch
                            size="sm"
                            aria-label={m.name + " · " + m.email}
                            disabled={Boolean(m.unavailable)}
                            checked={checked}
                            onCheckedChange={(next) => patch({ mailIds: selectId(form.mailIds, m.id, next) })}
                          />
                        </div>
                      </div>
                    );
                  })}

                  {(options.calendars ?? []).map((c) => {
                    const checked = Boolean(form.calendarIds?.includes(c.id));
                    const busyOnly = Boolean(form.busyCalendarIds?.includes(c.id));
                    return (
                      <div key={c.id} className={styles.row} data-on={checked || undefined}>
                        <div className={styles.rowLead}>
                          <CalendarDays size={15} className={styles.rowIcon} aria-hidden />
                          <span className={styles.rowTitle}>{c.name}</span>
                        </div>
                        <div className={styles.rowTrail}>
                          {checked && (
                            <button
                              type="button"
                              className={styles.microTag}
                              data-lit="true"
                              aria-label={t("lc.scope.calModeAria", { name: c.name })}
                              data-tooltip={busyOnly ? t("lc.scope.calBusyTip") : t("lc.scope.calDetailTip")}
                              onClick={() => patch(chooseCalendar(form, c.id, true, !busyOnly))}
                            >
                              {busyOnly ? t("lc.scope.busyShort") : t("lc.scope.detailShort")}
                            </button>
                          )}
                          <Switch
                            size="sm"
                            aria-label={c.name}
                            checked={checked}
                            onCheckedChange={(next) =>
                              patch(chooseCalendar(form, c.id, next, c.domain === "personal"))
                            }
                          />
                        </div>
                      </div>
                    );
                  })}

                  {authorizedPluginAccounts.map((acc) => (
                    <div key={acc.key} className={styles.row} data-on="true">
                      <div className={styles.rowLead}>
                        <Plug size={15} className={styles.rowIcon} aria-hidden />
                        <span className={styles.rowTitle}>{acc.title}</span>
                      </div>
                      <div className={styles.rowTrail}>
                        <button
                          type="button"
                          className={styles.microTag}
                          data-lit="true"
                          aria-label={t("lc.scope.itemDomainAria", { name: acc.title })}
                          data-tooltip={t("lc.toggleDomainTip")}
                          onClick={() =>
                            patch(
                              chooseAccountGrants(
                                form,
                                acc.grants,
                                true,
                                acc.domain === "personal" ? "work" : "personal"
                              )
                            )
                          }
                        >
                          {acc.domain === "personal" ? t("common.personal") : t("common.work")}
                        </button>
                        <Switch
                          size="sm"
                          aria-label={acc.title}
                          checked
                          onCheckedChange={(next) => {
                            if (!next) patch(chooseAccountGrants(form, acc.grants, false));
                          }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <div className={styles.cadenceBar}>
                <span className={styles.cadenceLabel}>{t("lc.scope.autoOrganize")}</span>
                <div className={styles.cadenceRight}>
                  <div className={styles.segmented} role="group" aria-label={t("lc.scope.cadenceAria")}>
                    {CADENCE_ITEMS.map((item) => (
                      <button
                        key={item.value}
                        type="button"
                        className={styles.segBtn}
                        aria-pressed={automation.cadence === item.value}
                        onClick={() => {
                          if (automation.cadence !== item.value) {
                            patch({
                              automation: {
                                ...automation,
                                cadence: item.value,
                              },
                            });
                          }
                        }}
                      >
                        {t(item.labelKey)}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    className={styles.livePill}
                    aria-pressed={automation.events}
                    aria-label={t("lc.scope.liveAria")}
                    data-tooltip={t("lc.scope.liveTip")}
                    onClick={() =>
                      patch({
                        automation: {
                          ...automation,
                          events: !automation.events,
                        },
                      })
                    }
                  >
                    {t("lc.scope.liveShort")}
                  </button>
                </div>
              </div>
            </fieldset>
          )}

          {enabled && addingOpen && (
            <LoomiScopeAddDrawer
              options={options}
              locked={locked}
              installedPlugins={installedPlugins}
              writeOnlyInstances={writeOnlyInstances}
              onMarkWriteOnly={(inst) =>
                setWriteOnlyInstances((prev) => {
                  const next = new Set(prev);
                  next.add(inst);
                  return next;
                })
              }
              onPatch={patch}
              onOpenPluginDetail={
                onOpenPluginDetail
                  ? (itemKey) => {
                      setOpen(false);
                      onOpenPluginDetail(itemKey);
                    }
                  : undefined
              }
              onOpenMarketplace={() => settings("plugins")}
            />
          )}

          <div className={styles.footer}>
            {enabled ? (
              <button
                type="button"
                className={styles.footerLink}
                aria-expanded={addingOpen}
                onClick={() => setAddingOpen((v) => !v)}
              >
                {addingOpen ? <ChevronDown size={13} aria-hidden /> : <Plus size={13} aria-hidden />}
                <span>{addingOpen ? t("lc.scope.collapseAdd") : t("lc.scope.addSource")}</span>
                {!addingOpen && addSummary.addableCount > 0 && (
                  <span className={styles.footerCount}>{addSummary.addableCount}</span>
                )}
              </button>
            ) : (
              <button type="button" className={styles.footerLink} onClick={() => settings("plugins")}>
                <Plus size={13} aria-hidden />
                <span>{t("lc.scope.managePlugins")}</span>
              </button>
            )}
            <button type="button" className={styles.footerLink} onClick={() => settings("sources")}>
              <span>{t("lc.scope.moreRules")}</span>
              <ArrowUpRight size={13} aria-hidden />
            </button>
          </div>
          {enabled && (onOpenMemoryDrawer || onOpenPreMeetingBrief) && (
            <div className={styles.footer}>
              {onOpenMemoryDrawer && (
                <button
                  type="button"
                  className={styles.footerLink}
                  onClick={() => {
                    setOpen(false);
                    onOpenMemoryDrawer();
                  }}
                >
                  <span>{t("lt.mem.drawerBtn")}</span>
                </button>
              )}
              {onOpenPreMeetingBrief && (
                <button
                  type="button"
                  className={styles.footerLink}
                  onClick={() => {
                    setOpen(false);
                    onOpenPreMeetingBrief();
                  }}
                >
                  <span>{t("lt.brief.btn")}</span>
                </button>
              )}
            </div>
          )}
        </>
      )}
    </Popover>
  );
}
