import type React from "react";
import type { LucideIcon } from "lucide-react";

/** Use the same grouped rows and captions as the desktop preferences panel. */
export function CoreSettingsSection({
  title,
  icon: Icon,
  children,
}: {
  title: string;
  icon?: LucideIcon;
  children: React.ReactNode;
}) {
  return (
    <section className="vl-settings-section">
      <header>
        <h3>
          {Icon && <Icon size={14} aria-hidden />}
          {title}
        </h3>
      </header>
      <div className="vl-settings-list">{children}</div>
    </section>
  );
}
