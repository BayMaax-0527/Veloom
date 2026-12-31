import { t } from "@veloom/shared/I18n.js";
import styles from "./ReplicationComposer.module.css";
export function ReplicationRole({
  name,
  role,
  onChange,
  disabled,
}: {
  name: string;
  role?: "target" | "source";
  onChange: (role: "target" | "source") => void;
  disabled?: boolean;
}) {
  if (!role) return null;
  const label = role === "target" ? t("ac.replicate.target") : t("ac.replicate.source");
  return (
    <button
      type="button"
      disabled={disabled}
      className={styles.role}
      aria-label={t("ac.replicate.toggle", { name, role: label })}
      aria-pressed={role === "target"}
      onClick={() => onChange(role === "target" ? "source" : "target")}
    >
      {label}
    </button>
  );
}
