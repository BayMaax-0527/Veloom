import type {
  AgentTeamBoardState,
  AgentTeamTaskStatus,
  SubagentProviderKind,
  SubagentStatus,
  SubagentSummary,
} from "@veloom/shared";
import { Bot, ChevronDown, ChevronRight, FolderGit2, Link2, Square, User, Users } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { Badge, type BadgeTone, Button } from "../primitives/Index.js";
import styles from "./SubagentActivitySection.module.css";

export interface SubagentActivitySectionProps {
  subagents: SubagentSummary[];
  teamBoard: AgentTeamBoardState;
  onOpenSubagent: (subagentId: string) => void;
  onInterruptSubagent: (agentId: string) => Promise<{ ok: boolean; error?: string }>;
}

function subagentStatusTone(status: SubagentStatus): BadgeTone {
  switch (status) {
    case "running":
      return "accent";
    case "completed":
      return "success";
    case "failed":
      return "danger";
    case "interrupted":
      return "warn";
    default:
      return "neutral";
  }
}

function subagentDotClass(status: SubagentStatus): string {
  switch (status) {
    case "running":
      return styles.statusDotRunning;
    case "completed":
      return styles.statusDotCompleted;
    case "failed":
      return styles.statusDotFailed;
    case "interrupted":
      return styles.statusDotInterrupted;
    default:
      return styles.statusDotIdle;
  }
}

function providerTone(kind: SubagentProviderKind): BadgeTone {
  switch (kind) {
    case "spawn":
      return "accent";
    case "acp":
      return "warn";
    default:
      return "neutral";
  }
}

function taskStatusTone(status: AgentTeamTaskStatus): BadgeTone {
  switch (status) {
    case "in_progress":
      return "accent";
    case "completed":
      return "success";
    case "blocked":
      return "danger";
    default:
      return "neutral";
  }
}

export function SubagentActivitySection({
  subagents,
  teamBoard,
  onOpenSubagent,
  onInterruptSubagent,
}: SubagentActivitySectionProps) {
  const { t } = useT();
  const [confirmStopId, setConfirmStopId] = useState<string | null>(null);
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const [stopErrorById, setStopErrorById] = useState<Record<string, string>>({});
  const [collapsed, setCollapsed] = useState<{ subagents?: boolean; team?: boolean }>({});

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const taskTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const task of teamBoard.tasks) {
      map.set(task.id, task.title);
    }
    return map;
  }, [teamBoard.tasks]);

  const showSubagents = subagents.length > 0;
  const showTeamBoard = teamBoard.enabled || teamBoard.tasks.length > 0;
  if (!showSubagents && !showTeamBoard) return null;

  const subagentStatusLabel = (status: SubagentStatus): string => {
    switch (status) {
      case "running":
        return t("ac.subagent.statusRunning");
      case "idle":
        return t("ac.subagent.statusIdle");
      case "completed":
        return t("ac.subagent.statusCompleted");
      case "failed":
        return t("ac.subagent.statusFailed");
      case "interrupted":
        return t("ac.subagent.statusInterrupted");
    }
  };

  const providerLabel = (kind: SubagentProviderKind): string => {
    switch (kind) {
      case "spawn":
        return t("ac.subagent.providerSpawn");
      case "fork":
        return t("ac.subagent.providerFork");
      case "acp":
        return t("ac.subagent.providerAcp");
    }
  };

  const taskStatusLabel = (status: AgentTeamTaskStatus): string => {
    switch (status) {
      case "pending":
        return t("ac.team.statusPending");
      case "in_progress":
        return t("ac.team.statusInProgress");
      case "completed":
        return t("ac.team.statusCompleted");
      case "blocked":
        return t("ac.team.statusBlocked");
    }
  };

  const handleConfirmStop = async (agentId: string) => {
    if (stoppingId) return;
    setStoppingId(agentId);
    setStopErrorById((prev) => {
      if (!(agentId in prev)) return prev;
      const copy = { ...prev };
      delete copy[agentId];
      return copy;
    });
    try {
      const res = await onInterruptSubagent(agentId);
      if (!mountedRef.current) return;
      if (!res?.ok) {
        setStopErrorById((prev) => ({
          ...prev,
          [agentId]: res?.error || t("ac.subagent.stopFailed"),
        }));
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setStopErrorById((prev) => ({
        ...prev,
        [agentId]: err instanceof Error ? err.message : t("ac.subagent.stopFailed"),
      }));
    } finally {
      if (mountedRef.current) {
        setStoppingId(null);
        setConfirmStopId((cur) => (cur === agentId ? null : cur));
      }
    }
  };

  return (
    <>
      {showSubagents ? (
        <div className={styles.section} data-section="subagents">
          <button
            type="button"
            className={styles.sectionHeader}
            aria-expanded={!collapsed.subagents}
            onClick={() => setCollapsed((prev) => ({ ...prev, subagents: !prev.subagents }))}
          >
            <span className={styles.sectionTitle}>
              {collapsed.subagents ? (
                <ChevronRight size={12} aria-hidden="true" />
              ) : (
                <ChevronDown size={12} aria-hidden="true" />
              )}
              <Bot size={12} aria-hidden="true" />
              <span>{t("ac.panel.subagentsHeading")}</span>
            </span>
            <span className={styles.sectionCount}>{subagents.length}</span>
          </button>
          {!collapsed.subagents ? (
            <div className={styles.list}>
              {subagents.map((agent) => {
                const isRunning = agent.status === "running";
                const isConfirming = confirmStopId === agent.id;
                const isStopping = stoppingId === agent.id;
                const stopErr = stopErrorById[agent.id];
                const preview =
                  agent.lastMessagePreview?.trim() ||
                  agent.transcript.at(-1)?.text.trim() ||
                  t("ac.subagent.noPreview");

                return (
                  <div key={agent.id} className={styles.subagentCard} data-subagent-id={agent.id}>
                    <div className={styles.subagentRow}>
                      <button
                        type="button"
                        className={styles.subagentOpenBtn}
                        aria-label={t("ac.subagent.openAria", { name: agent.name })}
                        onClick={() => onOpenSubagent(agent.id)}
                      >
                        <span
                          className={`${styles.statusDot} ${subagentDotClass(agent.status)}`}
                          aria-hidden="true"
                        />
                        <span className={styles.subagentCopy}>
                          <span className={styles.subagentTitleLine}>
                            <span className={styles.subagentName}>{agent.name}</span>
                            <Badge tone={providerTone(agent.providerKind)} size="sm">
                              {providerLabel(agent.providerKind)}
                            </Badge>
                            <Badge tone={subagentStatusTone(agent.status)} size="sm">
                              {subagentStatusLabel(agent.status)}
                            </Badge>
                            {agent.role ? <span className={styles.subagentRole}>{agent.role}</span> : null}
                            {agent.depth > 1 ? (
                              <span className={styles.subagentDepth}>
                                {t("ac.subagent.depthLabel", { depth: agent.depth })}
                              </span>
                            ) : null}
                          </span>
                          <span className={styles.subagentPreview} title={preview}>
                            {preview}
                          </span>
                        </span>
                      </button>

                      {isRunning ? (
                        <div className={styles.subagentActions}>
                          {isConfirming ? (
                            <div className={styles.inlineConfirm} role="group">
                              <Button
                                variant="danger"
                                size="sm"
                                loading={isStopping}
                                onClick={() => void handleConfirmStop(agent.id)}
                              >
                                {isStopping ? t("ac.subagent.stoppingBtn") : t("ac.subagent.confirmStopBtn")}
                              </Button>
                              <Button
                                variant="ghost"
                                size="sm"
                                disabled={isStopping}
                                onClick={() => setConfirmStopId(null)}
                              >
                                {t("ac.subagent.cancelStopBtn")}
                              </Button>
                            </div>
                          ) : (
                            <Button variant="ghost" size="sm" onClick={() => setConfirmStopId(agent.id)}>
                              <Square size={11} aria-hidden="true" />
                              <span>{t("ac.subagent.stopBtn")}</span>
                            </Button>
                          )}
                        </div>
                      ) : null}
                    </div>

                    {stopErr ? (
                      <div className={styles.errorText} role="alert">
                        {stopErr}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}

      {showTeamBoard ? (
        <div className={styles.section} data-section="team-board">
          <button
            type="button"
            className={styles.sectionHeader}
            aria-expanded={!collapsed.team}
            onClick={() => setCollapsed((prev) => ({ ...prev, team: !prev.team }))}
          >
            <span className={styles.sectionTitle}>
              {collapsed.team ? (
                <ChevronRight size={12} aria-hidden="true" />
              ) : (
                <ChevronDown size={12} aria-hidden="true" />
              )}
              <Users size={12} aria-hidden="true" />
              <span>{t("ac.team.heading")}</span>
              {teamBoard.enabled ? (
                <Badge tone="accent" size="sm">
                  {t("ac.team.enabledBadge")}
                </Badge>
              ) : null}
            </span>
            <span className={styles.sectionCount}>{teamBoard.tasks.length}</span>
          </button>

          {!collapsed.team ? (
            teamBoard.tasks.length === 0 ? (
              <p className={styles.teamEmptyHint}>{t("ac.team.emptyHint")}</p>
            ) : (
              <div className={styles.list}>
                {teamBoard.tasks.map((task) => (
                  <div key={task.id} className={styles.taskCard} data-team-task-id={task.id}>
                    <div className={styles.taskHeader}>
                      <span className={styles.taskTitle}>{task.title}</span>
                      <Badge tone={taskStatusTone(task.status)} size="sm">
                        {taskStatusLabel(task.status)}
                      </Badge>
                    </div>

                    {task.description ? <p className={styles.taskDesc}>{task.description}</p> : null}

                    {(task.owner ||
                      task.blockedBy.length > 0 ||
                      (task.writeScopes && task.writeScopes.length > 0)) && (
                      <div className={styles.taskMetaRow}>
                        {task.owner ? (
                          <Badge tone="neutral" size="sm">
                            <User size={10} aria-hidden="true" />
                            <span>{t("ac.team.ownerLabel", { owner: task.owner })}</span>
                          </Badge>
                        ) : null}

                        {task.blockedBy.map((depId) => {
                          const depLabel = taskTitleById.get(depId) ?? depId;
                          return (
                            <Badge key={depId} tone="warn" size="sm">
                              <Link2 size={10} aria-hidden="true" />
                              <span>{t("ac.team.blockedByLabel", { dep: depLabel })}</span>
                            </Badge>
                          );
                        })}

                        {task.writeScopes?.map((scope) => (
                          <span
                            key={scope}
                            className={styles.scopeChip}
                            title={`${t("ac.team.writeScopeAria")}: ${scope}`}
                          >
                            <FolderGit2 size={10} aria-hidden="true" />
                            <span>{scope}</span>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )
          ) : null}
        </div>
      ) : null}
    </>
  );
}
