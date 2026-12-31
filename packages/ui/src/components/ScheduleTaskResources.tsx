import type { SkillInfo } from "@veloom/shared";
import { canReplay } from "@veloom/shared/Replication.js";
import { X } from "lucide-react";
import { useEffect, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";

export function ScheduleReferencePicker({
  projectPath,
  hidden,
  value,
  onChange,
}: {
  projectPath: string;
  hidden: boolean;
  value: string;
  onChange: (skill?: SkillInfo, previousName?: string) => void;
}) {
  const { t } = useT();
  const [skills, setSkills] = useState<SkillInfo[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (hidden || error) return;
    const client = getVeloomClient();
    let version = 0;
    async function refresh() {
      const request = ++version;
      try {
        const items = await client.extensions.listSkills(projectPath);
        if (request === version) setSkills(items.filter(canReplay));
      } catch (reason) {
        if (request === version) setError(reason instanceof Error ? reason.message : String(reason));
      }
    }
    void refresh();
    const unsubscribe = client.chat.onEvent((event) => {
      if (event.type === "personal_skill_review_resolved" && event.saved) void refresh();
    });
    return () => {
      version++;
      unsubscribe();
    };
  }, [projectPath, hidden, error]);

  if (!skills?.length && !value && !error) return null;
  const selected = skills?.find((item) => item.managedPersonalId === value);
  return (
    <div className="vl-sched-stack-row">
      <span className="vl-sched-stack-label">{t("sk.referenceTable")}</span>
      {error ? (
        <button
          type="button"
          className="vl-modal-text-btn"
          title={t("sk.loadFailed", { reason: error })}
          onClick={() => setError("")}
        >
          {t("sk.retry")}
        </button>
      ) : (
        <select
          aria-label={t("sk.referenceTable")}
          className="vl-sched-inline-select schedule-reference-select"
          title={selected?.name}
          value={value}
          onChange={(event) =>
            onChange(
              skills?.find((item) => item.managedPersonalId === event.target.value),
              selected?.name
            )
          }
        >
          <option value="">{t("sk.noTable")}</option>
          {value && !selected && (
            <option value={value} disabled>
              {skills ? t("sk.tableUnavailable") : t("sk.loadingView", { title: t("sk.referenceTable") })}
            </option>
          )}
          {skills?.map((item) => (
            <option key={item.managedPersonalId} value={item.managedPersonalId} title={item.description}>
              {item.name}
              {item.targetFormat && ` · ${item.targetFormat.toUpperCase()}`}
            </option>
          ))}
        </select>
      )}
      {selected?.description && (
        <div className="vl-sched-stack-label schedule-reference-scope">
          {t("sk.referenceScope", { scope: selected.description })}
        </div>
      )}
    </div>
  );
}

export function PathList({
  paths,
  onRemove,
  labelFor = (path) => path,
}: {
  paths: string[];
  onRemove: (path: string) => void;
  labelFor?: (path: string) => string;
}) {
  const { t } = useT();
  return (
    <div className="sched-ext-list">
      {paths.map((path) => {
        const label = labelFor(path);
        const removeLabel = t("sk.removeItem", { item: label });
        return (
          <span className="sched-ext-tag" key={path}>
            <span title={label}>{label}</span>
            <button type="button" title={removeLabel} aria-label={removeLabel} onClick={() => onRemove(path)}>
              <X size={12} />
            </button>
          </span>
        );
      })}
    </div>
  );
}
