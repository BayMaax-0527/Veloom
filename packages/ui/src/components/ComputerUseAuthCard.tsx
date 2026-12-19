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

export function extractCuaTargetAppName(title: string): string | null {
  const m = /「([^」]+)」/.exec(title);
  return m?.[1]?.trim() || null;
}

export function formatCuaPermissionOptionLabel(opt: PermissionRequestPayload["options"][number]): string {
  if (opt.kind === "allow_once") return "仅允许本次";
  if (opt.kind === "allow_always") return "本会话记住";
  if (opt.kind === "reject_always") return "始终拒绝";
  if (opt.kind === "reject_once") return "拒绝";
  return opt.name?.trim() || "确认";
}

export interface ComputerUseAuthCardProps {
  request: PermissionRequestPayload;
  onDecision: (optionId: string | null) => void;
}

export function ComputerUseAuthCard({ request, onDecision }: ComputerUseAuthCardProps) {
  const isHighRisk = request.title.startsWith("高危确认");
  const targetApp = extractCuaTargetAppName(request.title);
  const lines = (request.summary || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const bodySummary =
    isHighRisk && lines.length > 1 ? lines.join(" ") : lines[0] || "请求访问目标桌面应用窗口";
  const subMeta = isHighRisk
    ? `${targetApp || "高敏应用"} · 系统安全高敏范围（不可持久化白名单）`
    : `${targetApp || "桌面应用"} · 桌面自动化窗口授权`;
  const footerHint = isHighRisk
    ? "高敏系统设置禁止持久化白名单"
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
              {isHighRisk ? "高敏系统 · 仅限本次" : "桌面操控授权"}
            </span>
          </div>
          <div className={styles.subMeta}>{subMeta}</div>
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
                {formatCuaPermissionOptionLabel(opt)}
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
