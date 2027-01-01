import { useCallback, useEffect, useRef, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import type { I18nKey } from "@veloom/shared/I18n.js";
import {
  defaultEventBatchLimit,
  type EventBatchLimit,
  eventBatchLimits,
} from "@veloom/shared/LoomCoreTypes.js";
import type {
  BackgroundStatus,
  CoreAutomation,
  CoreOptions,
  CoreSelection,
  CoreState,
} from "@veloom/shared/LoomCoreTypes.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { saveLoomiSelection } from "../app/SaveLoomiSelection.js";
import { useT } from "../app/UseLocale.js";
import { manualOnly } from "./CoreSettingsScope.js";
import { TimePickerPopover } from "./TimePickerPopover.js";
import { scopeTime } from "./LoomiScopeDetails.js";

type TranslateFn = (key: I18nKey, params?: Record<string, string | number>) => string;

export interface LoomiSettings {
  displayName?: string;
  options?: CoreOptions;
  saving: boolean;
  save(patch: Partial<CoreSelection>): Promise<boolean>;
  refresh?: () => Promise<void>;
}

export function useLoomiSettings(
  active: boolean,
  state: CoreState | null,
  onRefresh: (() => Promise<void>) | undefined,
  notice: (message: string) => void,
  displayName = "Loomi"
): LoomiSettings {
  const { t } = useT();
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const requested = useRef(false);
  const options = state?.options;

  const refresh = useCallback(async () => {
    try {
      await onRefresh?.();
    } catch (error) {
      notice(formatIpcError(error, t("sc.loomi.refreshFailed", { name: displayName })));
    }
  }, [onRefresh, notice, displayName, t]);

  useEffect(() => {
    if (!active || state) {
      requested.current = false;
    } else if (onRefresh && !requested.current) {
      requested.current = true;
      void refresh();
    }
  }, [active, state, onRefresh, refresh]);

  async function save(patch: Partial<CoreSelection>) {
    if (pending.current || !options || !onRefresh) return false;
    pending.current = true;
    setSaving(true);
    try {
      await saveLoomiSelection(options, patch);
      return true;
    } catch (error) {
      notice(formatIpcError(error, t("sc.loomi.saveFailed", { name: displayName })));
      return false;
    } finally {
      await refresh();
      pending.current = false;
      setSaving(false);
    }
  }
  return { options, displayName, saving, save, refresh: onRefresh && refresh };
}

export function LoomiUnavailable({ loomi }: { loomi?: LoomiSettings }) {
  const { t } = useT();
  if (!loomi?.options)
    return (
      <div className="vl-settings-row">
        <div>
          <p role="status">{t("sc.loomi.notLoaded", { name: loomi?.displayName ?? "Loomi" })}</p>
        </div>
        {loomi?.refresh && (
          <button type="button" className="vl-modal-pill-btn" onClick={() => void loomi.refresh?.()}>
            {t("sc.loomi.reload")}
          </button>
        )}
      </div>
    );
  return null;
}

function settingsHint(t: TranslateFn, options?: CoreOptions, displayName = "Loomi") {
  if (!options) return null;
  if (!options.enabled) return t("sc.loomi.enableInScope", { name: displayName });
  if (options.scopeIssue) return t("sc.readers.hintScopeIssue");
  return null;
}

export function canConfigureLoomi(loomi?: LoomiSettings) {
  return Boolean(
    loomi?.options && loomi.options.enabled && !loomi.options.scopeIssue && !loomi.saving && loomi.refresh
  );
}

const CADENCE_OPTIONS: Array<{ value: CoreAutomation["cadence"]; labelKey: I18nKey }> = [
  { value: "manual", labelKey: "sc.loomi.cadenceManual" },
  { value: "daily", labelKey: "sc.loomi.cadenceDaily" },
  { value: "weekly", labelKey: "sc.loomi.cadenceWeekly" },
];

const EVENT_BATCH_LABEL_KEYS: Record<EventBatchLimit, I18nKey> = {
  8: "sc.loomi.batchEco",
  24: "sc.loomi.batchBalanced",
  48: "sc.loomi.batchActive",
};

export function LoomiCadenceRows({ loomi, status }: { loomi?: LoomiSettings; status?: BackgroundStatus }) {
  const { t } = useT();
  const settings = loomi?.options?.selection.automation ?? manualOnly;
  const disabled = !canConfigureLoomi(loomi);
  const name = loomi?.displayName ?? "Loomi";
  const hint = settingsHint(t, loomi?.options, name);
  const limit = settings.eventBatchLimit ?? defaultEventBatchLimit;
  const quota = status?.eventQuota;
  const runnerSummary = loomi?.options?.enabled
    ? [
        status?.running
          ? status.independent
            ? t("sc.loomi.statusIndependent")
            : t("sc.loomi.statusInApp")
          : t("sc.loomi.statusStandby"),
        status?.waiting ? t("sc.loomi.statusWaiting", { count: status.waiting }) : "",
        status?.pausedUntil ? t("sc.loomi.statusPausedUntil", { time: scopeTime(status.pausedUntil) }) : "",
        status?.nextUpdate ? t("sc.loomi.statusNextUpdate", { time: scopeTime(status.nextUpdate) }) : "",
        status?.lastScan ? t("sc.loomi.statusLastScan", { time: scopeTime(status.lastScan) }) : "",
      ]
        .filter(Boolean)
        .join(" · ")
    : t("sc.loomi.cadenceEnableHint", { name });

  const patchAutomation = (value: Partial<CoreAutomation>) =>
    void loomi?.save({ automation: { ...settings, ...value } });

  return (
    <>
      <div className="vl-settings-row">
        <div>
          <div className="vl-setting-label">{t("sc.loomi.cadenceLabel")}</div>
          <p>{runnerSummary}</p>
          {status?.issue && <p>{status.issue}</p>}
          {hint && <p>{hint}</p>}
        </div>
        <div className="vl-segmented" role="group" aria-label={t("sc.loomi.cadenceLabel")}>
          {CADENCE_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              className="vl-segmented-tab"
              aria-pressed={settings.cadence === opt.value}
              disabled={disabled}
              onClick={() => settings.cadence !== opt.value && patchAutomation({ cadence: opt.value })}
            >
              <span>{t(opt.labelKey)}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="vl-settings-row">
        <div>
          <div className="vl-setting-label">{t("sc.loomi.eventsLabel")}</div>
          <p>{t("sc.loomi.eventsDesc")}</p>
        </div>
        <Switch.Root
          className="switch-root"
          aria-label={t("sc.loomi.eventsLabel")}
          disabled={disabled}
          checked={settings.events}
          onCheckedChange={(events) => patchAutomation({ events })}
        >
          <Switch.Thumb className="switch-thumb" />
        </Switch.Root>
      </div>
      <div className="vl-settings-row">
        <div>
          <div className="vl-setting-label">{t("sc.loomi.quotaLabel")}</div>
          <p>{t("sc.loomi.quotaDesc")}</p>
          {settings.events && quota?.limit === limit && (
            <p>
              {!quota.remaining && quota.nextAvailableAt
                ? t("sc.loomi.quotaExhaustedUntil", {
                    count: quota.remaining,
                    time: scopeTime(quota.nextAvailableAt),
                  })
                : t("sc.loomi.quotaRemaining", { count: quota.remaining })}
            </p>
          )}
        </div>
        <div className="vl-segmented" role="group" aria-label={t("sc.loomi.quotaLabel")}>
          {eventBatchLimits.map((value) => (
            <button
              key={value}
              type="button"
              className="vl-segmented-tab"
              aria-pressed={limit === value}
              disabled={disabled}
              onClick={() => limit !== value && patchAutomation({ eventBatchLimit: value })}
            >
              <span>
                {t("sc.loomi.batchOption", { name: t(EVENT_BATCH_LABEL_KEYS[value]), count: value })}
              </span>
            </button>
          ))}
        </div>
      </div>
      <div className="vl-settings-row">
        <div>
          <div className="vl-setting-label">{t("sc.loomi.crossDomainLabel")}</div>
          <p>{t("sc.loomi.crossDomainDesc")}</p>
        </div>
        <Switch.Root
          className="switch-root"
          aria-label={t("sc.loomi.crossDomainLabel")}
          disabled={disabled}
          checked={settings.crossDomain === true}
          onCheckedChange={(crossDomain) => patchAutomation({ crossDomain })}
        >
          <Switch.Thumb className="switch-thumb" />
        </Switch.Root>
      </div>
      <div className="vl-settings-row" data-setting-id="loomi-research">
        <div>
          <div className="vl-setting-label">{t("sc.loomi.publicResearchLabel")}</div>
          <p>{t("sc.loomi.publicResearchDesc")}</p>
        </div>
        <Switch.Root
          className="switch-root"
          aria-label={t("sc.loomi.publicResearchLabel")}
          disabled={disabled}
          checked={settings.publicResearch === true}
          onCheckedChange={(publicResearch) => patchAutomation({ publicResearch })}
        >
          <Switch.Thumb className="switch-thumb" />
        </Switch.Root>
      </div>
    </>
  );
}

export function LoomiBackground({
  loomi,
  showUnavailable = true,
}: {
  loomi?: LoomiSettings;
  showUnavailable?: boolean;
}) {
  const { t } = useT();
  const settings = loomi?.options?.selection.automation ?? manualOnly;
  const inactive = settings.cadence === "manual" && !settings.events;
  const name = loomi?.displayName ?? "Loomi";
  const hint = settingsHint(t, loomi?.options, name);
  return (
    <>
      <div className="vl-settings-row" data-setting-id="loomi-background">
        <div>
          <div className="vl-setting-label">{t("sc.loomi.bgLabel", { name })}</div>
          <p>{t("sc.loomi.bgDesc")}</p>
          {hint ? <p>{hint}</p> : settings.independent && inactive && <p>{t("sc.loomi.bgInactiveWarn")}</p>}
        </div>
        <Switch.Root
          className="switch-root"
          aria-label={t("sc.loomi.bgLabel", { name })}
          disabled={!canConfigureLoomi(loomi)}
          checked={settings.independent}
          onCheckedChange={(independent) => void loomi?.save({ automation: { ...settings, independent } })}
        >
          <Switch.Thumb className="switch-thumb" />
        </Switch.Root>
      </div>
      {showUnavailable && <LoomiUnavailable loomi={loomi} />}
    </>
  );
}

export function LoomiReminderRows({ loomi }: { loomi?: LoomiSettings }) {
  const { t } = useT();
  const settings: CoreAutomation = loomi?.options?.selection.automation ?? manualOnly;
  const disabled = !canConfigureLoomi(loomi);
  const name = loomi?.displayName ?? "Loomi";
  const hint = settingsHint(t, loomi?.options, name);
  const { digestTime, ...timely } = settings;
  const setTime = (time?: string) => {
    const automation = time ? { ...timely, digestTime: time } : timely;
    void loomi?.save({ automation });
  };
  return (
    <>
      <div className="vl-settings-row" data-setting-id="loomi-reminders">
        <div>
          <div className="vl-setting-label">{t("sc.loomi.reminderCadenceLabel")}</div>
          <p>{digestTime ? t("sc.loomi.reminderDigestDesc") : t("sc.loomi.reminderTimelyDesc")}</p>
          {hint && <p>{hint}</p>}
        </div>
        <div className="vl-loomi-reminder-controls">
          <div className="vl-segmented" role="group" aria-label={t("sc.loomi.reminderTimeAria", { name })}>
            <button
              className="vl-segmented-tab"
              type="button"
              aria-pressed={!digestTime}
              disabled={disabled}
              onClick={() => digestTime && setTime()}
            >
              {t("sc.loomi.reminderTimely")}
            </button>
            <button
              className="vl-segmented-tab"
              type="button"
              aria-pressed={!!digestTime}
              disabled={disabled}
              onClick={() => !digestTime && setTime("09:00")}
            >
              {t("sc.loomi.reminderDaily")}
            </button>
          </div>
          {digestTime && (
            <TimePickerPopover
              ariaLabel={t("sc.loomi.digestTimeAria")}
              value={digestTime}
              disabled={disabled}
              onChange={setTime}
            />
          )}
        </div>
      </div>
      <div className="vl-settings-row">
        <div>
          <div className="vl-setting-label">{t("sc.loomi.desktopNotifyLabel", { name })}</div>
          <p>{t("sc.loomi.desktopNotifyDesc", { name })}</p>
        </div>
        <Switch.Root
          className="switch-root"
          aria-label={t("sc.loomi.desktopNotifyLabel", { name })}
          disabled={disabled}
          checked={settings.notifications}
          onCheckedChange={(notifications) =>
            void loomi?.save({ automation: { ...settings, notifications } })
          }
        >
          <Switch.Thumb className="switch-thumb" />
        </Switch.Root>
      </div>
      <div className="vl-settings-row">
        <div>
          <div className="vl-setting-label">{t("sc.loomi.quietOverrideLabel")}</div>
          <p>{t("sc.loomi.quietOverrideDesc")}</p>
        </div>
        <Switch.Root
          className="switch-root"
          aria-label={t("sc.loomi.quietOverrideLabel")}
          disabled={disabled}
          checked={settings.allowQuietOverride === true}
          onCheckedChange={(allowQuietOverride) =>
            void loomi?.save({ automation: { ...settings, allowQuietOverride } })
          }
        >
          <Switch.Thumb className="switch-thumb" />
        </Switch.Root>
      </div>
    </>
  );
}

export function LoomiReminders({ loomi }: { loomi?: LoomiSettings }) {
  const { t } = useT();
  return (
    <section className="vl-settings-section">
      <header>
        <h3>{t("sc.loomi.remindersHeading", { name: loomi?.displayName ?? "Loomi" })}</h3>
      </header>
      <div className="vl-settings-list">
        <LoomiReminderRows loomi={loomi} />
        <LoomiUnavailable loomi={loomi} />
      </div>
    </section>
  );
}
