import React, { useEffect, useState } from "react";
import { FileDown, Sparkles } from "lucide-react";
import type { ScheduledTaskRecord, ScheduledTaskRunRecord } from "../../../shared/src/Types.js";
import { LoomGraphIcon } from "./LoomGraphIcon.js";
import { MarkdownView } from "./MarkdownView.js";

export const RUN_LABELS = { running: "运行中", succeeded: "已完成", failed: "失败" };

export function formatScheduleTime(iso: string | null) {
  if (!iso) return "从未运行";
  return new Date(iso).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

interface RunActions {
  onSaveOutput: (taskName: string, run: ScheduledTaskRunRecord) => void;
  onOpenLocalFile?: (path: string) => void;
  onOpenLoom?: (id: string) => void;
  onDistill?: (taskName: string, output: string) => void;
}
interface RunDetailProps extends RunActions {
  run: ScheduledTaskRunRecord;
  name: string;
  loomId?: string;
  providerLabel?: string;
}

export function ScheduleRunDetails({ run, name, loomId, providerLabel, onSaveOutput, onOpenLocalFile, onOpenLoom, onDistill }: RunDetailProps) {
  return (
    <article className="schedule-run-detail" aria-label={`${name}的运行详情`}>
      <div className="schedule-run-heading">
        <strong className="schedule-status" data-status={run.status}>{RUN_LABELS[run.status]}</strong>
        <time dateTime={run.startedAt}>{formatScheduleTime(run.startedAt)}</time>
      </div>
      <div className="schedule-run-meta">{providerLabel ?? run.providerId} · {run.scheduledAt ? "定时触发" : "手动运行"}</div>
      {run.error && <p className="schedule-error">{run.error}</p>}
      {!run.error && !run.output && (run.summary || run.status === "running") && <p className="schedule-run-summary">{run.summary || "正在执行…"}</p>}
      {run.output && <div className="schedule-output"><MarkdownView content={run.output} onOpenLocalFile={onOpenLocalFile} /></div>}
      {run.status !== "running" && <div className="schedule-run-actions">
        {loomId && onOpenLoom && <button type="button" className="schedule-text-action" onClick={() => onOpenLoom(loomId)}><LoomGraphIcon size={14} />查看关联脉络</button>}
        {run.output && <button type="button" className="schedule-text-action" onClick={() => onSaveOutput(name, run)}><FileDown size={14} />存为空间文档</button>}
        {run.output && onDistill && <button type="button" className="schedule-text-action" onClick={() => onDistill(name, run.output)}><Sparkles size={14} />沉淀到脉络</button>}
      </div>}
    </article>
  );
}

export function ScheduleTaskHistory({ task, latestRun, providers, ...actions }: RunActions & {
  task: ScheduledTaskRecord;
  latestRun?: ScheduledTaskRunRecord;
  providers: ReadonlyMap<string, string>;
}) {
  const [runs, setRuns] = useState<ScheduledTaskRunRecord[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setError("");
    void window.veloom.schedules.listRuns(task.id)
      .then((result) => { if (active) setRuns(result); })
      .catch((reason) => { if (active) setError(String(reason)); });
    return () => { active = false; };
  }, [task.id, latestRun]);
  return (
    <div className="schedule-history-scroll">
      {error && <p className="schedule-error" role="alert">{error}</p>}
      {!error && !runs?.length && <p className="schedule-feedback">{runs ? "任务尚无运行记录。" : "正在加载运行记录…"}</p>}
      {runs?.map((run) => <ScheduleRunDetails key={run.id} run={run} name={task.name}
        loomId={task.loom?.id} providerLabel={providers.get(run.providerId)} {...actions} />)}
    </div>
  );
}
