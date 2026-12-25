import type { PermissionRequestPayload } from "@veloom/shared/Types";
import { ShieldAlert, ShieldCheck } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import {
  extractCuaTargetAppName,
  formatCuaPermissionOptionLabel,
  isComputerUsePermissionRequest,
  sanitizeTrustDisplayText,
  summarizeApprovalPayload,
  usePermissionActionGuard,
} from "./ComputerUseAuthCard.js";
import styles from "./LoomiCards.module.css";

export interface LoomiPermissionCardProps {
  request: PermissionRequestPayload;
  queueCount?: number;
  cooldownMs?: number;
  onRespond: (sessionId: string, requestId: string, optionId: string | null) => Promise<void>;
}

function optionButtonClass(kind: string): string {
  if (kind === "allow_once") return `${styles.btn} ${styles.btnPrimary}`;
  if (kind === "allow_always") return `${styles.btn} ${styles.btnSoft}`;
  return `${styles.btn} ${styles.btnDanger}`;
}

export function LoomiPermissionCard({
  request,
  queueCount = 1,
  cooldownMs = 0,
  onRespond,
}: LoomiPermissionCardProps) {
  const { locale, t } = useT();
  const { inCooldown, buttonsDisabled, runGuarded } = usePermissionActionGuard(request.requestId, cooldownMs);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setSubmitError(null);
  }, [request.requestId]);

  async function decide(optionId: string | null) {
    setSubmitError(null);
    await runGuarded(async () => {
      try {
        await onRespond(request.sessionId, request.requestId, optionId);
      } catch (err) {
        if (mountedRef.current) {
          setSubmitError(formatIpcError(err, t("error.permissionSubmitFailed")));
        }
      }
    });
  }

  // CUA & high-risk classification relies strictly on host-authenticated `request.cua`.
  const isCuaRequest = isComputerUsePermissionRequest(request);
  const isHighRisk = Boolean(request.cua?.highRisk);
  const safeTitle = sanitizeTrustDisplayText(request.title);
  const targetApp = isCuaRequest ? extractCuaTargetAppName(safeTitle.text, request.cua) : null;
  const summaryInfo = summarizeApprovalPayload(request.summary);
  const totalStripped = safeTitle.strippedCount + summaryInfo.strippedCount;

  function optionLabel(opt: PermissionRequestPayload["options"][number]): string {
    if (isCuaRequest) return formatCuaPermissionOptionLabel(opt, locale);
    const cleaned = sanitizeTrustDisplayText(opt.name?.trim()).text.trim();
    if (cleaned) return cleaned;
    if (opt.kind === "allow_once") return t("permission.allowOnce");
    if (opt.kind === "allow_always") return t("permission.allowAlways");
    if (opt.kind === "reject_always") return t("permission.rejectAlways");
    return t("permission.reject");
  }

  return (
    <section
      className={`${styles.card} ${isHighRisk ? styles.cardHighRisk : ""}`}
      aria-label={t("permission.aria", { title: safeTitle.text })}
      data-loomi-permission-card="true"
      data-permission-request-id={request.requestId}
      data-permission-cooldown={inCooldown ? "true" : undefined}
      data-loomi-permission-high-risk={isHighRisk ? "true" : undefined}
    >
      <div className={styles.head}>
        <span className={`${styles.icon} ${isHighRisk ? styles.toneEvent : styles.toneAction}`}>
          {isHighRisk ? <ShieldAlert size={15} /> : <ShieldCheck size={15} />}
        </span>
        <div className={styles.headMain}>
          <span className={styles.title}>{safeTitle.text}</span>
          <div className={styles.metaRow}>
            <span className={`${styles.tag} ${isHighRisk ? styles.tagWarn : styles.tagAccent}`}>
              <span className={styles.statusDot} />
              {isHighRisk ? t("permission.highRiskBadge") : t("permission.confirmBadge")}
            </span>
            {isCuaRequest && (
              <span className={styles.tag}>
                {isHighRisk
                  ? t("permission.highRiskAppTag", { app: targetApp || t("permission.desktopSensitive") })
                  : t("permission.cuaAppTag", { app: targetApp || t("permission.desktopApp") })}
              </span>
            )}
            {queueCount > 1 && (
              <span className={styles.tag}>{t("permission.queueTag", { count: queueCount })}</span>
            )}
            {totalStripped > 0 && (
              <span className={`${styles.tag} ${styles.tagWarn}`} data-bidi-sanitized="true">
                {t("permission.bidiSanitizedNotice", { count: totalStripped })}
              </span>
            )}
          </div>
        </div>
      </div>
      {summaryInfo.text && (
        <div className={styles.body}>
          {(summaryInfo.lineCount > 1 || summaryInfo.charCount > 120) && (
            <div className={styles.metaRow} style={{ marginTop: 0, fontFamily: "var(--mono)" }}>
              <span>
                {t("permission.payloadMeta", {
                  lines: summaryInfo.lineCount,
                  chars: summaryInfo.charCount,
                })}
              </span>
            </div>
          )}
          <pre
            style={{
              margin: 0,
              padding: "var(--vl-space-2) var(--vl-space-3)",
              borderRadius: "var(--vl-radius-sm)",
              border: "var(--vl-border-width) solid var(--vl-border-l1)",
              background: "var(--vl-loomi-card-inset)",
              color: "var(--vl-ink-2)",
              fontFamily: "var(--mono)",
              fontSize: "var(--vl-text-xs)",
              lineHeight: 1.55,
              whiteSpace: "pre-wrap",
              overflowWrap: "anywhere",
              maxHeight: 240,
              overflowY: "auto",
            }}
          >
            {summaryInfo.text}
          </pre>
        </div>
      )}
      {submitError && (
        <div className={styles.body}>
          <div
            role="alert"
            style={{
              color: "var(--vl-danger)",
              fontSize: "var(--vl-text-xs)",
              lineHeight: 1.45,
            }}
          >
            {submitError}
          </div>
        </div>
      )}
      <div className={styles.foot}>
        <div className={styles.footLeft}>
          {inCooldown
            ? t("permission.cooldownHint")
            : isHighRisk
              ? t("permission.highRiskFoot")
              : t("permission.confirmFoot")}
        </div>
        <div className={styles.footRight}>
          {request.options.map((opt) => (
            <button
              key={opt.optionId}
              type="button"
              disabled={buttonsDisabled}
              className={optionButtonClass(opt.kind)}
              onClick={() => void decide(opt.optionId)}
            >
              {optionLabel(opt)}
            </button>
          ))}
        </div>
      </div>
    </section>
  );
}
