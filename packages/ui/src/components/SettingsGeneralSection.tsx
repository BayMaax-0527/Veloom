import React from "react";
import {
  Archive,
  BarChart3,
  ExternalLink,
  FileWarning,
  FolderOpen,
  Monitor,
  Moon,
  RotateCcw,
  Sparkles,
  Sun,
} from "lucide-react";
import type {
  AppPreferences,
  AppPreferencesPatch,
  ProjectRecord,
  ThemePreference,
} from "../../../shared/src/Types.js";
import { formatIpcError } from "../app/ErrorMessages.js";

interface SettingsGeneralSectionProps {
  themePreference: ThemePreference;
  onChangeThemePreference: (theme: ThemePreference) => void;
  preferences: AppPreferences;
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  project: ProjectRecord | null;
  onPickProject?: () => Promise<void>;
  onOpenUsage?: () => void;
  onReopenOnboarding?: () => void;
  onNotice?: (message: string | null) => void;
}

const SHORTCUT_CHEATSHEET = [
  { label: "快速收集独立浮窗", keys: "⌥ Space" },
  { label: "全局搜索与命令", keys: "⌘ K" },
  { label: "新建对话", keys: "⌘ N" },
  { label: "切换右侧工作台", keys: "⌘ \\" },
  { label: "打开应用设置", keys: "⌘ ," },
  { label: "主导航快速切换", keys: "⌘ 1 ~ 6" },
];

export function SettingsGeneralSection({
  themePreference,
  onChangeThemePreference,
  preferences,
  onUpdatePreferences,
  project,
  onPickProject,
  onOpenUsage,
  onReopenOnboarding,
  onNotice,
}: SettingsGeneralSectionProps) {
  return (
    <div className="vl-settings-stack">
      <header className="vl-settings-page-head">
        <h2>通用与外观</h2>
      </header>

      <section className="vl-settings-section">
        <header>
          <h3>外观</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">外观主题</div>
            </div>
            <div className="vl-segmented" role="tablist" aria-label="界面外观">
              <button
                type="button"
                role="tab"
                aria-selected={themePreference === "light"}
                className="vl-segmented-tab"
                onClick={() => onChangeThemePreference("light")}
              >
                <Sun size={13} />
                <span>浅色</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={themePreference === "dark"}
                className="vl-segmented-tab"
                onClick={() => onChangeThemePreference("dark")}
              >
                <Moon size={13} />
                <span>深色</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={themePreference === "system"}
                className="vl-segmented-tab"
                onClick={() => onChangeThemePreference("system")}
              >
                <Monitor size={13} />
                <span>跟随系统</span>
              </button>
            </div>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">正文字号</div>
              <p>用于对话、输入框和 Markdown 正文。</p>
            </div>
            <div className="vl-segmented" role="tablist" aria-label="正文字号">
              {[13, 14, 15, 16].map((sz) => (
                <button
                  key={sz}
                  type="button"
                  role="tab"
                  aria-selected={preferences.contentFontSize === sz}
                  className="vl-segmented-tab"
                  onClick={() => void onUpdatePreferences({ contentFontSize: sz })}
                >
                  <span>{sz}px</span>
                </button>
              ))}
            </div>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">代码字号</div>
              <p>用于代码块、日志和 Markdown 源码。</p>
            </div>
            <div className="vl-segmented" role="tablist" aria-label="代码字号">
              {[11, 12, 13, 14].map((sz) => (
                <button
                  key={sz}
                  type="button"
                  role="tab"
                  aria-selected={preferences.codeFontSize === sz}
                  className="vl-segmented-tab"
                  onClick={() => void onUpdatePreferences({ codeFontSize: sz })}
                >
                  <span>{sz}px</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>

      <section className="vl-settings-section">
        <header>
          <h3>输入与快捷键</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">发送消息快捷键</div>
              <p>
                {preferences.enterKeyMode === "cmd_enter"
                  ? "按 Enter 换行。"
                  : "按 Shift+Enter 换行。"}
              </p>
            </div>
            <div className="vl-segmented" role="tablist" aria-label="发送快捷键">
              <button
                type="button"
                role="tab"
                aria-selected={preferences.enterKeyMode === "enter"}
                className="vl-segmented-tab"
                onClick={() => void onUpdatePreferences({ enterKeyMode: "enter" })}
              >
                <span>Enter 发送</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={preferences.enterKeyMode === "cmd_enter"}
                className="vl-segmented-tab"
                onClick={() => void onUpdatePreferences({ enterKeyMode: "cmd_enter" })}
              >
                <span>⌘+Enter 发送</span>
              </button>
            </div>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">快速收集独立浮窗快捷键</div>
              <p>任意应用前台按下即可唤起独立悬浮窗，丢入想法、截图或本地文件；原件按天留在本机，后台静默整理入脉络。</p>
            </div>
            <div className="vl-segmented" role="tablist" aria-label="快速收集独立浮窗快捷键">
              {[
                { label: "⌥Space", value: "Alt+Space" },
                { label: "⌘⇧Space", value: "CommandOrControl+Shift+Space" },
                { label: "关闭", value: null },
              ].map((opt) => (
                <button
                  key={opt.label}
                  type="button"
                  role="tab"
                  aria-selected={(preferences.globalShortcut ?? null) === opt.value}
                  className="vl-segmented-tab"
                  onClick={() => void onUpdatePreferences({ globalShortcut: opt.value })
                    .then(() => onNotice?.(null))
                    .catch((err) => onNotice?.(formatIpcError(err, "快捷键设置失败")))}
                >
                  <span>{opt.label}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="vl-settings-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 8 }}>
            <div className="vl-setting-label">桌面快捷键速查</div>
            <div className="vl-shortcut-grid">
              {SHORTCUT_CHEATSHEET.map((item) => (
                <div className="vl-shortcut-item" key={item.label}>
                  <span>{item.label}</span>
                  <kbd>{item.keys}</kbd>
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>

      <section className="vl-settings-section">
        <header>
          <h3>本地项目与存储</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">当前本地项目</div>
              <p>
                {project ? (
                  <>
                    {project.name} · <span style={{ fontFamily: "var(--mono)" }}>{project.path}</span>
                  </>
                ) : (
                  "尚未选择项目文件夹。"
                )}
              </p>
            </div>
            {onPickProject && (
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={() => void onPickProject()}
              >
                <FolderOpen size={12} />
                <span>{project ? "切换项目" : "选择项目"}</span>
              </button>
            )}
          </div>
          <div className="vl-settings-row">
            <div className="vl-setting-label">应用数据目录</div>
            <button
              type="button"
              className="btn-ghost btn-sm"
              onClick={() => void window.veloom.settings.openDataDir()}
            >
              <ExternalLink size={12} />
              <span>打开目录</span>
            </button>
          </div>

          {onOpenUsage && (
            <div className="vl-settings-row">
              <div>
                <div className="vl-setting-label">官方 CLI 状态与用量统计</div>
              </div>
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={onOpenUsage}
              >
                <BarChart3 size={12} />
                <span>查看用量</span>
              </button>
            </div>
          )}
        </div>
      </section>

      <section className="vl-settings-section">
        <header>
          <h3>数据安全、脱敏备份与诊断</h3>
          <p>备份会移除连接器凭据、私有日历订阅地址和技能配置中的密钥字段。诊断报告会隐藏凭据信息。</p>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">脱敏备份与恢复</div>
              <p>备份包含配置、项目目录映射、脉络知识库、定时规则与自定义技能。在新设备上恢复后，请重新配置凭据和私有日历订阅。</p>
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={() => {
                  void window.veloom.settings.exportBackup().then((res) => {
                    if (res.canceled) return;
                    const omitted = "omittedCount" in res && typeof res.omittedCount === "number" && res.omittedCount > 0
                      ? `，跳过 ${res.omittedCount} 个凭据文件或链接，详见包内清单` : "";
                    onNotice?.(res.ok ? `已导出备份（${res.fileCount ?? 0} 个文件${omitted}）` : res.error || "导出失败");
                  }).catch(() => onNotice?.("导出备份失败，请重试"));
                }}
              >
                <Archive size={12} />
                <span>导出备份</span>
              </button>
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={() => {
                  void window.veloom.settings.restoreBackup().then((res) => {
                    if (res.canceled) return;
                    onNotice?.(
                      res.ok
                        ? `已从备份恢复 ${res.restoredFiles ?? 0} 个文件，建议重启应用确保全部配置生效。`
                        : res.error || "恢复失败"
                    );
                  }).catch(() => onNotice?.("恢复失败，请重新选择有效的备份文件"));
                }}
              >
                <RotateCcw size={12} />
                <span>从备份恢复</span>
              </button>
            </div>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">一键导出脱敏诊断报告</div>
              <p>遇到引擎或连接器异常时，可导出不含任何密钥与密码的诊断日志用于排查。</p>
            </div>
            <button
              type="button"
              className="btn-ghost btn-sm"
              onClick={() => {
                void window.veloom.settings.exportDiagnostics().then((res) => {
                  if (res.canceled) return;
                  onNotice?.(res.ok ? "已导出脱敏诊断报告 (.md)" : res.error || "导出失败");
                }).catch(() => onNotice?.("导出诊断报告失败，请重试"));
              }}
            >
              <FileWarning size={12} />
              <span>导出诊断报告</span>
            </button>
          </div>

          {onReopenOnboarding && (
            <div className="vl-settings-row">
              <div>
                <div className="vl-setting-label">首次使用 3 步快速引导</div>
                <p>重新打开 AI 引擎、本地工作空间与个人脉络身份卡配置向导。</p>
              </div>
              <button type="button" className="btn-ghost btn-sm" onClick={onReopenOnboarding}>
                <Sparkles size={12} />
                <span>打开引导</span>
              </button>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
