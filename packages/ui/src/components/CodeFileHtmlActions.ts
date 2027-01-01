import { t } from "@veloom/shared/I18n.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";

export async function exportHtmlDocument(
  html: string,
  baseName: string,
  format: "pdf" | "png",
  notify: (msg: string, tone?: "info" | "error") => void
): Promise<void> {
  const files = tryGetVeloomClient()?.files;
  const exportFn = format === "pdf" ? files?.exportHtmlToPdf : files?.exportHtmlToPng;
  if (typeof exportFn !== "function") {
    notify(t("ms.app.exportFailed", { error: t("mr.export.serviceUnavailable") }), "error");
    return;
  }
  const cleanBase = (baseName || "VeloomDocument").replace(/\.[^.]+$/, "");
  try {
    const res =
      format === "pdf"
        ? await files!.exportHtmlToPdf({ defaultFileName: `${cleanBase}.pdf`, html })
        : await files!.exportHtmlToPng({ defaultFileName: `${cleanBase}.png`, html });
    if (res.canceled) return;
    if (res.ok && res.savedPath) {
      notify(t("ms.app.exportSuccess", { path: res.savedPath }), "info");
    } else if (res.error) {
      notify(t("ms.app.exportFailed", { error: res.error }), "error");
    }
  } catch (err) {
    notify(t("ms.app.exportFailed", { error: err instanceof Error ? err.message : String(err) }), "error");
  }
}

const LOCAL_HTML_PREVIEW_URL_RE = /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{32}(?:\/|$)/i;

export async function openLocalHtmlInBrowser(
  filePath: string | undefined,
  projectRoot: string | undefined,
  onOpenWebUrl: ((url: string) => void) | undefined,
  notify: (msg: string, tone?: "info" | "error") => void
): Promise<void> {
  const serveHtmlPreview = tryGetVeloomClient()?.files?.serveHtmlPreview;
  if (!filePath || !projectRoot || !serveHtmlPreview) {
    notify(t("ms.app.loadFileFailed"), "error");
    return;
  }
  try {
    const { url } = await serveHtmlPreview(filePath, projectRoot);
    if (!LOCAL_HTML_PREVIEW_URL_RE.test(url)) {
      notify(t("ms.app.loadFileFailed"), "error");
      return;
    }
    if (onOpenWebUrl) {
      onOpenWebUrl(url);
    } else {
      window.dispatchEvent(new CustomEvent("veloom:open-web-url", { detail: { url } }));
    }
  } catch (err) {
    notify(err instanceof Error ? err.message : String(err), "error");
  }
}
