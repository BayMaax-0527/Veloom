import { formatLocaleDateTime } from "@veloom/shared/I18n.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { useEffect, useState } from "react";
import { FileDown, Sparkles } from "lucide-react";
import type { ScheduledTaskRecord, ScheduledTaskRunRecord } from "../../../shared/src/Types.js";
import { LoomGraphIcon } from "./LoomGraphIcon.js";
import { MarkdownView } from "./MarkdownView.js";

export const RUN_LABELS = { running: "运行中", succeeded: "已完成", failed: "失败" };

export function formatScheduleTime(iso: string | null) {
  if (!iso) return "从未运行";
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
  const repair = !retiredReason && credentialAction?.(run);
  return (
    <article className="schedule-run-detail" aria-label={`${name}的运行详情`}>
      <div className="schedule-run-heading">
        <strong className="schedule-status" data-status={run.status}>
          {RUN_LABELS[run.status]}
        </strong>
        <time dateTime={run.startedAt}>{formatScheduleTime(run.startedAt)}</time>
      </div>
      <div className="schedule-run-meta">
        {providerLabel ?? run.providerId} · {run.scheduledAt ? "定时触发" : "手动运行"}
      </div>
      {retiredReason && <p className="schedule-feedback">{retiredReason}。以下为历史记录。</p>}
      {run.error && <p className="schedule-error">{run.error}</p>}
      {!run.error && !run.output && (run.summary || run.status === "running") && (
        <p className="schedule-run-summary">{run.summary || "正在执行…"}</p>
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
              打开脉络总览
            </button>
          )}
          {run.output && (
            <button type="button" className="schedule-text-action" onClick={() => onSaveOutput(name, run)}>
              <FileDown size={14} />
              存为空间文档
            </button>
          )}
          {!retiredReason && run.output && onDistill && (
            <button
              type="button"
              className="schedule-text-action"
              onClick={() => onDistill(name, run.output)}
            >
              <Sparkles size={14} />
              存入 Loomi 记录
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
              ? `本机暂无详细运行日志（最近运行摘要来自备份恢复：${formatScheduleTime(task.lastRunAt)}${task.lastRunStatus ? ` · ${RUN_LABELS[task.lastRunStatus]}` : ""}）。`
              : "任务尚无运行记录。"
            : "正在加载运行记录…"}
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
