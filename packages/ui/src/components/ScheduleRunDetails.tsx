import type { ScheduledRunRetry, ScheduledTaskRecord, ScheduledTaskRunRecord } from "@veloom/shared";
import { formatLocaleDateTime, type I18nKey, t as translate } from "@veloom/shared/I18n.js";
import { FileDown, FileText, Paperclip, Sparkles } from "lucide-react";
import { useEffect, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { LoomGraphIcon } from "./LoomGraphIcon.js";
import { MarkdownView } from "./MarkdownView.js";
import { PathList } from "./ScheduleTaskResources.js";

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

interface ResumeAction {
  disabled: boolean;
  perform: (retry: ScheduledRunRetry) => void;
}

function ResumeRun({ run, action }: { run: ScheduledTaskRunRecord; action: ResumeAction }) {
  const { t } = useT();
  const [answer, setAnswer] = useState("");
  const [paths, setPaths] = useState<string[]>([]);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState("");

  async function addFiles() {
    setPicking(true);
    setError("");
    try {
      const picked = await getVeloomClient().files.pickExternalPaths();
      setPaths((previous) => Array.from(new Set([...previous, ...picked])));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setPicking(false);
    }
  }
  return (
    <div className="vl-sched-group">
      <label className="vl-sched-stack-row">
        <span className="vl-sched-stack-label">{t("sk.runAnswer")}</span>
        <textarea
          className="vl-sched-flush-textarea"
          rows={2}
          disabled={action.disabled}
          value={answer}
          onChange={(event) => setAnswer(event.target.value)}
          placeholder={t("sk.runAnswerPlaceholder")}
        />
      </label>
      {paths.length > 0 && (
        <div className="vl-sched-tags-row">
          <PathList paths={paths} onRemove={(path) => setPaths(paths.filter((item) => item !== path))} />
        </div>
      )}
      {error && (
        <p role="alert" className="vl-sched-note-row schedule-error">
          {error}
        </p>
      )}
      <div className="vl-sched-row">
        <button
          type="button"
          className="vl-modal-text-btn"
          onClick={addFiles}
          disabled={action.disabled || picking}
        >
          <Paperclip size={14} />
          {t("sk.addRunFiles")}
        </button>
        <button
          type="button"
          className="vl-modal-pill-btn is-primary"
          disabled={action.disabled || picking}
          onClick={() =>
            action.perform({
              runId: run.id,
              ...(answer.trim() ? { answer: answer.trim() } : {}),
              ...(paths.length ? { paths } : {}),
            })
          }
        >
          {t(run.status === "failed" ? "sk.retryRun" : "sk.continueRun")}
        </button>
      </div>
    </div>
  );
}

interface RunActions {
  projectRoot?: string;
  resumeAction?: (run: ScheduledTaskRunRecord) => ResumeAction | undefined;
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
  projectRoot,
  run,
  name,
  retiredReason,
  providerLabel,
  credentialAction,
  resumeAction,
  onSaveOutput,
  onOpenLocalFile,
  onOpenLoom,
  onDistill,
}: RunDetailProps) {
  const { t } = useT();
  const repair = !retiredReason && credentialAction?.(run);
  const resume = !repair && !retiredReason && resumeAction?.(run);
  const question =
    run.status === "partial" || run.status === "failed" ? run.replication?.question?.trim() : undefined;
  const showSummary =
    !run.error &&
    !question &&
    (!run.output || run.status === "partial" || (run.replication && run.status === "running"));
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
      {showSummary && (run.summary || run.status === "running") && (
        <p className="schedule-run-summary">{run.summary || t("sk.executing")}</p>
      )}
      {run.output && (
        <div className="schedule-output">
          <MarkdownView
            content={run.output}
            onOpenLocalFile={onOpenLocalFile}
            generatedFiles={
              run.replication?.generated && { root: projectRoot, paths: run.replication.generated }
            }
          />
        </div>
      )}
      {question && !run.output.includes(question) && !run.error?.includes(question) && (
        <p className="schedule-run-question">{question}</p>
      )}
      {run.replication?.files?.map((file) => (
        <button
          type="button"
          key={file.id}
          className="schedule-text-action schedule-run-file"
          aria-label={t("sk.openDeliverable", { name: file.name })}
          title={file.relativePath}
          disabled={!onOpenLocalFile}
          onClick={() => onOpenLocalFile?.(file.path)}
        >
          <FileText size={14} />
          <span>{file.name}</span>
        </button>
      ))}
      {resume && <ResumeRun key={`${run.id}:${run.finishedAt}`} run={run} action={resume} />}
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
    if (latestRun)
      setRuns((items) => items?.map((item) => (item.id === latestRun.id ? latestRun : item)) ?? null);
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
