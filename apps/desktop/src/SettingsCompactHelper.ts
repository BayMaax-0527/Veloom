import { randomUUID } from "node:crypto";
import { isApiProviderId } from "@veloom/acp-gateway";
import { resolveModelContextWindow } from "@veloom/shared/ModelRegistry.js";
import type { AppPreferences, MessageRecord } from "@veloom/shared/Types.js";
import { type HistoryScope, historyText } from "./ConversationHistory.js";
import type { MainRuntime } from "./MainRuntime.js";

export function needsCompactionAcpLookup(
  isCliSession: boolean,
  prefs: Pick<AppPreferences, "privacyProviderId" | "summaryProviderId">
): boolean {
  return (
    isCliSession ||
    Boolean(prefs.privacyProviderId && !isApiProviderId(prefs.privacyProviderId)) ||
    Boolean(prefs.summaryProviderId && !isApiProviderId(prefs.summaryProviderId))
  );
}

export function hasCompactionLocalOnlyMaterial(messages: readonly MessageRecord[]): boolean {
  return messages.some((m) =>
    (m.blocks ?? []).some(
      (b) =>
        b.type === "notice" &&
        (b.title?.includes("仅本机") ||
          b.description?.includes("仅本机") ||
          b.description?.includes("local_only"))
    )
  );
}

export function buildExtractiveCompactionSummary(
  validToCompact: readonly MessageRecord[],
  transcript: string
): string {
  const userGoals = validToCompact
    .filter((m) => m.role === "user")
    .slice(-4)
    .map((m) => `- ${historyText(m).replace(/\s+/g, " ").trim().slice(0, 140)}`)
    .filter((s) => s.length > 2);
  const lastAssistant = validToCompact
    .filter((m) => m.role === "assistant")
    .slice(-2)
    .map((m) => `- ${historyText(m).replace(/\s+/g, " ").trim().slice(0, 180)}`)
    .filter((s) => s.length > 2);
  const fileRefs = Array.from(
    new Set((transcript.match(/(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]+/g) ?? []).slice(0, 10))
  );
  return [
    "### 核心目标与用户要求",
    ...(userGoals.length ? userGoals : ["- （见后续保留消息）"]),
    ...(fileRefs.length ? ["", "### 涉及文件路径", ...fileRefs.map((p) => `- \`${p}\``)] : []),
    ...(lastAssistant.length ? ["", "### 近期结论", ...lastAssistant] : []),
  ]
    .join("\n")
    .slice(0, 1200);
}

export function chunkCompactionTranscript(transcript: string, modelId: string): string[] {
  const contextWindow = resolveModelContextWindow(modelId);
  const chunkChars = Math.max(12_000, Math.min(72_000, Math.floor(contextWindow * 2.2)));
  const chunks: string[] = [];
  for (let offset = 0; offset < transcript.length; offset += chunkChars) {
    chunks.push(transcript.slice(offset, offset + chunkChars));
  }
  return chunks;
}

export function persistCompactedSessionHistory(params: {
  rt: MainRuntime;
  sessionId: string;
  scope: HistoryScope | null | undefined;
  validToCompact: readonly MessageRecord[];
  allMessages: readonly MessageRecord[];
  split: number;
  toCompactIds: string[];
  keepRecent: number;
  collectedText: string;
  extractiveFallback: boolean;
}): {
  ok: true;
  compactedCount: number;
  summary: string;
  nextStream: string;
  extractiveFallback?: boolean;
} {
  const {
    rt,
    sessionId,
    scope,
    validToCompact,
    allMessages,
    split,
    toCompactIds,
    keepRecent,
    collectedText,
    extractiveFallback,
  } = params;
  const summary =
    "### 对话上下文压缩摘要（已压缩 " +
    toCompactIds.length +
    " 条历史消息" +
    (extractiveFallback ? " · 本地抽取兜底" : "") +
    "）\n\n" +
    collectedText.trim();
  if (scope) {
    const ids = validToCompact.map((m) => m.originMessageId || m.id);
    const nextStream = randomUUID();
    const nextScope: HistoryScope = {
      ...scope,
      salt: scope.salt ?? scope.stream,
      stream: nextStream,
      exclude: [...new Set([...scope.exclude, ...ids])],
      summary: { through: ids.at(-1)!, text: summary },
    };
    const lastCompacted = validToCompact.at(-1);
    const firstKept = allMessages[split];
    if (typeof rt.db.applyScopedCompaction === "function") {
      rt.db.applyScopedCompaction(
        sessionId,
        nextScope,
        summary,
        lastCompacted?.createdAt ?? null,
        firstKept?.createdAt ?? null
      );
    } else {
      const compactionId = `compact-${Date.now().toString(36)}`;
      const summaryMsg = rt.db.addMessage({
        sessionId,
        role: "system",
        content: summary,
        blocks: [
          {
            id: `blk-${compactionId}`,
            type: "compaction",
            compactionId,
            status: "completed",
            summary,
          },
        ],
      });
      rt.db.saveHistoryScope(sessionId, {
        ...nextScope,
        exclude: [...new Set([...nextScope.exclude, summaryMsg.id])],
      });
      rt.db.updateSessionConfig?.(sessionId, { resetAcp: true });
    }
    return {
      ok: true,
      compactedCount: ids.length,
      summary,
      nextStream,
      ...(extractiveFallback ? { extractiveFallback: true } : {}),
    };
  }
  const { compactedCount } = rt.db.replaceSessionMessagesWithCompaction(
    sessionId,
    summary,
    keepRecent,
    toCompactIds
  );
  return {
    ok: true,
    compactedCount,
    summary,
    nextStream: randomUUID(),
    ...(extractiveFallback ? { extractiveFallback: true } : {}),
  };
}
