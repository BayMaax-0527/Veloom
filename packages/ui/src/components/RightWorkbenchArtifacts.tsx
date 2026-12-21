import { SurfaceEntry } from "./surface/SurfaceEntry.js";
import type { SurfaceLocation } from "./surface/SurfaceSession.js";
import { useEffect, useId, useMemo, useState } from "react";
import { BarChart3, Eye } from "lucide-react";
import { injectSrcDocCsp } from "../../../shared/src/HtmlPreviewCsp.js";
import type { ArtifactPreviewLang } from "./RightWorkbenchTypes.js";
import { ViewFilterStrip } from "./ViewFilterStrip.js";
import { VeloomChartCard, VeloomChartErrorCard, tryPrepareVeloomChart } from "./charts/VeloomChartCard.js";
import chartStyles from "./charts/VeloomChartCard.module.css";

export function ArtifactPreviewTab({
  tabId,
  lang,
  location,
  code,
  title,
  active,
  allowChatTodo = false,
  onRegisterSendAction,
  onSendToChat,
}: {
  tabId?: string;
  lang: ArtifactPreviewLang;
  location?: SurfaceLocation;
  code: string;
  title: string;
  active: boolean;
  allowChatTodo?: boolean;
  onRegisterSendAction?: (fn: (() => Promise<boolean> | boolean) | null) => void;
  onSendToChat?: (prompt: string) => void | boolean | Promise<void | boolean>;
}) {
  const fallbackGroupId = useId();
  const [mode, setMode] = useState<"preview" | "source">("preview");
  const isChart = lang === "veloom-chart";
  const surface = lang === "veloom-ui" || lang === "veloom-app";
  const workbenchLocation = useMemo(
    () => (location ? { owner: location.owner, slot: location.slot } : undefined),
    [location]
  );
  const badgeText = isChart ? "CHART" : lang.toUpperCase();
  const chartParsed = useMemo(() => (isChart ? tryPrepareVeloomChart(code) : null), [isChart, code]);

  useEffect(() => {
    if (!onRegisterSendAction) return;
    if (active && onSendToChat && !surface) {
      onRegisterSendAction(() => {
        const label = isChart ? "数据图表" : `${lang.toUpperCase()} 原型`;
        onSendToChat(
          `参考当前预览的${label}「${title}」：\n\`\`\`${lang}\n${code.slice(0, 4000)}\n\`\`\`\n\n请按以下要求继续迭代优化：`
        );
        return true;
      });
    } else if (active) {
      onRegisterSendAction(null);
    }
    return () => {
      if (active) onRegisterSendAction(null);
    };
  }, [active, isChart, lang, code, title, onRegisterSendAction, onSendToChat, surface]);

  const svgSrc = lang === "svg" ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(code)}` : "";

  return (
    <div className="dp-root" style={{ display: active ? "flex" : "none" }}>
      <header className="rp-subtoolbar" role="toolbar" aria-label="原型预览工具栏">
        <div className="editor-header-start">
          <span className="vl-capsule-pill vl-capsule-identity editor-identity" title={title}>
            {isChart ? <BarChart3 size={13} /> : <Eye size={13} />}
            <strong>{title}</strong>
            <span className="vl-capsule-count">{badgeText}</span>
          </span>
        </div>
        <div className="rp-subtoolbar-actions">
          <ViewFilterStrip
            ariaLabel="预览或源码"
            groupKey={`artifact-mode:${tabId ?? fallbackGroupId}`}
            items={[
              {
                id: "preview",
                label: "预览",
                active: mode === "preview",
                onSelect: () => setMode("preview"),
              },
              {
                id: "source",
                label: "源码",
                active: mode === "source",
                onSelect: () => setMode("source"),
              },
            ]}
          />
        </div>
      </header>
      <div className="dp-body">
        {mode === "source" ? (
          <pre
            className="file-preview-body"
            style={{ fontFamily: "var(--mono)", fontSize: "var(--vl-code-font-size)" }}
          >
            {code}
          </pre>
        ) : surface ? (
          <div className={chartStyles.canvasStage}>
            <div className={chartStyles.canvasInner}>
              <SurfaceEntry
                kind={lang}
                code={code}
                embedded
                bridge={{
                  location: workbenchLocation,
                  allowChatTodo: allowChatTodo && workbenchLocation?.owner.kind === "chat",
                  prefill: onSendToChat ? async (draft) => (await onSendToChat(draft)) !== false : undefined,
                }}
                active={active}
              />
            </div>
          </div>
        ) : isChart && chartParsed ? (
          <div className={chartStyles.canvasStage}>
            <div className={chartStyles.canvasInner}>
              {chartParsed.ok ? (
                <VeloomChartCard
                  block={chartParsed.block}
                  flush
                  defaultWidth={560}
                  onAskAiAboutHotspot={
                    onSendToChat
                      ? (hs) =>
                          onSendToChat(
                            `关于当前预览图表「${chartParsed.block.title}」中的数据项（${hs.summaryText}），请继续分析或调整：`
                          )
                      : undefined
                  }
                />
              ) : (
                <VeloomChartErrorCard rawCode={code} errorMessage={chartParsed.error} />
              )}
            </div>
          </div>
        ) : lang === "html" ? (
          <iframe
            className="vl-html-preview-frame"
            title={title}
            sandbox="allow-scripts"
            srcDoc={injectSrcDocCsp(code)}
          />
        ) : (
          <div className="dp-image-view vl-svg-preview-stage">
            <div className="dp-image-stage">
              <img src={svgSrc} alt={title} />
            </div>
          </div>
        )}
      </div>
      <footer className="vl-viewer-statusbar">
        <span className="vl-viewer-statusbar-left">
          {isChart ? <BarChart3 size={12} /> : <Eye size={12} />}
          <span>
            {badgeText} · {mode === "source" ? "源码视图" : "可视化预览"}
          </span>
        </span>
        <span className="vl-viewer-statusbar-right">{surface ? "本地交互" : "只读预览"}</span>
      </footer>
    </div>
  );
}

interface LoomNoteRightTabProps {
  active: boolean;
  onOpenCatalog: () => void;
}

export function LoomNoteRightTab({ onOpenCatalog, active }: LoomNoteRightTabProps) {
  if (!active) return null;
  return (
    <div className="vl-empty">
      <p>此旧版引用已停止使用。</p>
      <button className="vl-btn" type="button" onClick={onOpenCatalog}>
        选择当前事项
      </button>
    </div>
  );
}
