import type { PermissionRequestPayload } from "@veloom/shared/Types";
import { ShieldAlert, ShieldCheck } from "lucide-react";
import styles from "./ComputerUseAuthCard.module.css";

export function isComputerUsePermissionRequest(req: PermissionRequestPayload): boolean {
  return (
    req.title.startsWith("允许桌面操控") ||
    req.title.startsWith("高危确认：操控") ||
    req.title.startsWith("允许本会话执行桌面操控")
  );
}

export interface ComputerUseAuthCardProps {
  request: PermissionRequestPayload;
  onDecision: (optionId: string | null) => void;
}

export function ComputerUseAuthCard({ request, onDecision }: ComputerUseAuthCardProps) {
  const isHighRisk = request.title.startsWith("高危确认");
  const lines = (request.summary || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const bodySummary = lines[0] || "请求访问目标桌面应用窗口";
  const footerHint = isHighRisk
    ? "高敏系统与支付应用禁止持久化白名单，仅允许单次授权"
    : "授权后可在「设置 → 权限与安全」或顶部授权条随时撤销";

  return (
    <section
      className={`${styles.card} ${isHighRisk ? styles.cardHighRisk : ""}`}
      data-cua-auth-card="chat"
      aria-label={request.title}
    >
      <div className={styles.head}>
        <span className={`${styles.badge} ${isHighRisk ? styles.badgeHighRisk : ""}`}>
          {isHighRisk ? <ShieldAlert size={16} /> : <ShieldCheck size={16} />}
        </span>
        <div className={styles.headMain}>
          <div className={styles.titleRow}>
            <span>{request.title}</span>
            <span className={`${styles.pillTag} ${isHighRisk ? styles.pillTagWarn : ""}`}>
              {isHighRisk ? "高敏 · 仅限本次" : "桌面操控授权"}
            </span>
          </div>
        </div>
      </div>
      <div className={styles.summary}>{bodySummary}</div>
      <div className={styles.foot}>
        <span className={styles.hint}>{footerHint}</span>
        <div className={styles.actions}>
          {request.options.map((opt) => {
            const isReject = opt.kind === "reject_once" || opt.kind === "reject_always";
            const cls =
              opt.kind === "allow_once"
                ? styles.btnPrimary
                : opt.kind === "allow_always"
                  ? styles.btnSoft
                  : styles.btnDanger;
            return (
              <button
                key={opt.optionId}
                type="button"
                className={cls}
                onClick={() => onDecision(isReject ? null : opt.optionId)}
              >
                {opt.name}
              </button>
            );
          })}
          {!request.options.some((o) => o.kind === "reject_once" || o.kind === "reject_always") && (
            <button type="button" className={styles.btnDanger} onClick={() => onDecision(null)}>
              拒绝
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
