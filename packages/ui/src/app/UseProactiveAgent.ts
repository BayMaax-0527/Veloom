import type { LiteDomain, LiteRequest, LiteView, LiteWorkView } from "@veloom/shared/LoomLite";
import { useCallback, useEffect, useRef, useState } from "react";
import { getVeloomClient } from "../services/VeloomClient.js";
import { formatIpcError } from "./ErrorMessages.js";
import { useVeloDrafts } from "./UseVeloDrafts.js";

export type AgentFilter = "all" | "owner_todo" | "deliverables" | "advice" | "awaiting_other";
export type AgentSelection = {
  workId?: string;
  cardId?: string;
  productId?: string;
  tableId?: string;
  eventId?: string;
  artifactId?: string;
  basis?: boolean;
};
export type AgentController = ReturnType<typeof useProactiveAgent>;
export function unfinished(work: LiteWorkView) {
  return work.progress !== "done" && work.progress !== "cancelled";
}

/** Only the private agent page loads the journal. Project tabs never receive its text. */
export function useProactiveAgent(active: boolean, refreshSignal: number, projectId?: string | null) {
  const [view, setView] = useState<LiteView>();
  const [pending, setPending] = useState<LiteRequest["op"]>();
  const [pendingChat, setPendingChat] = useState<{ text: string; domain: LiteDomain; createdAt: number }>();
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<AgentFilter>("all");
  const [selection, select] = useState<AgentSelection>();
  const [limit, setLimit] = useState(60);
  const [brief, setBrief] = useState<{ id: string; cardIds: string[] }>();

  const visible = useRef(active);
  const createRequest = useRef<{ key: string; id: string } | null>(null);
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
          domain: request.domain ?? "work",
          createdAt: Date.now(),
        });
      }
      setError("");
      try {
        const next = await getVeloomClient().loom2.core.lite(request);
        // An onUpdated event during an IPC round trip can supersede its snapshot.
        if (token === generation.current && limit === 60) setView(next);
        else if (visible.current) await refresh();
        return true;
      } catch (e) {
        if (visible.current) setError(formatIpcError(e, "操作未完成"));
        return false;
      } finally {
        writing.current = false;
        setPending(undefined);
        if (request.op === "chat") setPendingChat(undefined);
      }
    },
    [refresh, limit]
  );

  const work = view?.work.find((w) => w.id === selection?.workId);
  const card = selection?.cardId
    ? view?.cards.find((c) => c.id === selection.cardId)
    : work && view?.cards.find((c) => c.workId === work.id && (c.state === "open" || c.state === "prepared"));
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
          focusedDomain,
        ])
      : "chat";
  const drafts = useVeloDrafts(projectId, chatKey);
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
