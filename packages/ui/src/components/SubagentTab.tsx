import type {
  EnterKeyMode,
  SearchLocation,
  SubagentProviderKind,
  SubagentStatus,
  SubagentSummary,
} from "@veloom/shared";
import { ArrowUp, Bot, ChevronRight, Square } from "lucide-react";
import type React from "react";
import { useEffect, useRef, useState } from "react";
import { useWorkbenchComposerContext } from "../app/AppTypes.js";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import { Badge, type BadgeTone, Button } from "../primitives/Index.js";
import { MarkdownView } from "./MarkdownView.js";
import styles from "./SubagentTab.module.css";

function statusTone(status: SubagentStatus): BadgeTone {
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

export interface SubagentHeaderLineageProps {
  subagent: SubagentSummary | null;
  parentSessionTitle?: string;
  stopping?: boolean;
  onInterrupt?: () => void;
}

export function SubagentHeaderLineage({
  subagent,
  parentSessionTitle,
  stopping = false,
  onInterrupt,
}: SubagentHeaderLineageProps) {
  const { t } = useT();
  const parentLabel = parentSessionTitle?.trim() || t("ac.subagentTab.parentFallback");

  const statusLabel = (status: SubagentStatus): string => {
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

  const depthText =
    subagent && subagent.depth > 1 ? t("ac.subagent.depthLabel", { depth: subagent.depth }) : null;
  const fullLineageTitle = subagent
    ? [parentLabel, subagent.name, subagent.role, depthText].filter(Boolean).join(" · ")
    : parentLabel;

  return (
    <div className={`rp-subtoolbar ${styles.subtoolbar}`}>
      <nav
        className={styles.lineageNav}
        aria-label={t("ac.subagentTab.lineageAria")}
        title={fullLineageTitle}
      >
        <span className={styles.lineageParent} title={parentLabel}>
          {parentLabel}
        </span>
        <ChevronRight size={12} className={styles.lineageSep} aria-hidden="true" />
        <span className={styles.lineageCurrent} title={fullLineageTitle}>
          {subagent ? (
            <>
              <span className={styles.lineageName} title={fullLineageTitle}>
                {subagent.name}
              </span>
              {subagent.role ? (
                <span className={styles.lineageRoleGroup} title={subagent.role}>
                  <span className={styles.lineageDot} aria-hidden="true">
                    ·
                  </span>
                  <span className={styles.lineageRole}>{subagent.role}</span>
                </span>
              ) : null}
              {depthText ? (
                <>
                  <span className={styles.lineageDot} aria-hidden="true">
                    ·
                  </span>
                  <span className={styles.lineageDepth}>{depthText}</span>
                </>
              ) : null}
            </>
          ) : (
            <span className={styles.lineageName}>{t("ac.subagentTab.tabTitle")}</span>
          )}
        </span>
      </nav>

      <div className={styles.headerActions}>
        {subagent ? (
          <div className={styles.badgeCluster}>
            <Badge tone={providerTone(subagent.providerKind)} size="sm">
              {providerLabel(subagent.providerKind)}
            </Badge>
            <Badge tone={statusTone(subagent.status)} size="sm" dot={subagent.status === "running"}>
              {statusLabel(subagent.status)}
            </Badge>
          </div>
        ) : null}
        {subagent?.status === "running" && onInterrupt ? (
          <Button variant="danger" size="sm" loading={stopping} onClick={onInterrupt}>
            <Square size={11} aria-hidden="true" />
            <span>{t("ac.subagentTab.stopBtn")}</span>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export interface SubagentTabProps {
  subagent: SubagentSummary | null;
  parentSessionTitle?: string;
  active: boolean;
  projectRoot?: string | null;
  enterKeyMode?: EnterKeyMode;
  onInterrupt: (agentId: string) => Promise<{ ok: boolean; error?: string } | void>;
  onSendMessage: (agentId: string, text: string) => Promise<{ ok: boolean; error?: string } | void>;
  /** @deprecated No-op retained for existing test callers. */
  onCloseTab?: () => void;
  onOpenLocalFile?: (filePath: string, line?: number, location?: SearchLocation) => void;
  onOpenWebUrl?: (url: string) => void;
}

export function SubagentTab({
  subagent,
  parentSessionTitle,
  active,
  projectRoot,
  enterKeyMode,
  onInterrupt,
  onSendMessage,
  onOpenLocalFile,
  onOpenWebUrl,
}: SubagentTabProps) {
  const { t } = useT();
  const workbenchCtx = useWorkbenchComposerContext();
  const effectiveEnterKeyMode: EnterKeyMode = enterKeyMode ?? workbenchCtx.enterKeyMode ?? "enter";
  const [draft, setDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [errorState, setErrorState] = useState<{ agentId: string; message: string } | null>(null);

  const endRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const subagentIdRef = useRef<string | null>(subagent?.id ?? null);
  subagentIdRef.current = subagent?.id ?? null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isRunning = subagent?.status === "running";
  const lastMsg = subagent?.transcript.at(-1);
  const transcriptSignature = `${subagent?.transcript.length ?? 0}:${lastMsg?.text.length ?? 0}:${subagent?.status ?? ""}`;

  useEffect(() => {
    if (!active || !transcriptSignature) return;
    endRef.current?.scrollIntoView({ block: "end" });
  }, [active, transcriptSignature]);

  const activeError = errorState && errorState.agentId === subagent?.id ? errorState.message : null;

  const handleSubmit = async () => {
    if (!subagent || submitting) return;
    const rawDraft = draft;
    const text = rawDraft.trim();
    if (!text) return;
    const targetAgentId = subagent.id;
    setErrorState(null);
    setSubmitting(true);
    try {
      const res = await onSendMessage(targetAgentId, text);
      if (!mountedRef.current) return;
      if (res && !res.ok) {
        setErrorState({
          agentId: targetAgentId,
          message: res.error || t("ac.subagentTab.sendFailed"),
        });
        if (subagentIdRef.current === targetAgentId) {
          setDraft((cur) => (cur.trim() ? cur : rawDraft));
        }
        return;
      }
      if (subagentIdRef.current === targetAgentId) {
        setDraft((cur) => (cur === rawDraft || cur.trim() === text ? "" : cur));
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorState({
        agentId: targetAgentId,
        message: err instanceof Error ? err.message : t("ac.subagentTab.sendFailed"),
      });
      if (subagentIdRef.current === targetAgentId) {
        setDraft((cur) => (cur.trim() ? cur : rawDraft));
      }
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  };

  const handleInterrupt = async () => {
    if (!subagent || stopping) return;
    setStopping(true);
    setErrorState(null);
    try {
      const res = await onInterrupt(subagent.id);
      if (mountedRef.current && res && !res.ok && res.error) {
        setErrorState({ agentId: subagent.id, message: res.error });
      }
    } catch (err) {
      if (mountedRef.current) {
        setErrorState({
          agentId: subagent.id,
          message: err instanceof Error ? err.message : t("ac.subagent.stopFailed"),
        });
      }
    } finally {
      if (mountedRef.current) setStopping(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposing(e)) return;
    if (e.key === "Enter") {
      const shouldSend =
        effectiveEnterKeyMode === "cmd_enter" ? e.metaKey || e.ctrlKey : !e.shiftKey && !e.altKey;
      if (shouldSend) {
        e.preventDefault();
        void handleSubmit();
      }
    }
  };

  return (
    <section
      className={[styles.tabRoot, !active ? styles.tabRootHidden : ""].filter(Boolean).join(" ")}
      aria-label={t("ac.subagentTab.tabAria")}
    >
      <SubagentHeaderLineage
        subagent={subagent}
        parentSessionTitle={parentSessionTitle}
        stopping={stopping}
        onInterrupt={isRunning ? () => void handleInterrupt() : undefined}
      />

      <div className={styles.messagesScroll}>
        {!subagent ? (
          <div className={styles.emptyState}>
            <span className={styles.emptyIcon} aria-hidden="true">
              <Bot size={18} />
            </span>
            <h4 className={styles.emptyTitle}>{t("ac.subagentTab.missingTitle")}</h4>
          </div>
        ) : subagent.transcript.length === 0 ? (
          <div className={styles.emptyState}>
            <span className={styles.emptyIcon} aria-hidden="true">
              <Bot size={18} />
            </span>
            <h4 className={styles.emptyTitle}>{t("ac.subagentTab.emptyTitle")}</h4>
            <p className={styles.emptyHint}>{t("ac.subagentTab.emptyHint")}</p>
          </div>
        ) : (
          subagent.transcript.map((msg) => {
            if (msg.role === "user") {
              return (
                <div key={msg.id} className={styles.msgUserRow}>
                  <div className={styles.msgUserBubble}>{msg.text}</div>
                </div>
              );
            }

            if (msg.role === "system") {
              return (
                <div key={msg.id} className={styles.msgSystemRow}>
                  <span className={styles.msgSystemBadge}>{t("ac.subagentTab.systemLabel")}</span>
                  <span className={styles.msgSystemText}>{msg.text}</span>
                </div>
              );
            }

            return (
              <article key={msg.id} className={styles.msgAssistantCard}>
                <MarkdownView
                  content={msg.text}
                  isStreaming={isRunning && msg.id === lastMsg?.id}
                  projectRoot={projectRoot ?? undefined}
                  onOpenLocalFile={onOpenLocalFile}
                  onOpenWebUrl={onOpenWebUrl}
                />
              </article>
            );
          })
        )}
        <div ref={endRef} />
      </div>

      {subagent ? (
        <div className={styles.composerWrap}>
          {activeError ? (
            <div className={styles.sendError} role="alert">
              {activeError}
            </div>
          ) : null}
          <div className={styles.composerBox}>
            <textarea
              className={styles.textarea}
              aria-label={t("ac.subagentTab.inputAria")}
              placeholder={
                isRunning
                  ? t("ac.subagentTab.inputPlaceholderRunning")
                  : t("ac.subagentTab.inputPlaceholderResume")
              }
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleKeyDown}
              rows={2}
            />
            <div className={styles.composerActions}>
              <Button
                variant="primary"
                size="sm"
                loading={submitting}
                disabled={!draft.trim()}
                onClick={() => void handleSubmit()}
              >
                <ArrowUp size={13} aria-hidden="true" />
                <span>{isRunning ? t("ac.subagentTab.sendBtn") : t("ac.subagentTab.resumeSendBtn")}</span>
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
