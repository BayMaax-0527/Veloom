import type React from "react";
import { createElement, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  BarChart3,
  Check,
  Code2,
  Download,
  Eye,
  ImageDown,
  Loader2,
  Sparkles,
  Table2,
  X,
} from "lucide-react";
import {
  CHART_CATALOG_SPECS,
  chartCategoryLabel,
  chartRichNumberFormat,
  isNumericFieldType,
  parseStreamingChartPreview,
  prepareVeloomChartBlock,
  renderVeloomChartScene,
  type ChartDataScheme,
  type ChartInteractiveHotspot,
  type FlexibleChartInput,
  type VeloomChartBlock,
} from "@veloom/shared/ChartEngine.js";
import styles from "./VeloomChartCard.module.css";

export type ChartParseOutcome = { ok: true; block: VeloomChartBlock } | { ok: false; error: string };

export function tryPrepareVeloomChart(rawCode: string): ChartParseOutcome {
  const trimmed = rawCode.trim();
  if (!trimmed) {
    return { ok: false, error: "图表定义内容为空。" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    return {
      ok: false,
      error: `JSON 语法解析失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "图表定义必须是 JSON 对象。" };
  }
  try {
    const block = prepareVeloomChartBlock(parsed as FlexibleChartInput);
    return { ok: true, block };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

const ALLOWED_SVG_TAGS = new Set([
  "g",
  "defs",
  "linearGradient",
  "radialGradient",
  "stop",
  "pattern",
  "clipPath",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "path",
  "text",
  "tspan",
]);

const SVG_ATTR_MAP: Record<string, string> = {
  class: "className",
  "stroke-width": "strokeWidth",
  "stroke-dasharray": "strokeDasharray",
  "stroke-dashoffset": "strokeDashoffset",
  "stroke-linecap": "strokeLinecap",
  "stroke-linejoin": "strokeLinejoin",
  "stroke-opacity": "strokeOpacity",
  "stroke-miterlimit": "strokeMiterlimit",
  "fill-opacity": "fillOpacity",
  "fill-rule": "fillRule",
  "clip-path": "clipPath",
  "clip-rule": "clipRule",
  "text-anchor": "textAnchor",
  "dominant-baseline": "dominantBaseline",
  "alignment-baseline": "alignmentBaseline",
  "font-size": "fontSize",
  "font-weight": "fontWeight",
  "font-family": "fontFamily",
  "letter-spacing": "letterSpacing",
  "stop-color": "stopColor",
  "stop-opacity": "stopOpacity",
  "paint-order": "paintOrder",
  "vector-effect": "vectorEffect",
};

function domNodeToSafeReactSvg(node: ChildNode, key: string): React.ReactNode {
  if (node.nodeType === 3) {
    return node.textContent;
  }
  if (node.nodeType !== 1) return null;
  const el = node as Element;
  const tag = el.tagName;
  if (!ALLOWED_SVG_TAGS.has(tag)) return null;
  const props: Record<string, string> = { key };
  for (const attr of Array.from(el.attributes)) {
    const rawName = attr.name;
    if (rawName.toLowerCase().startsWith("on")) continue;
    if ((rawName === "href" || rawName === "xlink:href") && !attr.value.trim().startsWith("#")) {
      continue;
    }
    const mapped = SVG_ATTR_MAP[rawName] ?? rawName;
    props[mapped] = attr.value;
  }
  const children = Array.from(el.childNodes)
    .map((child, idx) => domNodeToSafeReactSvg(child, `${key}_${idx}`))
    .filter((item) => item !== null && item !== undefined);
  return createElement(tag, props, ...(children.length > 0 ? children : []));
}

function parseSafeSvgBodyNodes(svgBody: string): React.ReactNode[] {
  if (!svgBody || typeof DOMParser === "undefined") return [];
  const doc = new DOMParser().parseFromString(
    `<svg xmlns="http://www.w3.org/2000/svg">${svgBody}</svg>`,
    "image/svg+xml"
  );
  const root = doc.documentElement;
  if (!root || root.tagName.toLowerCase() === "parsererror") return [];
  return Array.from(root.childNodes)
    .map((child, idx) => domNodeToSafeReactSvg(child, `svg_${idx}`))
    .filter((item): item is React.ReactNode => item !== null && item !== undefined);
}

function readDocumentThemeScheme(): ChartDataScheme {
  if (typeof document === "undefined") return "light";
  const attr = document.documentElement.getAttribute("data-theme");
  if (attr === "dark") return "dark";
  if (attr === "light") return "light";
  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  ) {
    return "dark";
  }
  return "light";
}

function sanitizeDownloadBaseName(title: string): string {
  const cleaned = title
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, "-")
    .slice(0, 64);
  return cleaned || "veloom-chart";
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return;
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export interface VeloomChartCardProps {
  block: VeloomChartBlock;
  flush?: boolean;
  defaultWidth?: number;
  selectedHotspotId?: string | null;
  onSelectHotspot?: (hotspot: ChartInteractiveHotspot | null) => void;
  onAskAiAboutHotspot?: (hotspot: ChartInteractiveHotspot) => void;
  onPreviewInWorkbench?: () => void;
}

export function VeloomChartCard({
  block,
  flush = false,
  defaultWidth = 600,
  selectedHotspotId,
  onSelectHotspot,
  onAskAiAboutHotspot,
  onPreviewInWorkbench,
}: VeloomChartCardProps) {
  const reactUid = useId();
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [scheme, setScheme] = useState<ChartDataScheme>(readDocumentThemeScheme);
  const [measuredWidth, setMeasuredWidth] = useState<number>(defaultWidth);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [internalSelectedId, setInternalSelectedId] = useState<string | null>(null);
  const [showTable, setShowTable] = useState(false);
  const [downloadedKind, setDownloadedKind] = useState<"svg" | "png" | null>(null);

  const effectiveSelectedId = selectedHotspotId !== undefined ? selectedHotspotId : internalSelectedId;

  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const sync = () => setScheme(readDocumentThemeScheme());
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const updateWidth = () => {
      const w = Math.round(el.getBoundingClientRect().width || el.clientWidth || 0);
      if (w >= 240) setMeasuredWidth(w);
    };
    updateWidth();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(updateWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const spec = useMemo(
    () => CHART_CATALOG_SPECS.find((item) => item.type === block.definition.type),
    [block.definition.type]
  );

  const scene = useMemo(
    () =>
      renderVeloomChartScene(block, {
        scheme,
        width: measuredWidth,
        uidPrefix: `vc_${reactUid.replace(/[^A-Za-z0-9]/g, "")}`,
      }),
    [block, scheme, measuredWidth, reactUid]
  );

  const svgNodes = useMemo(() => parseSafeSvgBodyNodes(scene.svgBody), [scene.svgBody]);

  const activeTip = useMemo(() => {
    const targetId = hoveredId ?? effectiveSelectedId;
    if (!targetId) return null;
    return scene.hotspots.find((h) => h.id === targetId) ?? null;
  }, [hoveredId, effectiveSelectedId, scene.hotspots]);

  const selectedHotspot = useMemo(
    () => (effectiveSelectedId ? (scene.hotspots.find((h) => h.id === effectiveSelectedId) ?? null) : null),
    [effectiveSelectedId, scene.hotspots]
  );

  function handleToggleSelect(hotspot: ChartInteractiveHotspot) {
    const next = effectiveSelectedId === hotspot.id ? null : hotspot;
    if (selectedHotspotId === undefined) {
      setInternalSelectedId(next?.id ?? null);
    }
    onSelectHotspot?.(next);
  }

  function handleDownloadSvg() {
    const blob = new Blob([scene.fullSvg], { type: "image/svg+xml;charset=utf-8" });
    triggerBlobDownload(blob, `${sanitizeDownloadBaseName(block.title)}.svg`);
    setDownloadedKind("svg");
    window.setTimeout(() => setDownloadedKind(null), 1400);
  }

  function handleExportPng() {
    const scale = 2;
    const parserMatch = /width="(\d+)"\s+height="(\d+)"/.exec(scene.fullSvg);
    const cardW = parserMatch ? Number(parserMatch[1]) : scene.width + 40;
    const cardH = parserMatch ? Number(parserMatch[2]) : scene.height + 88;
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = cardW * scale;
      canvas.height = cardH * scale;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.scale(scale, scale);
      ctx.drawImage(img, 0, 0, cardW, cardH);
      canvas.toBlob((blob) => {
        if (!blob) return;
        triggerBlobDownload(blob, `${sanitizeDownloadBaseName(block.title)}@2x.png`);
        setDownloadedKind("png");
        window.setTimeout(() => setDownloadedKind(null), 1400);
      }, "image/png");
    };
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(scene.fullSvg)}`;
  }

  const tipPosition = useMemo(() => {
    if (!activeTip) return null;
    const cx = activeTip.shape === "circle" ? activeTip.x : activeTip.x + (activeTip.width ?? 0) / 2;
    const cy = activeTip.shape === "circle" ? activeTip.y - (activeTip.r ?? 6) : activeTip.y;
    const xPct = Math.max(14, Math.min(86, (cx / Math.max(1, scene.width)) * 100));
    const yPct = Math.max(4, Math.min(92, (cy / Math.max(1, scene.height)) * 100));
    return { xPct, yPct, flipBelow: yPct < 24 };
  }, [activeTip, scene.width, scene.height]);

  return (
    <section
      className={`${styles.card}${flush ? ` ${styles.cardFlush}` : ""}`}
      data-chart-type={block.definition.type}
      data-chart-scheme={scheme}
      aria-label={`图表：${block.title}`}
    >
      <header className={styles.header}>
        <div className={styles.titleGroup}>
          <div className={styles.titleRow}>
            <h4 className={styles.title}>{block.title}</h4>
            <span className={styles.typeBadge}>
              <BarChart3 size={11} aria-hidden="true" />
              <span>{spec?.label ?? block.definition.type}</span>
            </span>
          </div>
          {block.subtitle && <p className={styles.subtitle}>{block.subtitle}</p>}
          {block.description && <p className={styles.description}>{block.description}</p>}
        </div>

        <div className={styles.actions} role="toolbar" aria-label="图表操作">
          <button
            type="button"
            className={`${styles.actionBtn}${showTable ? ` ${styles.actionBtnActive}` : ""}`}
            title={showTable ? "隐藏数据明细表" : "查看数据明细表"}
            aria-pressed={showTable}
            onClick={() => setShowTable((v) => !v)}
          >
            <Table2 size={12} />
            <span>数据</span>
          </button>
          <button
            type="button"
            className={styles.actionBtn}
            title="下载矢量 SVG 图表"
            onClick={handleDownloadSvg}
          >
            {downloadedKind === "svg" ? <Check size={12} /> : <Download size={12} />}
            <span>SVG</span>
          </button>
          <button
            type="button"
            className={styles.actionBtn}
            title="导出 2x Retina 高清 PNG 图片"
            onClick={handleExportPng}
          >
            {downloadedKind === "png" ? <Check size={12} /> : <ImageDown size={12} />}
            <span>PNG</span>
          </button>
          {onPreviewInWorkbench && (
            <button
              type="button"
              className={styles.actionBtn}
              title="在右侧工作台放大预览"
              onClick={onPreviewInWorkbench}
            >
              <Eye size={12} />
              <span>右栏预览</span>
            </button>
          )}
        </div>
      </header>

      <div ref={wrapRef} className={styles.plotWrap} onMouseLeave={() => setHoveredId(null)}>
        <svg
          className={styles.svg}
          viewBox={`0 0 ${scene.width} ${scene.height}`}
          role="img"
          aria-label={`${block.title}（${spec?.label ?? block.definition.type}）`}
        >
          <g data-chart-scene="true">{svgNodes}</g>
          <g data-chart-hotspots="true">
            {scene.hotspots.map((hs) => {
              const isSelected = effectiveSelectedId === hs.id;
              const cls = `${styles.hotspot}${isSelected ? ` ${styles.hotspotSelected}` : ""}`;
              const commonProps = {
                tabIndex: 0,
                role: "button" as const,
                "aria-label": hs.summaryText,
                "aria-pressed": isSelected,
                "data-hotspot-id": hs.id,
                className: cls,
                onMouseEnter: () => setHoveredId(hs.id),
                onFocus: () => setHoveredId(hs.id),
                onBlur: () => setHoveredId((cur) => (cur === hs.id ? null : cur)),
                onClick: () => handleToggleSelect(hs),
                onKeyDown: (e: React.KeyboardEvent<SVGElement>) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    handleToggleSelect(hs);
                  }
                },
              };
              if (hs.shape === "circle") {
                return <circle key={hs.id} cx={hs.x} cy={hs.y} r={Math.max(8, hs.r ?? 8)} {...commonProps} />;
              }
              return (
                <rect
                  key={hs.id}
                  x={hs.x}
                  y={hs.y}
                  width={Math.max(6, hs.width ?? 12)}
                  height={Math.max(6, hs.height ?? 12)}
                  rx={4}
                  {...commonProps}
                />
              );
            })}
          </g>
        </svg>

        {activeTip && tipPosition && (
          <div
            role="tooltip"
            className={`${styles.tooltip}${tipPosition.flipBelow ? ` ${styles.tooltipFlipBelow}` : ""}`}
            style={{
              ["--vl-chart-tip-x" as string]: `${tipPosition.xPct.toFixed(2)}%`,
              ["--vl-chart-tip-y" as string]: `${tipPosition.yPct.toFixed(2)}%`,
              ["--vl-chart-swatch" as string]: activeTip.color,
            }}
          >
            <div className={styles.tooltipHead}>
              <span className={styles.swatch} aria-hidden="true" />
              <span>{activeTip.title}</span>
            </div>
            <div className={styles.tooltipRows}>
              {activeTip.items.map((item, idx) => (
                <div key={`${item.name}-${idx}`} className={styles.tooltipRow}>
                  <span className={styles.tooltipLabel}>{item.name}</span>
                  <span className={styles.tooltipVal}>{item.value}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {selectedHotspot && (
        <div className={styles.selectionBar}>
          <span
            className={styles.selectionMeta}
            style={{ ["--vl-chart-swatch" as string]: selectedHotspot.color }}
          >
            <span className={styles.swatch} aria-hidden="true" />
            <span>已选中：{selectedHotspot.summaryText}</span>
          </span>
          <div className={styles.actions}>
            {onAskAiAboutHotspot && (
              <button
                type="button"
                className={`${styles.actionBtn} ${styles.actionBtnActive}`}
                onClick={() => onAskAiAboutHotspot(selectedHotspot)}
              >
                <Sparkles size={11} />
                <span>追问此项</span>
              </button>
            )}
            <button
              type="button"
              className={styles.actionBtn}
              title="清除选中项"
              aria-label="清除选中项"
              onClick={() => {
                if (selectedHotspotId === undefined) setInternalSelectedId(null);
                onSelectHotspot?.(null);
              }}
            >
              <X size={11} />
            </button>
          </div>
        </div>
      )}

      {showTable && (
        <div className={styles.tableWrap} data-testid="veloom-chart-data-table">
          <table className={styles.dataTable}>
            <thead>
              <tr>
                {block.data.fields.map((field) => {
                  const numeric = isNumericFieldType(field.type);
                  return (
                    <th key={field.id} className={numeric ? styles.numericCell : undefined}>
                      {field.unitLabel ? `${field.name} (${field.unitLabel})` : field.name}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {block.data.rows.map((row, rIdx) => (
                <tr key={rIdx}>
                  {block.data.fields.map((field) => {
                    const raw = row[field.id] ?? null;
                    const numeric = isNumericFieldType(field.type);
                    const formatted =
                      raw === null
                        ? "—"
                        : numeric
                          ? chartRichNumberFormat(
                              raw,
                              block.definition.precision ?? 2,
                              field.type === "percentage" ? "percent" : "number"
                            )
                          : chartCategoryLabel(raw);
                    return (
                      <td key={field.id} className={numeric ? styles.numericCell : undefined}>
                        {formatted}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {(block.sourceNote || block.definition.unit) && (
        <footer className={styles.footer}>
          <span>{block.sourceNote ? `来源：${block.sourceNote}` : ""}</span>
          <span>
            {block.definition.unit ? `单位：${block.definition.unit} · ` : ""}
            {block.data.rows.length} 行数据
          </span>
        </footer>
      )}
    </section>
  );
}

export function VeloomChartStreamingCard({ rawCode }: { rawCode: string }) {
  const preview = useMemo(() => parseStreamingChartPreview(rawCode), [rawCode]);
  const spec = useMemo(
    () => (preview.type ? CHART_CATALOG_SPECS.find((s) => s.type === preview.type) : undefined),
    [preview.type]
  );

  return (
    <section className={styles.card} aria-busy="true" aria-label="正在生成图表">
      <header className={styles.header}>
        <div className={styles.titleGroup}>
          <div className={styles.titleRow}>
            <Loader2 size={14} className="spin" aria-hidden="true" />
            <h4 className={styles.title}>{preview.title || "正在构建数据图表…"}</h4>
            {spec && (
              <span className={styles.typeBadge}>
                <BarChart3 size={11} aria-hidden="true" />
                <span>{spec.label}</span>
              </span>
            )}
          </div>
          <p className={styles.subtitle}>正在校验字段不变量与计算 Oklab 确定性配色</p>
        </div>
      </header>
      <div className={styles.streamingBody}>
        <div className={styles.skeletonBars} aria-hidden="true">
          <span className={`${styles.skeletonBar} ${styles.skeletonBarShort}`} />
          <span className={`${styles.skeletonBar} ${styles.skeletonBarMid}`} />
          <span className={`${styles.skeletonBar} ${styles.skeletonBarTall}`} />
          <span className={`${styles.skeletonBar} ${styles.skeletonBarMid}`} />
          <span className={`${styles.skeletonBar} ${styles.skeletonBarTall}`} />
        </div>
      </div>
    </section>
  );
}

export function VeloomChartErrorCard({ rawCode, errorMessage }: { rawCode: string; errorMessage: string }) {
  const [showRaw, setShowRaw] = useState(false);

  return (
    <section className={styles.card} role="alert" aria-label="图表数据校验未通过">
      <div className={styles.errorBox}>
        <div className={styles.errorHead}>
          <span className={styles.titleRow}>
            <AlertTriangle size={14} aria-hidden="true" />
            <span>图表规范校验未通过</span>
          </span>
          <button type="button" className={styles.actionBtn} onClick={() => setShowRaw((v) => !v)}>
            <Code2 size={12} />
            <span>{showRaw ? "收起 JSON" : "查看 JSON"}</span>
          </button>
        </div>
        <div>{errorMessage}</div>
        {showRaw && <pre className={styles.errorPre}>{rawCode}</pre>}
      </div>
    </section>
  );
}
