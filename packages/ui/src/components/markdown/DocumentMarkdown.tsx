import React, { useEffect, useMemo, useState } from "react";
import { flushSync } from "react-dom";
import { MarkdownBlocks, MarkdownView } from "../MarkdownView.js";
import { readingPositions } from "./MarkdownEditorHelpers.js";

type Props = React.ComponentProps<typeof MarkdownView>;

// Unindented ATX headings following a blank line close the preceding block.
// Never separate fenced content, HTML, references, or multi-line extensions.
function sections(text: string) {
  const start = [0];
  if (text.length < 48 * 1024 || /[\[<\r]|`{3}|~{3}/.test(text)) return start;
  for (const match of text.matchAll(/\n\n(?=#{1,6}[ \t])/g)) {
    const offset = match.index + 2;
    if (offset - start[start.length - 1] >= 12 * 1024) start.push(offset);
  }
  return start;
}

const Section = React.memo(MarkdownBlocks);

function ReadingView({ offsets, options }: { offsets: number[]; options: Props }) {
  const { content, documentFilePath: path } = options;
  const [eager, setEager] = useState(() =>
    path && (readingPositions.get("page:" + path) || readingPositions.get("side:" + path)) ? true : false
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
      if ((e.metaKey || e.ctrlKey) && ["a", "f", "p"].includes(e.key.toLowerCase())) complete();
    };
    pane?.addEventListener("markdown:reveal", complete);
    window.addEventListener("keydown", key, true);
    return () => {
      pane?.removeEventListener("markdown:reveal", complete);
      window.removeEventListener("keydown", key, true);
    };
  }, [limit, offsets.length]);

  return (
    <div className="vl-markdown" ref={container} aria-busy={limit < offsets.length}>
      {offsets.slice(0, limit).map((offset, i) => (
        <Section
          key={offset}
          {...options}
          content={content.slice(offset, offsets[i + 1])}
          sourceOffset={offset}
        />
      ))}
    </div>
  );
}

export function DocumentMarkdown(props: Props) {
  const offsets = useMemo(() => sections(props.content), [props.content]);
  if (offsets.length === 1) return <MarkdownView {...props} />;
  return <ReadingView key={props.documentFilePath} offsets={offsets} options={props} />;
}
