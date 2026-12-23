import type { PermissionRequestPayload } from "@veloom/shared/Types";
import { ShieldAlert, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { useT } from "../app/UseLocale.js";
import {
  extractCuaTargetAppName,
  formatCuaPermissionOptionLabel,
  isComputerUsePermissionRequest,
} from "./ComputerUseAuthCard.js";
import styles from "./LoomiCards.module.css";

export interface LoomiPermissionCardProps {
  request: PermissionRequestPayload;
  queueCount?: number;
  onRespond: (sessionId: string, requestId: string, optionId: string | null) => Promise<void>;
}

function optionButtonClass(kind: string): string {
  if (kind === "allow_once") return `${styles.btn} ${styles.btnPrimary}`;
  if (kind === "allow_always") return `${styles.btn} ${styles.btnSoft}`;
  return `${styles.btn} ${styles.btnDanger}`;
}

export function LoomiPermissionCard({ request, queueCount = 1, onRespond }: LoomiPermissionCardProps) {
  const { locale, t } = useT();
  const [submitting, setSubmitting] = useState(false);
  const isHighRisk =
    Boolean(request.cua?.highRisk) ||
    // i18n-allow-cjk: protocol prefix match from backend permission request title
    request.title.startsWith("高危确认") ||
    /^high[-\s]?risk/i.test(request.title);
  const isCuaRequest = Boolean(request.cua) || isHighRisk || isComputerUsePermissionRequest(request);
  const targetApp = isCuaRequest ? extractCuaTargetAppName(request.title, request.cua) : null;
  const displaySummary = request.summary
    ? request.summary
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .join(" ")
    : "";

  function optionLabel(opt: PermissionRequestPayload["options"][number]): string {
    if (isCuaRequest) return formatCuaPermissionOptionLabel(opt, locale);
    if (opt.name?.trim()) return opt.name;
    if (opt.kind === "allow_once") return t("permission.allowOnce");
    if (opt.kind === "allow_always") return t("permission.allowAlways");
    if (opt.kind === "reject_always") return t("permission.rejectAlways");
    return t("permission.reject");
  }

  async function decide(optionId: string | null) {
    if (submitting) return;
    setSubmitting(true);
    try {
      await onRespond(request.sessionId, request.requestId, optionId);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section
      className={`${styles.card} ${isHighRisk ? styles.cardHighRisk : ""}`}
      aria-label={t("permission.aria", { title: request.title })}
      data-loomi-permission-card="true"
      data-loomi-permission-high-risk={isHighRisk ? "true" : undefined}
    >
      <div className={styles.head}>
        <span className={`${styles.icon} ${isHighRisk ? styles.toneEvent : styles.toneAction}`}>
          {isHighRisk ? <ShieldAlert size={15} /> : <ShieldCheck size={15} />}
        </span>
        <div className={styles.headMain}>
          <span className={styles.title}>{request.title}</span>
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
          </div>
        </div>
      </div>
      {displaySummary && (
        <div className={styles.body}>
          <div className={styles.summary2L}>{displaySummary}</div>
          {(displaySummary.length > 100 || (request.summary?.split("\n").length ?? 0) > 2) && (
            <details>
              <summary>{t("lc.viewDetails")}</summary>
              {request.summary}
            </details>
          )}
        </div>
      )}
      <div className={styles.foot}>
        <div className={styles.footLeft}>
          {isHighRisk ? t("permission.highRiskFoot") : t("permission.confirmFoot")}
        </div>
        <div className={styles.footRight}>
          {request.options.map((opt) => (
            <button
              key={opt.optionId}
              type="button"
              disabled={submitting}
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
