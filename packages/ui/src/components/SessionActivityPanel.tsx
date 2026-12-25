import type {
  BackgroundJobOutputReadResult,
  BackgroundJobStatus,
  BackgroundJobSummary,
  SidechatThread,
} from "@veloom/shared";
import {
  Activity,
  ChevronDown,
  ChevronRight,
  MessagesSquare,
  Plus,
  RefreshCw,
  Square,
  Terminal,
  X,
} from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { Badge, type BadgeTone, Button } from "../primitives/Index.js";
import styles from "./SessionActivityPanel.module.css";

export function formatActivityDuration(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  if (safe < 1000) return `${safe}ms`;
  if (safe < 10_000) {
    const sec = Math.floor(safe / 1000);
    const tenths = Math.floor((safe % 1000) / 100);
    return tenths > 0 ? `${sec}.${tenths}s` : `${sec}s`;
  }
  const roundedSec = Math.round(safe / 1000);
  if (roundedSec < 60) return `${roundedSec}s`;
  const mins = Math.floor(roundedSec / 60);
  const secs = roundedSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

export function countRunningActivities(input: {
  runningJobs: number;
  runningSidechats: number;
  runningSubagents?: number;
}): number {
  return (
    Math.max(0, input.runningJobs) +
    Math.max(0, input.runningSidechats) +
    Math.max(0, input.runningSubagents ?? 0)
  );
}

export interface SessionActivityToggleProps {
  runningJobs: number;
  runningSidechats: number;
  runningSubagents?: number;
  open: boolean;
  onToggle: () => void;
}

/**
 * Left-to-right Activity waveform geometry matching Lucide's Activity glyph so
 * the active blue pulse sweeps naturally from left to right along the polyline.
 */
const ACTIVITY_POLYLINE_PATH =
  "M2 12h2.49a2 2 0 0 0 1.92-1.46l2.35-8.36a.25.25 0 0 1 .48 0l5.52 19.64a.25.25 0 0 0 .48 0l2.35-8.36A2 2 0 0 1 19.52 12H22";

/**
 * Header toggle that stays a compact icon button in both idle and active states,
 * showing a flowing blue pulse along the activity polyline while work is running.
 */
export function SessionActivityToggle({
  runningJobs,
  runningSidechats,
  runningSubagents = 0,
  open,
  onToggle,
}: SessionActivityToggleProps) {
  const { t } = useT();
  const activeCount = countRunningActivities({ runningJobs, runningSidechats, runningSubagents });
  const isActive = activeCount > 0;
  const ariaLabel = isActive ? t("apt.island.activeAria", { count: activeCount }) : t("apt.island.idleAria");

  return (
    <button
      type="button"
      className={[styles.islandBtn, isActive ? styles.islandBtnActive : "", open ? styles.islandBtnOpen : ""]
        .filter(Boolean)
        .join(" ")}
      data-island-state={isActive ? "active" : "idle"}
      data-session-activity-toggle="true"
      data-tooltip={isActive ? ariaLabel : t("apt.island.idleTooltip")}
      data-tooltip-align="end"
      aria-label={ariaLabel}
      aria-expanded={open}
      onClick={onToggle}
    >
      <svg
        className={styles.activitySvg}
        width="15"
        height="15"
        viewBox="0 0 24 24"
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path
          d={ACTIVITY_POLYLINE_PATH}
          pathLength={100}
          className={isActive ? styles.activityTrackActive : styles.activityTrack}
        />
        {isActive ? (
          <path
            d={ACTIVITY_POLYLINE_PATH}
            pathLength={100}
            data-activity-flow="true"
            className={styles.activityFlow}
          />
        ) : null}
      </svg>
    </button>
  );
}

interface JobOutputState {
  text: string;
  offset: number;
  loading: boolean;
  done: boolean;
  lossy: boolean;
  spilled: boolean;
  loadedOnce: boolean;
}

export interface SessionActivityPanelProps {
  open: boolean;
  jobs: BackgroundJobSummary[];
  sidechats: SidechatThread[];
  onGetJobOutput: (
    jobId: string,
    offset?: number,
    maxBytes?: number
  ) => Promise<BackgroundJobOutputReadResult | null>;
  onKillJob: (jobId: string) => Promise<{ ok: boolean; error?: string }>;
  onOpenSidechat: (sidechatId: string) => void;
  onCreateSidechat?: () => void;
  onCloseSidechat: (sidechatId: string) => Promise<{ ok: boolean } | void>;
  onClose: () => void;
  /** Optional count of running subagents to reflect in the panel header badge. */
  runningSubagentsCount?: number;
  /** Extensible slot ready for Phase 4 Subagents & Agent Team task sections. */
  extraSections?: React.ReactNode;
}

function jobStatusTone(status: BackgroundJobStatus): BadgeTone {
  switch (status) {
    case "running":
      return "accent";
    case "completed":
      return "success";
    case "failed":
    case "timed_out":
      return "danger";
    default:
      return "neutral";
  }
}

function jobDotClass(status: BackgroundJobStatus): string {
  switch (status) {
    case "running":
      return styles.statusDotRunning;
    case "completed":
      return styles.statusDotCompleted;
    case "failed":
    case "timed_out":
      return styles.statusDotFailed;
    default:
      return styles.statusDotKilled;
  }
}

export function SessionActivityPanel({
  open,
  jobs,
  sidechats,
  onGetJobOutput,
  onKillJob,
  onOpenSidechat,
  onCreateSidechat,
  onCloseSidechat,
  onClose,
  runningSubagentsCount = 0,
  extraSections,
}: SessionActivityPanelProps) {
  const { t } = useT();
  const [expandedJobIds, setExpandedJobIds] = useState<Set<string>>(() => new Set());
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});
  const [outputsByJob, setOutputsByJob] = useState<Record<string, JobOutputState>>({});
  const [confirmKillJobId, setConfirmKillJobId] = useState<string | null>(null);
  const [killingJobId, setKillingJobId] = useState<string | null>(null);
  const [killErrorByJob, setKillErrorByJob] = useState<Record<string, string>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());

  const mountedRef = useRef(true);
  const panelRef = useRef<HTMLElement | null>(null);
  const outputsRef = useRef(outputsByJob);
  outputsRef.current = outputsByJob;
  const inFlightJobsRef = useRef<Set<string>>(new Set());
  const validJobIdsRef = useRef<Set<string>>(new Set());
  validJobIdsRef.current = new Set(jobs.map((job) => job.id));

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Dismiss floating activity panel on outside pointerdown or IME-safe Escape
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (panelRef.current?.contains(target)) return;
      if (target.closest('[data-session-activity-toggle="true"]')) return;
      if (target.closest('[role="menu"], [role="dialog"]')) return;
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229 || event.defaultPrevented) {
        return;
      }
      if (document.querySelector('[role="dialog"]')) return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onClose]);

  // Prune stale job caches/expanded state whenever the active jobs list or session changes
  useEffect(() => {
    const validIds = validJobIdsRef.current;
    setOutputsByJob((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((id) => validIds.has(id))) return prev;
      const next: Record<string, JobOutputState> = {};
      for (const id of keys) {
        if (validIds.has(id)) next[id] = prev[id]!;
      }
      return next;
    });
    setExpandedJobIds((prev) => {
      if (prev.size === 0) return prev;
      let hasStale = false;
      for (const id of prev) {
        if (!validIds.has(id)) {
          hasStale = true;
          break;
        }
      }
      if (!hasStale) return prev;
      const next = new Set<string>();
      for (const id of prev) {
        if (validIds.has(id)) next.add(id);
      }
      return next;
    });
    setKillErrorByJob((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((id) => validIds.has(id))) return prev;
      const next: Record<string, string> = {};
      for (const id of keys) {
        if (validIds.has(id)) next[id] = prev[id]!;
      }
      return next;
    });
    setConfirmKillJobId((prev) => (prev && !validIds.has(prev) ? null : prev));
    for (const id of inFlightJobsRef.current) {
      if (!validIds.has(id)) inFlightJobsRef.current.delete(id);
    }
  }, [jobs]);

  const hasRunningJobs = jobs.some((job) => job.status === "running");

  // Tick elapsed time cleanly while panel is open and at least one job is running
  useEffect(() => {
    if (!open || !hasRunningJobs) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [open, hasRunningJobs]);

  const fetchJobChunk = useCallback(
    async (jobId: string, resetOffset = false) => {
      const current = outputsRef.current[jobId];
      if (!resetOffset && (current?.loading || inFlightJobsRef.current.has(jobId))) return;
      const offset = resetOffset ? 0 : (current?.offset ?? 0);
      inFlightJobsRef.current.add(jobId);
      setOutputsByJob((prev) => ({
        ...prev,
        [jobId]: {
          text: resetOffset ? "" : (prev[jobId]?.text ?? ""),
          offset,
          loading: true,
          done: prev[jobId]?.done ?? false,
          lossy: prev[jobId]?.lossy ?? false,
          spilled: prev[jobId]?.spilled ?? false,
          loadedOnce: prev[jobId]?.loadedOnce ?? false,
        },
      }));
      try {
        const res = await onGetJobOutput(jobId, offset);
        if (!mountedRef.current || !validJobIdsRef.current.has(jobId)) return;
        if (!res) {
          setOutputsByJob((prev) => ({
            ...prev,
            [jobId]: {
              ...(prev[jobId] ?? {
                text: "",
                offset: 0,
                done: true,
                lossy: false,
                spilled: false,
              }),
              loading: false,
              loadedOnce: true,
            },
          }));
          return;
        }
        setOutputsByJob((prev) => {
          const prior = prev[jobId];
          const baseText = resetOffset || offset === 0 ? "" : (prior?.text ?? "");
          const nextText = res.text ? baseText + res.text : baseText;
          return {
            ...prev,
            [jobId]: {
              text: nextText,
              offset: res.nextOffset,
              loading: false,
              done: res.done,
              lossy: Boolean(prior?.lossy || res.lossy),
              spilled: Boolean(prior?.spilled || res.spilled),
              loadedOnce: true,
            },
          };
        });
      } catch {
        if (!mountedRef.current || !validJobIdsRef.current.has(jobId)) return;
        setOutputsByJob((prev) => ({
          ...prev,
          [jobId]: {
            ...(prev[jobId] ?? {
              text: "",
              offset: 0,
              done: false,
              lossy: false,
              spilled: false,
            }),
            loading: false,
            loadedOnce: true,
          },
        }));
      } finally {
        inFlightJobsRef.current.delete(jobId);
      }
    },
    [onGetJobOutput]
  );

  // Lazily stream incremental output chunks for expanded running jobs
  useEffect(() => {
    if (!open || expandedJobIds.size === 0) return;
    const runningExpanded = jobs
      .filter((job) => job.status === "running" && expandedJobIds.has(job.id))
      .map((job) => job.id);
    if (runningExpanded.length === 0) return;
    const timer = window.setInterval(() => {
      for (const jobId of runningExpanded) {
        void fetchJobChunk(jobId, false);
      }
    }, 1200);
    return () => window.clearInterval(timer);
  }, [open, jobs, expandedJobIds, fetchJobChunk]);

  const toggleJobOutput = (jobId: string) => {
    const nextOpen = !expandedJobIds.has(jobId);
    setExpandedJobIds((prev) => {
      const copy = new Set(prev);
      if (nextOpen) copy.add(jobId);
      else copy.delete(jobId);
      return copy;
    });
    if (nextOpen) {
      const existing = outputsRef.current[jobId];
      if (!existing?.loadedOnce) {
        void fetchJobChunk(jobId, true);
      } else if (!existing.done) {
        void fetchJobChunk(jobId, false);
      }
    }
  };

  const handleConfirmKill = async (jobId: string) => {
    if (killingJobId) return;
    setKillingJobId(jobId);
    setKillErrorByJob((prev) => {
      if (!(jobId in prev)) return prev;
      const copy = { ...prev };
      delete copy[jobId];
      return copy;
    });
    try {
      const res = await onKillJob(jobId);
      if (!mountedRef.current) return;
      if (!res?.ok) {
        setKillErrorByJob((prev) => ({ ...prev, [jobId]: res?.error || t("apt.job.stopFailed") }));
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setKillErrorByJob((prev) => ({
        ...prev,
        [jobId]: err instanceof Error ? err.message : t("apt.job.stopFailed"),
      }));
    } finally {
      if (mountedRef.current) {
        setKillingJobId(null);
        setConfirmKillJobId((cur) => (cur === jobId ? null : cur));
      }
    }
  };

  if (!open) return null;

  const statusLabel = (status: BackgroundJobStatus): string => {
    switch (status) {
      case "running":
        return t("apt.job.statusRunning");
      case "completed":
        return t("apt.job.statusCompleted");
      case "failed":
        return t("apt.job.statusFailed");
      case "killed":
        return t("apt.job.statusKilled");
      case "timed_out":
        return t("apt.job.statusTimedOut");
    }
  };

  const activeCount = countRunningActivities({
    runningJobs: jobs.filter((j) => j.status === "running").length,
    runningSidechats: sidechats.filter((s) => s.running).length,
    runningSubagents: runningSubagentsCount,
  });
  const toggleSection = (key: string) => setCollapsedSections((prev) => ({ ...prev, [key]: !prev[key] }));
  const isEmpty = jobs.length === 0 && sidechats.length === 0 && !extraSections;

  return (
    <section
      ref={panelRef}
      className={styles.panelDock}
      data-session-activity-panel="true"
      aria-label={t("apt.panel.regionAria")}
    >
      <div className={styles.panelInner}>
        <header className={styles.panelHeader}>
          <div className={styles.panelTitleGroup}>
            <span className={styles.panelTitleIcon} aria-hidden="true">
              <Activity size={15} />
            </span>
            <h3 className={styles.panelTitle}>{t("apt.panel.title")}</h3>
            {activeCount > 0 ? (
              <Badge tone="accent" size="sm" dot>
                {t("apt.island.runningCount", { count: activeCount })}
              </Badge>
            ) : null}
          </div>

          <div className={styles.panelHeaderActions}>
            {onCreateSidechat ? (
              <Button variant="ghost" size="sm" onClick={onCreateSidechat}>
                <Plus size={13} aria-hidden="true" />
                <span>{t("apt.panel.newSidechatBtn")}</span>
              </Button>
            ) : null}
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              aria-label={t("apt.panel.closeAria")}
              title={t("apt.panel.closeAria")}
              onClick={onClose}
            >
              <X size={14} />
            </Button>
          </div>
        </header>

        <div className={styles.panelScroll}>
          {isEmpty ? <p className={styles.emptyText}>{t("apt.panel.empty")}</p> : null}

          {jobs.length > 0 ? (
            <div className={styles.section}>
              <button
                type="button"
                className={styles.sectionHeaderBtn}
                aria-expanded={!collapsedSections.jobs}
                onClick={() => toggleSection("jobs")}
              >
                <span className={styles.sectionHeaderLead}>
                  {collapsedSections.jobs ? (
                    <ChevronRight size={12} aria-hidden="true" />
                  ) : (
                    <ChevronDown size={12} aria-hidden="true" />
                  )}
                  <span>{t("apt.panel.jobsHeading")}</span>
                </span>
                <span>{jobs.length}</span>
              </button>
              {!collapsedSections.jobs ? (
                <div className={styles.list}>
                  {jobs.map((job) => {
                    const isExpanded = expandedJobIds.has(job.id);
                    const output = outputsByJob[job.id];
                    const isRunning = job.status === "running";
                    const elapsed = isRunning
                      ? Math.max(job.durationMs, nowMs - job.startedAt)
                      : job.durationMs;
                    const isConfirming = confirmKillJobId === job.id;
                    const isKilling = killingJobId === job.id;
                    const killErr = killErrorByJob[job.id];

                    return (
                      <div key={job.id} className={styles.jobCard} data-job-id={job.id}>
                        <div className={styles.jobRow}>
                          <div className={styles.jobMeta}>
                            <span
                              className={`${styles.statusDot} ${jobDotClass(job.status)}`}
                              aria-hidden="true"
                            />
                            <div className={styles.jobCopy}>
                              <div className={styles.jobLabelLine}>
                                <span className={styles.jobLabel}>{job.label}</span>
                                <Badge tone={jobStatusTone(job.status)} size="sm">
                                  {statusLabel(job.status)}
                                </Badge>
                                {!isRunning && job.exitCode !== undefined && job.exitCode !== null ? (
                                  <Badge tone={job.exitCode === 0 ? "neutral" : "danger"} size="sm">
                                    {t("apt.job.exitCode", { code: job.exitCode })}
                                  </Badge>
                                ) : null}
                              </div>
                              <div className={styles.jobSubline}>
                                {job.command && job.command !== job.label ? (
                                  <span className={styles.jobCommand} title={job.command}>
                                    {job.command}
                                  </span>
                                ) : null}
                                <span className={styles.jobElapsed}>{formatActivityDuration(elapsed)}</span>
                              </div>
                            </div>
                          </div>

                          <div className={styles.jobActions}>
                            <Button
                              variant="ghost"
                              size="sm"
                              aria-expanded={isExpanded}
                              onClick={() => toggleJobOutput(job.id)}
                            >
                              <Terminal size={12} aria-hidden="true" />
                              <span>
                                {isExpanded ? t("apt.job.collapseOutput") : t("apt.job.expandOutput")}
                              </span>
                            </Button>

                            {isRunning ? (
                              isConfirming ? (
                                <div className={styles.inlineConfirm} role="group">
                                  <Button
                                    variant="danger"
                                    size="sm"
                                    loading={isKilling}
                                    onClick={() => void handleConfirmKill(job.id)}
                                  >
                                    {isKilling ? t("apt.job.stoppingBtn") : t("apt.job.confirmStopBtn")}
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    disabled={isKilling}
                                    onClick={() => setConfirmKillJobId(null)}
                                  >
                                    {t("apt.job.cancelStopBtn")}
                                  </Button>
                                </div>
                              ) : (
                                <Button variant="ghost" size="sm" onClick={() => setConfirmKillJobId(job.id)}>
                                  <Square size={11} aria-hidden="true" />
                                  <span>{t("apt.job.stopBtn")}</span>
                                </Button>
                              )
                            ) : null}
                          </div>
                        </div>

                        {killErr ? (
                          <div className={styles.jobError} role="alert">
                            {killErr}
                          </div>
                        ) : null}

                        {isExpanded ? (
                          <div className={styles.jobOutputBox}>
                            <div className={styles.jobOutputBar}>
                              <span>
                                {output?.spilled || output?.lossy
                                  ? t("apt.job.spilledNotice")
                                  : job.cwd || job.id}
                              </span>
                              <Button
                                variant="ghost"
                                size="sm"
                                iconOnly
                                disabled={output?.loading}
                                title={t("apt.job.refreshOutput")}
                                aria-label={t("apt.job.refreshOutput")}
                                onClick={() => void fetchJobChunk(job.id, false)}
                              >
                                <RefreshCw size={12} />
                              </Button>
                            </div>
                            <pre className={styles.jobOutputPre}>
                              {output?.loading && !output.loadedOnce
                                ? t("apt.job.loadingOutput")
                                : output?.text || t("apt.job.emptyOutput")}
                            </pre>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>
          ) : null}

          {sidechats.length > 0 ? (
            <div className={styles.section}>
              <button
                type="button"
                className={styles.sectionHeaderBtn}
                aria-expanded={!collapsedSections.sidechats}
                onClick={() => toggleSection("sidechats")}
              >
                <span className={styles.sectionHeaderLead}>
                  {collapsedSections.sidechats ? (
                    <ChevronRight size={12} aria-hidden="true" />
                  ) : (
                    <ChevronDown size={12} aria-hidden="true" />
                  )}
                  <span>{t("apt.panel.sidechatsHeading")}</span>
                </span>
                <span>{sidechats.length}</span>
              </button>
              {!collapsedSections.sidechats ? (
                <div className={styles.list}>
                  {sidechats.map((thread) => (
                    <div key={thread.id} className={styles.sidechatRow} data-sidechat-id={thread.id}>
                      <button
                        type="button"
                        className={styles.sidechatOpenBtn}
                        onClick={() => onOpenSidechat(thread.id)}
                      >
                        <span className={styles.sidechatIcon} aria-hidden="true">
                          <MessagesSquare size={14} />
                        </span>
                        <span className={styles.sidechatCopy}>
                          <span className={styles.sidechatTitle}>{thread.title}</span>
                          <span className={styles.sidechatMeta}>
                            {thread.quoteText
                              ? thread.quoteText
                              : t(
                                  thread.messages.length === 1
                                    ? "apt.sidechat.messagesCountOne"
                                    : "apt.sidechat.messagesCount",
                                  { count: thread.messages.length }
                                )}
                          </span>
                        </span>
                        {thread.running ? (
                          <Badge tone="accent" size="sm" dot>
                            {t("apt.sidechat.streamingBadge")}
                          </Badge>
                        ) : null}
                      </button>
                      <Button
                        variant="ghost"
                        size="sm"
                        iconOnly
                        aria-label={t("apt.sidechat.closeAria")}
                        title={t("apt.sidechat.closeAria")}
                        onClick={() => void onCloseSidechat(thread.id)}
                      >
                        <X size={13} />
                      </Button>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}

          {extraSections}
        </div>
      </div>
    </section>
  );
}
