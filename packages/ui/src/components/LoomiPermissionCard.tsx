import type { PermissionRequestPayload } from "@veloom/shared/Types";
import { ShieldAlert, ShieldCheck } from "lucide-react";
import { useState } from "react";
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

function optionLabel(opt: PermissionRequestPayload["options"][number], isCuaRequest: boolean): string {
  if (isCuaRequest) return formatCuaPermissionOptionLabel(opt);
  if (opt.name?.trim()) return opt.name;
  if (opt.kind === "allow_once") return "仅允许本次";
  if (opt.kind === "allow_always") return "本会话记住";
  if (opt.kind === "reject_always") return "始终拒绝";
  return "拒绝";
}

function optionButtonClass(kind: string): string {
  if (kind === "allow_once") return `${styles.btn} ${styles.btnPrimary}`;
  if (kind === "allow_always") return `${styles.btn} ${styles.btnSoft}`;
  return `${styles.btn} ${styles.btnDanger}`;
}

export function LoomiPermissionCard({ request, queueCount = 1, onRespond }: LoomiPermissionCardProps) {
  const [submitting, setSubmitting] = useState(false);
  const isHighRisk = request.title.startsWith("高危确认");
  const isCuaRequest = isHighRisk || isComputerUsePermissionRequest(request);
  const targetApp = isCuaRequest ? extractCuaTargetAppName(request.title) : null;
  const displaySummary = request.summary
    ? request.summary
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .join(" ")
    : "";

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
      aria-label={`需要确认：${request.title}`}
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
              {isHighRisk ? "高危单次确认" : "需要确认"}
            </span>
            {isCuaRequest && (
              <span className={styles.tag}>
                {isHighRisk
                  ? `${targetApp || "桌面高敏"} · 不可记住`
                  : `${targetApp || "桌面应用"} · 桌面操控`}
              </span>
            )}
            {queueCount > 1 && <span className={styles.tag}>待确认 1/{queueCount}</span>}
          </div>
        </div>
      </div>
      {displaySummary && (
        <div className={styles.body}>
          <div className={styles.summary2L}>{displaySummary}</div>
        </div>
      )}
      <div className={styles.foot}>
        <div className={styles.footLeft}>{isHighRisk ? "单次授权后立即失效" : "确认前不会执行该操作"}</div>
        <div className={styles.footRight}>
          {request.options.map((opt) => {
            const isReject = opt.kind === "reject_once" || opt.kind === "reject_always";
            return (
              <button
                key={opt.optionId}
                type="button"
                disabled={submitting}
                className={optionButtonClass(opt.kind)}
                onClick={() => void decide(isReject ? null : opt.optionId)}
              >
                {optionLabel(opt, isCuaRequest)}
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
}
