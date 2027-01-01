import { t as translate } from "@veloom/shared/I18n.js";
import type {
  LiteDomain,
  LiteRequest,
  LiteSearchCursor,
  LiteSearchResult,
  LiteTurn,
  LiteView,
  LiteWorkView,
} from "@veloom/shared/LoomLite";
import { useCallback, useEffect, useRef, useState } from "react";
import { getVeloomClient } from "../services/VeloomClient.js";
import { formatIpcError } from "./ErrorMessages.js";
import { useT } from "./UseLocale.js";
import { useLoomiDrafts } from "./UseLoomiDrafts.js";

export type AgentFilter = "all" | "owner_todo" | "deliverables" | "advice" | "awaiting_other";
export type AgentSelection = {
  workId?: string;
  cardId?: string;
  productId?: string;
  basis?: boolean;
  inWorkbench?: boolean;
};
export type AgentTurnTarget = {
  turnId: string;
  cardId?: string;
  workId?: string;
  productId?: string;
  query?: string;
};
export type AgentSearchParams = {
  query?: string;
  domain?: LiteDomain | "all";
  date?: string;
  deliverablesOnly?: boolean;
  limit?: number;
  cursor?: LiteSearchCursor;
};
export type AgentController = ReturnType<typeof useProactiveAgent>;
export function unfinished(work: LiteWorkView) {
  return work.progress !== "done" && work.progress !== "cancelled";
}

/** Only the private agent page loads the journal. Project tabs never receive its text. */
export function useProactiveAgent(active: boolean, refreshSignal: number, projectId?: string | null) {
  const { t } = useT();
  const [view, setView] = useState<LiteView>();
  const [actionPending, setActionPending] = useState<LiteRequest["op"]>();
  const [chatPending, setChatPending] = useState(false);
  const [submittingChatKey, setSubmittingChatKey] = useState<string | null>(null);
  const [pendingChat, setPendingChat] =
    useState<Pick<LiteTurn, "requestId" | "text" | "domain" | "createdAt" | "attachments">>();
  const [error, setErrorState] = useState("");
  const backgroundErrorRef = useRef(false);
  const setError = useCallback((next: string) => {
    backgroundErrorRef.current = false;
    setErrorState(next);
  }, []);
  const [filter, setFilter] = useState<AgentFilter>("all");
  const [selection, select] = useState<AgentSelection>();
  const [limit, setLimit] = useState(60);
  const [brief, setBrief] = useState<{ id: string; cardIds: string[] }>();
  const [searchOpen, setSearchOpen] = useState(false);
  const [windowAnchor, setWindowAnchor] = useState<AgentTurnTarget | null>(null);
  const [highlightedTurnId, setHighlightedTurnId] = useState<string | null>(null);
  const [originStack, setOriginStack] = useState<Array<"latest" | AgentTurnTarget>>([]);

  const visible = useRef(active);
  const createRequest = useRef<{ key: string; id: string } | null>(null);
  const stoppedRequests = useRef(new Set<string>());
  const generation = useRef(0);
  const searchSeq = useRef(0);
  const chatWriting = useRef(false);
  const actionWriting = useRef(false);
  const windowAnchorRef = useRef<AgentTurnTarget | null>(null);
  windowAnchorRef.current = windowAnchor;
  const viewRef = useRef<LiteView | undefined>(view);
  viewRef.current = view;
  // The host already counts permitted turns beyond the window. If it reached
  // the live edge at entry, later replies can also arrive inside the window.
  const historyEdge = useRef<{ time: number; ids: Set<string> } | null>(null);
  const pendingJumpRef = useRef<AgentTurnTarget | null>(null);

  const refresh = useCallback(async () => {
    if (!visible.current) return;
    const token = ++generation.current;
    const anchor = windowAnchorRef.current;
    try {
      const next = await getVeloomClient().loom2.core.lite(
        anchor ? { op: "view", aroundTurnId: anchor.turnId, before: 30, after: 30 } : { op: "view", limit }
      );
      if (token !== generation.current) return;
      if (anchor && next.window?.anchorFound === false) {
        historyEdge.current = null;
        windowAnchorRef.current = null;
        setWindowAnchor(null);
        setHighlightedTurnId(null);
        const latest = await getVeloomClient().loom2.core.lite({ op: "view", limit });
        if (token !== generation.current) return;
        setView(latest);
        setError(translate("ah.agent.historyUnavailable"));
        return;
      }
      const edge = historyEdge.current;
      if (anchor && next.window && edge) {
        const arrived = next.turns.filter(
          (turn) => turn.createdAt >= edge.time && !edge.ids.has(turn.id)
        ).length;
        const newerCount = (next.window.newerCount ?? 0) + arrived;
        setView({ ...next, window: { ...next.window, newerCount, hasNewer: newerCount > 0 } });
      } else setView(next);
      if (backgroundErrorRef.current) {
        backgroundErrorRef.current = false;
      } else {
        setErrorState("");
      }
    } catch (e) {
      if (token !== generation.current) return;
      setError(formatIpcError(e, translate("ah.agent.loadFailed")));
    }
  }, [limit, setError]);

  const jumpToTurn = useCallback(
    async (target: AgentTurnTarget, opts?: { recordOrigin?: boolean }): Promise<{ found: boolean }> => {
      if (!visible.current) {
        pendingJumpRef.current = target;
        return { found: true };
      }
      const token = ++generation.current;
      try {
        const next = await getVeloomClient().loom2.core.lite({
          op: "view",
          aroundTurnId: target.turnId,
          before: 30,
          after: 30,
        });
        if (token !== generation.current) return { found: false };
        if (next.window?.anchorFound === false) {
          if (!viewRef.current) {
            await refresh();
          }
          setError(translate("ah.agent.historyUnavailable"));
          return { found: false };
        }
        if (opts?.recordOrigin !== false) {
          const prev = windowAnchorRef.current;
          setOriginStack((stack) => [...stack.slice(-9), prev ?? "latest"]);
        }
        const tail = next.turns.at(-1);
        historyEdge.current =
          tail && !next.window?.hasNewer
            ? { time: tail.createdAt, ids: new Set(next.turns.map((turn) => turn.id)) }
            : null;
        windowAnchorRef.current = target;
        setWindowAnchor(target);
        setHighlightedTurnId(target.turnId);
        setView(next);
        setError("");
        if (target.cardId || target.workId || target.productId) {
          select({
            cardId: target.cardId,
            workId: target.workId,
            productId: target.productId,
          });
        }
        return { found: true };
      } catch (e) {
        if (token === generation.current) {
          setError(formatIpcError(e, translate("ah.agent.locateHistoryFailed")));
        }
        return { found: false };
      }
    },
    [refresh, setError]
  );

  const returnToLatest = useCallback(async () => {
    historyEdge.current = null;
    setWindowAnchor(null);
    setHighlightedTurnId(null);
    setOriginStack([]);
    windowAnchorRef.current = null;
    await refresh();
  }, [refresh]);

  const returnToOrigin = useCallback(async () => {
    const prev = originStack[originStack.length - 1];
    if (!prev || prev === "latest") {
      await returnToLatest();
      return;
    }
    setOriginStack((stack) => stack.slice(0, -1));
    const res = await jumpToTurn(prev, { recordOrigin: false });
    if (!res.found) {
      await returnToLatest();
    }
  }, [originStack, returnToLatest, jumpToTurn]);

  const searchTimeline = useCallback(async (params: AgentSearchParams): Promise<LiteSearchResult | null> => {
    const seq = ++searchSeq.current;
    try {
      const res = await getVeloomClient().loom2.core.lite({
        op: "search",
        query: params.query,
        domain: params.domain,
        date: params.date,
        deliverablesOnly: params.deliverablesOnly,
        limit: params.limit,
        cursor: params.cursor,
      });
      if (seq !== searchSeq.current) return null;
      return (
        res.search ?? {
          hits: [],
          indexing: {
            complete: true,
            indexedTurns: 0,
            totalTurns: 0,
            indexedCards: 0,
            totalCards: 0,
            pendingDirty: 0,
          },
        }
      );
    } catch {
      if (seq !== searchSeq.current) return null;
      return null;
    }
  }, []);

  const lastSignal = useRef(refreshSignal);
  useEffect(() => {
    if (lastSignal.current !== refreshSignal && visible.current) void refresh();
    lastSignal.current = refreshSignal;
  }, [refreshSignal, refresh]);
  useEffect(() => {
    visible.current = active;
    if (!active) {
      setView(undefined);
      if (!chatWriting.current) setPendingChat(undefined);
      setBrief(undefined);
      return;
    }
    if (pendingJumpRef.current) {
      const queued = pendingJumpRef.current;
      pendingJumpRef.current = null;
      void jumpToTurn(queued);
    } else {
      void refresh();
    }
    const resume = () => void refresh();
    window.addEventListener("focus", resume);
    return () => {
      visible.current = false;
      generation.current++;
      window.removeEventListener("focus", resume);
    };
  }, [active, refresh, jumpToTurn]);
  const run = useCallback(
    async (request: LiteRequest) => {
      const isChat = request.op === "chat";
      const lockRef = isChat ? chatWriting : actionWriting;
      if (lockRef.current || !visible.current) return false;
      lockRef.current = true;
      const token = ++generation.current;
      if (isChat) {
        setChatPending(true);
        historyEdge.current = null;
        setWindowAnchor(null);
        windowAnchorRef.current = null;
        setHighlightedTurnId(null);
        setOriginStack([]);
        setPendingChat({
          text: request.text,
          requestId: request.requestId,
          attachments: request.attachments?.map(({ id, name }) => ({ id, name })),
          domain: request.domain ?? "work",
          createdAt: Date.now(),
        });
      } else {
        setActionPending(request.op);
      }
      backgroundErrorRef.current = false;
      setErrorState("");
      try {
        const next = await getVeloomClient().loom2.core.lite(request);
        if (isChat && request.focusedCardId) {
          const successor = next.cards.find(
            (c) => c.facets.execution?.previousCardId === request.focusedCardId
          );
          if (successor) {
            select((prev) =>
              prev?.cardId === request.focusedCardId
                ? { ...prev, cardId: successor.id, productId: undefined }
                : prev
            );
          }
        }
        // An onUpdated event during an IPC round trip can supersede its snapshot.
        if (token === generation.current && limit === 60 && !windowAnchorRef.current) {
          if (visible.current) setView(next);
        } else if (visible.current) {
          await refresh();
        }
        return true;
      } catch (e) {
        const reqId = isChat ? request.requestId : undefined;
        const userStopped = Boolean(reqId && stoppedRequests.current.has(reqId));
        if (reqId) stoppedRequests.current.delete(reqId);
        if (userStopped) {
          if (visible.current) await refresh();
        } else {
          if (!visible.current) backgroundErrorRef.current = true;
          setErrorState(formatIpcError(e, translate("ah.agent.actionIncomplete")));
        }
        return false;
      } finally {
        if (isChat && request.requestId) stoppedRequests.current.delete(request.requestId);
        lockRef.current = false;
        if (isChat) {
          setChatPending(false);
          setPendingChat(undefined);
        } else {
          setActionPending(undefined);
        }
      }
    },
    [refresh, limit]
  );

  // Cancellation must bypass the mutation lock held by an in-flight chat.
  const stop = useCallback(
    async (requestId: string) => {
      stoppedRequests.current.add(requestId);
      try {
        await getVeloomClient().loom2.core.lite({ op: "stop", requestId });
        await refresh();
      } catch (e) {
        stoppedRequests.current.delete(requestId);
        if (!visible.current) backgroundErrorRef.current = true;
        setErrorState(formatIpcError(e, translate("ah.agent.stopFailed")));
      }
    },
    [refresh]
  );
  const work = view?.work.find((w) => w.id === selection?.workId);
  const card = selection?.cardId
    ? view?.cards.find((c) => c.id === selection.cardId)
    : work && view?.cards.find((c) => c.workId === work.id && (c.state === "open" || c.state === "prepared"));
  const product =
    card && selection?.productId
      ? [
          ...(card.facets.replyDrafts ?? []).map((draft) => ({
            id: draft.id,
            title: draft.subject || t("ah.agent.replyDraft"),
            revision: draft.revision,
          })),
          ...(card.facets.filePlans ?? []).map((plan) => ({
            id: plan.id,
            title: plan.title || t("ah.agent.fileRevision"),
            revision: plan.revision,
          })),
          ...(card.facets.tables ?? []),
          ...(card.facets.events ?? []),
          ...(card.facets.artifacts ?? []),
        ].find((item) => item.id === selection.productId)
      : undefined;
  const focusedDomain = card?.domain ?? work?.domain ?? view?.turns.find((t) => t.id === brief?.id)?.domain;
  const chatKey =
    brief || selection
      ? "chat:" +
        JSON.stringify([
          selection?.workId,
          selection?.cardId,
          selection?.productId,
          brief?.id,
          brief?.cardIds,
        ])
      : "chat";
  const drafts = useLoomiDrafts(projectId, chatKey);
  const { setMode } = drafts;
  const focus = useCallback(
    (target?: AgentSelection) => {
      setBrief(undefined);
      if (target) {
        setMode("chat");
      }
      select(target);
    },
    [setMode]
  );
  const focusWork = useCallback((workId: string) => focus({ workId }), [focus]);
  return {
    view,
    pending: actionPending,
    chatPending,
    submittingChatKey,
    setSubmittingChatKey,
    pendingChat,
    product,
    stop,
    error,
    setError,
    filter,
    setFilter,
    selection,
    focusedDomain,
    focus,
    focusWork,
    card,
    work,
    run,
    create: async (title: string, domain: LiteDomain, paths: string[]) => {
      const key = JSON.stringify([title, domain, paths]);
      if (createRequest.current?.key !== key) createRequest.current = { key, id: crypto.randomUUID() };
      const ok = await run({ op: "create", requestId: createRequest.current.id, title, domain, paths });
      if (ok) createRequest.current = null;
      return ok;
    },
    refresh,
    brief,
    setBrief,
    searchOpen,
    setSearchOpen,
    searchTimeline,
    jumpToTurn,
    returnToLatest,
    returnToOrigin,
    canReturnOrigin: originStack.length > 0,
    windowAnchor,
    highlightedTurnId,
    clearHighlight: () => setHighlightedTurnId(null),
    ...drafts,
    canLoad: limit < 5000,
    loadMore: () => setLimit((n) => Math.min(n + 60, 5000)),
  };
}
