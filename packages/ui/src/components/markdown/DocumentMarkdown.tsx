import React, { useEffect, useMemo, useState } from "react";
import { flushSync } from "react-dom";
import { MarkdownBlocks, MarkdownView } from "../MarkdownView.js";
import { readingPositions } from "./MarkdownEditorHelpers.js";

type Props = React.ComponentProps<typeof MarkdownView>;

const RETROACTIVE_DOC_RE =
  /^[ ]{0,3}(?:\[[^\]]+\]:|<(?:\/?(?:div|pre|script|style|textarea|span|u|sub|sup|mark)\b|!--|\?|!))/im;
const TOP_LEVEL_FENCE_OPEN_RE = /^(`{3,}|~{3,})(.*)$/;
const CONTAINER_OR_INDENTED_FENCE_RE = /^(?:[ \t]+|[ ]{0,3}(?:>|[-+*][ \t]|\d{1,9}[.)][ \t])).*(?:`{3}|~{3})/;
const ATX_HEADING_RE = /^#{1,6}[ \t]/;

// Unindented ATX headings following a blank line close the preceding block.
// Track top-level CommonMark code fences so fenced headings are never split;
// conservatively bail out on container-nested/indented fences, reference/footnote
// definitions, or cross-block HTML/rich tags.
export function splitDocumentSections(text: string): number[] {
  const start = [0];
  if (text.length < 48 * 1024 || RETROACTIVE_DOC_RE.test(text)) return start;

  let pos = 0;
  let prevWasBlank = false;
  let fenceChar = "";
  let fenceLen = 0;
  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = nl === -1 ? text.length : nl;
    const rawLine =
      lineEnd > pos && text.charCodeAt(lineEnd - 1) === 13
        ? text.slice(pos, lineEnd - 1)
        : text.slice(pos, lineEnd);
    const nextPos = nl === -1 ? text.length : nl + 1;

    if (fenceChar) {
      const trimmed = rawLine.replace(/^[ ]{0,3}/, "");
      let count = 0;
      while (count < trimmed.length && trimmed[count] === fenceChar) count++;
      if (count >= fenceLen && /^[ \t]*$/.test(trimmed.slice(count))) {
        fenceChar = "";
        fenceLen = 0;
      }
      prevWasBlank = false;
      pos = nextPos;
      continue;
    }

    if (CONTAINER_OR_INDENTED_FENCE_RE.test(rawLine)) return [0];

    const fence = TOP_LEVEL_FENCE_OPEN_RE.exec(rawLine);
    if (fence && (fence[1][0] === "~" || !fence[2].includes("`"))) {
      fenceChar = fence[1][0];
      fenceLen = fence[1].length;
      prevWasBlank = false;
      pos = nextPos;
      continue;
    }

    if (prevWasBlank && ATX_HEADING_RE.test(rawLine) && pos - start[start.length - 1] >= 12 * 1024) {
      start.push(pos);
    }
    prevWasBlank = /^[ \t]*$/.test(rawLine);
    pos = nextPos;
  }
  return start;
}

const Section = React.memo(MarkdownBlocks);

function ReadingView({ offsets, options }: { offsets: number[]; options: Props }) {
  const {
    className = "",
    trailingCursor = false,
    content,
    documentFilePath: path,
    ...blockOptions
  } = options;
  const [eager, setEager] = useState(() =>
    Boolean(path && (readingPositions.get("page:" + path) || readingPositions.get("side:" + path)))
  );
  // Parse separate sections concurrently, then commit the rest together.
  // Repeatedly extending the DOM makes the browser lay out the entire
  // growing document on each batch.
  const ready = React.useDeferredValue(true, false);
  const limit = eager || ready ? offsets.length : 1;
  const container = React.useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (limit >= offsets.length) return;
    const pane = container.current?.parentElement;
    const complete = () => flushSync(() => setEager(true));
    const key = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || !["a", "f", "p"].includes(e.key.toLowerCase())) return;
      const el = container.current;
      if (!el || el.getClientRects().length === 0) return;
      const root = pane?.closest(".mde-root") ?? pane;
      const active = document.activeElement;
      if (active && active !== document.body && root && !root.contains(active)) return;
      complete();
    };
    pane?.addEventListener("markdown:reveal", complete);
    window.addEventListener("keydown", key, true);
    return () => {
      pane?.removeEventListener("markdown:reveal", complete);
      window.removeEventListener("keydown", key, true);
    };
  }, [limit, offsets.length]);

  return (
    <div
      className={className ? `vl-markdown ${className}` : "vl-markdown"}
      ref={container}
      aria-busy={limit < offsets.length}
    >
      {offsets.slice(0, limit).map((offset, i) => (
        <Section
          key={i}
          {...blockOptions}
          documentFilePath={path}
          isStreaming={blockOptions.isStreaming ?? trailingCursor}
          content={content.slice(offset, offsets[i + 1])}
          sourceOffset={offset}
        />
      ))}
      {trailingCursor && <span className="stream-caret" aria-hidden="true" />}
    </div>
  );
}

export function DocumentMarkdown(props: Props) {
  const canSplit = !props.proseGroupClassName && !props.surface;
  const offsets = useMemo(
    () => (canSplit ? splitDocumentSections(props.content) : [0]),
    [canSplit, props.content]
  );
  if (offsets.length === 1) return <MarkdownView {...props} />;
  return <ReadingView key={props.documentFilePath} offsets={offsets} options={props} />;
}
