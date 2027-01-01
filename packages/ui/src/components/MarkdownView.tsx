import { EVERCALC_COMPAT_FENCE_LANG, VELOOM_CHART_FENCE_LANG } from "@veloom/shared/ChartEngine.js";
import { separateCompactTables } from "@veloom/shared/CompactTables.js";
import { stripDocAudioComments } from "@veloom/shared/DocDictationHelpers.js";
import { isCompleteHtmlDocument } from "@veloom/shared/HtmlPreviewCsp.js";
import type {
  Code as MdastCode,
  Heading as MdastHeading,
  List as MdastList,
  Table as MdastTable,
  Nodes,
} from "mdast";
import type { MdxJsxFlowElement } from "mdast-util-mdx-jsx";
import React, { useEffect, useMemo } from "react";
import { useT } from "../app/UseLocale.js";
import { getJsxAttr, type MarkdownRenderContext, renderInlineNodes } from "./MarkdownInlineNodes.js";
import { MarkdownCodeBlock, MarkdownNetworkPolicyContext } from "./MarkdownMediaBlocks.js";
import { MarkdownTableBlock } from "./markdown/MarkdownTableActions.js";
import { extractInlinePlainText, extractMarkdownTableData } from "./markdown/RichClipboardCopy.js";
import { isBlockAnchor, parseAlignmentStyle, parseRichMarkdownAst } from "./markdown/RichFormattingPure.js";
import { parseStreamingMarkdown, plainMarkdown } from "./markdown/StreamingMarkdown.js";
import { SurfaceEntry } from "./surface/SurfaceEntry.js";

export { MarkdownNetworkPolicyContext, separateCompactTables };

interface MarkdownViewProps extends MarkdownRenderContext {
  content: string;
  className?: string;
  trailingCursor?: boolean;
}

function isStandaloneCardNode(node: Nodes, ctx: MarkdownRenderContext): boolean {
  if (node.type !== "code") return false;
  const c = node as MdastCode;
  const lang = c.lang?.toLowerCase();
  const isCompleteHtmlFence =
    Boolean(ctx.surface?.allowApp) && (lang === "html" || lang === "htm") && isCompleteHtmlDocument(c.value);
  if (
    ctx.surface &&
    (lang === "veloom-ui" || (lang === "veloom-app" && ctx.surface.allowApp) || isCompleteHtmlFence)
  ) {
    const start = c.position?.start.line ?? 0;
    const end = c.position?.end.line ?? 0;
    const open = ctx.sourceLines?.[start - 1]?.trimStart().match(/^(`{3,}|~{3,})/)?.[0];
    const close = ctx.sourceLines?.[end - 1]?.trim() ?? "";
    const complete = Boolean(
      open && end > start && close.length >= open.length && close === open[0].repeat(close.length)
    );
    return Boolean(ctx.isStreaming || complete);
  }
  if (lang === VELOOM_CHART_FENCE_LANG || lang === EVERCALC_COMPAT_FENCE_LANG) {
    return Boolean(ctx.surface || !ctx.passive);
  }
  return false;
}

function renderBlockNode(
  node: Nodes,
  idx: number,
  totalCount: number,
  keyPrefix: string,
  ctx: MarkdownRenderContext,
  prevNode?: Nodes
): React.ReactNode {
  const key = `${keyPrefix}-${idx}`;
  switch (node.type) {
    case "heading": {
      const h = node as MdastHeading;
      const depth = Math.min(6, Math.max(1, h.depth));
      const content = renderInlineNodes(h.children as Nodes[], key, ctx);
      if (depth === 1) return <h1 key={key}>{content}</h1>;
      if (depth === 2) return <h2 key={key}>{content}</h2>;
      if (depth === 3) return <h3 key={key}>{content}</h3>;
      if (depth === 4) return <h4 key={key}>{content}</h4>;
      if (depth === 5) return <h5 key={key}>{content}</h5>;
      return <h6 key={key}>{content}</h6>;
    }
    case "paragraph":
      return <p key={key}>{renderInlineNodes(node.children as Nodes[], key, ctx)}</p>;
    case "blockquote":
      return <blockquote key={key}>{renderBlockNodes(node.children as Nodes[], key, ctx)}</blockquote>;
    case "code": {
      const c = node as MdastCode;
      const lang = c.lang?.toLowerCase();
      const surface = keyPrefix === "md" ? ctx.surface : undefined;
      const allowChart = surface && (lang === VELOOM_CHART_FENCE_LANG || lang === EVERCALC_COMPAT_FENCE_LANG);
      const isCompleteHtmlFence =
        Boolean(surface?.allowApp) && (lang === "html" || lang === "htm") && isCompleteHtmlDocument(c.value);
      if (
        surface &&
        (lang === "veloom-ui" || (lang === "veloom-app" && surface.allowApp) || isCompleteHtmlFence)
      ) {
        const entryKind: "veloom-ui" | "veloom-app" | "html" =
          lang === "veloom-ui" ? "veloom-ui" : lang === "veloom-app" ? "veloom-app" : "html";
        const start = c.position?.start.line ?? 0;
        const end = c.position?.end.line ?? 0;
        const open = ctx.sourceLines?.[start - 1]?.trimStart().match(/^(`{3,}|~{3,})/)?.[0];
        const close = ctx.sourceLines?.[end - 1]?.trim() ?? "";
        const complete =
          open && end > start && close.length >= open.length && close === open[0].repeat(close.length);
        if (ctx.isStreaming || complete) {
          const location = surface.owner
            ? { owner: surface.owner, slot: idx, ...(surface.quick ? { quick: true } : {}) }
            : undefined;
          return (
            <SurfaceEntry
              key={key}
              kind={entryKind}
              code={c.value}
              pending={Boolean(ctx.isStreaming && !complete)}
              bridge={{ ...surface, location }}
              expand={
                ctx.onPreviewArtifact
                  ? (title) => ctx.onPreviewArtifact?.(entryKind, c.value, title, location)
                  : undefined
              }
            />
          );
        }
      }
      if (ctx.passive && !allowChart)
        return (
          <pre key={key}>
            <code>{c.value}</code>
          </pre>
        );
      return (
        <MarkdownCodeBlock
          key={key}
          code={c.value}
          lang={c.lang ?? undefined}
          isStreaming={Boolean(ctx.isStreaming && idx === totalCount - 1)}
          onPreviewArtifact={ctx.onPreviewArtifact}
        />
      );
    }
    case "thematicBreak":
      return <hr key={key} />;
    case "list": {
      const list = node as MdastList;
      const ListTag = list.ordered ? "ol" : "ul";
      const hasTask = list.children.some((item) => typeof item.checked === "boolean");
      return (
        <ListTag
          key={key}
          className={hasTask ? "md-task-list" : undefined}
          start={list.ordered && typeof list.start === "number" ? list.start : undefined}
        >
          {list.children.map((item, i) => {
            const isTask = typeof item.checked === "boolean";
            return (
              <li key={`${key}-li-${i}`} className={isTask ? "md-task-item" : undefined}>
                {isTask && (
                  <input type="checkbox" checked={Boolean(item.checked)} readOnly className="md-task-check" />
                )}
                <div className={isTask ? "md-task-body" : undefined}>
                  {renderBlockNodes(item.children as Nodes[], `${key}-li-${i}`, ctx)}
                </div>
              </li>
            );
          })}
        </ListTag>
      );
    }
    case "table": {
      const tbl = node as MdastTable;
      const aligns = tbl.align ?? [];
      const [headRow, ...bodyRows] = tbl.children;
      const colCount = Math.max(headRow?.children.length ?? 0, ...bodyRows.map((r) => r.children.length));
      const tableWrapClass = colCount >= 4 ? "md-table-wrap md-table-wide" : "md-table-wrap md-table-fill";
      const tableEl = (
        <div
          className={tableWrapClass}
          key={ctx.passive || ctx.isStreaming || colCount === 0 ? key : undefined}
          tabIndex={colCount >= 4 ? 0 : undefined}
        >
          <table className="md-table">
            {headRow && (
              <thead>
                <tr>
                  {headRow.children.map((cell, ci) => (
                    <th
                      key={`${key}-th-${ci}`}
                      style={aligns[ci] ? { textAlign: aligns[ci] ?? undefined } : undefined}
                    >
                      {renderInlineNodes(cell.children as Nodes[], `${key}-th-${ci}`, ctx)}
                    </th>
                  ))}
                </tr>
              </thead>
            )}
            {bodyRows.length > 0 && (
              <tbody>
                {bodyRows.map((row, ri) => (
                  <tr key={`${key}-tr-${ri}`}>
                    {row.children.map((cell, ci) => (
                      <td
                        key={`${key}-td-${ri}-${ci}`}
                        style={aligns[ci] ? { textAlign: aligns[ci] ?? undefined } : undefined}
                      >
                        {renderInlineNodes(cell.children as Nodes[], `${key}-td-${ri}-${ci}`, ctx)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            )}
          </table>
        </div>
      );
      if (ctx.passive || ctx.isStreaming || colCount === 0) {
        return tableEl;
      }
      const tableData = extractMarkdownTableData(tbl);
      const precedingTitle =
        prevNode?.type === "heading"
          ? extractInlinePlainText((prevNode as MdastHeading).children as Nodes[]).trim()
          : undefined;
      return (
        <MarkdownTableBlock
          key={key}
          headers={tableData.headers}
          rows={tableData.rows}
          alignments={tableData.alignments}
          title={precedingTitle || undefined}
          projectRoot={ctx.projectRoot}
        >
          {tableEl}
        </MarkdownTableBlock>
      );
    }
    case "mdxJsxFlowElement": {
      const el = node as MdxJsxFlowElement;
      const align = parseAlignmentStyle(getJsxAttr(el, "style"));
      const rawId = getJsxAttr(el, "id");
      const safeId = !ctx.passive && isBlockAnchor(rawId) ? rawId : undefined;
      const inner = renderBlockNodes(el.children as Nodes[], key, ctx);
      return align || safeId ? (
        <div key={key} id={safeId} style={align ? { textAlign: align } : undefined}>
          {inner}
        </div>
      ) : (
        <React.Fragment key={key}>{inner}</React.Fragment>
      );
    }
    case "definition":
      return ctx.passive ? (
        <p key={key}>
          [{node.label}] {node.url}
        </p>
      ) : null;
    case "html":
      return <p key={key}>{node.value}</p>;
    default:
      if ("children" in node && Array.isArray(node.children)) {
        return (
          <React.Fragment key={key}>{renderBlockNodes(node.children as Nodes[], key, ctx)}</React.Fragment>
        );
      }
      return null;
  }
}

const PlainBlock = React.memo(function PlainBlock({ node, idx }: { node: Nodes; idx: number }) {
  return renderBlockNode(node, idx, idx + 1, "md", {});
});

function renderBlockNodes(nodes: Nodes[], keyPrefix: string, ctx: MarkdownRenderContext): React.ReactNode {
  const reuse = keyPrefix === "md" && !ctx.trackSourcePositions && !ctx.enableTimestampLinks;
  return nodes.map((node, idx) =>
    reuse && (!ctx.isStreaming || idx < nodes.length - 1) && plainMarkdown(node) ? (
      <PlainBlock key={`md-${idx}`} node={node} idx={idx} />
    ) : (
      renderBlockNode(node, idx, nodes.length, keyPrefix, ctx, idx > 0 ? nodes[idx - 1] : undefined)
    )
  );
}

function renderTopLevelBlocks(nodes: Nodes[], ctx: MarkdownRenderContext): React.ReactNode {
  if (!ctx.proseGroupClassName) return renderBlockNodes(nodes, "md", ctx);
  const out: React.ReactNode[] = [];
  let proseRun: React.ReactNode[] = [];
  let proseStart = 0;
  const flushProse = () => {
    if (!proseRun.length) return;
    out.push(
      <div key={`md-prose-${proseStart}`} className={ctx.proseGroupClassName}>
        {proseRun}
      </div>
    );
    proseRun = [];
  };
  for (let idx = 0; idx < nodes.length; idx += 1) {
    const node = nodes[idx]!;
    const prevNode = idx > 0 ? nodes[idx - 1] : undefined;
    if (isStandaloneCardNode(node, ctx)) {
      flushProse();
      out.push(renderBlockNode(node, idx, nodes.length, "md", ctx, prevNode));
    } else {
      if (!proseRun.length) proseStart = idx;
      proseRun.push(renderBlockNode(node, idx, nodes.length, "md", ctx, prevNode));
    }
  }
  flushProse();
  return out;
}

export function MarkdownBlocks({ content, ...ctx }: MarkdownRenderContext & { content: string }) {
  useT();
  const hasSurface = !!ctx.surface;
  const previous = React.useRef<ReturnType<typeof parseStreamingMarkdown> | undefined>(undefined);
  const incremental = ctx.isStreaming && !ctx.trackSourcePositions;
  const nodes = useMemo(() => {
    try {
      const raw = stripDocAudioComments(content || "");
      const prepared = ctx.trackSourcePositions ? raw : separateCompactTables(raw);
      const snapshot = incremental ? parseStreamingMarkdown(prepared, previous.current) : undefined;
      return {
        snapshot,
        blocks: snapshot?.blocks ?? parseRichMarkdownAst(prepared).children,
        sourceLines: hasSurface ? prepared.split(/\r?\n/) : undefined,
      };
    } catch {
      return { blocks: [], sourceLines: undefined };
    }
  }, [content, ctx.trackSourcePositions, hasSurface, incremental]);
  useEffect(() => {
    previous.current = nodes.snapshot;
  }, [nodes.snapshot]);
  return nodes.blocks.length ? (
    renderTopLevelBlocks(nodes.blocks, { ...ctx, sourceLines: nodes.sourceLines })
  ) : ctx.proseGroupClassName && content ? (
    <div className={ctx.proseGroupClassName}>{content}</div>
  ) : (
    content
  );
}

export const MarkdownView = React.memo(function MarkdownView({
  className = "",
  trailingCursor = false,
  ...props
}: MarkdownViewProps) {
  return (
    <div className={`vl-markdown ${className}`}>
      <MarkdownBlocks {...props} isStreaming={props.isStreaming ?? trailingCursor} />
      {trailingCursor && <span className="stream-caret" aria-hidden="true" />}
    </div>
  );
});
