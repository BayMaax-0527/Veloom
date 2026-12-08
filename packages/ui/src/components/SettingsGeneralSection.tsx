import React, { useCallback, useEffect, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import { useDebouncedAutoSave } from "./AutoSaveRegistry.js";
import {
  Activity,
  Archive,
  BarChart3,
  ExternalLink,
  FileWarning,
  FolderOpen,
  Keyboard,
  Loader2,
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

function formatAcceleratorLabel(accel: string | null | undefined): string {
  if (!accel) return "已关闭";
  return accel
    .replaceAll("CommandOrControl", "⌘")
    .replaceAll("Command", "⌘")
    .replaceAll("Control", "⌃")
    .replaceAll("Alt", "⌥")
    .replaceAll("Option", "⌥")
    .replaceAll("Shift", "⇧")
    .replaceAll("Space", "Space")
    .replaceAll("+", " ");
}

function eventToElectronAccelerator(event: KeyboardEvent): string | null {
  const mods: string[] = [];
  if (event.metaKey) mods.push("CommandOrControl");
  else if (event.ctrlKey) mods.push("Control");
  if (event.altKey) mods.push("Alt");
  if (event.shiftKey) mods.push("Shift");
  if (mods.length === 0) return null;

  const code = event.code;
  const ignored = new Set([
    "MetaLeft",
    "MetaRight",
    "ControlLeft",
    "ControlRight",
    "AltLeft",
    "AltRight",
    "ShiftLeft",
    "ShiftRight",
  ]);
  if (ignored.has(code)) return null;

  let mainKey = "";
  if (code === "Space") mainKey = "Space";
  else if (/^Key([A-Z])$/.test(code)) mainKey = code.slice(3);
  else if (/^Digit([0-9])$/.test(code)) mainKey = code.slice(5);
  else if (/^F([1-9]|1[0-2])$/.test(code)) mainKey = code;
  else if (["Minus", "Equal", "BracketLeft", "BracketRight", "Backslash", "Semicolon", "Quote", "Comma", "Period", "Slash", "Backquote"].includes(code)) {
    const map: Record<string, string> = {
      Minus: "-",
      Equal: "=",
      BracketLeft: "[",
      BracketRight: "]",
      Backslash: "\\",
      Semicolon: ";",
      Quote: "'",
      Comma: ",",
      Period: ".",
      Slash: "/",
      Backquote: "`",
    };
    mainKey = map[code] ?? "";
  }
  if (!mainKey) return null;
  return [...mods, mainKey].join("+");
}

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
  const [recordingShortcut, setRecordingShortcut] = useState(false);
  const [proxyEnabled, setProxyEnabled] = useState(Boolean(preferences.networkProxy?.enabled));
  const [proxyUrl, setProxyUrl] = useState(preferences.networkProxy?.url ?? "");
  const [proxyBypass, setProxyBypass] = useState(
    preferences.networkProxy?.bypass ?? "localhost,127.0.0.1,::1"
  );
  const [testingProxy, setTestingProxy] = useState(false);
  const [proxyTestMsg, setProxyTestMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    setProxyEnabled(Boolean(preferences.networkProxy?.enabled));
    setProxyUrl(preferences.networkProxy?.url ?? "");
    setProxyBypass(preferences.networkProxy?.bypass ?? "localhost,127.0.0.1,::1");
  }, [preferences.networkProxy?.enabled, preferences.networkProxy?.url, preferences.networkProxy?.bypass]);

  useEffect(() => {
    if (!recordingShortcut) return;
    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        setRecordingShortcut(false);
        return;
      }
      const accel = eventToElectronAccelerator(event);
      if (!accel) return;
      setRecordingShortcut(false);
      void onUpdatePreferences({ globalShortcut: accel })
        .then(() => onNotice?.(`已将快速收集快捷键更新为 ${formatAcceleratorLabel(accel)}`))
        .catch((err) => onNotice?.(formatIpcError(err, "快捷键注册失败，可能已被其他应用占用")));
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [recordingShortcut, onUpdatePreferences, onNotice]);

  const persistProxy = useCallback(
    async (nextEnabled = proxyEnabled, silent = false) => {
      setProxyTestMsg(null);
      const trimmed = proxyUrl.trim();
      const nextBypass = proxyBypass.trim() || "localhost,127.0.0.1,::1";
      if (nextEnabled && !trimmed) {
        if (!silent) {
          setProxyTestMsg({ ok: false, text: "启用代理前请先填写代理地址（如 http://127.0.0.1:7890）" });
        }
        return;
      }
      try {
        await onUpdatePreferences({
          networkProxy: {
            enabled: nextEnabled && Boolean(trimmed),
            url: trimmed,
            bypass: nextBypass,
          },
        });
        if (!silent) {
          onNotice?.(nextEnabled && trimmed ? `已启用网络代理：${trimmed}` : "已关闭自定义代理（恢复跟随系统网络）");
        }
      } catch (err) {
        onNotice?.(formatIpcError(err, "保存代理配置失败"));
      }
    },
    [proxyEnabled, proxyUrl, proxyBypass, onUpdatePreferences, onNotice]
  );

  const proxyDirty =
    proxyUrl.trim() !== (preferences.networkProxy?.url ?? "").trim() ||
    (proxyBypass.trim() || "localhost,127.0.0.1,::1") !==
      (preferences.networkProxy?.bypass ?? "localhost,127.0.0.1,::1");

  const { flushNow: flushProxySave } = useDebouncedAutoSave({
    dirty: proxyDirty,
    changeKey: `${proxyEnabled}|${proxyUrl}|${proxyBypass}`,
    delayMs: 650,
    onSave: () => persistProxy(proxyEnabled, true),
  });

  async function handleSaveProxy(nextEnabled = proxyEnabled) {
    await persistProxy(nextEnabled, false);
  }

  async function handleTestProxy() {
    setTestingProxy(true);
    setProxyTestMsg(null);
    try {
      const res = await window.veloom.settings.testProxy(proxyUrl);
      setProxyTestMsg({
        ok: res.ok,
        text: res.ok ? `代理端口已连通（${res.latencyMs}ms）` : res.error || "连接失败",
      });
    } catch (err) {
      setProxyTestMsg({ ok: false, text: formatIpcError(err, "测试失败") });
    } finally {
      setTestingProxy(false);
    }
  }

  const shortcutPresets = new Set(["Alt+Space", "CommandOrControl+Shift+Space", null]);
  const isCustomShortcut =
    Boolean(preferences.globalShortcut) && !shortcutPresets.has(preferences.globalShortcut ?? null);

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
              <div className="vl-setting-label">新对话默认开启「脉络」</div>
              <p>开启后，每次新建对话默认自动查阅个人脉络并在结束后静默沉淀新增要点。</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label="新对话默认开启脉络"
              checked={Boolean(preferences.defaultLoomReferenceEnabled)}
              onCheckedChange={(checked) =>
                void onUpdatePreferences({ defaultLoomReferenceEnabled: checked })
              }
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">快速收集独立浮窗快捷键</div>
              <p>
                当前：{formatAcceleratorLabel(preferences.globalShortcut)} · 任意应用前台按下即可唤起浮窗，原件按天留在本机。
              </p>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>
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
                    aria-selected={!recordingShortcut && (preferences.globalShortcut ?? null) === opt.value}
                    className="vl-segmented-tab"
                    onClick={() => {
                      setRecordingShortcut(false);
                      void onUpdatePreferences({ globalShortcut: opt.value })
                        .then(() => onNotice?.(null))
                        .catch((err) => onNotice?.(formatIpcError(err, "快捷键设置失败")));
                    }}
                  >
                    <span>{opt.label}</span>
                  </button>
                ))}
              </div>
              <button
                type="button"
                className={`btn-ghost btn-sm${recordingShortcut || isCustomShortcut ? " is-active-recording" : ""}`}
                onClick={() => setRecordingShortcut((v) => !v)}
              >
                <Keyboard size={12} />
                <span>
                  {recordingShortcut
                    ? "请按下组合键… (Esc 取消)"
                    : isCustomShortcut
                      ? `自定义 · ${formatAcceleratorLabel(preferences.globalShortcut)}`
                      : "自定义录制"}
                </span>
              </button>
            </div>
          </div>

          <div className="vl-settings-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 8 }}>
            <div className="vl-setting-label">桌面快捷键速查</div>
            <div className="vl-shortcut-grid">
              {SHORTCUT_CHEATSHEET.map((item) => (
                <div className="vl-shortcut-item" key={item.label}>
                  <span>{item.label}</span>
                  <kbd>
                    {item.label === "快速收集独立浮窗"
                      ? formatAcceleratorLabel(preferences.globalShortcut)
                      : item.keys}
                  </kbd>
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
          <h3>网络代理</h3>
          <p>用于直连 API、远程 MCP 与插件库访问；关闭时默认跟随系统网络设置。</p>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">启用应用内网络代理</div>
              <p>支持 HTTP / HTTPS / SOCKS5 代理地址，同步透传给本机 CLI 与远程请求。</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label="启用应用内网络代理"
              checked={proxyEnabled}
              onCheckedChange={(checked) => {
                setProxyEnabled(checked);
                if (!checked || proxyUrl.trim()) {
                  void handleSaveProxy(checked);
                }
              }}
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          <div className="vl-settings-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 8 }}>
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <input
                type="text"
                className="text-input"
                aria-label="代理地址"
                placeholder="例如：http://127.0.0.1:7890 或 socks5://127.0.0.1:1080"
                style={{ flex: "1 1 240px" }}
                value={proxyUrl}
                onChange={(e) => setProxyUrl(e.target.value)}
                onBlur={() => void flushProxySave()}
              />
              <button
                type="button"
                className="btn-ghost btn-sm"
                disabled={testingProxy || !proxyUrl.trim()}
                onClick={() => void handleTestProxy()}
              >
                {testingProxy ? <Loader2 size={12} className="spin" /> : <Activity size={12} />}
                <span>测试连通</span>
              </button>
            </div>
            <input
              type="text"
              className="text-input"
              aria-label="不走代理的主机列表"
              placeholder="绕过列表（逗号分隔）：localhost,127.0.0.1,::1"
              value={proxyBypass}
              onChange={(e) => setProxyBypass(e.target.value)}
              onBlur={() => void flushProxySave()}
            />
            {proxyTestMsg && (
              <div
                role="status"
                style={{
                  fontSize: 12,
                  color: proxyTestMsg.ok ? "var(--vl-accent-green, #16a34a)" : "var(--vl-danger, #dc2626)",
                }}
              >
                {proxyTestMsg.text}
              </div>
            )}
          </div>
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
