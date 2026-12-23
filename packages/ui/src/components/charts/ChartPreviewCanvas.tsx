import type React from "react";
import { useMemo, useState } from "react";
import { ArrowLeft, BarChart3, Sparkles } from "lucide-react";
import type { ChartInteractiveHotspot } from "@veloom/shared/ChartEngine.js";
import { useT } from "../../app/UseLocale.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "../EditorTools.js";
import { ViewFilterStrip } from "../ViewFilterStrip.js";
import {
  getChartTypeLabel,
  VeloomChartCard,
  VeloomChartErrorCard,
  tryPrepareVeloomChart,
} from "./VeloomChartCard.js";
import styles from "./VeloomChartCard.module.css";

export interface ChartPreviewCanvasProps {
  fileName: string;
  filePath: string;
  relativePath: string;
  rawContent: string;
  compact?: boolean;
  fileActions?: React.ReactNode;
  onBack?: () => void;
  onAnchorChange?: (selectedSummary: string | null) => void;
  onAskAiForSelection: (promptText: string) => void;
}

export function ChartPreviewCanvas({
  fileName,
  filePath,
  relativePath,
  rawContent,
  compact = false,
  fileActions,
  onBack,
  onAnchorChange,
  onAskAiForSelection,
}: ChartPreviewCanvasProps) {
  const { t } = useT();
  const [mode, setMode] = useState<"chart" | "source">("chart");
  const [selectedHotspot, setSelectedHotspot] = useState<ChartInteractiveHotspot | null>(null);

  const parsed = useMemo(() => tryPrepareVeloomChart(rawContent), [rawContent]);
  const specLabel = useMemo(() => {
    if (!parsed.ok) return t("ms.chart.fallbackLabel");
    return getChartTypeLabel(parsed.block.definition.type, t);
  }, [parsed, t]);

  function handleSelectHotspot(hotspot: ChartInteractiveHotspot | null) {
    setSelectedHotspot(hotspot);
    onAnchorChange?.(hotspot ? hotspot.summaryText : null);
  }

  function handleAskAi(hotspot?: ChartInteractiveHotspot | null) {
    const target = hotspot ?? selectedHotspot;
    if (target) {
      onAskAiForSelection(
        t("ms.chart.askSelectedPrompt", { path: relativePath, summary: target.summaryText })
      );
    } else {
      onAskAiForSelection(
        t("ms.chart.askFilePrompt", { path: relativePath, title: parsed.ok ? parsed.block.title : fileName })
      );
    }
  }

  const toolbarItems: ToolbarActionItem[] = [
    {
      id: "chart-ask-ai",
      label: selectedHotspot ? t("ms.chart.askSelectedBtn") : t("ms.chart.askHereBtn"),
      icon: <Sparkles size={14} />,
      display: "pill",
      priority: 10,
      onSelect: () => handleAskAi(selectedHotspot),
    },
  ];

  return (
    <div className="dp-root">
      <header className="editor-header" role="toolbar" aria-label={t("ms.chart.previewToolbarAria")}>
        <div className="editor-header-start">
          {onBack && (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              title={t("ms.common.backToFiles")}
              aria-label={t("ms.common.backToFiles")}
              onClick={onBack}
            >
              <ArrowLeft size={15} />
            </button>
          )}
          <span className="vl-capsule-pill vl-capsule-identity editor-identity" title={filePath}>
            <BarChart3 size={14} />
            <strong>{fileName}</strong>
            <span className="vl-capsule-count">
              {specLabel}
              {parsed.ok ? t("ms.chart.capsuleRows", { count: parsed.block.data.rows.length }) : ""}
            </span>
          </span>
          <span className="vl-right-header-meta">
            <BarChart3 size={13} />
            <span>
              {specLabel}
              {parsed.ok ? t("ms.chart.capsuleRows", { count: parsed.block.data.rows.length }) : ""}
            </span>
          </span>
        </div>

        <div className="editor-header-actions">
          <ViewFilterStrip
            ariaLabel={t("ms.chart.viewOrSourceAria")}
            groupKey={`vchart-mode:${filePath}`}
            items={[
              {
                id: "chart",
                label: t("ms.chart.chartView"),
                active: mode === "chart",
                onSelect: () => setMode("chart"),
              },
              {
                id: "source",
                label: t("ms.chart.jsonSource"),
                active: mode === "source",
                onSelect: () => setMode("source"),
              },
            ]}
          />
          <ResponsiveToolbarActions
            items={toolbarItems}
            menuLabel={t("ms.chart.moreFileActions")}
            extraMenuChildren={fileActions}
          />
        </div>
      </header>

      <div className={styles.canvasStage}>
        {mode === "source" ? (
          <pre className="file-preview-body">{rawContent}</pre>
        ) : parsed.ok ? (
          <div className={styles.canvasInner}>
            <VeloomChartCard
              block={parsed.block}
              flush
              defaultWidth={compact ? 540 : 780}
              selectedHotspotId={selectedHotspot?.id ?? null}
              onSelectHotspot={handleSelectHotspot}
              onAskAiAboutHotspot={(hs) => handleAskAi(hs)}
            />
          </div>
        ) : (
          <div className={styles.canvasInner}>
            <VeloomChartErrorCard rawCode={rawContent} errorMessage={parsed.error} />
          </div>
        )}
      </div>

      <footer className="vl-viewer-statusbar">
        <span className="vl-viewer-statusbar-left">
          <BarChart3 size={12} />
          <span>
            VCHART · {specLabel} ·{" "}
            {mode === "source" ? t("ms.chart.jsonSource") : t("ms.chart.interactiveView")}
          </span>
        </span>
        <span className="vl-viewer-statusbar-right">
          {selectedHotspot
            ? t("ms.chart.selectedItem", { summary: selectedHotspot.title })
            : t("ms.chart.clickGraphicHint")}
        </span>
      </footer>
    </div>
  );
}
