import type React from "react";
import { useMemo, useState } from "react";
import { ArrowLeft, BarChart3, Sparkles } from "lucide-react";
import { CHART_CATALOG_SPECS, type ChartInteractiveHotspot } from "@veloom/shared/ChartEngine.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "../EditorTools.js";
import { ViewFilterStrip } from "../ViewFilterStrip.js";
import { VeloomChartCard, VeloomChartErrorCard, tryPrepareVeloomChart } from "./VeloomChartCard.js";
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
  const [mode, setMode] = useState<"chart" | "source">("chart");
  const [selectedHotspot, setSelectedHotspot] = useState<ChartInteractiveHotspot | null>(null);

  const parsed = useMemo(() => tryPrepareVeloomChart(rawContent), [rawContent]);
  const specLabel = useMemo(() => {
    if (!parsed.ok) return "图表";
    return (
      CHART_CATALOG_SPECS.find((s) => s.type === parsed.block.definition.type)?.label ??
      parsed.block.definition.type
    );
  }, [parsed]);

  function handleSelectHotspot(hotspot: ChartInteractiveHotspot | null) {
    setSelectedHotspot(hotspot);
    onAnchorChange?.(hotspot ? hotspot.summaryText : null);
  }

  function handleAskAi(hotspot?: ChartInteractiveHotspot | null) {
    const target = hotspot ?? selectedHotspot;
    if (target) {
      onAskAiForSelection(
        `关于图表文件 \`${relativePath}\` 中选中的数据项（${target.summaryText}），请帮我深入分析或调整图表：`
      );
    } else {
      onAskAiForSelection(
        `请查看项目图表文件 \`${relativePath}\`（${parsed.ok ? parsed.block.title : fileName}）：`
      );
    }
  }

  const toolbarItems: ToolbarActionItem[] = [
    {
      id: "chart-ask-ai",
      label: selectedHotspot ? "追问选中项" : "在此询问",
      icon: <Sparkles size={14} />,
      display: "pill",
      priority: 10,
      onSelect: () => handleAskAi(selectedHotspot),
    },
  ];

  return (
    <div className="dp-root">
      <header className="rp-subtoolbar" role="toolbar" aria-label="图表文件预览工具栏">
        <div className="editor-header-start">
          {onBack && (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              title="返回文件列表"
              aria-label="返回文件列表"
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
              {parsed.ok ? ` · ${parsed.block.data.rows.length} 行` : ""}
            </span>
          </span>
        </div>

        <div className="rp-subtoolbar-actions">
          <ViewFilterStrip
            ariaLabel="图表视图或源码"
            groupKey={`vchart-mode:${filePath}`}
            items={[
              {
                id: "chart",
                label: "图表视图",
                active: mode === "chart",
                onSelect: () => setMode("chart"),
              },
              {
                id: "source",
                label: "JSON 源码",
                active: mode === "source",
                onSelect: () => setMode("source"),
              },
            ]}
          />
          <ResponsiveToolbarActions
            items={toolbarItems}
            menuLabel="更多文件操作"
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
            VCHART · {specLabel} · {mode === "source" ? "JSON 源码" : "Airy Modern 交互视图"}
          </span>
        </span>
        <span className="vl-viewer-statusbar-right">
          {selectedHotspot ? `已选中：${selectedHotspot.title}` : "点击数据图形可选中追问"}
        </span>
      </footer>
    </div>
  );
}
