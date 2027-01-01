import {
  DEFAULT_LOOM_BRIEF_EXPORT_INCLUDE,
  type LoomBriefExportFormat,
  type LoomBriefExportInclude,
  type LoomBriefExportPreview,
  type LoomBriefExportResult,
  type LoomBriefExportScope,
} from "@veloom/shared/LoomBriefExportTypes.js";
import type { I18nKey } from "@veloom/shared/I18n.js";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  FileCode2,
  FileDown,
  FileText,
  Info,
  Printer,
  ShieldAlert,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import { Button } from "../primitives/Button.js";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../primitives/Dialog.js";
import { useVeloomClient } from "../services/VeloomClient.js";
import styles from "./LoomiExportDialog.module.css";

export interface LoomiExportDialogProps {
  scope: LoomBriefExportScope | null;
  onClose: () => void;
  onSwitchScope?: (next: LoomBriefExportScope) => void;
  compileDateFallback?: string;
}

const FORMAT_OPTIONS: ReadonlyArray<{
  id: LoomBriefExportFormat;
  name: string;
  ext: string;
  descKey: I18nKey;
  Icon: typeof FileCode2;
}> = [
  { id: "markdown", name: "Markdown", ext: ".md", descKey: "export.fmtMdDesc", Icon: FileCode2 },
  { id: "docx", name: "Word", ext: ".docx", descKey: "export.fmtDocxDesc", Icon: FileText },
  { id: "pdf", name: "PDF", ext: ".pdf", descKey: "export.fmtPdfDesc", Icon: Printer },
];

export function LoomiExportDialog({
  scope,
  onClose,
  onSwitchScope,
  compileDateFallback,
}: LoomiExportDialogProps) {
  const { t } = useT();
  const client = useVeloomClient();
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [preview, setPreview] = useState<LoomBriefExportPreview | null>(null);
  const [include, setInclude] = useState<LoomBriefExportInclude>({ ...DEFAULT_LOOM_BRIEF_EXPORT_INCLUDE });
  const [format, setFormat] = useState<LoomBriefExportFormat>("markdown");
  const [sensitiveAck, setSensitiveAck] = useState(false);
  const [result, setResult] = useState<LoomBriefExportResult | null>(null);
  const mountedRef = useRef(true);
  const scopeGenRef = useRef(0);
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const tRef = useRef(t);
  tRef.current = t;
  const scopeKey = scope ? JSON.stringify(scope) : "";

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const myGen = ++scopeGenRef.current;
    const currentScope = scopeRef.current;
    if (!scopeKey || !currentScope) {
      setPreview(null);
      setResult(null);
      setLoading(false);
      setExporting(false);
      return;
    }
    setLoading(true);
    setResult(null);
    setSensitiveAck(false);
    setInclude({ ...DEFAULT_LOOM_BRIEF_EXPORT_INCLUDE });
    void client.loom2.core
      .previewBriefExport({ scope: currentScope })
      .then((res) => {
        if (mountedRef.current && scopeGenRef.current === myGen) setPreview(res);
      })
      .catch((err) => {
        if (mountedRef.current && scopeGenRef.current === myGen) {
          setPreview({
            ok: false,
            error: err instanceof Error ? err.message : tRef.current("export.loadPreviewFailed"),
            reason: "unavailable",
          });
        }
      })
      .finally(() => {
        if (mountedRef.current && scopeGenRef.current === myGen) setLoading(false);
      });
  }, [client.loom2.core, scopeKey]);

  const needsSensitiveAck = Boolean(preview?.ok && preview.sensitiveNotices.length > 0);
  const canExport =
    Boolean(scope) &&
    Boolean(preview?.ok) &&
    !loading &&
    !exporting &&
    (!needsSensitiveAck || sensitiveAck) &&
    ((include.body && (preview?.ok ? preview.counts.body > 0 : false)) ||
      (include.tables && (preview?.ok ? preview.counts.tables > 0 : false)) ||
      (include.artifacts && (preview?.ok ? preview.counts.artifacts > 0 : false)) ||
      (include.charts && (preview?.ok ? preview.counts.charts > 0 : false)) ||
      (include.events && (preview?.ok ? preview.counts.events > 0 : false)) ||
      (include.sources && (preview?.ok ? preview.counts.sources > 0 : false)) ||
      (include.replyDrafts && (preview?.ok ? preview.counts.replyDrafts > 0 : false)));

  async function handleExport() {
    if (!scope || !preview?.ok || !canExport) return;
    const myGen = scopeGenRef.current;
    setExporting(true);
    setResult(null);
    try {
      const res = await client.loom2.core.exportBrief({
        scope,
        versionDigest: preview.versionDigest,
        format,
        include,
      });
      if (!mountedRef.current || scopeGenRef.current !== myGen) return;
      if (res.status === "canceled") return;
      setResult(res);
    } catch (err) {
      if (!mountedRef.current || scopeGenRef.current !== myGen) return;
      setResult({
        status: "failed",
        format,
        isCompiledDaily: preview.isCompiledDaily,
        writtenFiles: [],
        failedItems: [],
        unverifiedItems: [],
        error: err instanceof Error ? err.message : tRef.current("export.exportFailed"),
      });
    } finally {
      if (mountedRef.current && scopeGenRef.current === myGen) setExporting(false);
    }
  }

  const toggle = (key: keyof LoomBriefExportInclude) =>
    setInclude((prev) => ({ ...prev, [key]: !prev[key] }));

  const scopeLabel = !scope
    ? ""
    : scope.mode === "brief"
      ? t("export.brief")
      : scope.mode === "compiled_daily"
        ? t("export.compile")
        : t("export.turn");
  const displayTitle = preview?.ok ? preview.title : scopeLabel;

  const contentItems: Array<{
    key: keyof LoomBriefExportInclude;
    label: string;
    count: number;
    badge?: string;
    fullWidth?: boolean;
  }> = preview?.ok
    ? [
        { key: "body", label: t("export.itemBody"), count: preview.counts.body },
        { key: "tables", label: t("export.itemTables"), count: preview.counts.tables },
        { key: "artifacts", label: t("export.itemArtifacts"), count: preview.counts.artifacts },
        { key: "charts", label: t("export.itemCharts"), count: preview.counts.charts },
        { key: "events", label: t("export.itemEvents"), count: preview.counts.events },
        { key: "sources", label: t("export.itemSources"), count: preview.counts.sources },
        {
          key: "replyDrafts",
          label: t("export.itemReplyDrafts"),
          count: preview.counts.replyDrafts,
          badge: t("export.unsentDraft"),
          fullWidth: true,
        },
      ]
    : [];

  return (
    <Dialog
      open={Boolean(scope)}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !exporting) onClose();
      }}
    >
      {scope && (
        <DialogContent
          className={styles.dialog}
          aria-labelledby={undefined}
          aria-label={t("export.dialogAria")}
          onEscapeKeyDown={(event) => {
            if (exporting || isImeComposing(event)) event.preventDefault();
          }}
          onPointerDownOutside={(event) => {
            if (exporting) event.preventDefault();
          }}
          onInteractOutside={(event) => {
            if (exporting) event.preventDefault();
          }}
        >
          <header className={styles.head}>
            <div className={styles.headStart}>
              <span className={styles.headIcon} aria-hidden="true">
                <FileDown size={15} strokeWidth={1.75} />
              </span>
              <div className={styles.headMain}>
                <div className={styles.titleRow}>
                  <DialogTitle className={styles.title} title={displayTitle}>
                    {displayTitle}
                  </DialogTitle>
                  {preview?.ok && preview.isCompiledDaily && (
                    <span className={styles.compiledTag}>{t("export.compiledBadge")}</span>
                  )}
                </div>
                <DialogDescription className={styles.subtitle}>
                  {t("export.subtitle", { scope: scopeLabel })}
                </DialogDescription>
              </div>
            </div>
            <button
              type="button"
              className={styles.closeBtn}
              aria-label={t("export.closeAria")}
              disabled={exporting}
              onClick={onClose}
            >
              <X size={15} strokeWidth={1.75} />
            </button>
          </header>

          <div className={styles.body}>
            {loading && (
              <div className={styles.notice} role="status">
                <span className={styles.loadingRow}>
                  <span className={styles.loadingDot} aria-hidden="true" />
                  <span>{t("export.loadingPreview")}</span>
                </span>
              </div>
            )}

            {!loading && preview && !preview.ok && (
              <div className={styles.notice} data-tone="danger" role="alert">
                <span className={styles.noticeTitle}>
                  <AlertTriangle size={14} strokeWidth={1.75} aria-hidden="true" />
                  <span>{preview.error}</span>
                </span>
              </div>
            )}

            {!loading && preview?.ok && (
              <>
                {preview.isCompiledDaily && (
                  <div className={styles.notice} data-tone="info">
                    <span className={styles.noticeTitle}>
                      <Info size={14} strokeWidth={1.75} aria-hidden="true" />
                      <span>{t("export.compiledTitle")}</span>
                    </span>
                    <span>{t("export.compiledDesc", { turns: preview.counts.turns })}</span>
                  </div>
                )}

                {preview.sensitiveNotices.length > 0 && (
                  <div className={styles.notice} data-tone="warn" role="note">
                    <span className={styles.noticeTitle}>
                      <ShieldAlert size={14} strokeWidth={1.75} aria-hidden="true" />
                      <span>{t("export.sensitiveTitle")}</span>
                    </span>
                    {preview.sensitiveNotices.map((notice) => (
                      <span key={notice}>{notice}</span>
                    ))}
                    <label>
                      <input
                        type="checkbox"
                        checked={sensitiveAck}
                        disabled={exporting}
                        onChange={(e) => setSensitiveAck(e.target.checked)}
                      />{" "}
                      {t("export.sensitiveAck")}
                    </label>
                  </div>
                )}

                {preview.redactedCredentialsCount > 0 && (
                  <div className={styles.notice} data-tone="info">
                    <span>{t("export.redactedNotice", { count: preview.redactedCredentialsCount })}</span>
                  </div>
                )}

                <div>
                  <div className={styles.sectionTitle}>{t("export.selectContent")}</div>
                  <div className={styles.checkGroup}>
                    <div className={styles.checkGrid}>
                      {contentItems.map((item) => {
                        const disabled = item.count === 0;
                        const checked = include[item.key] && !disabled;
                        return (
                          <label
                            key={item.key}
                            className={[
                              styles.checkItem,
                              checked ? styles.checkItemChecked : "",
                              item.fullWidth ? styles.checkItemFull : "",
                              disabled ? styles.checkItemDisabled : "",
                            ]
                              .filter(Boolean)
                              .join(" ")}
                          >
                            <span className={styles.checkWrap}>
                              <input
                                type="checkbox"
                                className={styles.checkInput}
                                checked={checked}
                                disabled={disabled}
                                onChange={() => toggle(item.key)}
                              />
                              <span className={styles.checkCircle} aria-hidden="true">
                                <Check size={11} strokeWidth={2.6} />
                              </span>
                            </span>
                            <span className={styles.checkLabel}>{item.label}</span>
                            {item.badge && <span className={styles.draftBadge}>{item.badge}</span>}
                            <span className={styles.countPill}>{item.count}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                </div>

                <div>
                  <div className={styles.sectionTitle}>{t("export.selectFormat")}</div>
                  <div className={styles.formatRow} role="radiogroup" aria-label={t("export.formatAria")}>
                    {FORMAT_OPTIONS.map(({ id, name, ext, descKey, Icon }) => {
                      const active = format === id;
                      return (
                        <button
                          key={id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          className={`${styles.formatBtn}${active ? ` ${styles.formatBtnActive}` : ""}`}
                          onClick={() => setFormat(id)}
                        >
                          <span className={styles.formatHead}>
                            <span className={styles.formatTitleGroup}>
                              <Icon
                                size={14}
                                strokeWidth={1.75}
                                className={styles.formatIcon}
                                aria-hidden="true"
                              />
                              <span className={styles.formatName}>{name}</span>
                              <span className={styles.formatExt}>{ext}</span>
                            </span>
                            <span className={styles.radioDot} aria-hidden="true" />
                          </span>
                          <span className={styles.formatDesc}>{t(descKey)}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </>
            )}

            {result && (
              <div
                className={styles.resultBox}
                data-status={result.status}
                role={result.status === "written" ? "status" : "alert"}
              >
                <span className={styles.noticeTitle}>
                  {result.status === "written" ? (
                    <CheckCircle2 size={14} strokeWidth={1.75} aria-hidden="true" />
                  ) : (
                    <AlertTriangle size={14} strokeWidth={1.75} aria-hidden="true" />
                  )}
                  <span>
                    {result.status === "written"
                      ? t("export.resultWritten", { count: result.writtenFiles.length })
                      : result.status === "partial"
                        ? result.error || t("export.resultPartial")
                        : result.error || t("export.exportFailed")}
                  </span>
                </span>
                {result.writtenFiles.length > 0 && (
                  <ul className={styles.resultList}>
                    {result.writtenFiles.map((file) => (
                      <li key={file.relativePath}>
                        {t("export.resultWrittenFile", { path: file.relativePath })}
                      </li>
                    ))}
                  </ul>
                )}
                {result.failedItems.length > 0 && (
                  <ul className={styles.resultList}>
                    {result.failedItems.map((item, idx) => (
                      <li key={`fail-${idx}`}>
                        {t("export.resultFailedFile", { label: item.label, issue: item.issue })}
                      </li>
                    ))}
                  </ul>
                )}
                {result.unverifiedItems.length > 0 && (
                  <ul className={styles.resultList}>
                    {result.unverifiedItems.map((item, idx) => (
                      <li key={`unv-${idx}`}>
                        {t("export.resultUnverified", { target: item.file || item.label })}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>

          <footer className={styles.foot}>
            <span className={styles.footHint}>
              {compileDateFallback && scope.mode === "turn" && onSwitchScope ? (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={exporting}
                  onClick={() =>
                    onSwitchScope({ mode: "compiled_daily", date: compileDateFallback, domain: "all" })
                  }
                >
                  {t("export.compileByDay")}
                </Button>
              ) : (
                t("export.footHint")
              )}
            </span>
            <div className={styles.footActions}>
              <Button size="sm" variant="ghost" disabled={exporting} onClick={onClose}>
                {t("common.cancel")}
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={!canExport}
                loading={exporting}
                onClick={() => void handleExport()}
              >
                {exporting ? t("export.exporting") : t("export.chooseFolderExport")}
              </Button>
            </div>
          </footer>
        </DialogContent>
      )}
    </Dialog>
  );
}
