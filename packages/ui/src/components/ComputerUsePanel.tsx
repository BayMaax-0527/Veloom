import {
  COMPUTER_USE_PLUGIN_ID,
  type ComputerUsePermissionLight,
  type ComputerUseRoutePolicy,
  type ComputerUseStatusSnapshot,
} from "@veloom/shared";
import {
  Copy,
  Download,
  ExternalLink,
  FolderSearch,
  MonitorCog,
  OctagonX,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useVeloomClient } from "../services/VeloomClient.js";
import styles from "./ComputerUsePanel.module.css";

export interface ComputerUsePanelProps {
  mode: "plugin" | "security";
  onNotice?: (text: string, kind?: "info" | "error") => void;
}

const ROUTE_OPTIONS: ReadonlyArray<{
  value: ComputerUseRoutePolicy;
  label: string;
  desc: string;
}> = [
  {
    value: "auto",
    label: "自动嗅探并退让（默认）",
    desc: "Direct API 全量启用；ACP CLI 若已内置原生 CUA 自动退让，否则自动补位",
  },
  {
    value: "direct_only",
    label: "仅 Direct API 模式启用",
    desc: "不为外部 ACP CLI 注入统一桌面操控插件",
  },
  {
    value: "force_inject",
    label: "强制注入统一插件",
    desc: "无论宿主 CLI 是否存在原生能力，均通过 Veloom 协议层审批桥注入",
  },
];

function lightLabel(light: ComputerUsePermissionLight): { text: string; cls: string } {
  if (light === "granted") return { text: "已授权", cls: styles.dotOk };
  if (light === "denied") return { text: "未授权", cls: styles.dotWarn };
  if (light === "unsupported") return { text: "当前系统无需单独配置", cls: styles.dotNeutral };
  return { text: "待检测", cls: styles.dotNeutral };
}

export function ComputerUsePanel({ mode, onNotice }: ComputerUsePanelProps) {
  const client = useVeloomClient();
  const [status, setStatus] = useState<ComputerUseStatusSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const next = await client.computerUse.getStatus();
      setStatus(next);
    } catch {
      // ignore if unavailable in detached preview
    } finally {
      setLoading(false);
    }
  }, [client.computerUse]);

  useEffect(() => {
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh]);

  async function handleRoutePolicy(nextPolicy: ComputerUseRoutePolicy) {
    if (busy || !status || status.routePolicy === nextPolicy) return;
    setBusy(true);
    try {
      const next = await client.computerUse.setRoutePolicy(nextPolicy);
      setStatus(next);
      onNotice?.("已更新桌面操控路由策略");
    } catch {
      onNotice?.("更新路由策略失败", "error");
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveRule(appKey: string, appName: string) {
    if (busy) return;
    setBusy(true);
    try {
      const next = await client.computerUse.removeAppRule(appKey);
      setStatus(next);
      onNotice?.(`已撤销「${appName}」的桌面操控授权`);
    } catch {
      onNotice?.("撤销授权失败", "error");
    } finally {
      setBusy(false);
    }
  }

  async function handleInstallRuntime() {
    if (busy) return;
    setBusy(true);
    try {
      const res = await client.computerUse.installRuntime();
      setStatus(res.status);
      if (res.ok) {
        onNotice?.("独立运行时 @deepseek-ai/dsh 已安装就绪（无需安装 DSH 桌面端）");
      } else {
        onNotice?.(res.error || "独立运行时安装失败，请检查本机 npm 与网络", "error");
      }
    } catch (err) {
      onNotice?.(err instanceof Error ? err.message : "独立运行时安装失败", "error");
    } finally {
      setBusy(false);
    }
  }

  async function handleOpenPermission(kind: "accessibility" | "screen") {
    if (busy) return;
    setBusy(true);
    try {
      const res = await client.computerUse.openPermissionSettings(kind);
      if (res.copiedPath) {
        onNotice?.(
          "已打开系统设置并复制 DSH Computer Use.app 路径：点列表左下角「+」→ 按 ⌘⇧G → ⌘V 粘贴选中即可"
        );
      }
    } catch {
      onNotice?.("打开系统权限设置失败，请手动前往系统设置检查", "error");
    } finally {
      setBusy(false);
    }
  }

  async function handleCopyHelperPath() {
    const target = status?.helperAppPath;
    if (!target) return;
    try {
      await navigator.clipboard.writeText(target);
      onNotice?.("已复制 DSH Computer Use.app 路径，可在系统设置「+」弹窗按 ⌘⇧G 粘贴定位");
    } catch {
      onNotice?.("复制路径失败，请点击「在访达中定位」查看", "error");
    }
  }

  async function handleEmergencyStop() {
    if (busy) return;
    setBusy(true);
    try {
      const res = await client.computerUse.emergencyStop();
      onNotice?.(
        res.abortedCount > 0 ? `已紧急停止 ${res.abortedCount} 个桌面操控会话` : "当前无活跃桌面操控会话"
      );
      await refresh();
    } catch {
      onNotice?.("紧急停止请求失败，请直接按全局快捷键中断", "error");
    } finally {
      setBusy(false);
    }
  }

  if (loading && mode === "security") return null;
  if (mode === "security" && (!status || (!status.installed && status.appRules.length === 0))) {
    return null;
  }

  if (mode === "security" && status) {
    return (
      <section className="vl-settings-section" aria-label="桌面自动操控应用授权">
        <header>
          <h3>桌面自动操控（Computer Use）应用权限</h3>
        </header>
        <div className="vl-settings-list">
          <div className={styles.securityWrap}>
            <div className={styles.securityNote}>
              <ShieldCheck size={14} />
              <span>
                已硬隔离 Veloom 自身、密码管理器与定时任务；随时按{" "}
                {status.platform === "darwin" ? "⌘⇧Esc" : "Ctrl+Shift+Esc"} 紧急停机。
              </span>
            </div>
            {status.appRules.length === 0 ? (
              <div className={styles.empty}>暂无已记住的桌面应用授权（每次访问应用均会先向你确认）。</div>
            ) : (
              <div className={styles.ruleList}>
                {status.appRules.map((rule) => (
                  <div key={rule.appKey} className={styles.ruleRow}>
                    <div className={styles.ruleInfo}>
                      <span className={styles.ruleName}>{rule.appName}</span>
                      <span className={styles.ruleBadge}>
                        {rule.decision === "always_allow" ? "已允许" : "已禁止"}
                      </span>
                    </div>
                    <button
                      type="button"
                      className={styles.ghostBtn}
                      disabled={busy}
                      onClick={() => void handleRemoveRule(rule.appKey, rule.appName)}
                    >
                      <Trash2 size={13} />
                      <span>撤销</span>
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </section>
    );
  }

  const accLight = lightLabel(status?.accessibility ?? "unknown");
  const screenLight = lightLabel(status?.screenRecording ?? "unknown");
  const isMac = (status?.platform ?? "darwin") === "darwin";

  return (
    <div className={styles.panel} data-cua-plugin-id={COMPUTER_USE_PLUGIN_ID}>
      <div className={styles.card}>
        <div className={styles.cardHead}>
          <div className={styles.titleRow}>
            <MonitorCog size={15} />
            <strong>后端驱动与合规隔离</strong>
          </div>
          <div className={styles.headActions}>
            {status?.activeKillSwitch && (
              <button
                type="button"
                className={styles.dangerBtn}
                disabled={busy}
                onClick={() => void handleEmergencyStop()}
              >
                <OctagonX size={13} />
                <span>紧急停止</span>
              </button>
            )}
            <button type="button" className={styles.ghostBtn} disabled={busy} onClick={() => void refresh()}>
              <RefreshCw size={13} />
              <span>重新检测</span>
            </button>
          </div>
        </div>
        <div className={styles.kvList}>
          <div className={styles.kvRow}>
            <span>首选后端</span>
            <strong>{status?.backendLabel ?? "@deepseek-ai/dsh (dsh --profile cua-mcp · MIT)"}</strong>
          </div>
          <div className={styles.kvRow}>
            <span>本机状态</span>
            <strong>
              {status?.cliPath
                ? status.versionOk
                  ? `已就绪 · v${status.cliVersion}`
                  : `版本过低（当前 ${status.cliVersion ?? "未知"}，需要 ≥ ${status.minVersion}）`
                : "未检测到 dsh（可一键安装独立 @deepseek-ai/dsh，无需安装 DSH 桌面端）"}
            </strong>
          </div>
          {status?.dataDirRoot && (
            <div className={styles.kvRow}>
              <span>隔离目录</span>
              <code className={styles.codePath}>{status.dataDirRoot}</code>
            </div>
          )}
        </div>
        {(!status?.cliPath || !status.versionOk) && (
          <div className={styles.actionsRow}>
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={busy}
              onClick={() => void handleInstallRuntime()}
            >
              <Download size={13} />
              <span>{busy ? "正在安装独立运行时…" : "一键安装独立运行时（无需装 DSH 桌面端）"}</span>
            </button>
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={busy}
              onClick={() =>
                void client.files.openExternalUrl(
                  status?.officialDownloadUrl || "https://github.com/deepseek-ai/deepseek-harness"
                )
              }
            >
              <ExternalLink size={13} />
              <span>官方仓库</span>
            </button>
          </div>
        )}
      </div>

      {isMac && (
        <div className={styles.card}>
          <div className={styles.cardHead}>
            <div className={styles.titleRow}>
              <ShieldAlert size={15} />
              <strong>macOS 系统权限引导（DSH Computer Use.app）</strong>
            </div>
            <span className={styles.mutedHint}>返回窗口后自动复检</span>
          </div>
          <div className={styles.mutedHint}>
            点击「去授权」将自动打开系统设置并复制 DSH Computer Use.app 路径：在列表左下角点「+」→ 按 ⌘⇧G → ⌘V
            粘贴 → 回车选中并点「打开」即可。
          </div>
          <div className={styles.lightGrid}>
            <div className={styles.lightItem}>
              <span className={`${styles.dot} ${accLight.cls}`} />
              <div className={styles.lightText}>
                <strong>辅助功能（系统与 App 保护覆盖）</strong>
                <span>{accLight.text}</span>
              </div>
              <button
                type="button"
                className={status?.accessibility === "granted" ? styles.ghostBtn : styles.primaryBtn}
                disabled={busy || !status?.helperAppPath}
                onClick={() => void handleOpenPermission("accessibility")}
              >
                {status?.accessibility === "granted" ? "打开设置" : "去授权"}
              </button>
            </div>
            <div className={styles.lightItem}>
              <span className={`${styles.dot} ${screenLight.cls}`} />
              <div className={styles.lightText}>
                <strong>屏幕录制（Screen Recording）</strong>
                <span>{screenLight.text}</span>
              </div>
              <button
                type="button"
                className={status?.screenRecording === "granted" ? styles.ghostBtn : styles.primaryBtn}
                disabled={busy || !status?.helperAppPath}
                onClick={() => void handleOpenPermission("screen")}
              >
                {status?.screenRecording === "granted" ? "打开设置" : "去授权"}
              </button>
            </div>
          </div>
          <div className={styles.actionsRow}>
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={!status?.helperAppPath}
              onClick={() => void handleCopyHelperPath()}
            >
              <Copy size={13} />
              <span>复制 Helper 路径</span>
            </button>
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={!status?.helperAppPath && !status?.cliPath}
              onClick={() => void client.computerUse.revealHelper()}
            >
              <FolderSearch size={13} />
              <span>在访达中定位 DSH Computer Use.app</span>
            </button>
          </div>
        </div>
      )}

      <div className={styles.card}>
        <div className={styles.cardHead}>
          <div className={styles.titleRow}>
            <ShieldCheck size={15} />
            <strong>多引擎退让与路由策略</strong>
          </div>
        </div>
        <div className={styles.radioList} role="radiogroup" aria-label="原生 CUA 路由策略">
          {ROUTE_OPTIONS.map((opt) => {
            const active = (status?.routePolicy ?? "auto") === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={busy}
                className={`${styles.radioItem}${active ? ` ${styles.radioItemActive}` : ""}`}
                onClick={() => void handleRoutePolicy(opt.value)}
              >
                <span className={styles.radioLabel}>{opt.label}</span>
                <span className={styles.radioDesc}>{opt.desc}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className={styles.card}>
        <div className={styles.cardHead}>
          <div className={styles.titleRow}>
            <ShieldCheck size={15} />
            <strong>已授权桌面应用（随时可撤销）</strong>
          </div>
          <span className={styles.mutedHint}>急停热键：{isMac ? "⌘⇧Esc" : "Ctrl+Shift+Esc"}</span>
        </div>
        {!status?.appRules.length ? (
          <div className={styles.empty}>
            尚未保存任何常驻应用白名单。首次操控目标应用时会在对话流内原地向你确认。
          </div>
        ) : (
          <div className={styles.ruleList}>
            {status.appRules.map((rule) => (
              <div key={rule.appKey} className={styles.ruleRow}>
                <div className={styles.ruleInfo}>
                  <span className={styles.ruleName}>{rule.appName}</span>
                  <span className={styles.ruleBadge}>
                    {rule.decision === "always_allow" ? "已允许" : "已禁止"}
                  </span>
                </div>
                <button
                  type="button"
                  className={styles.ghostBtn}
                  disabled={busy}
                  onClick={() => void handleRemoveRule(rule.appKey, rule.appName)}
                >
                  <Trash2 size={13} />
                  <span>撤销</span>
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
