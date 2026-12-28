import {
  CHART_CATALOG_SPECS,
  type ChartDataScheme,
  type ChartInteractiveHotspot,
  chartCategoryLabel,
  chartRichNumberFormat,
  type FlexibleChartInput,
  isNumericFieldType,
  parseStreamingChartPreview,
  prepareVeloomChartBlock,
  renderVeloomChartScene,
  type VeloomChartBlock,
} from "@veloom/shared/ChartEngine.js";
import { type I18nKey, t as translate } from "@veloom/shared/I18n.js";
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
import type React from "react";
import { createElement, useEffect, useId, useMemo, useRef, useState } from "react";
import { useT } from "../../app/UseLocale.js";
import { pushFloatingToast } from "../FloatingToast.js";
import styles from "./VeloomChartCard.module.css";

const CHART_TYPE_LABEL_KEYS: Record<string, I18nKey> = {
  line: "ms.chart.type.line",
  area: "ms.chart.type.area",
  column: "ms.chart.type.column",
  bar: "ms.chart.type.bar",
  combo: "ms.chart.type.combo",
  pie: "ms.chart.type.pie",
  donut: "ms.chart.type.donut",
  ranking: "ms.chart.type.ranking",
  funnel: "ms.chart.type.funnel",
  waterfall: "ms.chart.type.waterfall",
  heatmap: "ms.chart.type.heatmap",
  treemap: "ms.chart.type.treemap",
  pareto: "ms.chart.type.pareto",
  boxplot: "ms.chart.type.boxplot",
  histogram: "ms.chart.type.histogram",
  scatter: "ms.chart.type.scatter",
  radar: "ms.chart.type.radar",
  progress: "ms.chart.type.progress",
};

export function getChartTypeLabel(
  type: string,
  tFn: (key: I18nKey, params?: Record<string, string | number>) => string
): string {
  const key = CHART_TYPE_LABEL_KEYS[type];
  if (key) return tFn(key);
  return CHART_CATALOG_SPECS.find((item) => item.type === type)?.label ?? type;
}

export type ChartParseOutcome = { ok: true; block: VeloomChartBlock } | { ok: false; error: string };

export function tryPrepareVeloomChart(rawCode: string): ChartParseOutcome {
  const trimmed = rawCode.trim();
  if (!trimmed) {
    return { ok: false, error: translate("ms.chart.emptyDefinition") };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    return {
      ok: false,
      error: translate("ms.chart.jsonParseFailed", {
        message: err instanceof Error ? err.message : String(err),
      }),
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: translate("ms.chart.mustBeJsonObject") };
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
  try {
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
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
  const { t } = useT();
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

  const typeLabel = useMemo(() => getChartTypeLabel(block.definition.type, t), [block.definition.type, t]);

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
    const reportExportFailed = () => {
      pushFloatingToast(t("error.actionFailed"), { tone: "error" });
    };
    const img = new Image();
    img.onerror = () => {
      reportExportFailed();
    };
    img.onload = () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = cardW * scale;
        canvas.height = cardH * scale;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          reportExportFailed();
          return;
        }
        ctx.scale(scale, scale);
        ctx.drawImage(img, 0, 0, cardW, cardH);
        canvas.toBlob((blob) => {
          if (!blob) {
            reportExportFailed();
            return;
          }
          triggerBlobDownload(blob, `${sanitizeDownloadBaseName(block.title)}@2x.png`);
          setDownloadedKind("png");
          window.setTimeout(() => setDownloadedKind(null), 1400);
        }, "image/png");
      } catch {
        reportExportFailed();
      }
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
      aria-label={t("ms.chart.ariaChart", { title: block.title })}
    >
      <header className={styles.header}>
        <div className={styles.titleGroup}>
          <div className={styles.titleRow}>
            <h4 className={styles.title}>{block.title}</h4>
            <span className={styles.typeBadge}>
              <BarChart3 size={11} aria-hidden="true" />
              <span>{typeLabel}</span>
            </span>
          </div>
          {block.subtitle && <p className={styles.subtitle}>{block.subtitle}</p>}
          {block.description && <p className={styles.description}>{block.description}</p>}
        </div>

        <div className={styles.actions} role="toolbar" aria-label={t("ms.chart.actionsAria")}>
          <button
            type="button"
            className={`${styles.actionBtn}${showTable ? ` ${styles.actionBtnActive}` : ""}`}
            title={showTable ? t("ms.chart.hideDataTable") : t("ms.chart.showDataTable")}
            aria-pressed={showTable}
            onClick={() => setShowTable((v) => !v)}
          >
            <Table2 size={12} />
            <span>{t("ms.chart.data")}</span>
          </button>
          <button
            type="button"
            className={styles.actionBtn}
            title={t("ms.chart.downloadSvg")}
            onClick={handleDownloadSvg}
          >
            {downloadedKind === "svg" ? <Check size={12} /> : <Download size={12} />}
            <span>SVG</span>
          </button>
          <button
            type="button"
            className={styles.actionBtn}
            title={t("ms.chart.exportPng")}
            onClick={handleExportPng}
          >
            {downloadedKind === "png" ? <Check size={12} /> : <ImageDown size={12} />}
            <span>PNG</span>
          </button>
          {onPreviewInWorkbench && (
            <button
              type="button"
              className={styles.actionBtn}
              title={t("ms.chart.previewWorkbenchTitle")}
              onClick={onPreviewInWorkbench}
            >
              <Eye size={12} />
              <span>{t("ms.chart.previewWorkbench")}</span>
            </button>
          )}
        </div>
      </header>

      <div ref={wrapRef} className={styles.plotWrap} onMouseLeave={() => setHoveredId(null)}>
        <svg
          className={styles.svg}
          viewBox={`0 0 ${scene.width} ${scene.height}`}
          role="img"
          aria-label={t("ms.chart.svgAria", { title: block.title, type: typeLabel })}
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
            <span>{t("ms.chart.selectedItem", { summary: selectedHotspot.summaryText })}</span>
          </span>
          <div className={styles.actions}>
            {onAskAiAboutHotspot && (
              <button
                type="button"
                className={`${styles.actionBtn} ${styles.actionBtnActive}`}
                onClick={() => onAskAiAboutHotspot(selectedHotspot)}
              >
                <Sparkles size={11} />
                <span>{t("ms.chart.askAboutItem")}</span>
              </button>
            )}
            <button
              type="button"
              className={styles.actionBtn}
              title={t("ms.chart.clearSelection")}
              aria-label={t("ms.chart.clearSelection")}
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
          <span>{block.sourceNote ? t("ms.chart.sourceNote", { source: block.sourceNote }) : ""}</span>
          <span>
            {block.definition.unit ? t("ms.chart.unitPrefix", { unit: block.definition.unit }) : ""}
            {t("ms.chart.rowCount", { count: block.data.rows.length })}
          </span>
        </footer>
      )}
    </section>
  );
}

export function VeloomChartStreamingCard({ rawCode }: { rawCode: string }) {
  const { t } = useT();
  const preview = useMemo(() => parseStreamingChartPreview(rawCode), [rawCode]);
  const specLabel = useMemo(
    () => (preview.type ? getChartTypeLabel(preview.type, t) : undefined),
    [preview.type, t]
  );

  return (
    <section className={styles.card} aria-busy="true" aria-label={t("ms.chart.generatingAria")}>
      <header className={styles.header}>
        <div className={styles.titleGroup}>
          <div className={styles.titleRow}>
            <Loader2 size={14} className="spin" aria-hidden="true" />
            <h4 className={styles.title}>{preview.title || t("ms.chart.buildingChart")}</h4>
            {specLabel && (
              <span className={styles.typeBadge}>
                <BarChart3 size={11} aria-hidden="true" />
                <span>{specLabel}</span>
              </span>
            )}
          </div>
          <p className={styles.subtitle}>{t("ms.chart.validatingSubtitle")}</p>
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
  const { t } = useT();
  const [showRaw, setShowRaw] = useState(false);

  return (
    <section className={styles.card} role="alert" aria-label={t("ms.chart.validationFailedAria")}>
      <div className={styles.errorBox}>
        <div className={styles.errorHead}>
          <span className={styles.titleRow}>
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{t("ms.chart.validationFailed")}</span>
          </span>
          <button type="button" className={styles.actionBtn} onClick={() => setShowRaw((v) => !v)}>
            <Code2 size={12} />
            <span>{showRaw ? t("ms.chart.hideJson") : t("ms.chart.viewJson")}</span>
          </button>
        </div>
        <div>{errorMessage}</div>
        {showRaw && <pre className={styles.errorPre}>{rawCode}</pre>}
      </div>
    </section>
  );
}
