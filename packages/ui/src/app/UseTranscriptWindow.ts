import type { MessageRecord } from "@veloom/shared";
import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

const margin = 16;
const initialCount = 48;

interface ViewportState {
  from: number;
  to: number;
  session: string | undefined;
  token: unknown;
}

// Keep rows in normal document flow so selection, inline editing and expanding
// tool results work exactly as in a short conversation.
export function useTranscriptWindow(
  messages: MessageRecord[],
  scroller: RefObject<HTMLDivElement | null>,
  session: string | undefined,
  target: string | null | undefined,
  editing: string | null,
  targetToken: unknown = target
) {
  const heightsRef = useRef<{ session: string | undefined; map: Map<string, number> }>({
    session,
    map: new Map(),
  });
  if (heightsRef.current.session !== session) {
    heightsRef.current = { session, map: new Map() };
  }
  const [revision, refresh] = useState(0);
  // Start unconsumed so fresh mounts with an active messageTarget (cross-session
  // search, branch jump, trajectory click) always mount and focus the target row.
  const [viewport, setViewport] = useState<ViewportState>({
    from: 0,
    to: 0,
    session: undefined,
    token: null,
  });
  const [jump, requestJump] = useState<{ id: string; align: "center" | "start" } | null>(null);
  const prevCountRef = useRef<{ session: string | undefined; count: number }>({
    session,
    count: messages.length,
  });
  const anchorRef = useRef<{ id: string; top: number } | null>(null);
  const skipNextUpdateRef = useRef(false);

  const count = messages.length;
  const resolvedToken = target ? (targetToken ?? target) : null;
  const targetPending = Boolean(target) && (viewport.session !== session || viewport.token !== resolvedToken);
  const pending = jump?.id || (targetPending ? (target ?? undefined) : undefined);

  const sizes = useMemo(() => {
    const map = heightsRef.current.map;
    const positions = [0];
    for (const msg of messages) {
      positions.push(
        positions[positions.length - 1] + (map.get(msg.id) ?? (msg.role === "user" ? 108 : 148))
      );
    }
    return revision >= 0 ? positions : positions;
  }, [messages, revision]);

  const focus = pending ? messages.findIndex((m) => m.id === pending) : -1;
  const current = viewport.session === session && viewport.to > 0 && viewport.from < count;
  const wasAtTail =
    current && prevCountRef.current.session === session && viewport.to >= prevCountRef.current.count;
  let from = current ? viewport.from : Math.max(0, count - initialCount);
  let to = current ? (wasAtTail ? count : Math.min(count, viewport.to)) : count;
  if (focus >= 0) {
    from = Math.max(0, focus - margin);
    to = Math.min(count, focus + initialCount);
  }
  if (count <= initialCount * 2) {
    from = 0;
    to = count;
  }
  if (editing) {
    const idx = messages.findIndex((m) => m.id === editing);
    if (idx >= 0) {
      from = Math.min(from, idx);
      to = Math.max(to, idx + 1);
    }
  }
  prevCountRef.current = { session, count };

  const gap = useRef(20);
  const sizesRef = useRef(sizes);
  sizesRef.current = sizes;
  const liveRef = useRef({ from, to, count, session, viewport, target, resolvedToken, focus, pending });
  liveRef.current = { from, to, count, session, viewport, target, resolvedToken, focus, pending };

  // Synchronously compensate upward scroll anchors, measure mounted rows, and execute jumps.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const frame = el.querySelector<HTMLElement>(".chat-container");
    if (!frame) return;
    gap.current = parseFloat(getComputedStyle(frame).rowGap) || 20;

    if (count <= initialCount * 2) {
      anchorRef.current = null;
      if (jump) {
        const row = frame.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(jump.id)}"]`);
        if (row) scrollToRow(el, row, jump.align, "smooth");
        requestJump(null);
      }
      // Do not mark target consumed before the session's messages have loaded.
      const nextToken =
        target && focus < 0 ? (viewport.session === session ? viewport.token : null) : resolvedToken;
      if (viewport.to !== 0 || viewport.token !== nextToken || viewport.session !== session) {
        setViewport({ session, token: nextToken, from: 0, to: 0 });
      }
      return;
    }

    const rows = Array.from(frame.querySelectorAll<HTMLElement>(":scope > [data-message-id]"));

    if (anchorRef.current) {
      const saved = anchorRef.current;
      anchorRef.current = null;
      const anchorRow = rows.find((r) => r.dataset.messageId === saved.id);
      if (anchorRow) {
        const delta = anchorRow.getBoundingClientRect().top - saved.top;
        if (Math.abs(delta) > 0.5) el.scrollTop += delta;
      }
    }

    const map = heightsRef.current.map;
    let measured = false;
    for (const row of rows) {
      const id = row.dataset.messageId;
      if (!id) continue;
      const h = Math.round(row.getBoundingClientRect().height) + gap.current;
      if (h > gap.current && map.get(id) !== h) {
        map.set(id, h);
        measured = true;
      }
    }
    if (measured) refresh((v) => v + 1);

    if (focus >= 0) {
      const row = rows[focus - from];
      if (row) scrollToRow(el, row, jump?.align ?? "center", "auto");
      skipNextUpdateRef.current = true;
      setViewport({ from, to, session, token: resolvedToken });
    }
    if (jump) requestJump(null);
  }, [from, to, count, session, scroller, jump, focus, target, resolvedToken, viewport]);

  // Keep ResizeObserver & scroll listeners independent of height-revision state so
  // individual row measurements never tear down and re-observe the whole window.
  const windowed = count > initialCount * 2;
  useEffect(() => {
    if (!windowed) return;
    const el = scroller.current;
    if (!el) return;
    const frame = el.querySelector<HTMLElement>(".chat-container");
    if (!frame) return;
    const rows = Array.from(frame.querySelectorAll<HTMLElement>(":scope > [data-message-id]"));

    const locate = (y: number) => {
      const pos = sizesRef.current;
      let lo = 0;
      let hi = liveRef.current.count;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (pos[mid + 1] <= y) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };

    function update() {
      if (!el || !frame) return;
      if (skipNextUpdateRef.current) {
        skipNextUpdateRef.current = false;
        return;
      }
      const cur = liveRef.current;
      const elRect = el.getBoundingClientRect();
      const top = elRect.top - frame.getBoundingClientRect().top;
      let start = Math.max(0, locate(top) - margin);
      let end = Math.min(cur.count, locate(top + el.clientHeight) + margin + 1);

      // Keep selected rows mounted when extending a selection across windows.
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed) {
        for (const node of [selection.anchorNode, selection.focusNode]) {
          if (!node || !frame.contains(node)) continue;
          const index = rows.findIndex((row) => row.contains(node));
          if (index < 0) continue;
          start = Math.min(start, cur.from + index);
          end = Math.max(end, cur.from + index + 1);
        }
      }

      const nextToken =
        cur.target && cur.focus < 0
          ? cur.viewport.session === cur.session
            ? cur.viewport.token
            : null
          : cur.resolvedToken;

      if (
        cur.viewport.session === cur.session &&
        cur.viewport.token === nextToken &&
        !cur.pending &&
        cur.from >= start - margin &&
        cur.to <= end + margin &&
        cur.from <= start + 6 &&
        cur.to >= end - 6 &&
        (end !== cur.count || cur.to === cur.count) &&
        (start !== 0 || cur.from === 0) &&
        cur.viewport.to > 0
      ) {
        return;
      }

      if (start < cur.from) {
        const anchor = rows.find((r) => r.getBoundingClientRect().bottom > elRect.top) ?? rows[0];
        if (anchor?.dataset.messageId) {
          anchorRef.current = {
            id: anchor.dataset.messageId,
            top: anchor.getBoundingClientRect().top,
          };
        }
      }

      setViewport((prev) =>
        prev.session === cur.session && prev.token === nextToken && prev.from === start && prev.to === end
          ? prev
          : { session: cur.session, token: nextToken, from: start, to: end }
      );
    }

    let raf = requestAnimationFrame(update);
    const changed = () => {
      skipNextUpdateRef.current = false;
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(update);
    };
    el.addEventListener("scroll", changed, { passive: true });
    document.addEventListener("selectionchange", changed);
    const observer = new ResizeObserver((entries) => {
      const map = heightsRef.current.map;
      let dirty = false;
      for (const { target: node } of entries) {
        if (node === el) {
          changed();
          continue;
        }
        const id = (node as HTMLElement).dataset.messageId;
        if (!id || !node.isConnected) continue;
        const height = Math.round(node.getBoundingClientRect().height) + gap.current;
        if (height > gap.current && map.get(id) !== height) {
          map.set(id, height);
          dirty = true;
        }
      }
      if (dirty) refresh((v) => v + 1);
    });
    observer.observe(el);
    for (const row of rows) observer.observe(row);
    return () => {
      cancelAnimationFrame(raf);
      el.removeEventListener("scroll", changed);
      document.removeEventListener("selectionchange", changed);
      observer.disconnect();
    };
  }, [windowed, from, to, count, session, scroller]);

  return {
    from,
    to,
    before: Math.max(0, sizes[from] - gap.current),
    after: Math.max(0, sizes[count] - sizes[to] - gap.current),
    requestJump,
  };
}

export function scrollToRow(
  container: HTMLElement,
  row: HTMLElement,
  align: "start" | "center",
  behavior: ScrollBehavior
) {
  const effectiveBehavior: ScrollBehavior =
    behavior === "smooth" &&
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
      ? "auto"
      : behavior;
  const box = row.getBoundingClientRect();
  const scrollMargin = align === "start" ? parseFloat(getComputedStyle(row).scrollMarginTop) || 0 : 0;
  const offset = align === "center" ? Math.max(0, (container.clientHeight - box.height) / 2) : scrollMargin;
  container.scrollTo({
    top: container.scrollTop + box.top - container.getBoundingClientRect().top - offset,
    behavior: effectiveBehavior,
  });
}
