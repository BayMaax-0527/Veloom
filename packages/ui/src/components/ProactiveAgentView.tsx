import { getLoomiDisplayName, type LoomiAppearanceConfig, type LoomiAppearancePatch } from "@veloom/shared";
import type { ComputerUseMonitorSnapshot } from "@veloom/shared/ComputerUseTypes";
import type {
  ElicitationDecisionPayload,
  ElicitationRequestPayload,
  EnterKeyMode,
  PermissionRequestPayload,
  ProjectRecord,
} from "@veloom/shared/CoreTypes";
import type { LoomBriefExportScope } from "@veloom/shared/LoomBriefExportTypes.js";
import type { CoreProgress, CoreState } from "@veloom/shared/LoomCoreTypes";
import type { LiteCardView, LiteDomain, LiteTurn } from "@veloom/shared/LoomLite";
import { computeQuoteVersionDigest, quoteAttachmentTitle } from "@veloom/shared/SelectionQuote.js";
import { FileDown, RefreshCw, Sparkles } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import type { AgentController } from "../app/UseProactiveAgent.js";
import { Button } from "../primitives/Button.js";
import { useVeloomClient } from "../services/VeloomClient.js";
import { ElicitationCard } from "./ElicitationCard.js";
import { pushFloatingToast } from "./FloatingToast.js";
import { LoomiTurnCards } from "./LoomiCards.js";
import { LoomiComposer } from "./LoomiComposer.js";
import { attachDroppedFiles } from "./LoomiComposerAttachments.js";
import { LoomiExportDialog } from "./LoomiExportDialog.js";
import { LoomiFace, LoomiHeader, stamp } from "./LoomiHeader.js";
import {
  focusPublishedLoomiBriefTurn,
  publishLoomiPreMeetingBrief,
  subscribeTriggerLoomiBrief,
} from "./LoomiMemoryEvents.js";
import { LoomiPermissionCard } from "./LoomiPermissionCard.js";
import { LoomiThinkingBubble } from "./LoomiThinkingBubble.js";
import { LoomiTimelineSearchBar } from "./LoomiTimelineSearchBar.js";
import { MarkdownView } from "./MarkdownView.js";
import type { InstalledPluginEntry } from "./PluginsSidebar.js";
import styles from "./ProactiveAgentView.module.css";
import type { PreviewArtifact } from "./RightWorkbenchTypes.js";
import { SelectionActionPopover } from "./SelectionActionPopover.js";
import { loomiSurface } from "./surface/LoomiSurface.js";
import { useLoomiReplication } from "./UseLoomiReplication.js";
import { usePermissionSwitchCooldown } from "./UsePermissionSwitchCooldown.js";

function formatLocalYmd(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

const EMPTY_STARTER_KEYS = [
  "loomi.empty.starter1",
  "loomi.empty.starter2",
  "loomi.empty.starter3",
  "loomi.empty.starter4",
] as const;

export interface LoomiProps {
  requests?: ElicitationRequestPayload[];
  respond?: (sessionId: string, requestId: string, decision: ElicitationDecisionPayload) => Promise<void>;
  permissions?: PermissionRequestPayload[];
  respondPermission?: (sessionId: string, requestId: string, optionId: string | null) => Promise<void>;
  cuaMonitor?: ComputerUseMonitorSnapshot;
  defaultProviderId?: string | null;
  defaultModelId?: string | null;
  agent: AgentController;
  snapshot: CoreState | null;
  loadError?: string;
  defaultDomain: LiteDomain;
  project?: Pick<ProjectRecord, "id" | "path" | "name"> | null;
  enterKeyMode: EnterKeyMode;
  promptTemplates?: readonly import("@veloom/shared/PromptTemplates.js").PromptTemplateItem[];
  running: boolean;
  loomiAppearance?: LoomiAppearanceConfig;
  onUpdateLoomiAppearance?: (patch: LoomiAppearancePatch) => void;
  rightPaneOpen?: boolean;
  onToggleRightPane?: () => void;
  onPreviewArtifact?: PreviewArtifact;
  scopeRequest?: number;
  installedPlugins?: readonly InstalledPluginEntry[];
  onOpenPluginDetail?: (itemKey: string) => void;
  onSettings(tab?: "models" | "sources" | "manage" | "updates" | "records" | "plugins" | "webSearch"): void;
  onRun(): Promise<void>;
  onRefresh(): Promise<unknown>;
}

const MIXED_CARD_FENCE_RE =
  /(?:^|\n)[ \t]*(?:`{3,}|~{3,})[ \t]*(?:veloom-ui|veloom-app|veloom-chart|evercalc-chart)\b/i;

function Timeline({
  agent,
  turns,
  appearance,
  loomiName,
  defaultDomain,
  projectId,
  onExportTurn,
  onExportBrief,
  onPreviewArtifact,
  requests,
  respond,
  permissions,
  respondPermission,
  cuaMonitor,
}: Pick<LoomiProps, "requests" | "respond" | "permissions" | "respondPermission" | "cuaMonitor"> & {
  agent: AgentController;
  turns: LiteTurn[];
  appearance?: LoomiAppearanceConfig;
  loomiName: string;
  defaultDomain: LiteDomain;
  projectId?: string;
  onExportTurn: (turn: LiteTurn) => void;
  onExportBrief: (turn: LiteTurn) => void;
  onPreviewArtifact?: PreviewArtifact;
}) {
  const { locale, t } = useT();
  const client = useVeloomClient();
  const core = client.loom2.core;
  const host = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const older = useRef<{ top: number; height: number } | undefined>(undefined);
  const { view } = agent;
  const isHistorical = view?.window?.mode === "around";
  const rows = useMemo(() => {
    const byTurn = new Map<string, LiteCardView[]>();
    for (const c of view?.cards ?? []) {
      if (!c.turnId || c.state === "dismissed" || c.state === "prepared") continue;
      const list = byTurn.get(c.turnId) ?? [];
      list.push(c);
      byTurn.set(c.turnId, list);
    }
    return turns.map((turn) => ({ turn, cards: byTurn.get(turn.id) ?? [] }));
  }, [turns, view?.cards]);
  const pendingChat = agent.pendingChat;
  const executions = [...(view?.executions ?? [])];
  if (pendingChat?.requestId && !executions.some((e) => e.requestId === pendingChat.requestId))
    executions.push({
      requestId: pendingChat.requestId,
      origin: "main",
      label: t("loomi.submitting"),
      startedAt: pendingChat.createdAt,
      sequence: 0,
    });
  const matchedSessionIds = new Set(executions.map((e) => e.sessionId ?? `loomi:${e.requestId}`));
  const matchedPermRequestIds = new Set(
    (permissions ?? []).filter((item) => matchedSessionIds.has(item.sessionId)).map((item) => item.requestId)
  );
  const matchedElicitRequestIds = new Set(
    (requests ?? []).filter((item) => matchedSessionIds.has(item.sessionId)).map((item) => item.requestId)
  );
  const unmatchedPermissions = (permissions ?? []).filter(
    (item) => !matchedSessionIds.has(item.sessionId) && !matchedPermRequestIds.has(item.requestId)
  );
  const unmatchedRequests = (requests ?? []).filter(
    (item) => !matchedSessionIds.has(item.sessionId) && !matchedElicitRequestIds.has(item.requestId)
  );
  const fallbackPerm = unmatchedPermissions[0];
  const fallbackRequest = unmatchedRequests[0];
  const activePermId = permissions?.[0]?.requestId ?? null;
  const activeElicitId = requests?.[0]?.requestId ?? null;
  const permCooldownMs = usePermissionSwitchCooldown(activePermId);
  const elicitCooldownMs = usePermissionSwitchCooldown(activeElicitId);

  const showPending =
    pendingChat &&
    (!pendingChat.requestId ||
      !turns.some((turn) => turn.requestId === pendingChat.requestId && turn.role === "user"));
  useLayoutEffect(() => {
    const el = host.current;
    if (
      !el ||
      (!turns.length &&
        !pendingChat &&
        !requests?.length &&
        !permissions?.length &&
        !view?.executions?.length)
    )
      return;
    if (isHistorical) {
      pinned.current = false;
      return;
    }
    if (older.current) {
      el.scrollTop = older.current.top + el.scrollHeight - older.current.height;
      older.current = undefined;
    } else if (pinned.current || pendingChat) el.scrollTop = el.scrollHeight;
  }, [turns, pendingChat, requests?.length, permissions?.length, view?.executions?.length, isHistorical]);

  useEffect(() => {
    const targetId = agent.highlightedTurnId;
    const el = host.current;
    if (!targetId || !el || !turns.some((item) => item.id === targetId)) return;
    const node = Array.from(el.querySelectorAll<HTMLElement>("[data-turn-id]")).find(
      (candidate) => candidate.dataset.turnId === targetId
    );
    if (!node) return;
    pinned.current = false;
    const reduced =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "center" });
    }
  }, [agent.highlightedTurnId, turns]);

  useLayoutEffect(() => {
    const el = host.current;
    if (!el || !window.ResizeObserver) return;
    const resize = new ResizeObserver(() => {
      if (pinned.current && !older.current && !isHistorical) el.scrollTop = el.scrollHeight;
    });
    resize.observe(el);
    if (el.firstElementChild) resize.observe(el.firstElementChild);
    return () => resize.disconnect();
  }, [isHistorical]);
  useEffect(() => {
    const el = host.current;
    // Never batch-mark unrelated surrounding turns as read while inspecting a historical jump window.
    if (!el || isHistorical || !turns.some((t) => t.unread) || !window.IntersectionObserver) return;
    const visibleUnread = new Set<string>();
    const flushVisible = () => {
      if (document.hidden || !document.hasFocus() || !visibleUnread.size) return;
      const turnIds = [...visibleUnread];
      visibleUnread.clear();
      void core.lite({ op: "read", turnIds }).catch(() => {});
    };
    const observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const id = e.target instanceof HTMLElement ? e.target.dataset.unread : undefined;
          if (!id) continue;
          if (e.isIntersecting) visibleUnread.add(id);
          else visibleUnread.delete(id);
        }
        flushVisible();
      },
      { root: el }
    );
    for (const target of el.querySelectorAll("[data-unread]")) observer.observe(target);
    window.addEventListener("focus", flushVisible);
    document.addEventListener("visibilitychange", flushVisible);
    return () => {
      observer.disconnect();
      window.removeEventListener("focus", flushVisible);
      document.removeEventListener("visibilitychange", flushVisible);
    };
  }, [turns, core, isHistorical]);
  return (
    <div
      ref={host}
      tabIndex={-1}
      className={styles.scroll}
      role="log"
      aria-label={t("loomi.chatAria", { loomiName })}
      onScroll={(e) => {
        const el = e.currentTarget;
        pinned.current = !isHistorical && el.scrollHeight - el.scrollTop - el.clientHeight < 56;
      }}
    >
      <div className={styles.timeline}>
        {view?.more && !isHistorical && (
          <Button
            size="sm"
            variant="ghost"
            disabled={!agent.canLoad}
            onClick={() => {
              const el = host.current;
              if (el) older.current = { top: el.scrollTop, height: el.scrollHeight };
              agent.loadMore();
            }}
          >
            {agent.canLoad ? t("loomi.loadEarlier") : t("loomi.askEarlier")}
          </Button>
        )}

        {rows.map(({ turn, cards }, index) => {
          const prev = turns[index - 1];
          const showTime =
            !prev ||
            turn.createdAt - prev.createdAt >= 15 * 60000 ||
            new Date(prev.createdAt).toDateString() !== new Date(turn.createdAt).toDateString();
          const turnQuoteVersion = turn.text ? computeQuoteVersionDigest(turn.text) : undefined;
          return (
            <article
              key={turn.id}
              data-turn-id={turn.id}
              data-search-hit={agent.highlightedTurnId === turn.id ? "true" : undefined}
              data-unread={turn.unread ? turn.id : undefined}
              className={turn.role === "user" ? styles.user : styles.turn}
            >
              {showTime && <time className={styles.stamp}>{stamp(turn.createdAt, locale)}</time>}
              {turn.domain === "personal" && <small className={styles.meta}>{t("common.personal")}</small>}
              {turn.text &&
                (turn.role === "user" ? (
                  <div
                    className={styles.bubble}
                    data-quotable-source="loomi_turn"
                    data-quote-id={turn.id}
                    data-quote-domain={turn.domain}
                    data-quote-title={t("loomi.myMessage")}
                    data-quote-version={turnQuoteVersion}
                  >
                    {turn.text}
                  </div>
                ) : (
                  (() => {
                    const surface = loomiSurface(agent, turn.id, turn.domain);
                    const splitRichCards = Boolean(MIXED_CARD_FENCE_RE.test(turn.text));
                    return (
                      <div
                        className={splitRichCards ? styles.turnContent : styles.bubble}
                        data-quotable-source="loomi_turn"
                        data-quote-id={turn.id}
                        data-quote-domain={turn.domain}
                        data-quote-title={loomiName}
                        data-quote-version={turnQuoteVersion}
                      >
                        <MarkdownView
                          passive
                          content={turn.text}
                          proseGroupClassName={splitRichCards ? styles.bubble : undefined}
                          surface={surface}
                          onPreviewArtifact={onPreviewArtifact}
                        />
                      </div>
                    );
                  })()
                ))}
              {turn.role === "user" && !!turn.attachments?.length && (
                <small className={styles.meta}>{turn.attachments.map((a) => a.name).join(" · ")}</small>
              )}
              <LoomiTurnCards cards={cards} agent={agent} turn={turn} onExportBrief={onExportBrief} />
              {turn.role !== "user" && (turn.text || cards.length > 0) && (
                <div className={styles.turnActions}>
                  <button type="button" className={styles.turnActionBtn} onClick={() => onExportTurn(turn)}>
                    <FileDown size={12} />
                    <span>{t("export.turn")}</span>
                  </button>
                  {turn.role === "assistant_proactive" && cards.length <= 1 && (
                    <button
                      type="button"
                      className={styles.turnActionBtn}
                      onClick={() => onExportBrief(turn)}
                    >
                      <FileDown size={12} />
                      <span>{t("export.brief")}</span>
                    </button>
                  )}
                </div>
              )}
            </article>
          );
        })}

        {showPending && (
          <article className={styles.user} data-optimistic="true">
            {(!turns.length || pendingChat.createdAt - turns[turns.length - 1]!.createdAt >= 15 * 60000) && (
              <time className={styles.stamp}>{stamp(pendingChat.createdAt, locale)}</time>
            )}
            {pendingChat.domain === "personal" && (
              <small className={styles.meta}>{t("common.personal")}</small>
            )}
            <div className={styles.bubble}>{pendingChat.text}</div>
            {!!pendingChat.attachments?.length && (
              <small className={styles.meta}>{pendingChat.attachments.map((a) => a.name).join(" · ")}</small>
            )}
          </article>
        )}
        {executions.map((execution) => {
          const sessionId = execution.sessionId ?? "loomi:" + execution.requestId;
          const permQueue = permissions?.filter((item) => item.sessionId === sessionId);
          const permRequest = permQueue?.[0];
          const queue = requests?.filter((item) => item.sessionId === sessionId);
          const request = queue?.[0];
          const isLiveCuaForLoomi =
            Boolean(cuaMonitor) &&
            (cuaMonitor!.phase === "running" || cuaMonitor!.phase === "pending_auth") &&
            (cuaMonitor!.sessionId === sessionId ||
              Boolean(cuaMonitor!.sessionId?.startsWith("loomi-scope:")));
          const liveActivityLabel = isLiveCuaForLoomi
            ? cuaMonitor!.phase === "pending_auth"
              ? t("lc.view.cuaPendingAuth", {
                  app:
                    cuaMonitor!.pendingAuth?.appName || cuaMonitor!.activeAppName || t("lc.view.desktopApp"),
                })
              : cuaMonitor!.activeAppName && cuaMonitor!.activeLabel
                ? cuaMonitor!.activeLabel.includes(cuaMonitor!.activeAppName)
                  ? t("lc.view.cuaRunning", { label: cuaMonitor!.activeLabel })
                  : t("lc.view.cuaRunningApp", {
                      app: cuaMonitor!.activeAppName,
                      label: cuaMonitor!.activeLabel,
                    })
                : cuaMonitor!.activeLabel || execution.label
            : execution.label;
          return (
            <article className={styles.turn} key={execution.requestId}>
              <LoomiThinkingBubble
                appearance={appearance}
                activityLabel={liveActivityLabel}
                origin={
                  execution.origin === "popup"
                    ? t("loomi.originPopup")
                    : executions.length > 1
                      ? t("loomi.originMain")
                      : undefined
                }
                onStop={() => agent.stop(execution.requestId)}
              />
              {permRequest && respondPermission && (
                <LoomiPermissionCard
                  key={permRequest.requestId}
                  request={permRequest}
                  queueCount={permQueue.length}
                  cooldownMs={permCooldownMs}
                  onRespond={respondPermission}
                />
              )}
              {request && respond && (
                <ElicitationCard
                  request={request}
                  key={request.requestId}
                  queueCount={queue.length}
                  cooldownMs={elicitCooldownMs}
                  onDecision={(requestId, decision) => respond(request.sessionId, requestId, decision)}
                  onOpenExternalUrl={async (url) => Boolean((await client.files.openExternalUrl(url))?.ok)}
                />
              )}
            </article>
          );
        })}
        {((fallbackPerm && respondPermission) || (fallbackRequest && respond)) && (
          <article className={styles.turn} data-testid="loomi-fallback-approvals">
            {fallbackPerm && respondPermission && (
              <LoomiPermissionCard
                key={fallbackPerm.requestId}
                request={fallbackPerm}
                queueCount={unmatchedPermissions.length}
                cooldownMs={permCooldownMs}
                onRespond={respondPermission}
              />
            )}
            {fallbackRequest && respond && (
              <ElicitationCard
                key={fallbackRequest.requestId}
                request={fallbackRequest}
                queueCount={unmatchedRequests.length}
                cooldownMs={elicitCooldownMs}
                onDecision={(requestId, decision) => respond(fallbackRequest.sessionId, requestId, decision)}
                onOpenExternalUrl={async (url) => Boolean((await client.files.openExternalUrl(url))?.ok)}
              />
            )}
          </article>
        )}
      </div>
      <SelectionActionPopover
        containerRef={host}
        defaultDomain={defaultDomain}
        onQuoteFollowUp={(quotes) => {
          agent.setMode("chat");
          agent.edit(agent.chatKey, (prev) => {
            const existing = new Set(
              prev.attachments.flatMap((item) =>
                item.kind === "quote"
                  ? [
                      `${item.quote.sourceKind}:${item.quote.sourceId}:${item.quote.startOffset}:${item.quote.endOffset}:${item.quote.versionDigest}`,
                    ]
                  : []
              )
            );
            const additions = quotes
              .filter(
                (q) =>
                  !existing.has(
                    `${q.sourceKind}:${q.sourceId}:${q.startOffset}:${q.endOffset}:${q.versionDigest}`
                  )
              )
              .map((q) => ({
                id: `quote-${crypto.randomUUID()}`,
                kind: "quote" as const,
                name: quoteAttachmentTitle(q),
                quote: q,
              }));
            return {
              attachments: additions.length ? [...prev.attachments, ...additions] : prev.attachments,
              domain: prev.domain ?? quotes[0]?.domain ?? defaultDomain,
            };
          });
          requestAnimationFrame(() => document.getElementById("agent-input")?.focus());
        }}
        onSaveQuote={async (quote, target, domain) => {
          const res = await core.saveQuote({
            requestId: crypto.randomUUID(),
            target,
            domain,
            projectId,
            quote,
          });
          if (!res.ok) {
            agent.setError(res.error || t("lc.view.saveQuoteFailed"));
            return;
          }
          await agent.refresh();
          const domainLabel = domain === "personal" ? t("common.personal") : t("common.work");
          pushFloatingToast(
            target === "todo"
              ? t("lc.view.savedQuoteTodo", { domain: domainLabel })
              : t("lc.view.savedQuoteLoomi", { domain: domainLabel })
          );
        }}
      />
    </div>
  );
}

const firstVisitKey = "veloom.loomi.firstHintSeen";
const legacyFirstVisitKey = "veloom.velo.firstHintSeen";
let seenWithoutStorage = false;

function firstVisit() {
  try {
    return (
      !seenWithoutStorage &&
      !window.localStorage.getItem(firstVisitKey) &&
      !window.localStorage.getItem(legacyFirstVisitKey)
    );
  } catch {
    return !seenWithoutStorage;
  }
}

function rememberVisit() {
  try {
    window.localStorage.setItem(firstVisitKey, "1");
  } catch {
    seenWithoutStorage = true;
  }
}

function FirstHint() {
  const { t } = useT();
  // Keep the initial decision for this visit, including React's StrictMode effect replay.
  const [show] = useState(firstVisit);
  useEffect(() => {
    if (!show) return;
    function visible() {
      if (document.hidden) return;
      rememberVisit();
      document.removeEventListener("visibilitychange", visible);
    }
    document.addEventListener("visibilitychange", visible);
    visible();
    return () => document.removeEventListener("visibilitychange", visible);
  }, [show]);
  return show ? <p>{t("loomi.firstHint")}</p> : null;
}

export function ProactiveAgentView(props: LoomiProps) {
  const { t } = useT();
  const { agent, snapshot, running, onRun, onRefresh, onSettings, loomiAppearance, loadError } = props;
  const client = useVeloomClient();
  const { view } = agent;
  const pageRef = useRef<HTMLDivElement>(null);
  const [drop, setDrop] = useState(false);
  const [liveReport, setLiveReport] = useState<CoreProgress>();
  const [changing, setChanging] = useState(false);
  const [exportTarget, setExportTarget] = useState<{
    scope: LoomBriefExportScope;
    compileDateFallback?: string;
  } | null>(null);
  const loomiName = getLoomiDisplayName(loomiAppearance);
  const publishingBriefRef = useRef(false);
  const latestBriefCtxRef = useRef({
    agent,
    defaultDomain: props.defaultDomain,
    loomiName,
  });
  latestBriefCtxRef.current = { agent, defaultDomain: props.defaultDomain, loomiName };
  useEffect(() => {
    return subscribeTriggerLoomiBrief((detail) => {
      if (publishingBriefRef.current) return;
      publishingBriefRef.current = true;
      const { agent: curAgent, defaultDomain: curDomain, loomiName: curName } = latestBriefCtxRef.current;
      const upcoming = curAgent.view?.upcomingMeetings?.find((meeting) =>
        detail.meetingOriginalId
          ? meeting.originalId === detail.meetingOriginalId
          : !detail.domain || meeting.domain === detail.domain
      );
      const domain = upcoming?.domain ?? detail.domain ?? curDomain;
      const meetingOriginalId =
        detail.meetingOriginalId ?? (!detail.personQuery ? upcoming?.originalId : undefined);
      void publishLoomiPreMeetingBrief(client.loom2.core.lite, {
        domain,
        meetingOriginalId,
        personQuery: detail.personQuery,
      })
        .then(async (res) => {
          const focused = await focusPublishedLoomiBriefTurn(curAgent, res, pageRef.current);
          if (!focused) {
            pushFloatingToast(t("lt.brief.noUpcomingToast", { loomiName: curName }));
            requestAnimationFrame(() => document.getElementById("agent-input")?.focus());
          }
        })
        .catch((error) => {
          pushFloatingToast(formatIpcError(error, t("error.actionFailed")), { tone: "error" });
        })
        .finally(() => {
          publishingBriefRef.current = false;
        });
    });
  }, [client, t]);
  useEffect(
    () =>
      client.loom2.onProgress((report) => setLiveReport(report.status === "running" ? report : undefined)),
    [client]
  );
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "f") return;
      const root = pageRef.current;
      const active = document.activeElement;
      if (!root || !(active instanceof Node) || !root.contains(active)) return;
      if (
        active instanceof HTMLElement &&
        active.closest(".cm-editor, .mdxeditor, [data-pdf-viewer], [data-code-editor], [role='dialog']")
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      agent.setSearchOpen(true);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [agent]);
  const live = Boolean(liveReport);
  const busy = live || running || snapshot?.progress?.status === "running";
  const enabled = snapshot?.options.enabled;
  const returning = !!(
    enabled ||
    view?.turns.length ||
    view?.cards.length ||
    view?.work.length ||
    view?.more ||
    snapshot?.background?.lastScan ||
    snapshot?.actions.length ||
    snapshot?.documents.length ||
    snapshot?.library?.length ||
    snapshot?.matters?.length
  );
  useEffect(() => {
    if (returning && firstVisit()) rememberVisit();
  }, [returning]);
  const hasActiveSource =
    !!snapshot?.options.sources?.some((s) => !s.paused) || !!snapshot?.coverage.some((c) => !c.paused);
  const modelUnavailable = Boolean(snapshot?.options.unavailable);
  const ready = enabled && !modelUnavailable && hasActiveSource;
  async function update(operation?: "pause" | "resume") {
    setChanging(true);
    try {
      if (operation) await client.loom2.core.controlBackground(operation);
      else if (busy) await client.loom2.core.cancel();
      else if (!enabled) {
        await client.loom2.core.setEnabled(true);
        rememberVisit();
        const [fresh] = await Promise.all([
          client.loom2.core.overview().catch(() => snapshot),
          agent.refresh(),
          onRefresh(),
        ]);
        const activeNow =
          !!fresh?.options.sources?.some((s) => !s.paused) || !!fresh?.coverage.some((c) => !c.paused);
        if (fresh?.options.unavailable) onSettings("models");
        else if (!activeNow) onSettings("sources");
        return;
      } else if (!ready) {
        onSettings(modelUnavailable ? "models" : "sources");
        return;
      } else await onRun();
      await Promise.all([agent.refresh(), onRefresh()]);
    } catch (e) {
      agent.setError(formatIpcError(e, t("lc.view.updateFailed")));
    } finally {
      setChanging(false);
    }
  }
  const hasPendingApprovals = Boolean(
    (props.permissions?.length && props.respondPermission) || (props.requests?.length && props.respond)
  );
  const fallbackPermCooldownMs = usePermissionSwitchCooldown(props.permissions?.[0]?.requestId);
  const fallbackElicitCooldownMs = usePermissionSwitchCooldown(props.requests?.[0]?.requestId);
  const replication = useLoomiReplication(
    agent,
    !!enabled,
    props.project?.id,
    props.defaultDomain,
    view?.executions,
    hasPendingApprovals
  );
  const empty =
    !view?.turns.length && !agent.pendingChat && !view?.executions?.length && !hasPendingApprovals;
  const issue = agent.error || loadError || (enabled && (snapshot.options.unavailable || view?.gaps[0]));
  const isHistorical = view?.window?.mode === "around";
  const newerCount = view?.window?.newerCount ?? 0;
  return (
    <div
      ref={pageRef}
      className={styles.page}
      data-palette={loomiAppearance?.palette ?? "sky"}
      data-drop={drop || undefined}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("Files")) {
          event.preventDefault();
          setDrop(true);
        }
      }}
      onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)))
          setDrop(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        setDrop(false);
        if (replication.composer.pending) return;
        const files = Array.from(event.dataTransfer.files);
        if (replication.answering) replication.minimize();
        attachDroppedFiles(
          replication.composer,
          files,
          client.quickInbox.getDroppedFilePaths,
          !!enabled,
          props.defaultDomain,
          props.project?.path,
          props.defaultModelId
        );
        document.getElementById("agent-input")?.focus();
      }}
    >
      <LoomiHeader {...props} busy={busy} changing={changing} run={update} empty={empty} />
      {agent.searchOpen && (
        <LoomiTimelineSearchBar
          agent={agent}
          hasFace={!empty}
          onClose={() => {
            agent.setSearchOpen(false);
            pageRef.current?.querySelector<HTMLElement>("[role='log']")?.focus();
          }}
          onOpenRightPane={
            props.onToggleRightPane && !props.rightPaneOpen ? props.onToggleRightPane : undefined
          }
        />
      )}
      {isHistorical && (
        <div
          role="status"
          className={styles.historyBanner}
          data-has-face={(!empty && !agent.searchOpen) || undefined}
          data-testid="loomi-history-banner"
        >
          <span className={styles.historyStatus}>
            <span className={styles.historyDot} aria-hidden="true" />
            <span>{t("loom.search.viewingHistory")}</span>
          </span>
          <div className={styles.historyBannerActions}>
            {agent.canReturnOrigin && (
              <button
                type="button"
                className={`${styles.historyBtn} ${styles.historyBtnSoft}`}
                onClick={() => void agent.returnToOrigin()}
              >
                {t("loom.search.returnOrigin")}
              </button>
            )}
            <button
              type="button"
              className={`${styles.historyBtn} ${styles.historyBtnAccent}`}
              onClick={() => void agent.returnToLatest()}
            >
              {newerCount > 0
                ? t("loom.search.returnLatestWithCount", { count: newerCount })
                : t("loom.search.returnLatest")}
            </button>
          </div>
        </div>
      )}
      {issue && (
        <div
          role="alert"
          className={styles.alert}
          data-has-face={(!empty && !agent.searchOpen && !isHistorical) || undefined}
        >
          <span>{issue}</span>
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              agent.error || loadError
                ? void Promise.all([agent.refresh(), onRefresh()])
                : onSettings(modelUnavailable ? "models" : "sources")
            }
          >
            {agent.error || loadError
              ? t("loomi.refresh")
              : modelUnavailable
                ? t("loomi.configureModels")
                : t("loomi.viewScope")}
          </Button>
        </div>
      )}
      {!view ? (
        <div role="status" className={styles.empty}>
          {agent.error ? t("loomi.unavailable") : t("loomi.loading")}
          {hasPendingApprovals && (
            <div className={styles.timeline} data-testid="loomi-fallback-approvals">
              {props.permissions?.[0] && props.respondPermission && (
                <LoomiPermissionCard
                  key={props.permissions[0].requestId}
                  request={props.permissions[0]}
                  queueCount={props.permissions.length}
                  cooldownMs={fallbackPermCooldownMs}
                  onRespond={props.respondPermission}
                />
              )}
              {props.requests?.[0] && props.respond && (
                <ElicitationCard
                  key={props.requests[0].requestId}
                  request={props.requests[0]}
                  queueCount={props.requests.length}
                  cooldownMs={fallbackElicitCooldownMs}
                  onDecision={(requestId, decision) =>
                    props.respond!(props.requests![0]!.sessionId, requestId, decision)
                  }
                  onOpenExternalUrl={async (url) => Boolean((await client.files.openExternalUrl(url))?.ok)}
                />
              )}
            </div>
          )}
        </div>
      ) : view.turns.length || agent.pendingChat || view.executions?.length || hasPendingApprovals ? (
        <Timeline
          agent={agent}
          turns={view.turns}
          appearance={loomiAppearance}
          loomiName={loomiName}
          defaultDomain={props.defaultDomain}
          projectId={props.project?.id}
          onPreviewArtifact={props.onPreviewArtifact}
          onExportTurn={(turn) =>
            setExportTarget({
              scope: { mode: "turn", turnId: turn.id },
              compileDateFallback: formatLocalYmd(turn.createdAt),
            })
          }
          onExportBrief={(turn) =>
            setExportTarget({
              scope: { mode: "brief", turnId: turn.id },
              compileDateFallback: formatLocalYmd(turn.createdAt),
            })
          }
          requests={props.requests}
          respond={props.respond}
          permissions={props.permissions}
          respondPermission={props.respondPermission}
          cuaMonitor={props.cuaMonitor}
        />
      ) : (
        <div className={styles.empty}>
          <LoomiFace {...props} empty busy={busy} />
          {snapshot && !issue && !returning && !busy && <FirstHint />}
          {snapshot && (!enabled || !ready) && (
            <Button
              variant="secondary"
              size="sm"
              disabled={changing || busy}
              onClick={() => (enabled ? onSettings(modelUnavailable ? "models" : "sources") : void update())}
            >
              {enabled
                ? modelUnavailable
                  ? t("loomi.configureModels")
                  : t("loomi.chooseSources")
                : t("loomi.enableAction", { loomiName })}
            </Button>
          )}
          {snapshot && enabled && ready && !busy && (
            <Button variant="secondary" size="sm" disabled={changing} onClick={() => void update()}>
              <RefreshCw size={13} />
              {t("loomi.organizeNow")}
            </Button>
          )}
          {snapshot && enabled && !busy && (
            <div className={styles.starters} role="group" aria-label={t("loomi.startersAria")}>
              {EMPTY_STARTER_KEYS.map((starterKey) => {
                const prompt = t(starterKey);
                return (
                  <button
                    key={starterKey}
                    type="button"
                    className={styles.starter}
                    onClick={() => {
                      agent.setMode("chat");
                      agent.edit(agent.chatKey, {
                        text: prompt,
                        domain: agent.read(agent.chatKey).domain ?? props.defaultDomain,
                      });
                      requestAnimationFrame(() => document.getElementById("agent-input")?.focus());
                    }}
                  >
                    <Sparkles size={12} />
                    <span>{prompt}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
      {replication.slot}
      {!replication.answering && (
        <LoomiComposer
          {...props}
          agent={replication.composer}
          supplement={replication.supplement}
          enabled={!!enabled}
          readsRecords={snapshot?.options.selection.captures}
          models={view?.models}
          unavailable={!!snapshot?.options.unavailable}
        />
      )}
      <LoomiExportDialog
        scope={exportTarget?.scope ?? null}
        compileDateFallback={exportTarget?.compileDateFallback}
        onSwitchScope={(next) =>
          setExportTarget((prev) => (prev ? { ...prev, scope: next } : { scope: next }))
        }
        onClose={() => setExportTarget(null)}
      />
    </div>
  );
}
