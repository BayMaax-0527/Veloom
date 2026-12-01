import React, { useEffect, useMemo, useState } from "react";
import { Check, Copy } from "lucide-react";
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
import {
  isBlockAnchor,
  isRelativeDocumentImage,
  isSafeDocumentImage,
  parseAlignmentStyle,
  parseDocumentImageSize,
  parseInlineCssObject,
  parseRichMarkdownAst,
  resolveDocumentImagePreviewUrl,
} from "./markdown/richFormatting.js";

interface MarkdownViewProps {
  content: string;
  className?: string;
  trailingCursor?: boolean;
  documentFilePath?: string;
  projectRoot?: string;
  onOpenLocalFile?: (filePath: string) => void;
  onOpenWebUrl?: (url: string) => void;
}

interface RenderContext {
  documentFilePath?: string;
  projectRoot?: string;
  onOpenLocalFile?: (filePath: string) => void;
  onOpenWebUrl?: (url: string) => void;
}

function CodeBlock({ code, lang }: { code: string; lang?: string }) {
  const [copied, setCopied] = useState(false);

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
        <button type="button" className="md-code-copy" onClick={handleCopy}>
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? "已复制" : "复制"}</span>
        </button>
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

function normalizeFileHref(href: string): string | null {
  if (!href.startsWith("file://")) return null;
  try {
    const clean = href.replace(/^file:\/\//, "").split("#")[0];
    return decodeURIComponent(clean);
  } catch {
    return null;
  }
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
        const localPath = normalizeFileHref(href);
        const children = renderInlineNodes(link.children as Nodes[], key, ctx) || href;
        if (localPath && ctx.onOpenLocalFile) {
          return (
            <button
              type="button"
              key={key}
              className="md-file-link"
              title={localPath}
              onClick={() => ctx.onOpenLocalFile?.(localPath)}
            >
              {children}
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
        return (
          <a key={key} className="md-link" href={href} target="_blank" rel="noreferrer">
            {children}
          </a>
        );
      }
      case "image": {
        const img = node as MdastImage;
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
            <React.Fragment key={key}>
              {renderInlineNodes(node.children as Nodes[], key, ctx)}
            </React.Fragment>
          );
        }
        return null;
      }
    }
  });
}

function renderBlockNodes(nodes: Nodes[], keyPrefix: string, ctx: RenderContext): React.ReactNode {
  return nodes.map((node, idx) => {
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
        return (
          <blockquote key={key}>{renderBlockNodes(node.children as Nodes[], key, ctx)}</blockquote>
        );
      case "code": {
        const c = node as MdastCode;
        return <CodeBlock key={key} code={c.value} lang={c.lang ?? undefined} />;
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
                    <input
                      type="checkbox"
                      checked={Boolean(item.checked)}
                      readOnly
                      className="md-task-check"
                    />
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
        return (
          <div className="md-table-wrap" key={key}>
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
        const safeId = isBlockAnchor(rawId) ? rawId : undefined;
        const inner = renderBlockNodes(el.children as Nodes[], key, ctx);
        return align || safeId ? (
          <div key={key} id={safeId} style={align ? { textAlign: align } : undefined}>
            {inner}
          </div>
        ) : (
          <React.Fragment key={key}>{inner}</React.Fragment>
        );
      }
      case "html":
        return <p key={key}>{node.value}</p>;
      default:
        if ("children" in node && Array.isArray(node.children)) {
          return <React.Fragment key={key}>{renderBlockNodes(node.children as Nodes[], key, ctx)}</React.Fragment>;
        }
        return null;
    }
  });
}

export function MarkdownView({
  content,
  className = "",
  trailingCursor = false,
  documentFilePath,
  projectRoot,
  onOpenLocalFile,
  onOpenWebUrl,
}: MarkdownViewProps) {
  const astChildren = useMemo(() => {
    try {
      const root = parseRichMarkdownAst(content || "");
      return root.children as Nodes[];
    } catch {
      return [] as Nodes[];
    }
  }, [content]);

  const ctx = useMemo<RenderContext>(
    () => ({ documentFilePath, projectRoot, onOpenLocalFile, onOpenWebUrl }),
    [documentFilePath, projectRoot, onOpenLocalFile, onOpenWebUrl]
  );

  return (
    <div className={`vl-markdown ${className}`}>
      {astChildren.length > 0 ? renderBlockNodes(astChildren, "md", ctx) : content}
      {trailingCursor && <span className="stream-caret" aria-hidden="true" />}
    </div>
  );
}
