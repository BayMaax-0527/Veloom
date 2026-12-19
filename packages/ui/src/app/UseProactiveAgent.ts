import type { LiteTurn, LiteDomain, LiteRequest, LiteView, LiteWorkView } from "@veloom/shared/LoomLite";
import { useCallback, useEffect, useRef, useState } from "react";
import { getVeloomClient } from "../services/VeloomClient.js";
import { formatIpcError } from "./ErrorMessages.js";
import { useLoomiDrafts } from "./UseLoomiDrafts.js";

export type AgentFilter = "all" | "owner_todo" | "deliverables" | "advice" | "awaiting_other";
export type AgentSelection = {
  workId?: string;
  cardId?: string;
  productId?: string;
  basis?: boolean;
  inWorkbench?: boolean;
};
export type AgentController = ReturnType<typeof useProactiveAgent>;
export function unfinished(work: LiteWorkView) {
  return work.progress !== "done" && work.progress !== "cancelled";
}

/** Only the private agent page loads the journal. Project tabs never receive its text. */
export function useProactiveAgent(active: boolean, refreshSignal: number, projectId?: string | null) {
  const [view, setView] = useState<LiteView>();
  const [pending, setPending] = useState<LiteRequest["op"]>();
  const [pendingChat, setPendingChat] =
    useState<Pick<LiteTurn, "requestId" | "text" | "domain" | "createdAt" | "attachments">>();
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<AgentFilter>("all");
  const [selection, select] = useState<AgentSelection>();
  const [limit, setLimit] = useState(60);
  const [brief, setBrief] = useState<{ id: string; cardIds: string[] }>();

  const visible = useRef(active);
  const createRequest = useRef<{ key: string; id: string } | null>(null);
  const stoppedRequests = useRef(new Set<string>());
  const generation = useRef(0);
  const writing = useRef(false);
  const refresh = useCallback(async () => {
    if (!visible.current) return;
    const token = ++generation.current;
    try {
      const next = await getVeloomClient().loom2.core.lite({ op: "view", limit });
      if (token !== generation.current) return;
      setView(next);
      setError("");
    } catch (e) {
      if (token !== generation.current) return;
      setError(formatIpcError(e, "暂时无法读取动态"));
    }
  }, [limit]);
  const lastSignal = useRef(refreshSignal);
  useEffect(() => {
    if (lastSignal.current !== refreshSignal && visible.current) void refresh();
    lastSignal.current = refreshSignal;
  }, [refreshSignal, refresh]);
  useEffect(() => {
    visible.current = active;
    if (!active) {
      setView(undefined);
      setPendingChat(undefined);
      select(undefined);
      setBrief(undefined);
      return;
    }
    void refresh();
    const resume = () => void refresh();
    window.addEventListener("focus", resume);
    return () => {
      visible.current = false;
      generation.current++;
      window.removeEventListener("focus", resume);
    };
  }, [active, refresh]);
  const run = useCallback(
    async (request: LiteRequest) => {
      if (writing.current || !visible.current) return false;
      writing.current = true;
      const token = ++generation.current;
      setPending(request.op);
      if (request.op === "chat") {
        setPendingChat({
          text: request.text,
          requestId: request.requestId,
          attachments: request.attachments?.map(({ id, name }) => ({ id, name })),
          domain: request.domain ?? "work",
          createdAt: Date.now(),
        });
      }
      setError("");
      try {
        const next = await getVeloomClient().loom2.core.lite(request);
        if (request.op === "chat" && request.focusedCardId) {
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
        if (token === generation.current && limit === 60) setView(next);
        else if (visible.current) await refresh();
        return true;
      } catch (e) {
        const reqId = request.op === "chat" ? request.requestId : undefined;
        const userStopped = Boolean(reqId && stoppedRequests.current.has(reqId));
        if (reqId) stoppedRequests.current.delete(reqId);
        if (userStopped) {
          if (visible.current) await refresh();
        } else if (visible.current) {
          setError(formatIpcError(e, "操作未完成"));
        }
        return false;
      } finally {
        if (request.op === "chat" && request.requestId) stoppedRequests.current.delete(request.requestId);
        writing.current = false;
        setPending(undefined);
        if (request.op === "chat") setPendingChat(undefined);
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
        if (visible.current) setError(formatIpcError(e, "停止失败，请重试。"));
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
            title: draft.subject || "回信草稿",
            revision: draft.revision,
          })),
          ...(card.facets.filePlans ?? []).map((plan) => ({
            id: plan.id,
            title: plan.title || "文件修订",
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
    pending,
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
    ...drafts,
    canLoad: limit < 5000,
    loadMore: () => setLimit((n) => Math.min(n + 60, 5000)),
  };
}
