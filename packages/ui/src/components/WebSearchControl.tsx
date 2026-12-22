import type {
  ProviderId,
  WebSearchApprovalMode,
  WebSearchStatusSnapshot,
  WebSearchTurnRequest,
} from "@veloom/shared/Types.js";
import { WEB_SEARCH_OFF_NOTICE } from "@veloom/shared/WebSearchTypes.js";
import { AlertTriangle, Check, Globe, Settings, ShieldCheck, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import styles from "./WebSearchControl.module.css";

export interface WebSearchControlProps {
  sessionId: string;
  projectId: string | null;
  providerId: ProviderId;
  modelId?: string | null;
  value: WebSearchTurnRequest;
  onChange: (next: WebSearchTurnRequest) => void;
  disabled?: boolean;
  compact?: boolean;
  align?: "left" | "right";
  onOpenSettings?: () => void;
}

export function WebSearchControl({
  sessionId,
  projectId,
  providerId,
  modelId = null,
  value,
  onChange,
  disabled = false,
  compact = false,
  align = "left",
  onOpenSettings,
}: WebSearchControlProps) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<WebSearchStatusSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState(false);
  const [localOnlyChecked, setLocalOnlyChecked] = useState(Boolean(value.confirmedLocalOnlyPublicQuery));
  const [confirmedOnceSessionKey, setConfirmedOnceSessionKey] = useState<string | null>(null);
  const [revoking, setRevoking] = useState(false);
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const manualOffScopeRef = useRef<string | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const valueRef = useRef(value);
  valueRef.current = value;

  const scopeKey = `${sessionId}|${projectId ?? ""}|${providerId}|${modelId ?? ""}`;
  const isLoomiScope = sessionId.startsWith("loomi:") || sessionId.startsWith("loomi-web:");

  const refreshStatus = useCallback(async () => {
    const client = tryGetVeloomClient();
    if (!client?.webSearch?.getStatus || (!projectId && !isLoomiScope)) {
      setStatus(null);
      return;
    }
    setLoading(true);
    try {
      const next = await client.webSearch.getStatus({
        sessionId: sessionId || "draft",
        projectId: projectId || "",
        providerId,
        modelId: modelId ?? null,
      });
      setStatus(next);
      if (
        next.sessionGrant &&
        !next.localOnlyMaterial &&
        !valueRef.current.enabled &&
        manualOffScopeRef.current !== scopeKey
      ) {
        onChangeRef.current({
          ...valueRef.current,
          enabled: true,
          approvalMode: "session",
          preferredServiceId: next.sessionGrant.serviceId,
        });
      }
    } catch {
      // ignore transient status probe failure
    } finally {
      setLoading(false);
    }
  }, [sessionId, projectId, isLoomiScope, providerId, modelId, scopeKey]);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  useEffect(() => {
    if (open) {
      void refreshStatus();
    }
  }, [open, refreshStatus]);

  const prevScopeKeyRef = useRef(scopeKey);
  useEffect(() => {
    if (prevScopeKeyRef.current !== scopeKey) {
      prevScopeKeyRef.current = scopeKey;
      setPendingConfirm(false);
    }
    setLocalOnlyChecked(Boolean(value.confirmedLocalOnlyPublicQuery));
  }, [scopeKey, value.confirmedLocalOnlyPublicQuery]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (event: MouseEvent) => {
      if (anchorRef.current && !anchorRef.current.contains(event.target as Node)) {
        setOpen(false);
        setPendingConfirm(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        setPendingConfirm(false);
      }
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const availableServices = (status?.services ?? []).filter((item) => item.available);
  const selectedService =
    availableServices.find((item) => item.id === value.preferredServiceId) ??
    status?.activeService ??
    availableServices[0] ??
    null;

  const isAcp = Boolean(status?.isAcpEngine);
  const isForced = Boolean(status?.forcedSearchModelWarning);
  const isLocalOnly = Boolean(status?.localOnlyMaterial);

  function resolveDefaultApprovalMode(svc: typeof selectedService): WebSearchApprovalMode | undefined {
    if (isLocalOnly) return "per_call";
    if (svc && !svc.queryPreviewable) {
      return value.approvalMode === "session" ? "session" : undefined;
    }
    return value.approvalMode ?? "per_call";
  }

  function requestToggleEnable() {
    if (value.enabled) {
      manualOffScopeRef.current = scopeKey;
      setPendingConfirm(false);
      onChange({
        ...value,
        enabled: false,
        confirmedLocalOnlyPublicQuery: false,
      });
      return;
    }
    if (confirmedOnceSessionKey !== scopeKey || isLocalOnly) {
      setLocalOnlyChecked(false);
      setPendingConfirm(true);
      return;
    }
    manualOffScopeRef.current = null;
    onChange({
      ...value,
      enabled: true,
      approvalMode: resolveDefaultApprovalMode(selectedService),
      preferredServiceId: value.preferredServiceId ?? selectedService?.id,
    });
  }

  function confirmEnableSearch() {
    if (isLocalOnly && !localOnlyChecked) return;
    manualOffScopeRef.current = null;
    setConfirmedOnceSessionKey(scopeKey);
    setPendingConfirm(false);
    onChange({
      ...value,
      enabled: true,
      approvalMode: resolveDefaultApprovalMode(selectedService),
      preferredServiceId: value.preferredServiceId ?? selectedService?.id,
      confirmedLocalOnlyPublicQuery: isLocalOnly ? true : undefined,
    });
  }

  async function handleRevokeGrant() {
    const client = tryGetVeloomClient();
    if (!client?.webSearch?.revokeSession) return;
    setRevoking(true);
    try {
      await client.webSearch.revokeSession({ sessionId, projectId: projectId ?? undefined });
      manualOffScopeRef.current = scopeKey;
      onChange({
        ...value,
        enabled: false,
        approvalMode: undefined,
        confirmedLocalOnlyPublicQuery: false,
      });
      await refreshStatus();
    } finally {
      setRevoking(false);
    }
  }

  function handleSelectApprovalMode(mode: WebSearchApprovalMode | undefined) {
    if (isLocalOnly && mode === "session") return;
    if (mode === "per_call" && selectedService && !selectedService.queryPreviewable) return;
    onChange({ ...value, approvalMode: mode });
  }

  const triggerClass = [
    styles.trigger,
    compact ? styles.triggerCompact : "",
    isForced ? styles.triggerWarn : value.enabled && !isAcp ? styles.triggerActive : "",
  ]
    .filter(Boolean)
    .join(" ");

  const triggerLabel = isAcp
    ? "搜索（CLI 自控）"
    : isForced
      ? "模型自带搜索"
      : value.enabled
        ? "本轮允许搜索"
        : "联网搜索";

  return (
    <div className={styles.anchor} ref={anchorRef}>
      <button
        type="button"
        className={triggerClass}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={triggerLabel}
        title={
          isAcp
            ? (status?.acpCapabilityNote ?? "本机 CLI 引擎自行决定是否访问外部工具与网络")
            : value.enabled
              ? `已开启本轮联网搜索${selectedService ? ` · ${selectedService.label}` : ""}`
              : WEB_SEARCH_OFF_NOTICE
        }
        onClick={() => setOpen((prev) => !prev)}
      >
        <Globe size={13} />
        <span>{triggerLabel}</span>
      </button>

      {open && (
        <div
          className={`${styles.popover}${align === "right" ? ` ${styles.popoverRight}` : ""}`}
          role="dialog"
          aria-label="联网搜索设置"
        >
          <div className={styles.head}>
            <span className={styles.title}>
              <Globe size={14} />
              <span>公开资料联网搜索</span>
            </span>
            <button
              type="button"
              className={styles.closeBtn}
              aria-label="关闭联网搜索面板"
              onClick={() => {
                setOpen(false);
                setPendingConfirm(false);
              }}
            >
              <X size={14} />
            </button>
          </div>

          {isAcp ? (
            <div className={styles.warnBox} role="status">
              <AlertTriangle size={14} />
              <span>
                {status?.acpCapabilityNote ??
                  "当前使用本机 CLI (ACP) 引擎。Veloom 不提供误导性的统一断网开关，搜索与外网能力以对应 CLI 自身策略为准。"}
              </span>
            </div>
          ) : (
            <>
              {isForced && status?.forcedSearchModelWarning && (
                <div className={styles.warnBox} role="status">
                  <AlertTriangle size={14} />
                  <span>{status.forcedSearchModelWarning}</span>
                </div>
              )}

              {status?.canControlSearch !== false && (
                <div className={styles.toggleRow}>
                  <div className={styles.toggleCopy}>
                    <span className={styles.toggleLabel}>本轮允许搜索</span>
                    <span className={styles.toggleSub}>
                      {value.enabled
                        ? selectedService
                          ? `当前渠道：${selectedService.label}`
                          : "已开启，请先选择或配置搜索源"
                        : "默认关闭，仅对明确允许的轮次生效"}
                    </span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={value.enabled}
                    aria-label="本轮允许搜索"
                    className={`${styles.switchBtn}${value.enabled ? ` ${styles.switchBtnActive}` : ""}`}
                    onClick={requestToggleEnable}
                  >
                    {value.enabled ? "已开启" : "已关闭"}
                  </button>
                </div>
              )}

              {!value.enabled && !pendingConfirm && (
                <div className={styles.notice} role="status">
                  {status?.offNotice ?? WEB_SEARCH_OFF_NOTICE}
                </div>
              )}

              {pendingConfirm && (
                <div className={styles.confirmBox} role="region" aria-label="确认开启本轮搜索">
                  <strong>确认本轮允许检索公开资料？</strong>
                  <div className={styles.confirmMeta}>
                    <span>搜索服务：{selectedService ? selectedService.label : "尚未配置可用搜索源"}</span>
                    <span>
                      查询可见性：
                      {selectedService?.queryPreviewable
                        ? "发送前可在确认卡中预览实际查询词"
                        : "由所选云端模型原生发起，发送前无法逐条拦截查询词"}
                    </span>
                    {selectedService?.costNote && <span>计费说明：{selectedService.costNote}</span>}
                  </div>
                  {isLocalOnly && (
                    <label className={styles.checkRow}>
                      <input
                        type="checkbox"
                        checked={localOnlyChecked}
                        onChange={(e) => setLocalOnlyChecked(e.target.checked)}
                      />
                      <span>
                        当前项目含「仅本机资料」，我确认本次仅发送脱敏后的公开检索词，并逐次审批每次查询。
                      </span>
                    </label>
                  )}
                  <div className={styles.confirmActions}>
                    <button
                      type="button"
                      className={styles.btnGhost}
                      onClick={() => {
                        setPendingConfirm(false);
                        setLocalOnlyChecked(false);
                      }}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className={styles.btnPrimary}
                      disabled={(isLocalOnly && !localOnlyChecked) || availableServices.length === 0}
                      onClick={confirmEnableSearch}
                    >
                      确认开启
                    </button>
                  </div>
                </div>
              )}

              {status?.localOnlyMaterial && status.localOnlyWarning && (
                <div className={styles.warnBox}>
                  <AlertTriangle size={14} />
                  <span>{status.localOnlyWarning}</span>
                </div>
              )}

              {status?.sessionGrant && (
                <div className={styles.grantBar}>
                  <span>
                    <ShieldCheck size={13} /> 已授予本会话：{status.sessionGrant.serviceLabel}
                  </span>
                  <button
                    type="button"
                    className={styles.btnGhost}
                    disabled={revoking}
                    onClick={() => void handleRevokeGrant()}
                  >
                    撤销
                  </button>
                </div>
              )}

              {value.enabled && !isLocalOnly && (
                <>
                  <div className={styles.sectionLabel}>确认方式</div>
                  <div className={styles.modeRow}>
                    {selectedService?.queryPreviewable !== false ? (
                      <button
                        type="button"
                        className={`${styles.modeBtn}${(value.approvalMode ?? "per_call") === "per_call" ? ` ${styles.modeBtnActive}` : ""}`}
                        onClick={() => handleSelectApprovalMode("per_call")}
                      >
                        每次搜索确认
                      </button>
                    ) : (
                      <button
                        type="button"
                        className={`${styles.modeBtn}${value.approvalMode !== "session" ? ` ${styles.modeBtnActive}` : ""}`}
                        onClick={() => handleSelectApprovalMode(undefined)}
                      >
                        仅本轮允许
                      </button>
                    )}
                    <button
                      type="button"
                      className={`${styles.modeBtn}${value.approvalMode === "session" ? ` ${styles.modeBtnActive}` : ""}`}
                      onClick={() => handleSelectApprovalMode("session")}
                    >
                      本会话自动允许
                    </button>
                  </div>
                </>
              )}

              <div className={styles.sectionLabel}>{loading ? "正在检查搜索渠道…" : "可用搜索渠道"}</div>
              {status && status.services.length > 0 ? (
                <div className={styles.serviceList}>
                  {status.services.map((svc) => {
                    const isSelected = selectedService?.id === svc.id;
                    return (
                      <button
                        type="button"
                        key={svc.id}
                        disabled={!svc.available}
                        className={`${styles.serviceItem}${isSelected ? ` ${styles.serviceItemSelected}` : ""}`}
                        onClick={() =>
                          onChange({
                            ...value,
                            preferredServiceId: svc.id,
                            ...(value.approvalMode === "per_call" && !svc.queryPreviewable
                              ? { approvalMode: undefined }
                              : {}),
                          })
                        }
                      >
                        <span className={styles.serviceTop}>
                          <span>{svc.label}</span>
                          {isSelected && <Check size={13} />}
                        </span>
                        <span className={styles.serviceSub}>
                          {svc.available
                            ? `${svc.queryPreviewable ? "查询词可预览" : "原生内建检索"} · ${svc.costNote}`
                            : (svc.unavailableReason ?? "当前不可用")}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className={styles.notice}>
                  当前未检测到可用的原生搜索、搜索 MCP 或宿主搜索源，请前往设置配置搜索源（支持 Brave / Tavily
                  / Exa / SearXNG / 免 Key 搜索）。
                </div>
              )}

              {value.enabled && !isLocalOnly && selectedService?.kind === "native" && (
                <label className={styles.checkRow}>
                  <input
                    type="checkbox"
                    checked={Boolean(value.allowFallback ?? status?.allowControlledFallback)}
                    onChange={(e) => onChange({ ...value, allowFallback: e.target.checked })}
                  />
                  <span>模型不支持原生搜索参数时，允许受控切换一次备用搜索</span>
                </label>
              )}

              {onOpenSettings && (
                <button
                  type="button"
                  className={styles.footerLink}
                  onClick={() => {
                    setOpen(false);
                    onOpenSettings();
                  }}
                >
                  <Settings size={13} />
                  <span>管理搜索源与权限设置</span>
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
