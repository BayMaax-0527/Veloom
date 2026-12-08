import React from "react";
import * as Switch from "@radix-ui/react-switch";
import type { AppPreferences, AppPreferencesPatch } from "../../../shared/src/Types.js";

interface SettingsNotificationsSectionProps {
  preferences: AppPreferences;
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
}

export function SettingsNotificationsSection({
  preferences,
  onUpdatePreferences,
}: SettingsNotificationsSectionProps) {
  return (
    <div className="vl-settings-stack">
      <header className="vl-settings-page-head">
        <h2>通知与提醒</h2>
        <p>按事件类型精细控制桌面通知推送，点击通知可直接跳转对应会话、定时任务或待办项。</p>
      </header>

      <section className="vl-settings-section">
        <header>
          <h3>事件通知开关</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">后台长对话完成时通知</div>
              <p>当 Veloom 处于后台或未聚焦状态时，AI 完成当前轮次回复后发送桌面提醒。</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label="后台长对话完成时通知"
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
              <p>后台 Cron 定时任务执行成功或出错时立即推送结果摘要。</p>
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
              <p>窗口未聚焦期间若 AI 触发文件修改、外发动作或 Shell 命令确认卡片，第一时间提醒你审批。</p>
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
              <p>当带截止时间的未完成待办距离到期不足 2 小时时，主动推送系统提醒（每项每天最多提醒一次）。</p>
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

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">脉络提炼出高优决策待办时提醒</div>
              <p>后台整理发现需要你拍板或审批的事项时推送摘要提醒。</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label="脉络提炼出高优决策待办时提醒"
              checked={preferences.notifications.loomDecisionReady !== false}
              onCheckedChange={(checked) =>
                void onUpdatePreferences({ notifications: { loomDecisionReady: checked } })
              }
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>
        </div>
      </section>

      <section className="vl-settings-section">
        <header>
          <h3>勿扰时段（Quiet Hours）</h3>
          <p>在休息时段内静音全部系统桌面弹窗提醒，后台任务仍按计划静默执行并记录结果。</p>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">启用勿扰时段</div>
              <p>支持跨午夜时段（如 22:00 至次日 08:30）。</p>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              {preferences.quietHours?.enabled && (
                <>
                  <input
                    type="time"
                    className="text-input"
                    aria-label="勿扰开始时间"
                    style={{ width: 96, padding: "4px 6px", fontSize: 12 }}
                    value={preferences.quietHours?.start ?? "22:00"}
                    onChange={(e) => void onUpdatePreferences({ quietHours: { start: e.target.value } })}
                  />
                  <span style={{ fontSize: 12, color: "var(--vl-muted)" }}>至</span>
                  <input
                    type="time"
                    className="text-input"
                    aria-label="勿扰结束时间"
                    style={{ width: 96, padding: "4px 6px", fontSize: 12 }}
                    value={preferences.quietHours?.end ?? "08:30"}
                    onChange={(e) => void onUpdatePreferences({ quietHours: { end: e.target.value } })}
                  />
                </>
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
        </div>
      </section>
    </div>
  );
}
