import { SurfaceEntry } from "./surface/SurfaceEntry.js";
import type { SurfaceLocation } from "./surface/SurfaceSession.js";
import { useEffect, useId, useMemo, useState } from "react";
import { BarChart3, Download, Eye, Image as ImageIcon } from "lucide-react";
import { useT } from "../app/UseLocale.js";
import { exportHtmlDocument } from "./CodeFileHtmlActions.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import { pushFloatingToast } from "./FloatingToast.js";
import { HtmlPreviewStage } from "./HtmlPreviewStage.js";
import { ImageZoomStage } from "./ImageZoomStage.js";
import type { ArtifactPreviewLang } from "./RightWorkbenchTypes.js";
import { consumeTabTransferSnapshot, registerTabTransferCollector } from "./UseWorkbenchDockSync.js";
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

  useEffect(() => {
    if (!tabId) return;
    return registerTabTransferCollector(tabId, () => ({
      kind: "artifact",
      lang,
      code,
      location: workbenchLocation,
      viewMode: mode,
    }));
  }, [tabId, lang, code, workbenchLocation, mode]);

  useEffect(() => {
    if (!tabId) return;
    let activeFlag = true;
    void consumeTabTransferSnapshot(tabId).then((snapshot) => {
      if (activeFlag && snapshot?.kind === "artifact" && snapshot.viewMode) {
        setMode(snapshot.viewMode);
      }
    });
    return () => {
      activeFlag = false;
    };
  }, [tabId]);
  const badgeText = isChart ? "CHART" : lang.toUpperCase();
  const chartParsed = useMemo(() => (isChart ? tryPrepareVeloomChart(code) : null), [isChart, code]);

  useEffect(() => {
    if (!onRegisterSendAction) return;
    if (active && onSendToChat && !surface) {
      onRegisterSendAction(async () => {
        const label = isChart ? t("dr.art.dataChart") : t("dr.art.prototype", { lang: lang.toUpperCase() });
        const res = await onSendToChat(
          t("dr.art.promptIterate", { label, title, lang, code: code.slice(0, 4000) })
        );
        return res !== false;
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
  const exportToolbarItems: ToolbarActionItem[] = canExportHtml
    ? [
        {
          id: "export-pdf",
          label: t("ms.app.exportPdf"),
          icon: <Download size={13} />,
          priority: 20,
          onSelect: () =>
            void exportHtmlDocument(code, title, "pdf", (msg, tone) =>
              pushFloatingToast(msg, { scope: "right", tone: tone === "error" ? "error" : "info" })
            ),
        },
        {
          id: "export-png",
          label: t("ms.app.exportPng"),
          icon: <ImageIcon size={13} />,
          priority: 10,
          onSelect: () =>
            void exportHtmlDocument(code, title, "png", (msg, tone) =>
              pushFloatingToast(msg, { scope: "right", tone: tone === "error" ? "error" : "info" })
            ),
        },
      ]
    : [];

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
          {exportToolbarItems.length > 0 && (
            <ResponsiveToolbarActions
              items={exportToolbarItems}
              menuLabel={t("dr.browser.moreActions")}
              minStartReserve={180}
            />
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
                  allowChatTodo:
                    allowChatTodo &&
                    (workbenchLocation?.owner.kind === "chat" || workbenchLocation?.owner.kind === "loomi"),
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
          <HtmlPreviewStage title={title} html={code} compact />
        ) : (
          <ImageZoomStage src={svgSrc} alt={title} compact />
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
