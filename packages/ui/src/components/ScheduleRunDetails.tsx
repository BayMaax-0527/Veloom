import { formatLocaleDateTime, type I18nKey, t as translate } from "@veloom/shared/I18n.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { useEffect, useState } from "react";
import { FileDown, Sparkles } from "lucide-react";
import type { ScheduledTaskRecord, ScheduledTaskRunRecord } from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";
import { LoomGraphIcon } from "./LoomGraphIcon.js";
import { MarkdownView } from "./MarkdownView.js";

const RUN_STATUS_KEYS = {
  cancelled: "sk.runStatusCancelled",
  partial: "sk.runStatusPartial",
  running: "sk.runStatusRunning",
  succeeded: "sk.runStatusSucceeded",
  failed: "sk.runStatusFailed",
} as const satisfies Record<ScheduledTaskRunRecord["status"], I18nKey>;

export function getRunStatusLabel(status: ScheduledTaskRunRecord["status"]): string {
  return translate(RUN_STATUS_KEYS[status]);
}

export function formatScheduleTime(iso: string | null) {
  if (!iso) return translate("sk.neverRun");
  return formatLocaleDateTime(new Date(iso), {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

interface RunActions {
  credentialAction?: (
    run: ScheduledTaskRunRecord
  ) => { label: string; disabled?: boolean; perform: () => void } | undefined;
  onSaveOutput: (taskName: string, run: ScheduledTaskRunRecord) => void;
  onOpenLocalFile?: (path: string) => void;
  onOpenLoom?: () => void;
  onDistill?: (taskName: string, output: string) => void;
}
interface RunDetailProps extends RunActions {
  run: ScheduledTaskRunRecord;
  name: string;
  retiredReason?: string;
  providerLabel?: string;
}

export function ScheduleRunDetails({
  run,
  name,
  retiredReason,
  providerLabel,
  credentialAction,
  onSaveOutput,
  onOpenLocalFile,
  onOpenLoom,
  onDistill,
}: RunDetailProps) {
  const { t } = useT();
  const repair = !retiredReason && credentialAction?.(run);
  return (
    <article className="schedule-run-detail" aria-label={t("sk.runDetailsOf", { name })}>
      <div className="schedule-run-heading">
        <strong className="schedule-status" data-status={run.status}>
          {getRunStatusLabel(run.status)}
        </strong>
        <time dateTime={run.startedAt}>{formatScheduleTime(run.startedAt)}</time>
      </div>
      <div className="schedule-run-meta">
        {providerLabel ?? run.providerId} ·{" "}
        {run.scheduledAt ? t("sk.triggerScheduled") : t("sk.triggerManual")}
      </div>
      {retiredReason && (
        <p className="schedule-feedback">{t("sk.retiredHistoryNote", { reason: retiredReason })}</p>
      )}
      {run.error && <p className="schedule-error">{run.error}</p>}
      {!run.error &&
        (!run.output || run.status === "partial") &&
        (run.summary || run.status === "running") && (
          <p className="schedule-run-summary">{run.summary || t("sk.executing")}</p>
        )}
      {run.output && (
        <div className="schedule-output">
          <MarkdownView content={run.output} onOpenLocalFile={onOpenLocalFile} />
        </div>
      )}
      {run.status !== "running" && (
        <div className="schedule-run-actions">
          {repair && (
            <button
              type="button"
              className="schedule-text-action"
              disabled={repair.disabled}
              onClick={repair.perform}
            >
              {repair.label}
            </button>
          )}
          {retiredReason && onOpenLoom && (
            <button type="button" className="schedule-text-action" onClick={() => onOpenLoom()}>
              <LoomGraphIcon size={14} />
              {t("sk.openLoomOverview")}
            </button>
          )}
          {run.output && (
            <button type="button" className="schedule-text-action" onClick={() => onSaveOutput(name, run)}>
              <FileDown size={14} />
              {t("sk.saveToSpaceDoc")}
            </button>
          )}
          {!retiredReason && run.output && onDistill && (
            <button
              type="button"
              className="schedule-text-action"
              onClick={() => onDistill(name, run.output)}
            >
              <Sparkles size={14} />
              {t("sk.saveToLoomi")}
            </button>
          )}
        </div>
      )}
    </article>
  );
}

export function ScheduleTaskHistory({
  task,
  latestRun,
  providers,
  ...actions
}: RunActions & {
  task: ScheduledTaskRecord;
  latestRun?: ScheduledTaskRunRecord;
  providers: ReadonlyMap<string, string>;
}) {
  const { t } = useT();
  const [runs, setRuns] = useState<ScheduledTaskRunRecord[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setError("");
    void getVeloomClient()
      .schedules.listRuns(task.id)
      .then((result) => {
        if (active) setRuns(result);
      })
      .catch((reason) => {
        if (active) setError(String(reason));
      });
    return () => {
      active = false;
    };
  }, [task.id, latestRun]);
  return (
    <div className="schedule-history-scroll">
      {error && (
        <p className="schedule-error" role="alert">
          {error}
        </p>
      )}
      {!error && !runs?.length && (
        <p className="schedule-feedback">
          {runs
            ? task.lastRunAt
              ? t("sk.backupSummaryOnlyNotice", {
                  summary: `${formatScheduleTime(task.lastRunAt)}${task.lastRunStatus ? ` · ${getRunStatusLabel(task.lastRunStatus)}` : ""}`,
                })
              : t("sk.noTaskRuns")
            : t("sk.loadingRuns")}
        </p>
      )}
      {runs?.map((run) => (
        <ScheduleRunDetails
          key={run.id}
          run={run}
          name={task.name}
          retiredReason={task.retiredReason}
          providerLabel={providers.get(run.providerId)}
          {...actions}
        />
      ))}
    </div>
  );
}
