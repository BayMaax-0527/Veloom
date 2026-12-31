import { AlertTriangle, Check, Download, Loader2, Mail, Paperclip, ShieldAlert } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useT } from "../app/UseLocale.js";
import styles from "./ExtraFormatPreview.module.css";
import {
  type EmlPreviewData,
  formatArchiveBytes,
  readEmlPreviewSafe,
  type SaveEmlAttachmentResult,
  saveEmlAttachmentSafe,
} from "./ExtraFormatTypes.js";
import { useFloatingToast } from "./FloatingToast.js";
import { SandboxHtmlFrame } from "./SandboxHtmlFrame.js";

export interface EmlPreviewStageProps {
  filePath: string;
  projectRoot: string;
  fileName: string;
  data?: EmlPreviewData | null;
  compact?: boolean;
  onAttachmentSaved?: (result: SaveEmlAttachmentResult) => void;
  onRefreshFiles?: () => Promise<void> | void;
}

function wrapSanitizedEmailHtml(bodyHtml: string): string {
  const trimmed = bodyHtml.trim();
  if (/^<!doctype\s+html|^<html\b/i.test(trimmed)) return trimmed;
  return [
    "<!doctype html>",
    '<html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark">',
    "<style>",
    ':root{color-scheme:light dark;}body{margin:16px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;font-size:14px;line-height:1.65;color:CanvasText;background:Canvas;word-break:break-word;}img{max-width:100%;height:auto;}table{border-collapse:collapse;max-width:100%;}blockquote{margin:8px 0;padding-left:12px;border-left:2px solid GrayText;}pre,code{white-space:pre-wrap;word-break:break-word;}',
    "</style></head><body>",
    trimmed,
    "</body></html>",
  ].join("");
}

export function EmlPreviewStage({
  filePath,
  projectRoot,
  fileName,
  data: preloadedData,
  compact = false,
  onAttachmentSaved,
  onRefreshFiles,
}: EmlPreviewStageProps) {
  const { t } = useT();
  const toast = useFloatingToast();
  const [loadedData, setLoadedData] = useState<EmlPreviewData | null>(null);
  const [loading, setLoading] = useState(preloadedData === undefined);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [preferPlain, setPreferPlain] = useState(false);
  const [savingIdx, setSavingIdx] = useState<number | null>(null);
  const [savedIndices, setSavedIndices] = useState<Record<number, string>>({});

  const data = preloadedData !== undefined ? preloadedData : loadedData;

  useEffect(() => {
    setPreferPlain(false);
    setSavedIndices({});
    if (preloadedData !== undefined) {
      setLoading(false);
      setErrorText(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setErrorText(null);
    void readEmlPreviewSafe(filePath, projectRoot)
      .then((res) => {
        if (cancelled) return;
        setLoadedData(res);
      })
      .catch((err) => {
        if (cancelled) return;
        setErrorText(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [filePath, projectRoot, preloadedData]);

  const wrappedHtml = useMemo(
    () => (data?.sanitizedHtmlBody ? wrapSanitizedEmailHtml(data.sanitizedHtmlBody) : ""),
    [data?.sanitizedHtmlBody]
  );

  const handleSaveAttachment = async (index: number) => {
    if (savingIdx !== null) return;
    setSavingIdx(index);
    try {
      const res = await saveEmlAttachmentSafe(filePath, projectRoot, index);
      if (res.ok) {
        const dest = res.relativePath || res.savedPath || "";
        setSavedIndices((prev) => ({ ...prev, [index]: dest }));
        toast.show(t("sf.eml.saveAttachmentSuccess", { path: dest }));
        onAttachmentSaved?.(res);
        await onRefreshFiles?.();
      } else {
        toast.error(t("sf.eml.saveAttachmentFailed", { message: res.error || "Unknown error" }));
      }
    } catch (err) {
      toast.error(
        t("sf.eml.saveAttachmentFailed", {
          message: err instanceof Error ? err.message : String(err),
        })
      );
    } finally {
      setSavingIdx(null);
    }
  };

  if (loading) {
    return (
      <div className={styles.stageRoot}>
        <div className={styles.stateBox} role="status">
          <Loader2 size={18} className="spin" aria-hidden="true" />
          <span>{t("sf.eml.loading")}</span>
        </div>
      </div>
    );
  }

  if (errorText || !data) {
    return (
      <div className={styles.stageRoot}>
        <div className={styles.stateBox} role="alert">
          <AlertTriangle size={20} aria-hidden="true" />
          <span>{t("sf.eml.loadFailed", { message: errorText || fileName })}</span>
        </div>
      </div>
    );
  }

  const hasHtml = Boolean(wrappedHtml);
  const hasPlain = Boolean(data.textBody.trim());
  const showHtml = hasHtml && (!preferPlain || !hasPlain);

  return (
    <div className={styles.stageRoot} data-testid="eml-preview-stage">
      <div className={`${styles.stageScroll}${compact ? ` ${styles.stageScrollCompact}` : ""}`}>
        <section className={styles.emlHeaderCard}>
          <div className={styles.emlSubjectRow}>
            <h2 className={styles.emlSubject}>{data.subject || t("sf.eml.noSubject")}</h2>
            {hasHtml && hasPlain && (
              <div className={styles.emlModeSwitch} role="group">
                <button
                  type="button"
                  className={`${styles.emlModeBtn}${showHtml ? ` ${styles.emlModeBtnActive}` : ""}`}
                  onClick={() => setPreferPlain(false)}
                >
                  {t("sf.eml.viewHtml")}
                </button>
                <button
                  type="button"
                  className={`${styles.emlModeBtn}${!showHtml ? ` ${styles.emlModeBtnActive}` : ""}`}
                  onClick={() => setPreferPlain(true)}
                >
                  {t("sf.eml.viewPlain")}
                </button>
              </div>
            )}
          </div>

          <div className={styles.emlMetaGrid}>
            {data.from && (
              <>
                <span className={styles.emlMetaLabel}>{t("sf.eml.from")}</span>
                <span className={styles.emlMetaValue}>{data.from}</span>
              </>
            )}
            {data.to && (
              <>
                <span className={styles.emlMetaLabel}>{t("sf.eml.to")}</span>
                <span className={styles.emlMetaValue}>{data.to}</span>
              </>
            )}
            {data.cc && (
              <>
                <span className={styles.emlMetaLabel}>{t("sf.eml.cc")}</span>
                <span className={styles.emlMetaValue}>{data.cc}</span>
              </>
            )}
            {data.date && (
              <>
                <span className={styles.emlMetaLabel}>{t("sf.eml.date")}</span>
                <span className={styles.emlMetaValue}>{data.date}</span>
              </>
            )}
          </div>
        </section>

        {data.blockedRemoteImagesCount > 0 && (
          <div className={styles.warnBanner} role="status" data-testid="eml-blocked-remote-banner">
            <ShieldAlert size={14} aria-hidden="true" />
            <span>{t("sf.eml.blockedRemoteImages", { count: data.blockedRemoteImagesCount })}</span>
          </div>
        )}

        {data.attachments.length > 0 && (
          <section className={styles.emlAttachmentsSection}>
            <span className={styles.emlAttachmentsLabel}>
              {t("sf.eml.attachmentsTitle", { count: data.attachments.length })}
            </span>
            <div className={styles.emlAttachmentsList}>
              {data.attachments.map((att) => {
                const isSaving = savingIdx === att.index;
                const savedPath = savedIndices[att.index];
                return (
                  <div key={`${att.index}:${att.fileName}`} className={styles.emlAttachmentChip}>
                    <div className={styles.emlAttachmentInfo}>
                      <Paperclip size={13} className={styles.summaryIcon} aria-hidden="true" />
                      <span className={styles.emlAttachmentName} title={att.fileName}>
                        {att.fileName}
                      </span>
                      <span className={styles.emlAttachmentSize}>{formatArchiveBytes(att.sizeBytes)}</span>
                    </div>
                    <button
                      type="button"
                      className={`${styles.emlSaveBtn}${savedPath ? ` ${styles.emlSaveBtnSaved}` : ""}`}
                      data-testid={`eml-save-att-${att.index}`}
                      disabled={isSaving}
                      onClick={() => void handleSaveAttachment(att.index)}
                    >
                      {isSaving ? (
                        <Loader2 size={11} className="spin" aria-hidden="true" />
                      ) : savedPath ? (
                        <Check size={11} aria-hidden="true" />
                      ) : (
                        <Download size={11} aria-hidden="true" />
                      )}
                      <span>
                        {isSaving
                          ? t("sf.eml.savingAttachment")
                          : savedPath
                            ? t("sf.eml.savedAttachment")
                            : t("sf.eml.saveAttachment")}
                      </span>
                    </button>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        <div className={styles.emlBodyCard}>
          {showHtml ? (
            <SandboxHtmlFrame
              html={wrappedHtml}
              title={data.subject || fileName}
              mode="raw"
              className={styles.emlSandboxFrame}
            />
          ) : (
            <pre className={styles.emlPlainBody}>{data.textBody || t("sf.eml.emptyBody")}</pre>
          )}
        </div>
      </div>

      <footer className="vl-viewer-statusbar">
        <span className="vl-viewer-statusbar-left">
          <Mail size={12} aria-hidden="true" />
          <span>
            EML
            {data.attachments.length > 0
              ? ` · ${t("sf.eml.attachmentsTitle", { count: data.attachments.length })}`
              : ""}
          </span>
        </span>
        <span className="vl-viewer-statusbar-right">{t("sf.eml.readOnlyStatus")}</span>
      </footer>
    </div>
  );
}
