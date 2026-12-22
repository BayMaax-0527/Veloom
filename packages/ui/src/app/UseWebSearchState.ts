import type { ProviderId, WebSearchTurnRequest } from "@veloom/shared/Types.js";
import { useCallback, useState } from "react";

const DEFAULT_REQUEST: WebSearchTurnRequest = { enabled: false };

export function useWebSearchState(
  sessionId: string | null,
  projectId: string | null,
  providerId: ProviderId,
  modelId: string | null
) {
  const scopeKey = `${sessionId ?? "draft"}|${projectId ?? ""}|${providerId}|${modelId ?? ""}`;
  const [scoped, setScoped] = useState<{ scopeKey: string; request: WebSearchTurnRequest }>(() => ({
    scopeKey,
    request: DEFAULT_REQUEST,
  }));

  const request = scoped.scopeKey === scopeKey ? scoped.request : DEFAULT_REQUEST;

  const setRequest = useCallback(
    (next: WebSearchTurnRequest | ((prev: WebSearchTurnRequest) => WebSearchTurnRequest)) => {
      setScoped((prev) => {
        const base = prev.scopeKey === scopeKey ? prev.request : DEFAULT_REQUEST;
        const resolved = typeof next === "function" ? next(base) : next;
        return { scopeKey, request: resolved };
      });
    },
    [scopeKey]
  );

  const peekForTurn = useCallback((): WebSearchTurnRequest | undefined => {
    if (!request.enabled) return undefined;
    return { ...request };
  }, [request]);

  const commitTurn = useCallback(() => {
    if (!request.enabled) return;
    if (request.approvalMode !== "session") {
      setRequest((prev) => ({
        ...prev,
        enabled: false,
        confirmedLocalOnlyPublicQuery: false,
      }));
    }
  }, [request.enabled, request.approvalMode, setRequest]);

  const consumeForTurn = useCallback((): WebSearchTurnRequest | undefined => {
    const payload = peekForTurn();
    if (!payload) return undefined;
    commitTurn();
    return payload;
  }, [peekForTurn, commitTurn]);

  return {
    webSearchRequest: request,
    setWebSearchRequest: setRequest,
    peekWebSearchForTurn: peekForTurn,
    commitWebSearchTurn: commitTurn,
    consumeWebSearchForTurn: consumeForTurn,
  };
}
