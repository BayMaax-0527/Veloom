import { getLoomiDisplayName } from "@veloom/shared";
import { setActiveLocale, t as translate } from "@veloom/shared/I18n.js";
import type { LiteDomain, LiteExecution, LiteRequest } from "@veloom/shared/LoomLite";
import type {
  ElicitationDecisionPayload,
  ElicitationRequestPayload,
  ExternalSelectionSnapshot,
  PermissionRequestPayload,
  VeloomApi,
} from "@veloom/shared/Types";
import { ArrowUpRight, Pin, PinOff, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { isImeComposing } from "../app/ImeGuard.js";
import { syncDocumentLocale, useT } from "../app/UseLocale.js";
import { useLoomiDrafts } from "../app/UseLoomiDrafts.js";
import { usePersonalSkillReview } from "../app/UsePersonalSkillReview.js";
import { tryGetVeloomClient, useVeloomClient } from "../services/VeloomClient.js";
import { ElicitationCard } from "./ElicitationCard.js";
import { ExternalSelectionCard } from "./ExternalSelectionCard.js";
import { FloatingToastViewport, pushFloatingToast } from "./FloatingToast.js";
import { LoomiAvatar } from "./LoomiAvatar.js";
import { LoomiComposer } from "./LoomiComposer.js";
import { attachDroppedFiles } from "./LoomiComposerAttachments.js";
import styles from "./LoomiDialog.module.css";
import { LoomiPermissionCard } from "./LoomiPermissionCard.js";
import { LoomiThinkingBubble } from "./LoomiThinkingBubble.js";
import { MarkdownView } from "./MarkdownView.js";
import common from "./ProactiveAgentView.module.css";
import { loomiSurface } from "./surface/LoomiSurface.js";
import { loomiScope, references, removeReferences } from "./surface/SurfaceReferences.js";
import { useLoomiReplication } from "./UseLoomiReplication.js";
import { usePermissionSwitchCooldown } from "./UsePermissionSwitchCooldown.js";

type Popup = VeloomApi["loomiPopup"];
type PopupReply = Awaited<ReturnType<Popup["chat"]>>;

/** This surface has no journal or delivery bridge. Only the most recent answer is displayed. */
export function LoomiDialog() {
  const { t } = useT();
  const { loomiPopup, quickInbox } = useVeloomClient();
  const { onSkillEvent, editor: skillReview } = usePersonalSkillReview();
  const reviewingSkill = useRef(false);
  reviewingSkill.current = Boolean(skillReview);
  const [context, setContext] = useState<Awaited<ReturnType<Popup["context"]>>>();
  const [reply, setReply] = useState<PopupReply>();
  const [execution, setExecution] = useState<LiteExecution>();
  const [question, setQuestion] = useState("");
  const [error, setError] = useState("");
  const [pinned, setPinned] = useState(false);
  const [pending, setPending] = useState<"chat" | "create">();
  const [pendingPermissions, setPendingPermissions] = useState<PermissionRequestPayload[]>([]);
  const [pendingElicitations, setPendingElicitations] = useState<ElicitationRequestPayload[]>([]);
  const [pendingSelection, setPendingSelection] = useState<ExternalSelectionSnapshot | null>(null);
  const externalSelection = context?.importExternalSelection ? pendingSelection : null;
  const lastMainEpochRef = useRef(0);
  const dismissedMainEpochRef = useRef(0);
  const lastProjectIdRef = useRef<string | null | undefined>(undefined);
  const drafts = useLoomiDrafts(context?.project?.id);
  const chatKeyRef = useRef(drafts.chatKey);
  chatKeyRef.current = drafts.chatKey;
  const visible = useRef(true);
  const mountedRef = useRef(true);
  const pinnedRef = useRef(false);
  const speechActiveRef = useRef(false);
  const pickingFilesRef = useRef(false);
  const openingExternalUrlRef = useRef(false);
  const pendingRef = useRef<"chat" | "create" | undefined>(pending);
  pendingRef.current = pending;
  const executionRef = useRef<LiteExecution | undefined>(execution);
  executionRef.current = execution;
  const pendingPermissionsRef = useRef<PermissionRequestPayload[]>(pendingPermissions);
  pendingPermissionsRef.current = pendingPermissions;
  const pendingElicitationsRef = useRef<ElicitationRequestPayload[]>(pendingElicitations);
  pendingElicitationsRef.current = pendingElicitations;
  const cancelSpeechRef = useRef<(() => void) | null>(null);
  const loadSeqRef = useRef(0);
  const visit = useRef(0);
  const resumed = useRef<string | undefined>(undefined);
  const activeRequestIdRef = useRef<string | undefined>(undefined);
  const stoppedIdsRef = useRef(new Set<string>());
  const todoRequest = useRef<{ key: string; id: string } | null>(null);
  const answer = useRef<HTMLDivElement>(null);
  const requestId = execution?.requestId;
  // The popup has no access to the journal. Reconnect only to its own active request.
  useEffect(() => {
    if (!requestId) return;
    const activeId = requestId;
    let disposed = false;
    let timer: number | undefined;
    async function observe() {
      if (disposed) return;
      try {
        if (!document.hidden && visible.current) {
          const ctx = await loomiPopup.context();
          if (disposed) return;
          setContext((prev) => (prev ? { ...prev, ...ctx } : ctx));
          if (ctx.pendingPermissions) setPendingPermissions(ctx.pendingPermissions);
          if (ctx.pendingElicitations) setPendingElicitations(ctx.pendingElicitations);
          const next = ctx.executions?.find((item) => item.origin === "popup" && item.requestId === activeId);
          if (!next && resumed.current === activeId && activeRequestIdRef.current !== activeId) {
            resumed.current = undefined;
            if (!stoppedIdsRef.current.has(activeId)) {
              setReply(
                (prev) =>
                  prev ?? {
                    text: translate("loomi.popup.completedInMain"),
                    target: { label: translate("loomi.popup.viewInMain") },
                  }
              );
            }
          }
          setExecution((previous) =>
            !previous || previous.requestId !== activeId || (next && next.sequence < previous.sequence)
              ? previous
              : next
          );
        }
      } catch {
        // A temporary disconnect need not end the pending chat.
      }
      if (!disposed) timer = window.setTimeout(observe, 750);
    }
    timer = window.setTimeout(observe, 350);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [requestId, loomiPopup]);
  async function stop(id: string) {
    stoppedIdsRef.current.add(id);
    try {
      await loomiPopup.stop(id);
    } catch (error) {
      stoppedIdsRef.current.delete(id);
      setError(formatIpcError(error, translate("error.stopFailed")));
    }
  }

  const dropExternalSelection = useCallback(() => {
    dismissedMainEpochRef.current = lastMainEpochRef.current;
    setPendingSelection(null);
  }, []);

  useLayoutEffect(() => {
    // A selection can arrive before the initial context. Only a resolved context establishes a project.
    if (!context) return;
    const nextProjectId = context.project?.id ?? null;
    const switched = lastProjectIdRef.current !== undefined && lastProjectIdRef.current !== nextProjectId;
    lastProjectIdRef.current = nextProjectId;
    if (switched || (pendingSelection && !context.importExternalSelection)) dropExternalSelection();
  }, [context, pendingSelection, dropExternalSelection]);

  useEffect(() => {
    let active = true;
    mountedRef.current = true;
    function hasActiveFlow() {
      return Boolean(
        pendingRef.current ||
          executionRef.current ||
          activeRequestIdRef.current ||
          reviewingSkill.current ||
          pendingPermissionsRef.current.length > 0 ||
          pendingElicitationsRef.current.length > 0 ||
          openingExternalUrlRef.current
      );
    }
    async function load() {
      const seq = ++loadSeqRef.current;
      visible.current = true;
      openingExternalUrlRef.current = false;
      try {
        const ctx = await loomiPopup.context();
        if (!active || seq !== loadSeqRef.current) return;
        document.documentElement.dataset.theme = ctx.theme;
        if (ctx.locale) {
          setActiveLocale(ctx.locale);
          syncDocumentLocale(ctx.locale);
        }
        if (typeof ctx.contentFontSize === "number") {
          document.documentElement.style.setProperty(
            "--vl-content-font-size",
            `calc(${ctx.contentFontSize}px * var(--vl-font-scale, 1))`
          );
        }
        if (typeof ctx.codeFontSize === "number") {
          document.documentElement.style.setProperty(
            "--vl-code-font-size",
            `calc(${ctx.codeFontSize}px * var(--vl-font-scale, 1))`
          );
        }
        setContext(ctx);
        if (ctx.externalSelection && typeof ctx.externalSelection.epoch === "number") {
          const ev = ctx.externalSelection;
          if (
            ev.epoch >= lastMainEpochRef.current &&
            !(ev.epoch === lastMainEpochRef.current && ev.epoch === dismissedMainEpochRef.current)
          ) {
            lastMainEpochRef.current = ev.epoch;
            setPendingSelection(ev.snapshot ?? null);
          }
        }
        if (ctx.pendingPermissions) setPendingPermissions(ctx.pendingPermissions);
        if (ctx.pendingElicitations) setPendingElicitations(ctx.pendingElicitations);
        const running = ctx.executions?.find((item) => item.origin === "popup");
        resumed.current = running?.requestId;
        setExecution((previous) => {
          if (!running && previous && previous.requestId === activeRequestIdRef.current) return previous;
          return previous &&
            running &&
            previous.requestId === running.requestId &&
            previous.sequence > running.sequence
            ? previous
            : running;
        });
        const nextPinned = Boolean(ctx.pinned);
        pinnedRef.current = nextPinned;
        setPinned(nextPinned);
        requestAnimationFrame(() => document.getElementById("agent-input")?.focus());
      } catch (e) {
        if (!active || seq !== loadSeqRef.current) return;
        setError(formatIpcError(e, translate("error.loadSettingsFailed")));
      }
    }
    function clear() {
      visible.current = false;
      loadSeqRef.current++;
      resumed.current = undefined;
      visit.current++;
      dismissedMainEpochRef.current = lastMainEpochRef.current;
      setPendingSelection(null);
      for (const domain of ["work", "personal"] as const) {
        const scope = loomiScope(chatKeyRef.current, domain);
        removeReferences(scope, references(scope));
      }
      setExecution(undefined);
      setQuestion("");
      setReply(undefined);
      setError("");
    }
    function onBlur() {
      visible.current = false;
      if (!pinnedRef.current && !pickingFilesRef.current && !speechActiveRef.current && !hasActiveFlow()) {
        clear();
      }
    }
    function onEscape(event: KeyboardEvent) {
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !reviewingSkill.current &&
        !isImeComposing(event) &&
        !speechActiveRef.current &&
        !document.querySelector('[role="menu"]') &&
        !document.querySelector('[role="listbox"]')
      ) {
        cancelSpeechRef.current?.();
        dismissedMainEpochRef.current = lastMainEpochRef.current;
        setPendingSelection(null);
        if (!pinnedRef.current) clear();
        void loomiPopup.hide();
      }
    }
    function visibility() {
      if (document.hidden) {
        visible.current = false;
        cancelSpeechRef.current?.();
        dismissedMainEpochRef.current = lastMainEpochRef.current;
        setPendingSelection(null);
        if (!pinnedRef.current && !hasActiveFlow()) clear();
      }
    }
    void load();
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("keydown", onEscape);
    window.addEventListener("focus", load);
    window.addEventListener("blur", onBlur);
    const unsubEvent = loomiPopup.onEvent?.((ev) => {
      onSkillEvent(ev);
      if (ev.type === "permission_request" && ev.sessionId.startsWith("loomi:")) {
        setPendingPermissions((prev) =>
          prev.some((item) => item.requestId === ev.request.requestId) ? prev : [...prev, ev.request]
        );
      } else if (ev.type === "permission_resolved") {
        setPendingPermissions((prev) => prev.filter((item) => item.requestId !== ev.requestId));
      } else if (ev.type === "elicitation_request" && ev.sessionId.startsWith("loomi:")) {
        setPendingElicitations((prev) =>
          prev.some((item) => item.requestId === ev.request.requestId) ? prev : [...prev, ev.request]
        );
      } else if (ev.type === "elicitation_resolved") {
        setPendingElicitations((prev) => prev.filter((item) => item.requestId !== ev.requestId));
      } else if (ev.type === "app_state_restored") {
        resumed.current = undefined;
        activeRequestIdRef.current = undefined;
        stoppedIdsRef.current.clear();
        openingExternalUrlRef.current = false;
        visit.current++;
        setPending(undefined);
        setExecution(undefined);
        setPendingPermissions([]);
        setPendingElicitations([]);
        setQuestion("");
        setReply(undefined);
        setError("");
        if (visible.current) void load();
      }
    });
    const unsubExternalSelection = loomiPopup.onExternalSelection?.((ev) => {
      if (!ev || typeof ev.epoch !== "number") return;
      if (ev.epoch < lastMainEpochRef.current) return;
      if (ev.epoch === lastMainEpochRef.current && ev.epoch === dismissedMainEpochRef.current) return;
      lastMainEpochRef.current = ev.epoch;
      if (!ev.snapshot) {
        setPendingSelection(null);
        return;
      }
      setPendingSelection(ev.snapshot);
    });
    const unsubLocale = loomiPopup.onLocaleChanged?.((payload) => {
      if (!payload?.resolved) return;
      setActiveLocale(payload.resolved);
      syncDocumentLocale(payload.resolved);
    });
    return () => {
      active = false;
      mountedRef.current = false;
      unsubEvent?.();
      unsubExternalSelection?.();
      unsubLocale?.();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("keydown", onEscape);
      window.removeEventListener("focus", load);
      window.removeEventListener("blur", onBlur);
    };
  }, [loomiPopup, onSkillEvent]);

  async function togglePin() {
    const next = !pinnedRef.current;
    pinnedRef.current = next;
    setPinned(next);
    try {
      const res = await loomiPopup.setPinned(next);
      pinnedRef.current = res.pinned;
      setPinned(res.pinned);
    } catch {
      // ignore if detached mock lacks setPinned implementation
    }
  }

  async function open(target: Parameters<Popup["open"]>[0]) {
    cancelSpeechRef.current?.();
    const origin = visit.current;
    setError("");
    try {
      await loomiPopup.open(target);
    } catch (error) {
      if (visible.current && visit.current === origin) {
        setError(translate("loomi.popup.mainNotOpen") + formatIpcError(error, ""));
      }
    }
  }
  async function createTodoEntry(
    title: string,
    domain: LiteDomain,
    paths: string[],
    options?: { preserveReply?: boolean }
  ) {
    if (pending) return false;
    const origin = visit.current;
    const key = JSON.stringify([title, domain, paths]);
    if (todoRequest.current?.key !== key) {
      todoRequest.current = { key, id: crypto.randomUUID() };
    }
    setPending("create");
    setError("");
    try {
      const created = await loomiPopup.createTodo({
        requestId: todoRequest.current.id,
        title,
        domain,
        paths: paths.length ? paths : undefined,
      });
      todoRequest.current = null;
      if (mountedRef.current && visit.current === origin) {
        if (options?.preserveReply && reply) {
          pushFloatingToast(translate("loomi.popup.todoSaved", { title: created.title }));
        } else {
          setQuestion("");
          setReply({
            text: translate("loomi.popup.todoSaved", { title: created.title }),
            target: created.workId
              ? {
                  workId: created.workId,
                  label: translate("loomi.popup.viewTodoInMain"),
                }
              : undefined,
          });
        }
      }
      return true;
    } catch (e) {
      if (mountedRef.current && visit.current === origin)
        setError(formatIpcError(e, translate("loomi.popup.todoFailed")));
      return false;
    } finally {
      setPending(undefined);
    }
  }
  const agent = {
    ...drafts,
    pending: pending ?? (execution ? ("chat" as const) : undefined),
    setError,
    create: (title: string, domain: LiteDomain, paths: string[]) => createTodoEntry(title, domain, paths),
    run: async (request: LiteRequest) => {
      if (request.op !== "chat" || pending || execution) return false;
      const { op: _, text, domain, ...options } = request;
      const id = options.requestId ?? crypto.randomUUID();
      activeRequestIdRef.current = id;
      setExecution({
        requestId: id,
        sequence: 0,
        label: translate("loomi.submitting"),
        origin: "popup",
        startedAt: Date.now(),
      });
      const origin = visit.current;
      setQuestion(request.text);
      setPending("chat");
      setReply(undefined);
      try {
        const result = await loomiPopup.chat(text, domain ?? "work", { ...options, requestId: id });
        if (mountedRef.current && (visit.current === origin || resumed.current === id)) {
          setReply(result);
          if (visible.current) requestAnimationFrame(() => answer.current?.scrollTo({ top: 0 }));
        }
        return true;
      } catch (e) {
        const userStopped = stoppedIdsRef.current.has(id);
        stoppedIdsRef.current.delete(id);
        if (!userStopped && mountedRef.current && (visit.current === origin || resumed.current === id))
          setError(formatIpcError(e, translate("loomi.popup.chatFailed")));
        return false;
      } finally {
        stoppedIdsRef.current.delete(id);
        if (activeRequestIdRef.current === id) activeRequestIdRef.current = undefined;
        if (resumed.current === id) resumed.current = undefined;
        setExecution((previous) => (previous?.requestId === id ? undefined : previous));
        setPending((prev) => (prev === "chat" ? undefined : prev));
      }
    },
  };

  const loomiName = getLoomiDisplayName(context?.appearance);
  const activeSessionKey = execution?.sessionId ?? (requestId ? `loomi:${requestId}` : null);
  const matchedPermQueue = activeSessionKey
    ? pendingPermissions.filter((item) => item.sessionId === activeSessionKey)
    : [];
  const activePermQueue = matchedPermQueue.length > 0 ? matchedPermQueue : pendingPermissions;
  const activePerm = activePermQueue[0];
  const matchedElicitQueue = activeSessionKey
    ? pendingElicitations.filter((item) => item.sessionId === activeSessionKey)
    : [];
  const activeElicitQueue = matchedElicitQueue.length > 0 ? matchedElicitQueue : pendingElicitations;
  const activeElicit = activeElicitQueue[0];
  const permCooldownMs = usePermissionSwitchCooldown(activePerm?.requestId);
  const elicitCooldownMs = usePermissionSwitchCooldown(activeElicit?.requestId);

  const approval = useRef<HTMLDivElement>(null);
  const activePermissionId = activePerm?.requestId;
  useLayoutEffect(() => {
    if (activePermissionId) approval.current?.scrollIntoView?.({ block: "nearest" });
  }, [activePermissionId]);
  const origin = visit.current;
  const replication = useLoomiReplication(
    agent,
    !!context?.enabled,
    context?.project?.id,
    context?.domain ?? "work",
    execution ? [execution] : undefined,
    Boolean(activePerm || activeElicit),
    {
      onExecution: (next) => setExecution((previous) => previous ?? next),
      onReply: (next) => {
        if (!mountedRef.current || origin !== visit.current) return;
        setReply(next);
        if (visible.current) requestAnimationFrame(() => answer.current?.scrollTo({ top: 0 }));
      },
    }
  );
  const progress =
    agent.pending &&
    !replication.waiting &&
    (pending === "create" ? (
      t("loomi.popup.savingTodo")
    ) : (
      <LoomiThinkingBubble
        appearance={context?.appearance}
        activityLabel={execution?.label || t("loomi.popup.waitingReply")}
        onStop={requestId ? () => stop(requestId) : undefined}
      />
    ));
  async function respondPopupPermission(sessionId: string, reqId: string, optionId: string | null) {
    if (!loomiPopup.respondPermission) {
      throw new Error(translate("error.permissionSubmitFailed"));
    }
    const res = await loomiPopup.respondPermission(reqId, optionId, sessionId);
    if (res && !res.ok) throw new Error(translate("error.permissionSubmitFailed"));
    if (mountedRef.current) {
      setPendingPermissions((prev) => prev.filter((item) => item.requestId !== reqId));
    }
  }

  async function respondPopupElicitation(
    sessionId: string,
    reqId: string,
    decision: ElicitationDecisionPayload
  ) {
    if (!loomiPopup.respondElicitation) {
      throw new Error(translate("error.elicitationSubmitFailed"));
    }
    const res = await loomiPopup.respondElicitation(reqId, decision, sessionId);
    if (res && !res.ok) throw new Error(translate("error.elicitationSubmitFailed"));
    if (mountedRef.current) {
      setPendingElicitations((prev) => prev.filter((item) => item.requestId !== reqId));
    }
  }
  return (
    <div
      className={styles.shell}
      data-palette={context?.appearance?.palette ?? "sky"}
      onDragOver={(e) => {
        if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
        e.preventDefault();
      }}
      onDrop={(e) => {
        const types = Array.from(e.dataTransfer?.types ?? []);
        const files = Array.from(e.dataTransfer?.files ?? []);
        if (!types.includes("Files") && files.length === 0) return;
        e.preventDefault();
        if (replication.composer.pending || speechActiveRef.current) return;
        if (replication.answering) replication.minimize();
        attachDroppedFiles(
          replication.composer,
          files,
          quickInbox.getDroppedFilePaths,
          !!context?.enabled,
          context?.domain ?? "work",
          context?.project?.path,
          context?.defaultModelId
        );
      }}
    >
      <div
        className={styles.dialog}
        role="dialog"
        aria-label={t("loomi.popup.dialogAria", { loomiName })}
        data-approval-pending={activePerm && replication.composer.pending === "chat" ? "true" : undefined}
      >
        <header>
          <LoomiAvatar
            appearance={context?.appearance}
            size={28}
            state={agent.pending ? "thinking" : "idle"}
            animated={!!agent.pending}
          />
          <b className={styles.brand}>{loomiName}</b>
          {context && !context.enabled && (
            <>
              <small>{t("loomi.popup.notEnabled")}</small>
              <button type="button" className={styles.jump} onClick={() => void open({ openScope: true })}>
                {t("loomi.popup.goEnable")}
                <ArrowUpRight size={12} />
              </button>
            </>
          )}
          <div className={styles.headActions}>
            <button
              type="button"
              className="vl-icon-button"
              aria-label={pinned ? t("loomi.popup.unpin") : t("loomi.popup.pin")}
              aria-pressed={pinned}
              title={pinned ? t("loomi.popup.unpin") : t("loomi.popup.pin")}
              onClick={() => void togglePin()}
            >
              {pinned ? <PinOff size={14} /> : <Pin size={14} />}
            </button>
            <button
              type="button"
              className="vl-icon-button"
              aria-label={t("loomi.popup.close")}
              onClick={() => {
                cancelSpeechRef.current?.();
                void loomiPopup.hide();
              }}
            >
              <X size={15} />
            </button>
          </div>
        </header>
        {(reply || agent.pending || error || activePerm || activeElicit) && (
          <div ref={answer} className={styles.reply} role="status">
            {question && (
              <div className={common.user} role="group" aria-label={t("loomi.popup.yourMessage")}>
                <div className={common.bubble}>{question}</div>
              </div>
            )}
            {activePerm ? (
              <div className={styles.approval} ref={approval}>
                {progress}
                <LoomiPermissionCard
                  key={activePerm.requestId}
                  request={activePerm}
                  queueCount={activePermQueue.length}
                  cooldownMs={permCooldownMs}
                  onRespond={respondPopupPermission}
                />
              </div>
            ) : (
              progress
            )}
            {activeElicit && (
              <ElicitationCard
                key={activeElicit.requestId}
                request={activeElicit}
                queueCount={activeElicitQueue.length}
                cooldownMs={elicitCooldownMs}
                onDecision={(reqId, decision) =>
                  respondPopupElicitation(activeElicit.sessionId, reqId, decision)
                }
                onOpenExternalUrl={async (url) => {
                  openingExternalUrlRef.current = true;
                  try {
                    const res = await tryGetVeloomClient()?.files?.openExternalUrl?.(url);
                    if (!res?.ok) openingExternalUrlRef.current = false;
                    return Boolean(res?.ok);
                  } catch {
                    openingExternalUrlRef.current = false;
                    return false;
                  }
                }}
              />
            )}
            {execution?.waitingForInput && !activePerm && !activeElicit && !replication.waiting && (
              <button type="button" className={styles.jump} onClick={() => void open({})}>
                {t("loomi.popup.openInMain")}
                <ArrowUpRight size={13} />
              </button>
            )}
            {reply?.risk && (
              <span className={common.warning}>
                {t("loomi.popup.sensitivePrefix")}
                {reply.risk}
              </span>
            )}
            {reply?.text &&
              (() => {
                const surface =
                  reply.turnId && reply.domain
                    ? loomiSurface(
                        {
                          ...agent,
                          create: (title, domain, paths) =>
                            createTodoEntry(title, domain, paths, { preserveReply: true }),
                        },
                        reply.turnId,
                        reply.domain
                      )
                    : undefined;
                const splitRichCards = Boolean(
                  surface &&
                    /(?:^|\n)[ \t]*(?:`{3,}|~{3,})[ \t]*(?:veloom-ui|veloom-app|veloom-chart|evercalc-chart)\b/i.test(
                      reply.text
                    )
                );
                return (
                  <div
                    className={common.turn}
                    role="group"
                    aria-label={t("loomi.popup.replyAria", { loomiName })}
                  >
                    <div className={splitRichCards ? common.turnContent : common.bubble}>
                      <MarkdownView
                        passive
                        content={reply.text}
                        proseGroupClassName={splitRichCards ? common.bubble : undefined}
                        surface={surface}
                      />
                    </div>
                  </div>
                );
              })()}
            {reply?.target && (
              <div className={styles.jumpRow}>
                <button
                  type="button"
                  className={styles.jump}
                  onClick={() => {
                    if (!reply.target) return;
                    const { workId, cardId, productId } = reply.target;
                    void open({
                      ...(workId && { workId }),
                      ...(cardId && { cardId }),
                      ...(productId && { productId }),
                    });
                  }}
                >
                  <span>{reply.target.label}</span>
                  <ArrowUpRight size={13} />
                </button>
              </div>
            )}
            {error && (
              <div className={common.warning} role="alert">
                {error}
              </div>
            )}
          </div>
        )}
        {externalSelection && (
          <ExternalSelectionCard snapshot={externalSelection} onRemove={dropExternalSelection} />
        )}
        {replication.slot}
        {context && !replication.answering && (
          <LoomiComposer
            agent={replication.composer}
            supplement={replication.supplement}
            enabled={context.enabled}
            readsRecords={context.readsRecords}
            models={context.models}
            unavailable={context.unavailable}
            defaultDomain={context.domain}
            enterKeyMode={context.enterKeyMode}
            project={context.project}
            defaultProviderId={context.defaultProviderId}
            defaultModelId={context.defaultModelId}
            skills={context.skills}
            promptTemplates={context.promptTemplates ?? []}
            listProjectFiles={loomiPopup.listProjectFiles}
            loomiAppearance={context.appearance}
            cancelSpeechRef={cancelSpeechRef}
            externalSelection={externalSelection}
            onConsumeExternalSelection={dropExternalSelection}
            onSpeechActiveChange={(active) => {
              speechActiveRef.current = active;
            }}
            onPickingFilesChange={(picking) => {
              pickingFilesRef.current = picking;
            }}
          />
        )}
        <FloatingToastViewport scope="app" />
      </div>
      {skillReview}
    </div>
  );
}
