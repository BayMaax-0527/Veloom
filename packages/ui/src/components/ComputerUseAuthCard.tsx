import { t as translate, type VeloomLocale } from "@veloom/shared/I18n.js";
import type { PermissionRequestPayload } from "@veloom/shared/Types";
import { ShieldAlert, ShieldCheck } from "lucide-react";
import { useT } from "../app/UseLocale.js";
import styles from "./ComputerUseAuthCard.module.css";

export function isComputerUsePermissionRequest(req: PermissionRequestPayload): boolean {
  if (req.cua) return true;
  return (
    // i18n-allow-cjk: backend protocol permission title prefix
    req.title.startsWith("允许桌面操控") ||
    // i18n-allow-cjk: backend protocol permission title prefix
    req.title.startsWith("高危确认：操控") ||
    // i18n-allow-cjk: backend protocol permission title prefix
    req.title.startsWith("允许本会话执行桌面操控") ||
    /^allow desktop control/i.test(req.title) ||
    /^high[-\s]?risk confirmation:\s*control/i.test(req.title)
  );
}

export function extractCuaTargetAppName(title: string, cua?: PermissionRequestPayload["cua"]): string | null {
  if (cua?.targetApp?.trim()) return cua.targetApp.trim();
  const cjk = /「([^」]+)」/.exec(title);
  if (cjk?.[1]?.trim()) return cjk[1].trim();
  const quoted = /"([^"]+)"/.exec(title);
  return quoted?.[1]?.trim() || null;
}

export function formatCuaPermissionOptionLabel(
  opt: PermissionRequestPayload["options"][number],
  locale?: VeloomLocale
): string {
  if (opt.kind === "allow_once") return translate("permission.allowOnce", undefined, locale);
  if (opt.kind === "allow_always") return translate("permission.allowAlways", undefined, locale);
  if (opt.kind === "reject_always") return translate("permission.rejectAlways", undefined, locale);
  if (opt.kind === "reject_once") return translate("permission.reject", undefined, locale);
  return opt.name?.trim() || translate("common.confirm", undefined, locale);
}

export interface ComputerUseAuthCardProps {
  request: PermissionRequestPayload;
  onDecision: (optionId: string | null) => void;
}

export function ComputerUseAuthCard({ request, onDecision }: ComputerUseAuthCardProps) {
  const { locale, t } = useT();
  const isHighRisk =
    Boolean(request.cua?.highRisk) ||
    // i18n-allow-cjk: backend protocol high-risk title prefix
    request.title.startsWith("高危确认") ||
    /^high[-\s]?risk/i.test(request.title);
  const targetApp = extractCuaTargetAppName(request.title, request.cua);
  const lines = (request.summary || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const bodySummary =
    isHighRisk && lines.length > 1 ? lines.join(" ") : lines[0] || t("permission.cuaDefaultSummary");
  const subMeta = isHighRisk
    ? t("permission.cuaHighRiskSub", { app: targetApp || t("permission.desktopSensitive") })
    : t("permission.cuaSub", { app: targetApp || t("permission.desktopApp") });
  const footerHint = isHighRisk ? t("permission.cuaHighRiskFoot") : t("permission.cuaFoot");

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
              {isHighRisk ? t("permission.cuaHighRiskPill") : t("permission.cuaPill")}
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
                {formatCuaPermissionOptionLabel(opt, locale)}
              </button>
            );
          })}
          {!request.options.some((o) => o.kind === "reject_once" || o.kind === "reject_always") && (
            <button type="button" className={styles.btnDanger} onClick={() => onDecision(null)}>
              {t("permission.reject")}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
