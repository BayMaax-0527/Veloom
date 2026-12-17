import { useCallback, useEffect, useRef, useState } from "react";
import type { LiteRequest, LiteView, LiteWorkView, LiteDomain } from "@veloom/shared/LoomLite";
import type { QuickInboxImageInput } from "@veloom/shared/Types";
import { getVeloomClient } from "../services/VeloomClient.js";
import { formatIpcError } from "./ErrorMessages.js";

export type AgentFilter = "all" | "owner_todo" | "awaiting_other";
export type AgentSelection = { workId?: string; cardId?: string; productId?: string; basis?: boolean };
export type AgentController = ReturnType<typeof useProactiveAgent>;
export function unfinished(work: LiteWorkView) {
  return work.progress !== "done" && work.progress !== "cancelled";
}

export function useVeloDrafts() {
  const [input, setInput] = useState("");
  const [note, setNote] = useState("");
  const [mode, setMode] = useState<"chat" | "record" | "todo">("chat");
  const [todo, setTodo] = useState("");
  const [images, setImages] = useState<(QuickInboxImageInput & { id: string })[]>([]);
  const [copies, setCopies] = useState<Record<string, string>>({});
  const [recordFiles, setRecordFiles] = useState<string[]>([]);
  const [chatFiles, setChatFiles] = useState<string[]>([]);
  const [recordSignal, requestRecord] = useState(0);
  const openRecord = useCallback(() => {
    setMode("record");
    requestRecord((v) => v + 1);
  }, []);
  const [domains, setDomains] = useState<Partial<Record<typeof mode, LiteDomain>>>({});
  const [paths, setPaths] = useState<string[]>([]);
  return {
    input,
    setInput,
    note,
    setNote,
    domains,
    setDomains,
    mode,
    setMode,
    todo,
    setTodo,
    images,
    setImages,
    copies,
    setCopies,
    recordFiles,
    setRecordFiles,
    chatFiles,
    setChatFiles,
    openRecord,
    recordSignal,
    paths,
    setPaths,
  };
}

/** Only the private agent page loads the journal. Project tabs never receive its text. */
export function useProactiveAgent(active: boolean, refreshSignal: number) {
  const [view, setView] = useState<LiteView>();
  const [pending, setPending] = useState<LiteRequest["op"]>();
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<AgentFilter>("all");
  const [selection, select] = useState<AgentSelection>();
  const [limit, setLimit] = useState(60);
  const [brief, setBrief] = useState<{ id: string; cardIds: string[] }>();
  const drafts = useVeloDrafts();
  const { paths } = drafts;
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
      setView(undefined);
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
      }
    },
    [refresh, limit]
  );

  const focus = useCallback((target?: AgentSelection) => {
    setBrief(undefined);
    if (target) setFilter("all");
    select(target);
  }, []);
  const focusWork = useCallback((workId: string) => focus({ workId }), [focus]);
  const work = view?.work.find((w) => w.id === selection?.workId);
  const card = selection?.cardId
    ? view?.cards.find((c) => c.id === selection.cardId)
    : work && view?.cards.find((c) => c.workId === work.id && (c.state === "open" || c.state === "prepared"));
  return {
    view,
    pending,
    error,
    setError,
    filter,
    setFilter,
    selection,
    focus,
    focusWork,
    card,
    work,
    run,
    create: async (title: string, domain: LiteDomain) => {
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
