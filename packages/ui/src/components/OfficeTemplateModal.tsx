import React, { useEffect, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { FileText, Sparkles } from "lucide-react";
import type { FileEntry, OfficeTemplateItem, ProjectRecord } from "../../../shared/src/Types.js";

interface OfficeTemplateModalProps {
  open: boolean;
  mode: "create" | "draft";
  project: ProjectRecord;
  currentDir: string | null;
  selectedFiles?: FileEntry[];
  onClose: () => void;
  onCreateFile: (template: OfficeTemplateItem, fileName: string) => Promise<void>;
  onDraftWithTemplate: (template: OfficeTemplateItem) => void;
}

export function OfficeTemplateModal({
  open,
  mode,
  project,
  currentDir,
  selectedFiles = [],
  onClose,
  onCreateFile,
  onDraftWithTemplate,
}: OfficeTemplateModalProps) {
  const [templates, setTemplates] = useState<OfficeTemplateItem[]>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  const [fileName, setFileName] = useState("");
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setFileName("");
    void window.veloom.files
      .listOfficeTemplates(project.path)
      .then((list) => {
        if (cancelled) return;
        setTemplates(list);
        if (list.length > 0) setSelectedId((prev) => (list.some((item) => item.id === prev) ? prev : list[0].id));
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, project.path]);

  const activeTemplate = templates.find((item) => item.id === selectedId) ?? templates[0] ?? null;

  async function handleConfirm() {
    if (!activeTemplate) return;
    setError(null);
    if (mode === "draft") {
      onDraftWithTemplate(activeTemplate);
      onClose();
      return;
    }
    setSubmitting(true);
    try {
      await onCreateFile(activeTemplate, fileName.trim());
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={(next) => !next && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="vl-dialog-overlay" />
        <Dialog.Content className="vl-dialog-content vl-office-modal">
          <Dialog.Title className="vl-dialog-title">
            {mode === "create" ? "从办公模板新建文档" : "按办公模板结合所选资料起草"}
          </Dialog.Title>
          <Dialog.Description className="vl-dialog-desc">
            {mode === "create"
              ? `选择内置或空间自定义模板（.veloom/templates），快速生成结构化办公底稿到 ${currentDir ? currentDir.replace(project.path, project.name) : project.name}。`
              : `将结合以下 ${selectedFiles.length} 份参考文件，按所选模板结构在对话中直接起草并可导出 Word (.docx) / PPT (.pptx)。`}
          </Dialog.Description>

          {mode === "draft" && selectedFiles.length > 0 && (
            <div className="vl-office-file-pills" aria-label="已选参考资料">
              {selectedFiles.slice(0, 12).map((entry) => (
                <span className="vl-office-file-pill" key={entry.path}>
                  {entry.name}
                </span>
              ))}
              {selectedFiles.length > 12 && (
                <span className="vl-office-file-pill">+{selectedFiles.length - 12} 份</span>
              )}
            </div>
          )}

          {loading ? (
            <div className="space-empty">正在读取模板库…</div>
          ) : (
            <div className="vl-office-tpl-layout">
              <div className="vl-office-tpl-list" role="listbox" aria-label="办公模板列表">
                {templates.map((tpl) => {
                  const isActive = activeTemplate?.id === tpl.id;
                  return (
                    <button
                      key={tpl.id}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      className={`vl-office-tpl-card ${isActive ? "active" : ""}`}
                      onClick={() => setSelectedId(tpl.id)}
                    >
                      <div className="vl-office-tpl-card-head">
                        <span>{tpl.name}</span>
                        <span className="vl-office-tpl-badge">{tpl.builtin ? tpl.category : "自定义"}</span>
                      </div>
                      <div className="vl-office-tpl-desc">{tpl.description}</div>
                    </button>
                  );
                })}
              </div>

              <div className="vl-office-tpl-preview">
                <div className="vl-office-tpl-preview-head">
                  <span>{activeTemplate ? `${activeTemplate.name} · 模板结构预览` : "未选择模板"}</span>
                  {activeTemplate?.relativePath && <span>{activeTemplate.relativePath}</span>}
                </div>
                <pre className="vl-office-tpl-preview-body">{activeTemplate?.content ?? ""}</pre>
              </div>
            </div>
          )}

          {mode === "create" && (
            <input
              className="text-input"
              placeholder={activeTemplate ? `文件名（留空默认为：${activeTemplate.name}.md）` : "输入文档名称"}
              value={fileName}
              onChange={(event) => setFileName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && activeTemplate && !submitting) void handleConfirm();
              }}
            />
          )}

          {error && (
            <div className="error-banner" role="alert">
              {error}
            </div>
          )}

          <div className="vl-dialog-footer">
            <button type="button" className="btn-ghost" disabled={submitting} onClick={onClose}>
              取消
            </button>
            <button
              type="button"
              className="btn-primary"
              disabled={!activeTemplate || submitting}
              onClick={() => void handleConfirm()}
            >
              {mode === "create" ? (
                <>
                  <FileText size={14} />
                  {submitting ? "正在创建…" : "创建文档"}
                </>
              ) : (
                <>
                  <Sparkles size={14} />
                  发送给 AI 起草
                </>
              )}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
