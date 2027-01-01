import { ShieldCheck } from "lucide-react";
import { useT } from "../app/UseLocale.js";

export function LoomiPrivacyToggle({
  active,
  disabled,
  className,
  activeClassName,
  onToggle,
}: {
  active: boolean;
  disabled: boolean;
  className: string;
  activeClassName: string;
  onToggle: () => void;
}) {
  const { t } = useT();
  return (
    <button
      type="button"
      role="switch"
      aria-checked={active}
      aria-label={t("composer.privacyAria")}
      data-tooltip={active ? t("composer.privacyTooltipOn") : t("composer.privacyTooltipOff")}
      className={active ? `${className} ${activeClassName}` : className}
      disabled={disabled}
      onClick={onToggle}
    >
      <ShieldCheck size={16} />
    </button>
  );
}
