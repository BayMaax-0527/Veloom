import { getLoomiDisplayName } from "@veloom/shared/LoomiTypes";
import * as Switch from "@radix-ui/react-switch";
import { ArrowUpRight } from "lucide-react";
import type { AppPreferences, AppPreferencesPatch } from "@veloom/shared";
import { useT } from "../app/UseLocale.js";
import { TimePickerPopover } from "./TimePickerPopover.js";

interface SettingsNotificationsSectionProps {
  preferences: AppPreferences;
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  onOpenLoomi?: () => void;
}

export function SettingsNotificationsSection({
  preferences,
  onUpdatePreferences,
  onOpenLoomi,
}: SettingsNotificationsSectionProps) {
  const { t } = useT();
  const name = getLoomiDisplayName(preferences.loomiAppearance);
  return (
    <div className="vl-settings-stack">
      <header className="vl-settings-page-head">
        <h2>{t("settings.section.notifications")}</h2>
      </header>

      <section className="vl-settings-section" data-setting-id="notifications-events">
        <header>
          <h3>{t("settings.notifications.eventsGroup")}</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("settings.notifications.chatBg", { name })}</div>
              <p>{t("sc.notif.chatBgDesc", { name })}</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label={t("settings.notifications.chatBg", { name })}
              checked={preferences.notifications.chatCompletedInBackground}
              onCheckedChange={(checked) =>
                void onUpdatePreferences({ notifications: { chatCompletedInBackground: checked } })
              }
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("settings.notifications.schedule")}</div>
              <p>{t("sc.notif.scheduleDesc")}</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label={t("settings.notifications.schedule")}
              checked={preferences.notifications.scheduleCompleted}
              onCheckedChange={(checked) =>
                void onUpdatePreferences({ notifications: { scheduleCompleted: checked } })
              }
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("settings.notifications.permissionBg")}</div>
              <p>{t("sc.notif.permissionBgDesc")}</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label={t("settings.notifications.permissionBg")}
              checked={preferences.notifications.permissionNeededInBackground}
              onCheckedChange={(checked) =>
                void onUpdatePreferences({ notifications: { permissionNeededInBackground: checked } })
              }
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("settings.notifications.todoDue")}</div>
              <p>{t("sc.notif.todoDueDesc")}</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label={t("settings.notifications.todoDue")}
              checked={preferences.notifications.todoDueReminder !== false}
              onCheckedChange={(checked) =>
                void onUpdatePreferences({ notifications: { todoDueReminder: checked } })
              }
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>
        </div>
      </section>

      <section className="vl-settings-section">
        <header>
          <h3>{t("settings.notifications.quietGroup")}</h3>
          <p className="vl-settings-section-note">{t("sc.notif.quietNote", { name })}</p>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("settings.notifications.quietEnable")}</div>
              <p>{t("sc.notif.quietEnableDesc")}</p>
            </div>
            <div className="vl-settings-inline-actions">
              {preferences.quietHours?.enabled && (
                <div className="vl-time-range">
                  <TimePickerPopover
                    ariaLabel={t("sc.notif.quietStartAria")}
                    value={preferences.quietHours?.start ?? "22:00"}
                    onChange={(next) => void onUpdatePreferences({ quietHours: { start: next } })}
                  />
                  <span>{t("settings.notifications.quietTo")}</span>
                  <TimePickerPopover
                    ariaLabel={t("sc.notif.quietEndAria")}
                    value={preferences.quietHours?.end ?? "08:30"}
                    onChange={(next) => void onUpdatePreferences({ quietHours: { end: next } })}
                  />
                </div>
              )}
              <Switch.Root
                className="switch-root"
                aria-label={t("settings.notifications.quietGroup")}
                checked={Boolean(preferences.quietHours?.enabled)}
                onCheckedChange={(checked) => void onUpdatePreferences({ quietHours: { enabled: checked } })}
              >
                <Switch.Thumb className="switch-thumb" />
              </Switch.Root>
            </div>
          </div>

          {onOpenLoomi && (
            <div className="vl-settings-row">
              <div>
                <div className="vl-setting-label">{t("settings.notifications.loomiCadence", { name })}</div>
                <p>{t("sc.notif.loomiCadenceDesc", { name })}</p>
              </div>
              <button type="button" className="vl-modal-text-btn" onClick={onOpenLoomi}>
                <span>{t("settings.notifications.openLoomi", { name })}</span>
                <ArrowUpRight size={12} />
              </button>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
