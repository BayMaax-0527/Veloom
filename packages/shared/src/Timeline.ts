import { t } from "./I18nRuntime.js";
import type { MessageRecord, StreamEvent, TimelineBlock, ToolCallItem } from "./Types.js";

let blockSeq = 0;
function nextBlockId(prefix: string): string {
  blockSeq += 1;
  return `${prefix}-${blockSeq}`;
}

export function applyStreamEventToBlocks(blocks: TimelineBlock[], event: StreamEvent): TimelineBlock[] {
  if (event.type === "loom_recall") {
    if (!event.hits.length && !event.linkedClues.length) return blocks;
    const existingIdx = blocks.findIndex((b) => b.type === "loom_recall");
    const nextBlock: TimelineBlock = {
      id: existingIdx !== -1 ? blocks[existingIdx].id : nextBlockId("loom-recall"),
      type: "loom_recall",
      hits: event.hits,
      linkedClues: event.linkedClues,
    };
    if (existingIdx !== -1) {
      const next = blocks.slice();
      next[existingIdx] = nextBlock;
      return next;
    }
    return [nextBlock, ...blocks];
  }

  if (event.type === "thought_delta") {
    if (!event.text) return blocks;
    const last = blocks[blocks.length - 1];
    if (last && last.type === "thought") {
      const next = blocks.slice();
      next[next.length - 1] = { ...last, text: last.text + event.text };
      return next;
    }
    return [...blocks, { id: nextBlockId("thought"), type: "thought", text: event.text }];
  }

  if (event.type === "text_delta") {
    if (!event.text) return blocks;
    const last = blocks[blocks.length - 1];
    if (last && last.type === "text") {
      const next = blocks.slice();
      next[next.length - 1] = { ...last, text: last.text + event.text };
      return next;
    }
    return [...blocks, { id: nextBlockId("text"), type: "text", text: event.text }];
  }

  if (event.type === "image_block") {
    if (!event.dataBase64 && !event.url && !event.localPath) return blocks;
    return [
      ...blocks,
      {
        id: nextBlockId("image"),
        type: "image",
        mimeType: event.mimeType || "image/png",
        ...(event.dataBase64 ? { dataBase64: event.dataBase64 } : {}),
        ...(event.url ? { url: event.url } : {}),
        ...(event.localPath ? { localPath: event.localPath } : {}),
        ...(event.relativePath ? { relativePath: event.relativePath } : {}),
        ...(event.byteSize !== undefined ? { byteSize: event.byteSize } : {}),
        ...(event.storageScope ? { storageScope: event.storageScope } : {}),
        ...(event.alt ? { alt: event.alt } : {}),
      },
    ];
  }

  if (event.type === "tool_call") {
    const idx = blocks.findIndex((b) => b.type === "tool" && b.tool.toolCallId === event.tool.toolCallId);
    if (idx !== -1) {
      const existing = blocks[idx];
      if (existing.type === "tool") {
        const next = blocks.slice();
        next[idx] = {
          ...existing,
          tool: mergeToolCall(existing.tool, event.tool),
        };
        return next;
      }
    }
    return [...blocks, { id: `tool-${event.tool.toolCallId}`, type: "tool", tool: event.tool }];
  }

  if (event.type === "tool_call_update") {
    const idx = blocks.findIndex((b) => b.type === "tool" && b.tool.toolCallId === event.toolCallId);
    if (idx !== -1) {
      const existing = blocks[idx];
      if (existing.type === "tool") {
        const next = blocks.slice();
        next[idx] = {
          ...existing,
          tool: mergeToolCall(existing.tool, {
            toolCallId: event.toolCallId,
            title: event.title ?? existing.tool.title,
            name: event.name ?? existing.tool.name,
            kind: event.kind ?? existing.tool.kind,
            status: event.status ?? existing.tool.status,
            locations: event.locations ?? existing.tool.locations,
            inputPreview: event.inputPreview ?? existing.tool.inputPreview,
            outputPreview: event.outputPreview ?? existing.tool.outputPreview,
            diffs: event.diffs ?? existing.tool.diffs,
            images: event.images ?? existing.tool.images,
          }),
        };
        return next;
      }
    }
    // Some ACP adapters emit tool_call_update directly without a prior tool_call
    const synthesized: ToolCallItem = {
      toolCallId: event.toolCallId,
      title: event.title ?? event.name ?? t("rt.timeline.fallbackToolTitle"),
      name: event.name,
      kind: event.kind ?? "other",
      status: event.status ?? "in_progress",
      locations: event.locations,
      inputPreview: event.inputPreview,
      outputPreview: event.outputPreview,
      diffs: event.diffs,
      images: event.images,
    };
    return [...blocks, { id: `tool-${event.toolCallId}`, type: "tool", tool: synthesized }];
  }

  if (event.type === "plan_update") {
    const idx = blocks.findIndex((b) => b.type === "plan" && b.planId === event.planId);
    const updatedBlock: TimelineBlock = {
      id: idx !== -1 ? blocks[idx].id : `plan-${event.planId}`,
      type: "plan",
      planId: event.planId,
      format: event.format,
      entries: event.entries,
      markdown: event.markdown,
      path: event.path,
    };
    if (idx !== -1) {
      const next = blocks.slice();
      next[idx] = updatedBlock;
      return next;
    }
    return [...blocks, updatedBlock];
  }

  if (event.type === "plan_removed") {
    return blocks.filter((b) => !(b.type === "plan" && b.planId === event.planId));
  }

  if (event.type === "notice") {
    return [
      ...blocks,
      {
        id: nextBlockId("notice"),
        type: "notice",
        severity: event.severity,
        title: event.title,
        description: event.description,
      },
    ];
  }

  if (event.type === "compaction_update") {
    const idx = blocks.findIndex((b) => b.type === "compaction" && b.compactionId === event.compactionId);
    if (idx !== -1) {
      const existing = blocks[idx];
      if (existing.type === "compaction") {
        const next = blocks.slice();
        const nextSummary =
          event.summary !== undefined
            ? event.summary
            : event.summaryDelta
              ? existing.summary + event.summaryDelta
              : existing.summary;
        next[idx] = {
          ...existing,
          status: event.status || existing.status,
          summary: nextSummary,
          error: event.error !== undefined ? event.error : existing.error,
        };
        return next;
      }
    }
    return [
      ...blocks,
      {
        id: `compaction-${event.compactionId}`,
        type: "compaction",
        compactionId: event.compactionId,
        status: event.status,
        summary: event.summary ?? event.summaryDelta ?? "",
        error: event.error,
      },
    ];
  }

  if (event.type === "web_grounding") {
    const existingIdx = blocks.findIndex(
      (b) => b.type === "web_grounding" && b.grounding.provider === event.grounding.provider
    );
    if (existingIdx !== -1) {
      const existing = blocks[existingIdx];
      if (existing.type === "web_grounding") {
        const mergedCitations = [...existing.grounding.citations];
        const seen = new Set(
          mergedCitations.map((c) => `${c.url}|${c.startOffset ?? ""}|${c.endOffset ?? ""}`)
        );
        for (const item of event.grounding.citations) {
          const key = `${item.url}|${item.startOffset ?? ""}|${item.endOffset ?? ""}`;
          if (!seen.has(key)) {
            seen.add(key);
            mergedCitations.push(item);
          }
        }
        const mergedQueries = Array.from(
          new Set([...(existing.grounding.queries ?? []), ...(event.grounding.queries ?? [])])
        );
        const mergedSuggestions = [
          ...(existing.grounding.searchSuggestions ?? []),
          ...(event.grounding.searchSuggestions ?? []),
        ].filter(
          (chip, i, arr) =>
            arr.findIndex((other) => other.url === chip.url && other.label === chip.label) === i
        );
        const next = blocks.slice();
        next[existingIdx] = {
          ...existing,
          grounding: {
            ...existing.grounding,
            ...event.grounding,
            queries: mergedQueries.length ? mergedQueries : undefined,
            citations: mergedCitations,
            searchSuggestions: mergedSuggestions.length ? mergedSuggestions : undefined,
            searchSuggestionsHtml:
              event.grounding.searchSuggestionsHtml ?? existing.grounding.searchSuggestionsHtml,
            persistAllowed: existing.grounding.persistAllowed && event.grounding.persistAllowed,
            searchCount:
              event.grounding.channelKind === "native"
                ? Math.max(existing.grounding.searchCount, event.grounding.searchCount)
                : existing.grounding.searchCount + event.grounding.searchCount,
          },
        };
        return next;
      }
    }
    return [
      ...blocks,
      { id: nextBlockId("web-grounding"), type: "web_grounding", grounding: event.grounding },
    ];
  }

  return blocks;
}

function mergeToolCall(prev: ToolCallItem, incoming: ToolCallItem): ToolCallItem {
  return {
    toolCallId: prev.toolCallId,
    title: incoming.title || prev.title,
    name: incoming.name ?? prev.name,
    kind: incoming.kind || prev.kind,
    status: incoming.status || prev.status,
    locations: incoming.locations && incoming.locations.length > 0 ? incoming.locations : prev.locations,
    inputPreview: incoming.inputPreview ?? prev.inputPreview,
    outputPreview: incoming.outputPreview ?? prev.outputPreview,
    diffs: incoming.diffs && incoming.diffs.length > 0 ? incoming.diffs : prev.diffs,
    images: incoming.images && incoming.images.length > 0 ? incoming.images : prev.images,
  };
}

// Keep every process block in the transcript. When a provider restates a
// complete progress paragraph as the opening of its final answer, include
// that paragraph only once in the flattened text and document export.
export function summaryBlocks(blocks: TimelineBlock[]): TimelineBlock[] {
  const final = blocks.at(-1);
  if (final?.type !== "text") return blocks;
  let index = blocks.length - 2;
  while (index >= 0 && (blocks[index].type === "thought" || blocks[index].type === "tool")) index--;
  const earlier = blocks[index];
  if (index === blocks.length - 2 || earlier?.type !== "text") return blocks;
  const prefix = earlier.text.trim(),
    last = final.text.trim();
  if (!prefix || !(last === prefix || last.startsWith(prefix + "\n\n"))) return blocks;
  return blocks.filter((_, i) => i !== index);
}

export function extractLegacySummaryFromBlocks(blocks: TimelineBlock[]): {
  content: string;
  thought: string;
  toolCalls: ToolCallItem[];
} {
  const texts: string[] = [];
  const thoughts: string[] = [];
  const toolCalls: ToolCallItem[] = [];
  for (const block of summaryBlocks(blocks)) {
    if (block.type === "text" && block.text) texts.push(block.text);
    else if (block.type === "thought" && block.text) thoughts.push(block.text);
    else if (block.type === "tool") {
      // Avoid duplicating base64 image previews inside the legacy tool_calls_json column;
      // full TimelineBlocks already carry `tool.images`.
      const { images: _images, ...compactTool } = block.tool;
      toolCalls.push(compactTool);
    }
  }
  return {
    content: texts.join("\n\n").trim(),
    thought: thoughts.join("\n\n").trim(),
    toolCalls,
  };
}

export function sanitizeBlocksForPersistence(blocks: TimelineBlock[]): TimelineBlock[] {
  const result: TimelineBlock[] = [];
  for (const block of blocks) {
    if (block.type === "web_grounding") {
      // Per provider ToS (e.g. Gemini Grounding), unapproved grounding citations, snippets,
      // and search suggestions must never enter persistent SQLite storage, FTS, Loom, backups, or auto-exports.
      if (!block.grounding.persistAllowed) {
        result.push({
          id: block.id,
          type: "web_grounding",
          grounding: {
            provider: block.grounding.provider,
            serviceLabel: block.grounding.serviceLabel,
            channelKind: block.grounding.channelKind,
            citations: [],
            persistAllowed: false,
            retentionNotice: block.grounding.retentionNotice ?? t("rt.search.defaultRetentionNotice"),
            searchCount: block.grounding.searchCount,
            ...(block.grounding.unverifiedNotice
              ? { unverifiedNotice: block.grounding.unverifiedNotice }
              : {}),
          },
        });
        continue;
      }
      const persistableCitations = block.grounding.citations.filter((c) => c.persistAllowed !== false);
      result.push({
        ...block,
        grounding: {
          ...block.grounding,
          citations: persistableCitations,
          searchSuggestionsHtml: undefined,
        },
      });
      continue;
    }
    if (block.type === "image") {
      // Never persist large/materialized inline base64 screenshots into SQLite blocks_json.
      if (block.localPath || (block.dataBase64 && block.dataBase64.length > 0)) {
        const { dataBase64: _dropBase64, ...rest } = block;
        result.push(rest);
        continue;
      }
      result.push(block);
      continue;
    }
    if (block.type === "tool" && block.tool.images && block.tool.images.length > 0) {
      const compactImages = block.tool.images
        .map(({ dataBase64: _dropBase64, url: _dropUrl, ...rest }) => rest)
        .filter((img) => Boolean(img.localPath));
      result.push({
        ...block,
        tool: {
          ...block.tool,
          images: compactImages.length > 0 ? compactImages : undefined,
        },
      });
      continue;
    }
    result.push(block);
  }
  return result;
}

export function getRenderableBlocks(message: MessageRecord): TimelineBlock[] {
  if (message.blocks && message.blocks.length > 0) {
    return message.blocks;
  }
  const fallback: TimelineBlock[] = [];
  if (message.thought) {
    fallback.push({ id: `${message.id}-thought`, type: "thought", text: message.thought });
  }
  for (const tc of message.toolCalls ?? []) {
    fallback.push({ id: `${message.id}-tool-${tc.toolCallId}`, type: "tool", tool: tc });
  }
  if (message.content) {
    fallback.push({ id: `${message.id}-text`, type: "text", text: message.content });
  }
  return fallback;
}
