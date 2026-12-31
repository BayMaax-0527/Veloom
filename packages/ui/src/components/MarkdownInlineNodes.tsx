import { formatFileLinkCategoryBadge } from "@veloom/shared/AttachmentTypes.js";
import { parseCitationAnchor } from "@veloom/shared/CitationAnchor.js";
import { DOC_TIMESTAMP_TOKEN_RE, parseTimestampToSeconds } from "@veloom/shared/DocDictationHelpers.js";
import { t } from "@veloom/shared/I18n.js";
import type { SurfaceOwner } from "@veloom/shared/surface/SurfaceStorage.js";
import type { SearchLocation } from "@veloom/shared/Types.js";
import {
  alignPathToRoot,
  dirnameWorkspacePath,
  fileUrlToWorkspacePath,
  isAbsoluteWorkspacePath,
  isWindowsDrivePath,
  resolveWorkspacePath,
  sameWorkspacePath,
  stripTrailingSeparators,
} from "@veloom/shared/WorkspacePath.js";
import type { Image as MdastImage, Link as MdastLink, Nodes } from "mdast";
import type { MdxJsxFlowElement, MdxJsxTextElement } from "mdast-util-mdx-jsx";
import React from "react";
import { MarkdownDocumentImage } from "./MarkdownMediaBlocks.js";
import { isSafeDocumentUrl, parseInlineCssObject } from "./markdown/RichFormattingPure.js";
import { parsePdfAnchorHash } from "./PdfPreviewHelpers.js";
import type { PreviewArtifact } from "./RightWorkbenchTypes.js";
import type { SurfaceBridge } from "./surface/SurfaceSession.js";
import { AttachmentKindIcon } from "./WorkspaceAttachmentPicker.js";

export interface MarkdownRenderContext {
  sourceOffset?: number;
  surface?: SurfaceBridge & { owner?: SurfaceOwner; allowApp?: boolean };
  sourceLines?: string[];
  /** Optional class wrapping consecutive prose blocks while leaving Surface/Chart cards standalone. */
  proseGroupClassName?: string;
  /** Quoted material can use formatting but must not open files or load resources. */
  passive?: boolean;
  /** Explicitly blocks click-to-load remote images (e.g. TaskAccess.noNetwork / localOnly). */
  disableRemoteImages?: boolean;
  isStreaming?: boolean;
  trackSourcePositions?: boolean;
  enableTimestampLinks?: boolean;
  documentFilePath?: string;
  projectRoot?: string;
  generatedFiles?: { root?: string; paths: string[] };
  onOpenLocalFile?: (filePath: string, line?: number, location?: SearchLocation) => void;
  onOpenWebUrl?: (url: string) => void;
  onPreviewArtifact?: PreviewArtifact;
}

// Resolve model-local and relative links only against files written by this run.
function generatedTarget(href: string, files: MarkdownRenderContext["generatedFiles"]) {
  if (!files?.paths.length) return null;
  const target = parseFileHref(href.replace(/^sandbox:/i, ""), undefined, files.root);
  if (!target) return null;
  const path = files.paths.find((file) => sameWorkspacePath(file, target.path));
  return path ? { ...target, path } : null;
}

export function parseFileHref(
  href: string,
  documentFilePath?: string,
  projectRoot?: string
): { path: string; line?: number; location?: SearchLocation } | null {
  const trimmed = (href || "").trim();
  if (!trimmed) return null;

  const parseAnchorForPath = (
    decodedPath: string,
    rawHash?: string
  ): { line?: number; location?: SearchLocation } => {
    if (!rawHash) return {};
    if (decodedPath.toLowerCase().endsWith(".pdf")) {
      const pdfAnchor = parsePdfAnchorHash(rawHash);
      if (pdfAnchor) {
        return { location: { kind: "pdf", page: pdfAnchor.page, quote: pdfAnchor.quote } };
      }
    }
    const parsed = parseCitationAnchor(`${decodedPath}#${rawHash}`);
    if (parsed) {
      if (parsed.kind === "pdf") {
        return { location: { kind: "pdf", page: parsed.page, quote: parsed.quote } };
      }
      if (parsed.kind === "spreadsheet") {
        let row = 1;
        let column = 1;
        if (parsed.cellRange) {
          const cellMatch = /^([A-Z]+)(\d+)/i.exec(parsed.cellRange.split(":")[0] ?? "");
          if (cellMatch) {
            let colNum = 0;
            for (const ch of cellMatch[1]!.toUpperCase()) {
              colNum = colNum * 26 + (ch.charCodeAt(0) - 64);
            }
            const rowNum = Number.parseInt(cellMatch[2]!, 10);
            if (colNum >= 1) column = colNum;
            if (Number.isFinite(rowNum) && rowNum >= 1) row = rowNum;
          }
        }
        return { location: { kind: "spreadsheet", sheet: parsed.sheet, row, column } };
      }
      if (parsed.kind === "word") {
        return { location: { kind: "word", block: parsed.blockIndex } };
      }
      if (parsed.kind === "ppt") {
        return { location: { kind: "ppt", slide: parsed.slideNumber } };
      }
      if (parsed.kind === "audio") {
        return { location: { kind: "audio", seconds: parsed.seconds } };
      }
      if (parsed.kind === "line") {
        return { line: parsed.startLine };
      }
    }
    const m = /^L?(\d+)/i.exec(rawHash);
    if (m) return { line: Number.parseInt(m[1]!, 10) };
    return {};
  };

  if (/^file:\/\//i.test(trimmed)) {
    const hashIdx = trimmed.indexOf("#");
    const rawUrl = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
    const rawHash = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : undefined;
    let decoded = fileUrlToWorkspacePath(rawUrl);
    if (!decoded) return null;
    const anchor = parseAnchorForPath(decoded, rawHash);
    let line = anchor.line;
    if (!line && !anchor.location) {
      const m = /^(.*):(\d+)(?::\d+)?$/.exec(decoded);
      if (m && m[1]) {
        decoded = m[1];
        line = Number.parseInt(m[2]!, 10);
      }
    }
    return { path: alignPathToRoot(decoded, projectRoot), line, location: anchor.location };
  }

  // Skip anchors and non-drive URI schemes (http:, mailto:, javascript:, data:, smb:, tel:, etc.)
  if (trimmed.startsWith("#")) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !isWindowsDrivePath(trimmed)) return null;

  const hashIdx = trimmed.indexOf("#");
  const rawPath = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const rawHash = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : undefined;
  const cleanRel = rawPath.split("?")[0] || "";
  if (!cleanRel) return null;

  let decoded: string;
  try {
    decoded = decodeURIComponent(cleanRel);
  } catch {
    decoded = cleanRel;
  }

  const anchor = parseAnchorForPath(decoded, rawHash);

  if (isAbsoluteWorkspacePath(decoded)) {
    return { path: alignPathToRoot(decoded, projectRoot), line: anchor.line, location: anchor.location };
  }

  const baseDir = documentFilePath
    ? dirnameWorkspacePath(documentFilePath)
    : projectRoot
      ? stripTrailingSeparators(projectRoot)
      : "";
  if (!baseDir) return null;

  const resolved = resolveWorkspacePath(baseDir, decoded);
  return { path: alignPathToRoot(resolved, projectRoot), line: anchor.line, location: anchor.location };
}

export function getJsxAttr(node: MdxJsxFlowElement | MdxJsxTextElement, name: string): string {
  const attr = node.attributes.find((a) => a.type === "mdxJsxAttribute" && a.name === name);
  return typeof attr?.value === "string" ? attr.value : "";
}

export function renderInlineNodes(
  nodes: Nodes[] | undefined,
  keyPrefix: string,
  ctx: MarkdownRenderContext
): React.ReactNode {
  if (!nodes || nodes.length === 0) return null;

  return nodes.map((node, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (node.type) {
      case "text": {
        const renderTextWithTimestamps = (rawText: string): React.ReactNode => {
          if (!ctx.enableTimestampLinks || !rawText.includes("[")) return rawText;
          const parts: React.ReactNode[] = [];
          let last = 0;
          DOC_TIMESTAMP_TOKEN_RE.lastIndex = 0;
          let m: RegExpExecArray | null = null;
          while ((m = DOC_TIMESTAMP_TOKEN_RE.exec(rawText)) !== null) {
            const label = m[1]!;
            const sec = parseTimestampToSeconds(label);
            if (sec === null) continue;
            if (m.index > last) parts.push(rawText.slice(last, m.index));
            parts.push(
              <button
                key={`${key}-ts-${m.index}`}
                type="button"
                className="md-doc-ts-btn"
                data-doc-ts-sec={sec}
                title={t("mr.dictation.seekHint", { time: label })}
              >
                [{label}]
              </button>
            );
            last = m.index + m[0].length;
          }
          if (parts.length === 0) return rawText;
          if (last < rawText.length) parts.push(rawText.slice(last));
          return parts;
        };
        const rendered = renderTextWithTimestamps(node.value);
        if (ctx.trackSourcePositions && node.position) {
          return (
            <span
              key={key}
              data-md-start={(node.position.start.offset ?? 0) + (ctx.sourceOffset ?? 0)}
              data-md-end={(node.position.end.offset ?? 0) + (ctx.sourceOffset ?? 0)}
            >
              {rendered}
            </span>
          );
        }
        return <React.Fragment key={key}>{rendered}</React.Fragment>;
      }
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
        const localTarget =
          parseFileHref(href, ctx.documentFilePath, ctx.projectRoot) ??
          generatedTarget(href, ctx.generatedFiles);
        if (localTarget && ctx.onOpenLocalFile) {
          const kindBadge = formatFileLinkCategoryBadge(localTarget.path);
          const pdfLoc = localTarget.location?.kind === "pdf" ? localTarget.location : null;
          return (
            <button
              type="button"
              key={key}
              className="md-file-link"
              title={
                pdfLoc
                  ? `${localTarget.path}#p${pdfLoc.page}`
                  : localTarget.line
                    ? `${localTarget.path}:${localTarget.line}`
                    : localTarget.path
              }
              onClick={() => ctx.onOpenLocalFile?.(localTarget.path, localTarget.line, localTarget.location)}
            >
              <AttachmentKindIcon nameOrPath={localTarget.path} size={13} className="md-link-icon" />
              <span>{children}</span>
              <span className="md-file-link-kind" data-tone={kindBadge.tone}>
                {kindBadge.label}
              </span>
            </button>
          );
        }
        if (!isSafeDocumentUrl(href)) {
          return (
            <span key={key} className="md-link-disabled" title={t("cm.md.unsafeUrlBlocked")}>
              {children}
            </span>
          );
        }
        if (/^https?:\/\//i.test(href) && ctx.onOpenWebUrl) {
          return (
            <a
              key={key}
              className="md-link"
              href={href}
              title={t("cm.md.openWebUrlTitle", { href })}
              onClick={(e) => {
                e.preventDefault();
                ctx.onOpenWebUrl?.(href);
              }}
            >
              {children}
            </a>
          );
        }
        if (/^file:\/\//i.test(href.trim())) {
          return (
            <code className="md-inline-code" key={key}>
              {children}
            </code>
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
        if (ctx.passive) {
          return <span key={key}>{t("cm.md.passiveImage", { label: img.alt || img.url })}</span>;
        }
        return (
          <MarkdownDocumentImage
            key={key}
            url={img.url}
            alt={img.alt || ""}
            title={img.title}
            documentFilePath={ctx.documentFilePath}
            projectRoot={ctx.projectRoot}
            disableRemoteImages={ctx.disableRemoteImages}
            isStreaming={ctx.isStreaming}
          />
        );
      }
      case "imageReference":
        return ctx.passive ? (
          <span key={key}>{t("cm.md.passiveImage", { label: node.alt || node.label || "" })}</span>
        ) : null;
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
