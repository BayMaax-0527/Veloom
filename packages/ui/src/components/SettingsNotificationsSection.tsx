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
          <h3>桌面事件通知</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">后台对话完成与 {name} 提醒</div>
              <p>
                Veloom 在后台时，通知你查看已完成的回复。关闭后也会停止 {name}
                的桌面提醒，包括已允许突破勿扰的提醒。
              </p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label={`后台对话完成与 ${name} 提醒`}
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
              <div className="vl-setting-label">定时任务完成或失败时通知</div>
              <p>后台 Cron 定时任务执行成功或出错时立即推送结果摘要</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label="定时任务完成或失败时通知"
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
              <div className="vl-setting-label">AI 请求权限确认时通知（后台）</div>
              <p>窗口未聚焦期间若 AI 触发写入、外发或命令确认卡片，第一时间提醒审批</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label="AI 请求权限确认时通知（后台）"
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
              <div className="vl-setting-label">待办临期提醒</div>
              <p>仅提醒手动创建且将在 2 小时内到期的未完成待办，每项每天最多一次</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label="待办临期提醒"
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
          <h3>勿扰时段</h3>
          <p className="vl-settings-section-note">
            勿扰时段内暂停普通桌面提醒。{name} 仍可在原预算内工作，重大风险提醒需在 {name} 设置中单独授权。
          </p>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">启用勿扰时段</div>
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
                  <span>至</span>
                  <TimePickerPopover
                    ariaLabel="勿扰结束时间"
                    value={preferences.quietHours?.end ?? "08:30"}
                    onChange={(next) => void onUpdatePreferences({ quietHours: { end: next } })}
                  />
                </div>
              )}
              <Switch.Root
                className="switch-root"
                aria-label="勿扰时段"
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
                <div className="vl-setting-label">{name} 提醒节拍与桌面提醒</div>
                <p>
                  及时提醒、每日汇总时间与 {name} 桌面提醒已在「{name}」页面集中管理
                </p>
              </div>
              <button type="button" className="vl-modal-text-btn" onClick={onOpenLoomi}>
                <span>前往 {name} 设置</span>
                <ArrowUpRight size={12} />
              </button>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
