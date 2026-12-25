import { SurfaceEntry } from "./surface/SurfaceEntry.js";
import type { SurfaceLocation } from "./surface/SurfaceSession.js";
import { useEffect, useId, useMemo, useState } from "react";
import { BarChart3, Download, Eye, Image as ImageIcon } from "lucide-react";
import { useT } from "../app/UseLocale.js";
import { pushFloatingToast } from "./FloatingToast.js";
import { SandboxHtmlFrame } from "./SandboxHtmlFrame.js";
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
  const { t } = useT();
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
        const label = isChart ? t("dr.art.dataChart") : t("dr.art.prototype", { lang: lang.toUpperCase() });
        onSendToChat(t("dr.art.promptIterate", { label, title, lang, code: code.slice(0, 4000) }));
        return true;
      });
    } else if (active) {
      onRegisterSendAction(null);
    }
    return () => {
      if (active) onRegisterSendAction(null);
    };
  }, [active, isChart, lang, code, title, onRegisterSendAction, onSendToChat, surface, t]);

  const svgSrc = lang === "svg" ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(code)}` : "";
  const canExportHtml = lang === "html" || lang === "veloom-app";
  const handleExportHtml = async (format: "pdf" | "png") => {
    const files = window.veloom?.files;
    if (!files) return;
    const base = (title || "VeloomPreview").replace(/\.[^.]+$/, "");
    const res =
      format === "pdf"
        ? await files.exportHtmlToPdf({ defaultFileName: `${base}.pdf`, html: code })
        : await files.exportHtmlToPng({ defaultFileName: `${base}.png`, html: code });
    if (res.canceled) return;
    if (res.ok && res.savedPath) {
      pushFloatingToast(t("ms.app.exportSuccess", { path: res.savedPath }), { tone: "info" });
    } else if (res.error) {
      pushFloatingToast(t("ms.app.exportFailed", { error: res.error }), { tone: "error" });
    }
  };

  return (
    <div className="dp-root" style={{ display: active ? "flex" : "none" }}>
      <header className="rp-subtoolbar" role="toolbar" aria-label={t("dr.art.toolbarAria")}>
        <div className="editor-header-start">
          <span className="vl-capsule-pill vl-capsule-identity editor-identity" title={title}>
            {isChart ? <BarChart3 size={13} /> : <Eye size={13} />}
            <strong>{title}</strong>
            <span className="vl-capsule-count">{badgeText}</span>
          </span>
          <span className="vl-right-header-meta">
            {isChart ? <BarChart3 size={13} /> : <Eye size={13} />}
            <span>{badgeText}</span>
          </span>
        </div>
        <div className="rp-subtoolbar-actions">
          {canExportHtml && (
            <>
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-neutral"
                title={t("ms.app.exportPdf")}
                onClick={() => void handleExportHtml("pdf")}
              >
                <Download size={13} />
                <span>{t("ms.app.exportPdf")}</span>
              </button>
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-neutral"
                title={t("ms.app.exportPng")}
                onClick={() => void handleExportHtml("png")}
              >
                <ImageIcon size={13} />
                <span>{t("ms.app.exportPng")}</span>
              </button>
            </>
          )}
          <ViewFilterStrip
            ariaLabel={t("dr.art.modeSwitchAria")}
            groupKey={`artifact-mode:${tabId ?? fallbackGroupId}`}
            items={[
              {
                id: "preview",
                label: t("common.preview"),
                active: mode === "preview",
                onSelect: () => setMode("preview"),
              },
              {
                id: "source",
                label: t("dr.art.source"),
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
                            t("dr.art.promptHotspot", {
                              title: chartParsed.block.title,
                              summary: hs.summaryText,
                            })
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
          <SandboxHtmlFrame className="vl-html-preview-frame" title={title} html={code} mode="raw" />
        ) : (
          <div className="dp-image-view">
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
            {badgeText} · {mode === "source" ? t("dr.art.sourceView") : t("dr.art.visualPreview")}
          </span>
        </span>
        <span className="vl-viewer-statusbar-right">
          {surface ? t("dr.art.localInteractive") : t("dr.art.readonlyPreview")}
        </span>
      </footer>
    </div>
  );
}
