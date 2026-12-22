import { getLoomiDisplayName } from "@veloom/shared/LoomiTypes";
import * as Switch from "@radix-ui/react-switch";
import { ArrowUpRight } from "lucide-react";
import type { AppPreferences, AppPreferencesPatch } from "../../../shared/src/Types.js";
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

      <section className="vl-settings-section">
        <header>
          <h3>{t("settings.notifications.eventsGroup")}</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("settings.notifications.chatBg", { name })}</div>
              <p>
                Veloom 在后台时，通知你查看已完成的回复。关闭后也会停止 {name}
                的桌面提醒，包括已允许突破勿扰的提醒。
              </p>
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
              <p>后台 Cron 定时任务执行成功或出错时立即推送结果摘要</p>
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
              <p>窗口未聚焦期间若 AI 触发写入、外发或命令确认卡片，第一时间提醒审批</p>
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
              <p>仅提醒手动创建且将在 2 小时内到期的未完成待办，每项每天最多一次</p>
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
          <p className="vl-settings-section-note">
            勿扰时段内暂停普通桌面提醒。{name} 仍可在原预算内工作，重大风险提醒需在 {name} 设置中单独授权。
          </p>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("settings.notifications.quietEnable")}</div>
              <p>支持跨午夜时段（如 22:00 至次日 08:30）</p>
            </div>
            <div className="vl-settings-inline-actions">
              {preferences.quietHours?.enabled && (
                <div className="vl-time-range">
                  <TimePickerPopover
                    ariaLabel="勿扰开始时间"
                    value={preferences.quietHours?.start ?? "22:00"}
                    onChange={(next) => void onUpdatePreferences({ quietHours: { start: next } })}
                  />
                  <span>{t("settings.notifications.quietTo")}</span>
                  <TimePickerPopover
                    ariaLabel="勿扰结束时间"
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
                <p>
                  及时提醒、每日汇总时间与 {name} 桌面提醒已在「{name}」页面集中管理
                </p>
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
