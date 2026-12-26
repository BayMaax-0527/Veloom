import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { MessageRecord } from "@veloom/shared";

const margin = 16;
const initialCount = 48;

// Keep rows in normal document flow so selection, inline editing and expanding
// tool results work exactly as in a short conversation.
export function useTranscriptWindow(
  messages: MessageRecord[],
  scroller: RefObject<HTMLDivElement | null>,
  session: string | undefined,
  target: string | null | undefined,
  editing: string | null
) {
  const heights = useMemo(() => new Map<string, number>(), [session]);
  const [revision, refresh] = useState(0);
  const [viewport, setViewport] = useState({ from: 0, to: 0, session, target });
  const [jump, requestJump] = useState<{ id: string; align: "center" | "start" } | null>(null);
  const pending =
    jump?.id || (target !== viewport.target || viewport.session !== session ? target : undefined);
  const sizes = useMemo(() => {
    const positions = [0];
    for (const msg of messages)
      positions.push(
        positions[positions.length - 1] + (heights.get(msg.id) ?? (msg.role === "user" ? 108 : 148))
      );
    return positions;
  }, [heights, messages, revision]);
  const count = messages.length;
  const focus = pending ? messages.findIndex((m) => m.id === pending) : -1;
  const current = viewport.session === session && viewport.to > 0 && viewport.from < count;
  let from = current ? viewport.from : Math.max(0, count - initialCount);
  let to = current ? Math.min(count, viewport.to) : count;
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
  const gap = useRef(20);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const frame = el.querySelector<HTMLElement>(".chat-container");
    if (!frame) return;
    if (count <= initialCount * 2) {
      if (jump) {
        const row = frame.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(jump.id)}"]`);
        if (row) scrollToRow(el, row, jump.align, "smooth");
        requestJump(null);
      }
      if (viewport.to || viewport.target !== target || viewport.session !== session)
        setViewport({ session, target, from: 0, to: 0 });
      return;
    }
    gap.current = parseFloat(getComputedStyle(frame).rowGap) || 20;
    const rows = Array.from(frame.querySelectorAll<HTMLElement>(":scope > [data-message-id]"));
    if (focus >= 0) {
      const row = rows[focus - from];
      if (row) scrollToRow(el, row, jump?.align ?? "center", "auto");
      setViewport({ from, to, session, target });
    }
    if (jump) requestJump(null);
    const locate = (y: number) => {
      let lo = 0,
        hi = count;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (sizes[mid + 1] <= y) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };
    function update() {
      if (!el || !frame) return;
      const selection = window.getSelection();

      const top = el.getBoundingClientRect().top - frame.getBoundingClientRect().top;
      let start = Math.max(0, locate(top) - margin);
      let end = Math.min(count, locate(top + el.clientHeight) + margin + 1);
      // Keep selected rows mounted when extending a selection across windows.
      // Scrolling must still reveal new content below or above that selection.
      if (selection && !selection.isCollapsed) {
        for (const node of [selection.anchorNode, selection.focusNode]) {
          if (!node || !frame.contains(node)) continue;
          const index = rows.findIndex((row) => row.contains(node));
          if (index < 0) continue;
          start = Math.min(start, from + index);
          end = Math.max(end, from + index + 1);
        }
      }
      if (
        viewport.session === session &&
        target === viewport.target &&
        !pending &&
        from >= start - margin &&
        to <= end + margin &&
        from <= start + 6 &&
        to >= end - 6 &&
        (end !== count || to === count) &&
        (start !== 0 || from === 0) &&
        viewport.to > 0
      )
        return;
      setViewport((prev) =>
        prev.session === session && prev.target === target && prev.from === start && prev.to === end
          ? prev
          : { session, target, from: start, to: end }
      );
    }
    // Parent restores the saved offset (or the bottom) during its layout effect.
    let raf = requestAnimationFrame(update);
    const changed = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(update);
    };
    el.addEventListener("scroll", changed, { passive: true });
    document.addEventListener("selectionchange", changed);
    const observer = new ResizeObserver((entries) => {
      let dirty = false;
      for (const { target: node } of entries) {
        if (node === el) {
          changed();
          continue;
        }
        const id = (node as HTMLElement).dataset.messageId;
        if (!id || !node.isConnected) continue;
        const height = Math.round(node.getBoundingClientRect().height) + gap.current;
        if (height > gap.current && heights.get(id) !== height) {
          heights.set(id, height);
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
  }, [from, to, count, session, scroller, jump, heights, focus, sizes, viewport, target, pending]);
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
  const box = row.getBoundingClientRect();
  const offset = align === "center" ? Math.max(0, (container.clientHeight - box.height) / 2) : 0;
  container.scrollTo({
    top: container.scrollTop + box.top - container.getBoundingClientRect().top - offset,
    behavior,
  });
}
