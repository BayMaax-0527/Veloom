import type { SurfaceBridge } from "./surface/SurfaceSession.js";
import type { SurfaceOwner } from "@veloom/shared/surface/SurfaceStorage.js";
import type { PreviewArtifact } from "./RightWorkbenchTypes.js";
import React, { useEffect, useMemo, useState } from "react";
import { Check, Copy, Eye } from "lucide-react";
import type {
  Code as MdastCode,
  Heading as MdastHeading,
  Image as MdastImage,
  Link as MdastLink,
  List as MdastList,
  Nodes,
  Table as MdastTable,
} from "mdast";
import type { MdxJsxFlowElement, MdxJsxTextElement } from "mdast-util-mdx-jsx";
import { formatAttachmentKindLabel } from "../../../shared/src/AttachmentTypes.js";
import { EVERCALC_COMPAT_FENCE_LANG, VELOOM_CHART_FENCE_LANG } from "@veloom/shared/ChartEngine.js";
import { AttachmentKindIcon } from "./WorkspaceAttachmentPicker.js";
import {
  VeloomChartCard,
  VeloomChartErrorCard,
  VeloomChartStreamingCard,
  tryPrepareVeloomChart,
} from "./charts/VeloomChartCard.js";
import {
  isBlockAnchor,
  isRelativeDocumentImage,
  isSafeDocumentImage,
  isSafeDocumentUrl,
  parseAlignmentStyle,
  parseDocumentImageSize,
  parseInlineCssObject,
  parseRichMarkdownAst,
  resolveDocumentImagePreviewUrl,
} from "./markdown/RichFormatting.js";
// Keep the lazy Surface entry after RichFormatting so Rolldown shares the editor chunk.
import { SurfaceEntry } from "./surface/SurfaceEntry.js";

interface MarkdownViewProps extends RenderContext {
  content: string;
  className?: string;
  trailingCursor?: boolean;
}

interface RenderContext {
  surface?: SurfaceBridge & { owner?: SurfaceOwner; allowApp?: boolean };
  sourceLines?: string[];
  /** Optional class wrapping consecutive prose blocks while leaving Surface/Chart cards standalone. */
  proseGroupClassName?: string;
  /** Quoted material can use formatting but must not open files or load resources. */
  passive?: boolean;
  isStreaming?: boolean;
  trackSourcePositions?: boolean;
  documentFilePath?: string;
  projectRoot?: string;
  onOpenLocalFile?: (filePath: string, line?: number) => void;
  onOpenWebUrl?: (url: string) => void;
  onPreviewArtifact?: PreviewArtifact;
}

function CodeBlock({
  code,
  lang,
  isStreaming = false,
  onPreviewArtifact,
}: {
  code: string;
  lang?: string;
  isStreaming?: boolean;
  onPreviewArtifact?: PreviewArtifact;
}) {
  const [copied, setCopied] = useState(false);
  const lowerLang = (lang || "").trim().toLowerCase();
  const isChartFence = lowerLang === VELOOM_CHART_FENCE_LANG || lowerLang === EVERCALC_COMPAT_FENCE_LANG;
  const chartResult = useMemo(
    () => (isChartFence ? tryPrepareVeloomChart(code) : null),
    [isChartFence, code]
  );

  if (isChartFence && chartResult) {
    if (chartResult.ok) {
      return (
        <VeloomChartCard
          block={chartResult.block}
          onPreviewInWorkbench={
            onPreviewArtifact
              ? () =>
                  onPreviewArtifact(
                    "veloom-chart",
                    JSON.stringify(chartResult.block, null, 2),
                    chartResult.block.title
                  )
              : undefined
          }
        />
      );
    }
    if (isStreaming) {
      return <VeloomChartStreamingCard rawCode={code} />;
    }
    return <VeloomChartErrorCard rawCode={code} errorMessage={chartResult.error} />;
  }

  const artifactLang: "html" | "svg" | null =
    lowerLang === "html" || lowerLang === "htm" ? "html" : lowerLang === "svg" ? "svg" : null;

  function handleCopy() {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    });
  }

  return (
    <div className="md-code-block">
      <div className="md-code-head">
        <span>{lang || "text"}</span>
        <div className="md-code-head-actions">
          {artifactLang && onPreviewArtifact && (
            <button
              type="button"
              className="md-code-copy"
              title="在右侧工作台实时渲染预览"
              onClick={() => onPreviewArtifact(artifactLang, code)}
            >
              <Eye size={12} />
              <span>右栏预览</span>
            </button>
          )}
          <button type="button" className="md-code-copy" onClick={handleCopy}>
            {copied ? <Check size={12} /> : <Copy size={12} />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
        </div>
      </div>
      <pre className="md-code-pre">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function DocumentImage({
  url,
  alt,
  title,
  documentFilePath,
  projectRoot,
}: {
  url: string;
  alt: string;
  title?: string | null;
  documentFilePath?: string;
  projectRoot?: string;
}) {
  const direct = isSafeDocumentImage(url);
  const [resolvedSrc, setResolvedSrc] = useState<string | null>(direct);

  useEffect(() => {
    if (direct) {
      setResolvedSrc(direct);
      return;
    }
    if (!isRelativeDocumentImage(url) || !documentFilePath || !projectRoot) {
      setResolvedSrc(null);
      return;
    }
    let alive = true;
    void resolveDocumentImagePreviewUrl(url, documentFilePath, projectRoot).then((res) => {
      if (alive) setResolvedSrc(res);
    });
    return () => {
      alive = false;
    };
  }, [url, direct, documentFilePath, projectRoot]);

  if (!resolvedSrc) {
    return <span className="md-inline-code">[图片: {alt || url}]</span>;
  }
  const sized = parseDocumentImageSize(title);
  return (
    <img
      className="md-inline-image"
      src={resolvedSrc}
      alt={alt}
      title={sized ? sized.title || undefined : title || undefined}
      width={sized?.width}
      height={sized?.height}
      loading="lazy"
    />
  );
}

function parseFileHref(
  href: string,
  documentFilePath?: string,
  projectRoot?: string
): { path: string; line?: number } | null {
  const trimmed = (href || "").trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("file://")) {
    try {
      const withoutScheme = trimmed.replace(/^file:\/\//, "");
      const [rawPath, rawHash] = withoutScheme.split("#");
      let decoded = decodeURIComponent(rawPath);
      let line: number | undefined;
      if (rawHash) {
        const m = /^L?(\d+)/i.exec(rawHash);
        if (m) line = Number.parseInt(m[1], 10);
      }
      if (!line) {
        const m = /^(.*):(\d+)(?::\d+)?$/.exec(decoded);
        if (m && m[1]) {
          decoded = m[1];
          line = Number.parseInt(m[2], 10);
        }
      }
      return { path: decoded, line };
    } catch {
      return null;
    }
  }

  // Skip web URLs, mailto, anchors, javascript, data
  if (/^(?:https?:|mailto:|javascript:|data:|#)/i.test(trimmed)) return null;

  const [rawPath, rawHash] = trimmed.split("#");
  const cleanRel = rawPath.split("?")[0] || "";
  if (!cleanRel) return null;

  let decoded: string;
  try {
    decoded = decodeURIComponent(cleanRel);
  } catch {
    decoded = cleanRel;
  }

  let line: number | undefined;
  if (rawHash) {
    const m = /^L?(\d+)/i.exec(rawHash);
    if (m) line = Number.parseInt(m[1], 10);
  }

  if (decoded.startsWith("/")) {
    return { path: decoded, line };
  }

  const baseDir = documentFilePath
    ? documentFilePath.replace(/\/[^/]+$/, "")
    : projectRoot?.replace(/\/+$/, "");
  if (!baseDir) return null;

  const stack: string[] = [];
  for (const seg of `${baseDir}/${decoded}`.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") stack.pop();
    else stack.push(seg);
  }
  return { path: `/${stack.join("/")}`, line };
}

function getJsxAttr(node: MdxJsxFlowElement | MdxJsxTextElement, name: string): string {
  const attr = node.attributes.find((a) => a.type === "mdxJsxAttribute" && a.name === name);
  return typeof attr?.value === "string" ? attr.value : "";
}

function renderInlineNodes(
  nodes: Nodes[] | undefined,
  keyPrefix: string,
  ctx: RenderContext
): React.ReactNode {
  if (!nodes || nodes.length === 0) return null;

  return nodes.map((node, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (node.type) {
      case "text":
        if (ctx.trackSourcePositions && node.position) {
          return (
            <span key={key} data-md-start={node.position.start.offset} data-md-end={node.position.end.offset}>
              {node.value}
            </span>
          );
        }
        return <React.Fragment key={key}>{node.value}</React.Fragment>;
      case "break":
        return <br key={key} />;
      case "strong":
        return <strong key={key}>{renderInlineNodes(node.children as Nodes[], key, ctx)}</strong>;
      case "emphasis":
        return <em key={key}>{renderInlineNodes(node.children as Nodes[], key, ctx)}</em>;
      case "delete":
        return <del key={key}>{renderInlineNodes(node.children as Nodes[], key, ctx)}</del>;
      case "inlineCode":
        return (
          <code className="md-inline-code" key={key}>
            {node.value}
          </code>
        );
      case "link": {
        const link = node as MdastLink;
        const href = link.url || "";
        const children = renderInlineNodes(link.children as Nodes[], key, ctx) || href;
        if (ctx.passive) {
          const literal =
            link.children.length === 1 && link.children[0].type === "text" && link.children[0].value === href;
          return (
            <span key={key}>
              {children}
              {literal || !href ? "" : " (" + href + ")"}
            </span>
          );
        }
        const localTarget = parseFileHref(href, ctx.documentFilePath, ctx.projectRoot);
        if (localTarget && ctx.onOpenLocalFile) {
          const kindBadge = formatAttachmentKindLabel(localTarget.path);
          return (
            <button
              type="button"
              key={key}
              className="md-file-link"
              title={localTarget.line ? `${localTarget.path}:${localTarget.line}` : localTarget.path}
              onClick={() => ctx.onOpenLocalFile?.(localTarget.path, localTarget.line)}
            >
              <AttachmentKindIcon nameOrPath={localTarget.path} size={13} className="md-link-icon" />
              <span>{children}</span>
              <span className="md-file-link-kind">{kindBadge}</span>
            </button>
          );
        }
        if (/^https?:\/\//i.test(href) && ctx.onOpenWebUrl) {
          return (
            <a
              key={key}
              className="md-link"
              href={href}
              title={`在右侧内置浏览器打开：${href}`}
              onClick={(e) => {
                e.preventDefault();
                ctx.onOpenWebUrl?.(href);
              }}
            >
              {children}
            </a>
          );
        }
        if (!isSafeDocumentUrl(href)) {
          return (
            <span key={key} className="md-link-disabled" title="已拦截不安全链接协议">
              {children}
            </span>
          );
        }
        return (
          <a key={key} className="md-link" href={href} target="_blank" rel="noreferrer">
            {children}
          </a>
        );
      }
      case "image": {
        const img = node as MdastImage;
        if (ctx.passive) return <span key={key}>[图片] {img.alt || img.url}</span>;
        return (
          <DocumentImage
            key={key}
            url={img.url}
            alt={img.alt || ""}
            title={img.title}
            documentFilePath={ctx.documentFilePath}
            projectRoot={ctx.projectRoot}
          />
        );
      }
      case "imageReference":
        return ctx.passive ? <span key={key}>[图片] {node.alt || node.label}</span> : null;
      case "footnoteReference":
        return ctx.passive ? <sup key={key}>{node.label}</sup> : null;
      case "html":
        return <React.Fragment key={key}>{node.value}</React.Fragment>;
      default: {
        if ((node as { type: string }).type === "highlight") {
          const children = ((node as { children?: Nodes[] }).children ?? []) as Nodes[];
          return (
            <mark key={key} className="md-highlight">
              {renderInlineNodes(children, key, ctx)}
            </mark>
          );
        }
        if (node.type === "mdxJsxTextElement") {
          const el = node as MdxJsxTextElement;
          const children = renderInlineNodes(el.children as Nodes[], key, ctx);
          if (el.name === "u") return <u key={key}>{children}</u>;
          if (el.name === "sub") return <sub key={key}>{children}</sub>;
          if (el.name === "sup") return <sup key={key}>{children}</sup>;
          if (el.name === "mark") {
            return (
              <mark key={key} className="md-highlight">
                {children}
              </mark>
            );
          }
          if (el.name === "span") {
            const styleObj = parseInlineCssObject(getJsxAttr(el, "style"));
            return (
              <span key={key} style={styleObj}>
                {children}
              </span>
            );
          }
          return <React.Fragment key={key}>{children}</React.Fragment>;
        }
        if ("children" in node && Array.isArray(node.children)) {
          return (
            <React.Fragment key={key}>{renderInlineNodes(node.children as Nodes[], key, ctx)}</React.Fragment>
          );
        }
        return null;
      }
    }
  });
}

function isStandaloneCardNode(node: Nodes, ctx: RenderContext): boolean {
  if (node.type !== "code") return false;
  const c = node as MdastCode;
  const lang = c.lang?.toLowerCase();
  if (ctx.surface && (lang === "veloom-ui" || (lang === "veloom-app" && ctx.surface.allowApp))) {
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
  ctx: RenderContext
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
      if (surface && (lang === "veloom-ui" || (lang === "veloom-app" && surface.allowApp))) {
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
              kind={lang}
              code={c.value}
              pending={Boolean(ctx.isStreaming && !complete)}
              bridge={{ ...surface, location }}
              expand={
                ctx.onPreviewArtifact
                  ? (title) => ctx.onPreviewArtifact?.(lang, c.value, title, location)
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
        <CodeBlock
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
      return (
        <div className={tableWrapClass} key={key} tabIndex={colCount >= 4 ? 0 : undefined}>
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

function renderBlockNodes(nodes: Nodes[], keyPrefix: string, ctx: RenderContext): React.ReactNode {
  return nodes.map((node, idx) => renderBlockNode(node, idx, nodes.length, keyPrefix, ctx));
}

function renderTopLevelBlocks(nodes: Nodes[], ctx: RenderContext): React.ReactNode {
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
    if (isStandaloneCardNode(node, ctx)) {
      flushProse();
      out.push(renderBlockNode(node, idx, nodes.length, "md", ctx));
    } else {
      if (!proseRun.length) proseStart = idx;
      proseRun.push(renderBlockNode(node, idx, nodes.length, "md", ctx));
    }
  }
  flushProse();
  return out;
}

const COMPACT_TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const COMPACT_TABLE_ROW_RE = /^\s*\|?.+\|.+\|?\s*$/;

/**
 * Ensure GFM tables immediately adjacent to lists or paragraphs inside compact
 * `\n\n`-free sections receive logical blank lines before AST parsing.
 */
export function separateCompactTables(source: string): string {
  if (!source.includes("|")) return source;
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let inFence = false;
  let inTable = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (/^(?:`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence;
      inTable = false;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    const startsTable =
      !inTable && trimmed.includes("|") && i + 1 < lines.length && COMPACT_TABLE_SEP_RE.test(lines[i + 1]!);
    if (startsTable) {
      const prev = out.at(-1);
      if (prev !== undefined && prev.trim().length > 0 && !/^#{1,6}\s/.test(prev.trim())) {
        out.push("");
      }
      inTable = true;
      out.push(line);
      continue;
    }
    if (inTable) {
      const isRow =
        trimmed.length > 0 && (COMPACT_TABLE_SEP_RE.test(line) || COMPACT_TABLE_ROW_RE.test(line));
      if (!isRow) {
        inTable = false;
        if (trimmed.length > 0) out.push("");
      }
      out.push(line);
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

export function MarkdownBlocks({ content, ...ctx }: RenderContext & { content: string }) {
  const hasSurface = !!ctx.surface;
  const nodes = useMemo(() => {
    try {
      const raw = content || "";
      const prepared = ctx.trackSourcePositions ? raw : separateCompactTables(raw);
      return {
        blocks: parseRichMarkdownAst(prepared).children as Nodes[],
        sourceLines: hasSurface ? prepared.split(/\r?\n/) : undefined,
      };
    } catch {
      return { blocks: [], sourceLines: undefined };
    }
  }, [content, ctx.trackSourcePositions, hasSurface]);
  return (
    <>
      {nodes.blocks.length ? (
        renderTopLevelBlocks(nodes.blocks, { ...ctx, sourceLines: nodes.sourceLines })
      ) : ctx.proseGroupClassName && content ? (
        <div className={ctx.proseGroupClassName}>{content}</div>
      ) : (
        content
      )}
    </>
  );
}

export function MarkdownView({ className = "", trailingCursor = false, ...props }: MarkdownViewProps) {
  return (
    <div className={`vl-markdown ${className}`}>
      <MarkdownBlocks {...props} isStreaming={props.isStreaming ?? trailingCursor} />
      {trailingCursor && <span className="stream-caret" aria-hidden="true" />}
    </div>
  );
}
