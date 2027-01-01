import type { FileEntry, MessageRecord } from "@veloom/shared";
import type { LiteCardView, LiteView, LiteWorkView } from "@veloom/shared/LoomLite";
import { beforeEach, describe, expect, it } from "vitest";
import { buildChatTurnRailItems } from "../app/AppTypes.js";
import {
  createPendingDeltaQueue,
  reconcileStreamingSessionIds,
  setBoundedRecordEntry,
} from "../app/ChatStreamHelpers.js";
import { collectLoomiMatters, MATTERS_PAGE_SIZE } from "./LoomiMattersPanel.js";
import {
  countLinesFast,
  MAX_READING_POSITIONS,
  pushUndoSnapshot,
  readingPositions,
  rememberReadingPosition,
} from "./markdown/MarkdownEditorHelpers.js";
import {
  getLocalImageDataUrlCacheEntry,
  getLocalImageDataUrlCacheStats,
  invalidateLocalImageDataUrlCache,
  MAX_LOCAL_IMAGE_CACHE_BYTES,
  MAX_LOCAL_IMAGE_CACHE_ENTRIES,
  setLocalImageDataUrlCacheEntry,
} from "./markdown/RichFormattingPure.js";
import {
  clamp01,
  isPageInSlidingWindow,
  PDF_MAIN_WINDOW_RADIUS,
  PDF_THUMB_WINDOW_RADIUS,
  parsePdfAnchorHash,
} from "./PdfAnchorHelpers.js";
import {
  computeTreeWindowRange,
  flattenVisibleTreeNodes,
  TREE_WINDOW_THRESHOLD,
} from "./WorkspaceFileTreeWindow.js";

describe("Wave7B renderer performance & bundle split", () => {
  beforeEach(() => {
    invalidateLocalImageDataUrlCache();
    readingPositions.clear();
  });

  it("PdfAnchorHelpers parses anchors and evaluates sliding windows accurately", () => {
    expect(parsePdfAnchorHash("#p12&quote=A+B%20clause")).toEqual({ page: 12, quote: "A+B clause" });
    expect(parsePdfAnchorHash("#page=4")).toEqual({ page: 4 });
    expect(parsePdfAnchorHash("#invalid")).toBeNull();
    expect(clamp01(-0.5)).toBe(0);
    expect(clamp01(1.8)).toBe(1);
    expect(isPageInSlidingWindow(10, 7, PDF_MAIN_WINDOW_RADIUS)).toBe(true);
    expect(isPageInSlidingWindow(11, 7, PDF_MAIN_WINDOW_RADIUS)).toBe(false);
    expect(isPageInSlidingWindow(20, 8, PDF_THUMB_WINDOW_RADIUS)).toBe(true);
    expect(isPageInSlidingWindow(21, 8, PDF_THUMB_WINDOW_RADIUS)).toBe(false);
  });

  it("localImageDataUrlCache enforces entry & byte LRU budgets and invalidates by prefix", () => {
    // Entry budget check
    for (let i = 0; i < MAX_LOCAL_IMAGE_CACHE_ENTRIES + 5; i += 1) {
      setLocalImageDataUrlCacheEntry(`/proj/img-${i}.png`, `data:image/png;base64,${i}`);
    }
    expect(getLocalImageDataUrlCacheStats().entries).toBe(MAX_LOCAL_IMAGE_CACHE_ENTRIES);
    expect(getLocalImageDataUrlCacheEntry("/proj/img-0.png")).toBeUndefined();
    expect(getLocalImageDataUrlCacheEntry(`/proj/img-${MAX_LOCAL_IMAGE_CACHE_ENTRIES + 4}.png`)).toBeTruthy();

    // Byte budget check (30 MiB string length = 60 MiB UTF-16 > 48 MiB budget)
    invalidateLocalImageDataUrlCache();
    const big10MiB = "A".repeat(10 * 1024 * 1024); // 20 MiB UTF-16
    setLocalImageDataUrlCacheEntry("/a/1.png", big10MiB);
    setLocalImageDataUrlCacheEntry("/a/2.png", big10MiB);
    setLocalImageDataUrlCacheEntry("/b/3.png", big10MiB);
    expect(getLocalImageDataUrlCacheStats().bytes).toBeLessThanOrEqual(MAX_LOCAL_IMAGE_CACHE_BYTES);
    expect(getLocalImageDataUrlCacheEntry("/a/1.png")).toBeUndefined();
    expect(getLocalImageDataUrlCacheEntry("/b/3.png")).toBeTruthy();

    // Prefix invalidation
    invalidateLocalImageDataUrlCache("/a");
    expect(getLocalImageDataUrlCacheEntry("/a/2.png")).toBeUndefined();
    expect(getLocalImageDataUrlCacheEntry("/b/3.png")).toBeTruthy();
  });

  it("buildChatTurnRailItems slices long messages before regex passes", () => {
    const huge = `${"intro paragraph ".repeat(20)}[link](https://example.com) ${"x".repeat(250_000)}`;
    const messages: MessageRecord[] = [
      {
        id: "u1",
        sessionId: "s1",
        role: "user",
        content: huge,
        thought: "",
        toolCalls: [],
        providerId: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "a1",
        sessionId: "s1",
        role: "assistant",
        content: `**Bold** ${huge}`,
        thought: "",
        toolCalls: [],
        providerId: "antigravity",
        createdAt: "2026-01-01T00:00:01.000Z",
      },
    ];
    const start = performance.now();
    const items = buildChatTurnRailItems(messages, null);
    const elapsed = performance.now() - start;
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt.length).toBeLessThanOrEqual(120);
    expect(items[0]!.response.length).toBeLessThanOrEqual(200);
    expect(elapsed).toBeLessThan(200);
  });

  it("collectLoomiMatters indexes work items in O(1) Map at 2,000-item scale", () => {
    const work: LiteWorkView[] = [];
    const cards: LiteCardView[] = [];
    for (let i = 0; i < 2000; i += 1) {
      work.push({
        id: `w-${i}`,
        kind: i % 2 === 0 ? "owner_todo" : "standing_watch",
        title: `Work ${i}`,
        domain: "work",
        progress: "open",
        revision: 1,
        updatedAt: i,
      } as LiteWorkView);
      cards.push({
        id: `c-${i}`,
        workId: `w-${i}`,
        title: `Card ${i}`,
        domain: "work",
        state: "open",
        facets: { advice: { summary: `Advice ${i}` } },
        updatedAt: i,
      } as LiteCardView);
    }
    const view = { work, cards } as unknown as LiteView;
    const start = performance.now();
    const result = collectLoomiMatters(view);
    const elapsed = performance.now() - start;
    expect(MATTERS_PAGE_SIZE).toBe(60);
    expect(result).toHaveLength(1000);
    expect(elapsed).toBeLessThan(250);
  });

  it("pushUndoSnapshot enforces char budget and countLinesFast matches split length", () => {
    let stack: string[] = [];
    const chunk = "x".repeat(500);
    for (let i = 0; i < 10; i += 1) {
      stack = pushUndoSnapshot(stack, chunk, 60, 1_200);
    }
    const totalChars = stack.reduce((acc, s) => acc + s.length, 0);
    expect(totalChars).toBeLessThanOrEqual(1_200);
    expect(stack.length).toBe(2);

    // Oversized single snapshot clears stack
    expect(pushUndoSnapshot(stack, "y".repeat(2_000), 60, 1_200)).toEqual([]);

    expect(countLinesFast("")).toBe(0);
    expect(countLinesFast("a\nb\nc")).toBe(3);

    for (let i = 0; i < MAX_READING_POSITIONS + 20; i += 1) {
      rememberReadingPosition(`doc-${i}`, i);
    }
    expect(readingPositions.size).toBe(MAX_READING_POSITIONS);
    expect(readingPositions.has("doc-0")).toBe(false);
  });

  it("streamingSessionIds keeps referential stability and delta queue coalesces tokens", () => {
    const prev = new Set(["s1", "s2"]);
    expect(reconcileStreamingSessionIds(prev, { s1: {}, s2: {} })).toBe(prev);
    const next = reconcileStreamingSessionIds(prev, { s1: {}, s2: {}, s3: {} });
    expect(next).not.toBe(prev);
    expect(next.has("s3")).toBe(true);

    let rec: Record<string, number> = {};
    for (let i = 0; i < 5; i += 1) {
      rec = setBoundedRecordEntry(rec, `k${i}`, i, 3);
    }
    expect(Object.keys(rec)).toEqual(["k2", "k3", "k4"]);

    const q = createPendingDeltaQueue();
    q.enqueue("s1", "text_delta", "Hello ");
    q.enqueue("s1", "text_delta", "world");
    const turns = {
      s1: {
        providerId: "antigravity" as const,
        startedAt: 1,
        stage: "waiting_response" as const,
        stageLabel: "",
        blocks: [],
      },
    };
    const updated = q.applyAll(turns);
    expect(updated.s1!.blocks).toHaveLength(1);
    const first = updated.s1!.blocks[0]!;
    expect(first.type === "text" && first.text).toBe("Hello world");
  });

  it("WorkspaceFileTreeWindow flattens expanded nodes and windows large trees", () => {
    const makeEntry = (name: string, isDirectory = false): FileEntry => ({
      name,
      path: `/root/${name}`,
      relativePath: name,
      isDirectory,
      size: 0,
      ext: "",
      mtimeMs: 0,
    });
    const root = [makeEntry("dirA", true), makeEntry("fileB")];
    const children = { "/root/dirA": [makeEntry("dirA/nested", false)] };
    const flat = flattenVisibleTreeNodes(root, children, { "/root/dirA": true }, {}, {});
    expect(flat.map((r) => r.key)).toEqual(["/root/dirA", "/root/dirA/nested", "/root/fileB"]);

    const win = computeTreeWindowRange(TREE_WINDOW_THRESHOLD + 500, 1400, 280);
    expect(win.start).toBeGreaterThan(0);
    expect(win.end).toBeLessThan(TREE_WINDOW_THRESHOLD + 500);
    expect(win.topSpacer).toBeGreaterThan(0);
    expect(win.bottomSpacer).toBeGreaterThan(0);
  });
});
