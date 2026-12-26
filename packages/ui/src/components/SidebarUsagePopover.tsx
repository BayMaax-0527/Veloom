import type { ProviderInfo } from "@veloom/shared";
import { BarChart3 } from "lucide-react";
import { lazy, Suspense, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { Popover } from "../primitives/Popover.js";
import styles from "./SidebarUsagePopover.module.css";

const SidebarUsagePopoverPanel = lazy(() => import("./SidebarUsagePopoverPanel.js"));

export interface SidebarUsagePopoverProps {
  providers?: ProviderInfo[];
  onOpenUsageSettings: () => void;
}

export function SidebarUsagePopover({ providers = [], onOpenUsageSettings }: SidebarUsagePopoverProps) {
  const { t } = useT();
  const [open, setOpen] = useState(false);

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      side="top"
      align="start"
      portal={true}
      ariaLabel={t("cc.usagePop.aria")}
      panelClassName={styles.panel}
      trigger={(triggerProps) => (
        <button
          type="button"
          className={["vl-icon-button", "vl-icon-button-xs", triggerProps.open ? styles.triggerActive : ""]
            .filter(Boolean)
            .join(" ")}
          data-tooltip={triggerProps.open ? undefined : t("nav.usage")}
          data-tooltip-pos="top"
          aria-label={t("nav.usage")}
          aria-expanded={triggerProps["aria-expanded"]}
          aria-controls={triggerProps["aria-controls"]}
          aria-haspopup={triggerProps["aria-haspopup"]}
          onClick={triggerProps.toggle}
        >
          <BarChart3 size={14} strokeWidth={1.75} />
        </button>
      )}
    >
      {({ close }) => (
        <Suspense
          fallback={
            <div className={styles.body}>
              <p className={styles.stateText}>{t("cc.usagePop.loading")}</p>
            </div>
          }
        >
          <SidebarUsagePopoverPanel
            providers={providers}
            onClose={close}
            onOpenUsageSettings={onOpenUsageSettings}
          />
        </Suspense>
      )}
    </Popover>
  );
}
