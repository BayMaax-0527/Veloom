import React, { useEffect, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import { RotateCcw } from "lucide-react";
import type {
  AppPreferences,
  AppPreferencesPatch,
  PermissionPolicy,
} from "../../../shared/src/Types.js";

interface SettingsBackgroundSectionProps {
  preferences: AppPreferences;
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  onNotice: (message: string | null) => void;
}

export function SettingsBackgroundSection({
  preferences,
  onUpdatePreferences,
  onNotice,
}: SettingsBackgroundSectionProps) {
  const [permissionPolicy, setPermissionPolicy] = useState<PermissionPolicy | null>(null);
  const [savingPolicy, setSavingPolicy] = useState(false);

  useEffect(() => {
    let active = true;
    setPermissionPolicy(null);
    void window.veloom.settings
      .getPermissionPolicy()
      .then((policy) => {
        if (active) setPermissionPolicy(policy);
      })
      .catch((error) => {
        if (active) onNotice(error instanceof Error ? error.message : String(error));
      });
    return () => {
      active = false;
    };
  }, [onNotice]);

  async function handleUpdatePolicy(patch: Partial<PermissionPolicy>) {
    if (!permissionPolicy || savingPolicy) return;
    setSavingPolicy(true);
    try {
      setPermissionPolicy(await window.veloom.settings.setPermissionPolicy({ ...permissionPolicy, ...patch }));
    } catch (error) {
      onNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setSavingPolicy(false);
    }
  }

  async function handleClearSessionApprovals() {
    const res = await window.veloom.settings.clearSessionApprovals();
    onNotice(
      res.clearedSessions > 0
        ? `已清空 ${res.clearedSessions} 个活跃会话中记住的临时工具授权。`
        : "当前没有需要清空的会话临时授权记录。"
    );
  }

  return (
    <div className="vl-settings-stack">
      <header className="vl-settings-page-head">
        <h2>后台与权限</h2>
        <p>管理窗口托盘驻留、系统桌面通知以及 AI 执行工具与 Shell 命令的细粒度授权边界。</p>
      </header>

      <section className="vl-settings-section">
        <header>
          <h3>应用生命周期与开机自启</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">关闭主窗口时</div>
              <p>
                {preferences.closeBehavior === "tray"
                  ? "当前：最小化到菜单栏托盘常驻，保持后台定时任务与脉络同步持续运行。"
                  : "当前：点击窗口关闭按钮时直接退出 Veloom（后台定时任务将随之停止）。"}
              </p>
            </div>
            <div className="vl-segmented" role="tablist" aria-label="窗口关闭行为">
              <button
                type="button"
                role="tab"
                aria-selected={preferences.closeBehavior === "tray"}
                className="vl-segmented-tab"
                onClick={() => void onUpdatePreferences({ closeBehavior: "tray" })}
              >
                <span>最小化到托盘</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={preferences.closeBehavior === "quit"}
                className="vl-segmented-tab"
                onClick={() => void onUpdatePreferences({ closeBehavior: "quit" })}
              >
                <span>直接退出</span>
              </button>
            </div>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">登录系统时自动启动</div>
              <p>开机登录后自动在后台启动 Veloom（打包安装版生效，方便定时任务按期触发）。</p>
            </div>
            <Switch.Root
              className="switch-root"
              title={preferences.openAtLogin ? "关闭开机自启" : "开启开机自启"}
              aria-label="登录系统时自动启动"
              checked={preferences.openAtLogin}
              onCheckedChange={(checked) => void onUpdatePreferences({ openAtLogin: checked })}
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>
        </div>
      </section>

      <section className="vl-settings-section">
        <header>
          <h3>系统桌面通知</h3>
          <p>按事件类型细粒度控制 macOS / 系统级通知提醒。</p>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">后台长对话完成时通知</div>
              <p>当 Veloom 处于后台或未聚焦窗口时，AI 完成当前轮次回复后发送桌面提醒。</p>
            </div>
            <Switch.Root
              className="switch-root"
              title={preferences.notifications.chatCompletedInBackground ? "关闭后台长对话完成通知" : "开启后台长对话完成通知"}
              aria-label="后台长对话完成时通知"
              checked={preferences.notifications.chatCompletedInBackground}
              onCheckedChange={(checked) =>
                void onUpdatePreferences({
                  notifications: { chatCompletedInBackground: checked },
                })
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
              title={preferences.notifications.scheduleCompleted ? "关闭定时任务通知" : "开启定时任务通知"}
              aria-label="定时任务完成或失败时通知"
              checked={preferences.notifications.scheduleCompleted}
              onCheckedChange={(checked) =>
                void onUpdatePreferences({
                  notifications: { scheduleCompleted: checked },
                })
              }
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">AI 请求权限确认时通知（后台）</div>
              <p>窗口未聚焦期间若 AI 触发文件修改或 Shell 命令确认卡片，第一时间提醒你审批。</p>
            </div>
            <Switch.Root
              className="switch-root"
              title={preferences.notifications.permissionNeededInBackground ? "关闭后台权限确认通知" : "开启后台权限确认通知"}
              aria-label="AI 请求权限确认时通知（后台）"
              checked={preferences.notifications.permissionNeededInBackground}
              onCheckedChange={(checked) =>
                void onUpdatePreferences({
                  notifications: { permissionNeededInBackground: checked },
                })
              }
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">勿扰时段（Quiet Hours）</div>
              <p>在设定的休息时段内静音所有桌面弹窗提醒，后台任务仍按计划静默记录结果。</p>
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
                    onChange={(e) =>
                      void onUpdatePreferences({ quietHours: { start: e.target.value } })
                    }
                  />
                  <span style={{ fontSize: 12, color: "var(--vl-muted)" }}>至</span>
                  <input
                    type="time"
                    className="text-input"
                    aria-label="勿扰结束时间"
                    style={{ width: 96, padding: "4px 6px", fontSize: 12 }}
                    value={preferences.quietHours?.end ?? "08:30"}
                    onChange={(e) =>
                      void onUpdatePreferences({ quietHours: { end: e.target.value } })
                    }
                  />
                </>
              )}
              <Switch.Root
                className="switch-root"
                title={preferences.quietHours?.enabled ? "关闭勿扰时段" : "开启勿扰时段"}
                aria-label="勿扰时段"
                checked={Boolean(preferences.quietHours?.enabled)}
                onCheckedChange={(checked) =>
                  void onUpdatePreferences({ quietHours: { enabled: checked } })
                }
              >
                <Switch.Thumb className="switch-thumb" />
              </Switch.Root>
            </div>
          </div>
        </div>
      </section>

      <section className="vl-settings-section">
        <header>
          <h3>细粒度工具权限与放行策略</h3>
          <p>清晰区分项目只读、项目内写入与本机 Shell 执行的安全边界。</p>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">自动放行项目只读与检索</div>
              <p>AI 读取当前项目内文件、搜索代码、读取画布选区或检索脉络摘要时自动放行。</p>
            </div>
            <Switch.Root
              className="switch-root"
              title={permissionPolicy?.autoApproveProjectReads ? "关闭自动放行项目只读" : "开启自动放行项目只读"}
              aria-label="自动放行项目只读与检索"
              disabled={!permissionPolicy || savingPolicy}
              checked={permissionPolicy?.autoApproveProjectReads ?? false}
              onCheckedChange={(checked) =>
                void handleUpdatePolicy({ autoApproveProjectReads: checked })
              }
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">自动放行项目内文件写入</div>
              <p>
                允许 AI 直接写入或修改当前项目根目录内的文件（仍严格禁止越界访问外部路径与符号链接）。
              </p>
            </div>
            <Switch.Root
              className="switch-root"
              title={permissionPolicy?.autoApproveProjectWrites ? "关闭自动放行项目内写入" : "开启自动放行项目内写入"}
              aria-label="自动放行项目内文件写入"
              disabled={!permissionPolicy || savingPolicy}
              checked={permissionPolicy?.autoApproveProjectWrites ?? false}
              onCheckedChange={(checked) =>
                void handleUpdatePolicy({ autoApproveProjectWrites: checked })
              }
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">执行本机 Shell 命令前必须确认</div>
              <p>强烈建议开启；每次执行新的终端命令前均弹出审批卡片供你核对完整命令。</p>
            </div>
            <Switch.Root
              className="switch-root"
              title={permissionPolicy?.requireConfirmForShell ? "关闭执行 Shell 前确认" : "开启执行 Shell 前确认"}
              aria-label="执行本机 Shell 命令前必须确认"
              disabled={!permissionPolicy || savingPolicy}
              checked={permissionPolicy?.requireConfirmForShell ?? false}
              onCheckedChange={(checked) =>
                void handleUpdatePolicy({ requireConfirmForShell: checked })
              }
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">当前会话记住已批准操作</div>
              <p>你在某次对话中同意过某项操作后，本会话后续相同调用将直接放行。</p>
            </div>
            <Switch.Root
              className="switch-root"
              title={permissionPolicy?.rememberSessionApprovals ? "关闭会话记住已批准操作" : "开启会话记住已批准操作"}
              aria-label="当前会话记住已批准操作"
              disabled={!permissionPolicy || savingPolicy}
              checked={permissionPolicy?.rememberSessionApprovals ?? false}
              onCheckedChange={(checked) =>
                void handleUpdatePolicy({ rememberSessionApprovals: checked })
              }
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">重置会话临时授权缓存</div>
              <p>立即清空所有活跃会话中已记住的临时工具授权，下次敏感调用将重新确认。</p>
            </div>
            <button
              type="button"
              className="btn-ghost btn-sm"
              onClick={() => void handleClearSessionApprovals()}
            >
              <RotateCcw size={12} />
              <span>清空已记住授权</span>
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
