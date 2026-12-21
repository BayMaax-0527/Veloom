import {
  DEFAULT_LOOM_BRIEF_EXPORT_INCLUDE,
  type LoomBriefExportFormat,
  type LoomBriefExportInclude,
  type LoomBriefExportPreview,
  type LoomBriefExportResult,
  type LoomBriefExportScope,
} from "@veloom/shared/LoomBriefExportTypes.js";
import { t } from "@veloom/shared/I18n.js";
import { AlertTriangle, CheckCircle2, FileDown, ShieldAlert, X } from "lucide-react";
import { useEffect, useState } from "react";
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
  desc: string;
}> = [
  { id: "markdown", name: "Markdown (.md)", desc: "随文相对路径导出 2x 图表" },
  { id: "docx", name: "Word (.docx)", desc: "表格、中文排版与 2x 图表" },
  { id: "pdf", name: "PDF (.pdf)", desc: "隔离离线打印，长表多页排版" },
];

export function LoomiExportDialog({
  scope,
  onClose,
  onSwitchScope,
  compileDateFallback,
}: LoomiExportDialogProps) {
  const client = useVeloomClient();
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [preview, setPreview] = useState<LoomBriefExportPreview | null>(null);
  const [include, setInclude] = useState<LoomBriefExportInclude>({ ...DEFAULT_LOOM_BRIEF_EXPORT_INCLUDE });
  const [format, setFormat] = useState<LoomBriefExportFormat>("markdown");
  const [result, setResult] = useState<LoomBriefExportResult | null>(null);

  useEffect(() => {
    if (!scope) {
      setPreview(null);
      setResult(null);
      return;
    }
    let active = true;
    setLoading(true);
    setResult(null);
    setInclude({ ...DEFAULT_LOOM_BRIEF_EXPORT_INCLUDE });
    void client.loom2.core
      .previewBriefExport({ scope })
      .then((res) => {
        if (active) setPreview(res);
      })
      .catch((err) => {
        if (active) {
          setPreview({
            ok: false,
            error: err instanceof Error ? err.message : "加载导出预览失败",
            reason: "unavailable",
          });
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [client.loom2.core, scope]);

  useEffect(() => {
    if (!scope) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !exporting) {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [exporting, onClose, scope]);

  if (!scope) return null;

  const canExport =
    Boolean(preview?.ok) &&
    !loading &&
    !exporting &&
    ((include.body && (preview?.ok ? preview.counts.body > 0 : false)) ||
      (include.tables && (preview?.ok ? preview.counts.tables > 0 : false)) ||
      (include.artifacts && (preview?.ok ? preview.counts.artifacts > 0 : false)) ||
      (include.charts && (preview?.ok ? preview.counts.charts > 0 : false)) ||
      (include.events && (preview?.ok ? preview.counts.events > 0 : false)) ||
      (include.sources && (preview?.ok ? preview.counts.sources > 0 : false)) ||
      (include.replyDrafts && (preview?.ok ? preview.counts.replyDrafts > 0 : false)));

  async function handleExport() {
    if (!scope || !preview?.ok || !canExport) return;
    setExporting(true);
    setResult(null);
    try {
      const res = await client.loom2.core.exportBrief({
        scope,
        versionDigest: preview.versionDigest,
        format,
        include,
      });
      if (res.status === "canceled") return;
      setResult(res);
    } catch (err) {
      setResult({
        status: "failed",
        format,
        isCompiledDaily: preview.isCompiledDaily,
        writtenFiles: [],
        failedItems: [],
        unverifiedItems: [],
        error: err instanceof Error ? err.message : "导出失败",
      });
    } finally {
      setExporting(false);
    }
  }

  const toggle = (key: keyof LoomBriefExportInclude) =>
    setInclude((prev) => ({ ...prev, [key]: !prev[key] }));

  return (
    <div
      className={styles.backdrop}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !exporting) onClose();
      }}
    >
      <div className={styles.dialog} role="dialog" aria-modal="true" aria-label="导出已有成果">
        <header className={styles.head}>
          <div className={styles.titleWrap}>
            <FileDown size={16} aria-hidden="true" />
            <h2 className={styles.title}>
              {preview?.ok
                ? preview.title
                : scope.mode === "brief"
                  ? t("export.brief")
                  : scope.mode === "compiled_daily"
                    ? t("export.compile")
                    : t("export.turn")}
            </h2>
            {preview?.ok && preview.isCompiledDaily && <span className={styles.compiledTag}>汇编</span>}
          </div>
          <button
            type="button"
            className={styles.closeBtn}
            aria-label="关闭导出窗口"
            disabled={exporting}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </header>

        <div className={styles.body}>
          {loading && <div className={styles.notice}>正在离线核对当前获准内容（零模型调用）…</div>}

          {!loading && preview && !preview.ok && (
            <div className={styles.notice} role="alert">
              <span className={styles.noticeTitle}>
                <AlertTriangle size={14} aria-hidden="true" />
                <span>{preview.error}</span>
              </span>
            </div>
          )}

          {!loading && preview?.ok && (
            <>
              {preview.isCompiledDaily && (
                <div className={styles.notice}>
                  <span className={styles.noticeTitle}>按时间顺序离线汇编</span>
                  <span>
                    当日未找到现成每日简报，已将 {preview.counts.turns}{" "}
                    条可见记录按时间汇编，不会调用模型改写。
                  </span>
                </div>
              )}

              {preview.sensitiveNotices.length > 0 && (
                <div className={styles.notice} role="note">
                  <span className={styles.noticeTitle}>
                    <ShieldAlert size={14} aria-hidden="true" />
                    <span>敏感信息提示（与正文隔离，不写入导出文件）</span>
                  </span>
                  {preview.sensitiveNotices.map((notice) => (
                    <span key={notice}>{notice}</span>
                  ))}
                </div>
              )}

              {preview.redactedCredentialsCount > 0 && (
                <div className={styles.notice}>
                  <span>
                    已自动过滤 {preview.redactedCredentialsCount} 处潜在密钥或凭据片段，不会写入导出文件。
                  </span>
                </div>
              )}

              <div>
                <div className={styles.sectionTitle}>选择导出内容</div>
                <div className={styles.checkGrid}>
                  <label
                    className={`${styles.checkItem}${preview.counts.body === 0 ? ` ${styles.checkItemDisabled}` : ""}`}
                  >
                    <input
                      type="checkbox"
                      checked={include.body && preview.counts.body > 0}
                      disabled={preview.counts.body === 0}
                      onChange={() => toggle("body")}
                    />
                    <span>正文内容（{preview.counts.body}）</span>
                  </label>
                  <label
                    className={`${styles.checkItem}${preview.counts.tables === 0 ? ` ${styles.checkItemDisabled}` : ""}`}
                  >
                    <input
                      type="checkbox"
                      checked={include.tables && preview.counts.tables > 0}
                      disabled={preview.counts.tables === 0}
                      onChange={() => toggle("tables")}
                    />
                    <span>表格（{preview.counts.tables}）</span>
                  </label>
                  <label
                    className={`${styles.checkItem}${preview.counts.artifacts === 0 ? ` ${styles.checkItemDisabled}` : ""}`}
                  >
                    <input
                      type="checkbox"
                      checked={include.artifacts && preview.counts.artifacts > 0}
                      disabled={preview.counts.artifacts === 0}
                      onChange={() => toggle("artifacts")}
                    />
                    <span>文稿成果（{preview.counts.artifacts}）</span>
                  </label>
                  <label
                    className={`${styles.checkItem}${preview.counts.charts === 0 ? ` ${styles.checkItemDisabled}` : ""}`}
                  >
                    <input
                      type="checkbox"
                      checked={include.charts && preview.counts.charts > 0}
                      disabled={preview.counts.charts === 0}
                      onChange={() => toggle("charts")}
                    />
                    <span>图表（{preview.counts.charts}）</span>
                  </label>
                  <label
                    className={`${styles.checkItem}${preview.counts.events === 0 ? ` ${styles.checkItemDisabled}` : ""}`}
                  >
                    <input
                      type="checkbox"
                      checked={include.events && preview.counts.events > 0}
                      disabled={preview.counts.events === 0}
                      onChange={() => toggle("events")}
                    />
                    <span>日程（{preview.counts.events}）</span>
                  </label>
                  <label
                    className={`${styles.checkItem}${preview.counts.sources === 0 ? ` ${styles.checkItemDisabled}` : ""}`}
                  >
                    <input
                      type="checkbox"
                      checked={include.sources && preview.counts.sources > 0}
                      disabled={preview.counts.sources === 0}
                      onChange={() => toggle("sources")}
                    />
                    <span>依据来源（{preview.counts.sources}）</span>
                  </label>
                  <label
                    className={`${styles.checkItem}${preview.counts.replyDrafts === 0 ? ` ${styles.checkItemDisabled}` : ""}`}
                  >
                    <input
                      type="checkbox"
                      checked={include.replyDrafts && preview.counts.replyDrafts > 0}
                      disabled={preview.counts.replyDrafts === 0}
                      onChange={() => toggle("replyDrafts")}
                    />
                    <span>回信草稿（{preview.counts.replyDrafts}）</span>
                    <span className={styles.draftBadge}>{t("export.unsentDraft")}</span>
                  </label>
                </div>
              </div>

              <div>
                <div className={styles.sectionTitle}>选择导出格式</div>
                <div className={styles.formatRow} role="radiogroup" aria-label="导出格式">
                  {FORMAT_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={format === opt.id}
                      className={`${styles.formatBtn}${format === opt.id ? ` ${styles.formatBtnActive}` : ""}`}
                      onClick={() => setFormat(opt.id)}
                    >
                      <span className={styles.formatName}>{opt.name}</span>
                      <span className={styles.formatDesc}>{opt.desc}</span>
                    </button>
                  ))}
                </div>
              </div>
            </>
          )}

          {result && (
            <div className={styles.resultBox} role={result.status === "written" ? "status" : "alert"}>
              <span className={styles.noticeTitle}>
                {result.status === "written" ? (
                  <CheckCircle2 size={14} aria-hidden="true" />
                ) : (
                  <AlertTriangle size={14} aria-hidden="true" />
                )}
                <span>
                  {result.status === "written"
                    ? `已完成导出（共 ${result.writtenFiles.length} 个文件，已登记防回流标识）`
                    : result.status === "partial"
                      ? result.error || "部分文件已写入，请逐项核对以下清单"
                      : result.error || "导出失败"}
                </span>
              </span>
              {result.writtenFiles.length > 0 && (
                <ul className={styles.resultList}>
                  {result.writtenFiles.map((file) => (
                    <li key={file.relativePath}>已生成：{file.relativePath}</li>
                  ))}
                </ul>
              )}
              {result.failedItems.length > 0 && (
                <ul className={styles.resultList}>
                  {result.failedItems.map((item, idx) => (
                    <li key={`fail-${idx}`}>
                      未写入：{item.label}（{item.issue}）
                    </li>
                  ))}
                </ul>
              )}
              {result.unverifiedItems.length > 0 && (
                <ul className={styles.resultList}>
                  {result.unverifiedItems.map((item, idx) => (
                    <li key={`unv-${idx}`}>待核对：{item.file || item.label}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>

        <footer className={styles.foot}>
          <span className={styles.footHint}>
            {compileDateFallback && scope.mode === "turn" && onSwitchScope ? (
              <button
                type="button"
                className={styles.btn}
                disabled={exporting}
                onClick={() =>
                  onSwitchScope({ mode: "compiled_daily", date: compileDateFallback, domain: "all" })
                }
              >
                按当日记录汇编导出
              </button>
            ) : (
              "离线生成，不调用模型，不覆盖同名文件"
            )}
          </span>
          <div className={styles.footActions}>
            <button type="button" className={styles.btn} disabled={exporting} onClick={onClose}>
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              disabled={!canExport}
              onClick={() => void handleExport()}
            >
              {exporting ? "正在导出…" : "选择文件夹并导出"}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
