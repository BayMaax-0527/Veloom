import { t } from "@veloom/shared/I18n.js";
import {
  alignPathToRoot,
  dirnameWorkspacePath,
  fileUrlToWorkspacePath,
  isAbsoluteWorkspacePath,
  isWindowsDrivePath,
  resolveWorkspacePath,
  stripTrailingSeparators,
} from "@veloom/shared/WorkspacePath.js";
import type { SurfaceBridge } from "./surface/SurfaceSession.js";
import type { SurfaceOwner } from "@veloom/shared/surface/SurfaceStorage.js";
import type { SearchLocation } from "@veloom/shared/Types.js";
import type { PreviewArtifact } from "./RightWorkbenchTypes.js";
import React, { createContext, lazy, Suspense, useContext, useEffect, useMemo, useState } from "react";
import { Check, Copy, Eye, Play, Square } from "lucide-react";
import {
  DOC_TIMESTAMP_TOKEN_RE,
  parseTimestampToSeconds,
  stripDocAudioComments,
} from "../../../shared/src/DocDictationHelpers.js";
import { isCompleteHtmlDocument } from "../../../shared/src/HtmlPreviewCsp.js";
import { parsePdfAnchorHash } from "./PdfPreviewHelpers.js";
import { useT } from "../app/UseLocale.js";

const LazySandboxHtmlFrame = lazy(() =>
  import("./SandboxHtmlFrame.js").then((m) => ({ default: m.SandboxHtmlFrame }))
);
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
import { formatFileLinkCategoryBadge } from "@veloom/shared/AttachmentTypes.js";
import { EVERCALC_COMPAT_FENCE_LANG, VELOOM_CHART_FENCE_LANG } from "@veloom/shared/ChartEngine.js";
import { AttachmentKindIcon } from "./WorkspaceAttachmentPicker.js";
import {
  VeloomChartCard,
  VeloomChartErrorCard,
  VeloomChartStreamingCard,
  tryPrepareVeloomChart,
} from "./charts/VeloomChartCard.js";
import {
  getRemoteImageDisplayHost,
  isBlockAnchor,
  isRelativeDocumentImage,
  isRemoteDocumentImage,
  isSafeDocumentImage,
  isSafeDocumentUrl,
  isSafeRemoteHttpsImage,
  parseAlignmentStyle,
  parseDocumentImageSize,
  parseInlineCssObject,
  parseRichMarkdownAst,
  resolveDocumentImagePreviewUrl,
} from "./markdown/RichFormatting.js";
// Keep SurfaceEntry and CompactTables after RichFormatting so Rolldown shares the editor chunk.
import { SurfaceEntry } from "./surface/SurfaceEntry.js";
import { plainMarkdown, parseStreamingMarkdown } from "./markdown/StreamingMarkdown.js";
import { separateCompactTables } from "@veloom/shared/CompactTables.js";
import { parseCitationAnchor } from "@veloom/shared/CitationAnchor.js";

interface MarkdownViewProps extends RenderContext {
  content: string;
  className?: string;
  trailingCursor?: boolean;
}

export const MarkdownNetworkPolicyContext = createContext<{ noNetwork?: boolean }>({});

interface RenderContext {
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
  onOpenLocalFile?: (filePath: string, line?: number, location?: SearchLocation) => void;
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
  const { t: tr } = useT();
  const [copied, setCopied] = useState(false);
  const [inlinePreviewOpen, setInlinePreviewOpen] = useState(false);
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
          {artifactLang === "html" && !isStreaming && (
            <button
              type="button"
              className="md-code-copy"
              aria-pressed={inlinePreviewOpen}
              onClick={() => setInlinePreviewOpen((v) => !v)}
            >
              {inlinePreviewOpen ? <Square size={11} /> : <Play size={11} />}
              <span>{tr(inlinePreviewOpen ? "ms.app.hideInline" : "ms.app.runInline")}</span>
            </button>
          )}
          {artifactLang && onPreviewArtifact && (
            <button
              type="button"
              className="md-code-copy"
              title={tr("cm.md.previewRightTitle")}
              onClick={() => onPreviewArtifact(artifactLang, code)}
            >
              <Eye size={12} />
              <span>{tr("cm.md.previewRight")}</span>
            </button>
          )}
          <button type="button" className="md-code-copy" onClick={handleCopy}>
            {copied ? <Check size={12} /> : <Copy size={12} />}
            <span>{copied ? tr("cm.common.copied") : tr("cm.common.copy")}</span>
          </button>
        </div>
      </div>
      {inlinePreviewOpen && artifactLang === "html" && (
        <div className="md-code-inline-preview">
          <Suspense fallback={<div className="md-code-inline-frame" aria-busy="true" />}>
            <LazySandboxHtmlFrame
              className="md-code-inline-frame"
              title={tr("ms.app.htmlDocumentTitle")}
              html={code}
              mode="raw"
            />
          </Suspense>
        </div>
      )}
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
  disableRemoteImages = false,
  isStreaming = false,
}: {
  url: string;
  alt: string;
  title?: string | null;
  documentFilePath?: string;
  projectRoot?: string;
  disableRemoteImages?: boolean;
  isStreaming?: boolean;
}) {
  const { t: tr } = useT();
  const networkPolicy = useContext(MarkdownNetworkPolicyContext);
  const noNetwork = Boolean(disableRemoteImages || networkPolicy.noNetwork);
  const direct = isSafeDocumentImage(url);
  const remoteUrl = direct ? null : isRemoteDocumentImage(url);
  const safeHttpsRemoteUrl = remoteUrl ? isSafeRemoteHttpsImage(remoteUrl) : null;
  const [resolvedSrc, setResolvedSrc] = useState<string | null>(direct);
  const [loadingRemote, setLoadingRemote] = useState(false);
  const [remoteLoadFailed, setRemoteLoadFailed] = useState(false);

  useEffect(() => {
    setLoadingRemote(false);
    setRemoteLoadFailed(false);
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

  async function handleExplicitLoadRemote() {
    if (!safeHttpsRemoteUrl || noNetwork || loadingRemote) return;
    const fetchFn = typeof window !== "undefined" ? window.veloom?.files?.fetchRemoteImageDataUrl : undefined;
    if (typeof fetchFn !== "function") return;
    setLoadingRemote(true);
    setRemoteLoadFailed(false);
    try {
      const res = await fetchFn(safeHttpsRemoteUrl);
      const safeDataUrl = res?.dataUrl ? isSafeDocumentImage(res.dataUrl) : null;
      if (safeDataUrl) {
        setResolvedSrc(safeDataUrl);
      } else {
        setRemoteLoadFailed(true);
      }
    } catch {
      setRemoteLoadFailed(true);
    } finally {
      setLoadingRemote(false);
    }
  }

  if (!resolvedSrc) {
    if (remoteUrl) {
      const host = getRemoteImageDisplayHost(remoteUrl);
      const canExplicitLoad =
        Boolean(safeHttpsRemoteUrl) &&
        !noNetwork &&
        !isStreaming &&
        typeof window !== "undefined" &&
        typeof window.veloom?.files?.fetchRemoteImageDataUrl === "function";
      const blockedText = !safeHttpsRemoteUrl
        ? tr("chat.remoteImage.blockedPlaintext", { host })
        : noNetwork
          ? tr("chat.remoteImage.blockedOffline", { host })
          : tr("chat.remoteImage.blockedTitle", { host });
      return (
        <span
          className="md-inline-code"
          data-remote-image-blocked="true"
          data-remote-image-host={host}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: "var(--vl-space-2)",
            flexWrap: "wrap",
          }}
        >
          <span>{alt ? `${blockedText} (${alt})` : blockedText}</span>
          {canExplicitLoad && (
            <button
              type="button"
              className="md-code-copy"
              disabled={loadingRemote}
              onClick={() => void handleExplicitLoadRemote()}
            >
              {loadingRemote ? tr("chat.remoteImage.loading") : tr("chat.remoteImage.loadOnce")}
            </button>
          )}
          {remoteLoadFailed && <span>{tr("chat.remoteImage.loadFailed")}</span>}
        </span>
      );
    }
    return <span className="md-inline-code">{tr("cm.md.imageFallback", { label: alt || url })}</span>;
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
        const localTarget = parseFileHref(href, ctx.documentFilePath, ctx.projectRoot);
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
          <DocumentImage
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

function isStandaloneCardNode(node: Nodes, ctx: RenderContext): boolean {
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

const PlainBlock = React.memo(function PlainBlock({ node, idx }: { node: Nodes; idx: number }) {
  return renderBlockNode(node, idx, idx + 1, "md", {});
});

function renderBlockNodes(nodes: Nodes[], keyPrefix: string, ctx: RenderContext): React.ReactNode {
  const reuse = keyPrefix === "md" && !ctx.trackSourcePositions && !ctx.enableTimestampLinks;
  return nodes.map((node, idx) =>
    reuse && (!ctx.isStreaming || idx < nodes.length - 1) && plainMarkdown(node) ? (
      <PlainBlock key={`md-${idx}`} node={node} idx={idx} />
    ) : (
      renderBlockNode(node, idx, nodes.length, keyPrefix, ctx)
    )
  );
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

export { separateCompactTables };

export function MarkdownBlocks({ content, ...ctx }: RenderContext & { content: string }) {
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

export function MarkdownView({ className = "", trailingCursor = false, ...props }: MarkdownViewProps) {
  return (
    <div className={`vl-markdown ${className}`}>
      <MarkdownBlocks {...props} isStreaming={props.isStreaming ?? trailingCursor} />
      {trailingCursor && <span className="stream-caret" aria-hidden="true" />}
    </div>
  );
}
