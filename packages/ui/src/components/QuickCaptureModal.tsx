import React, { useEffect, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { Inbox, Image as ImageIcon, MessageSquare, Sparkles, X } from "lucide-react";
import type { ProjectRecord, PromptAttachment } from "../../../shared/src/Types.js";

interface QuickCaptureModalProps {
  open: boolean;
  project: ProjectRecord | null;
  onClose: () => void;
  onPickProject: () => void;
  onSavedToInbox: (relativePath: string, triggerLoom: boolean) => void;
  onSendToChat: (text: string, attachment?: PromptAttachment) => void;
}

export function QuickCaptureModal({
  open,
  project,
  onClose,
  onPickProject,
  onSavedToInbox,
  onSendToChat,
}: QuickCaptureModalProps) {
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [url, setUrl] = useState("");
  const [image, setImage] = useState<{ fileName: string; mimeType: string; dataBase64: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
  }, [open]);

  function handlePaste(event: React.ClipboardEvent) {
    const items = event.clipboardData?.items;
    if (!items) return;
    for (const item of Array.from(items)) {
      if (item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (!file) continue;
        event.preventDefault();
        const reader = new FileReader();
        reader.onload = () => {
          const result = typeof reader.result === "string" ? reader.result : "";
          const base64 = result.includes(",") ? result.split(",")[1] : "";
          if (base64) {
            setImage({
              fileName: file.name || `screenshot-${Date.now()}.png`,
              mimeType: file.type || "image/png",
              dataBase64: base64,
            });
          }
        };
        reader.readAsDataURL(file);
        return;
      }
    }
  }

  async function saveToInbox(triggerLoom: boolean) {
    if (!project) {
      setError("请先选择一个本地项目空间");
      return;
    }
    if (!text.trim() && !url.trim() && !image) {
      setError("请输入灵感文字、链接或粘贴一张截图");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const res = await window.veloom.files.quickCaptureSave({
        projectRoot: project.path,
        projectId: project.id,
        title: title.trim() || undefined,
        text: text.trim() || undefined,
        url: url.trim() || undefined,
        image,
      });
      if (!res.ok || !res.relativePath) {
        setError(res.error || "保存速记失败");
        return;
      }
      setTitle("");
      setText("");
      setUrl("");
      setImage(null);
      onSavedToInbox(res.relativePath, triggerLoom);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  function handleSendDirect() {
    const combined = [title.trim() ? `【${title.trim()}】` : "", text.trim(), url.trim() ? `参考链接：${url.trim()}` : ""]
      .filter(Boolean)
      .join("\n\n");
    if (!combined && !image) {
      setError("请先输入要发送到对话的内容");
      return;
    }
    onSendToChat(combined, image ? {
      id: crypto.randomUUID(),
      kind: "image",
      name: image.fileName,
      mimeType: image.mimeType,
      dataBase64: image.dataBase64,
    } : undefined);
    setTitle("");
    setText("");
    setUrl("");
    setImage(null);
    onClose();
  }

  return (
    <Dialog.Root open={open} onOpenChange={(next) => !next && !saving && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="vl-dialog-overlay" />
        <Dialog.Content className="vl-dialog-content vl-office-modal" onPaste={handlePaste}>
          <Dialog.Title className="vl-dialog-title">快速收件箱 · 灵感与截图速记</Dialog.Title>
          <Dialog.Description className="vl-dialog-desc">
            随时记录想法、会议片段、网址或直接 ⌘V 粘贴截图，一键存入当前空间 _inbox/ 或交给脉络提炼待办。
          </Dialog.Description>

          {!project ? (
            <div className="vl-capture-empty">
              <span>当前尚未打开本地项目空间。</span>
              <button type="button" className="btn-primary" onClick={onPickProject}>
                选择项目文件夹
              </button>
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <input
                className="text-input"
                autoFocus
                placeholder="标题（可选，留空自动按时间与首行命名）"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
              <textarea
                className="lv2-textarea"
                rows={5}
                placeholder="输入想法、任务要点、会议摘录，或直接按 ⌘V / Ctrl+V 粘贴剪贴板截图…"
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                    e.preventDefault();
                    void saveToInbox(false);
                  }
                }}
              />
              <input
                className="text-input"
                type="url"
                placeholder="关联网页链接（可选，https://...）"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
              />

              {image ? (
                <div className="vl-capture-img-preview">
                  <img src={`data:${image.mimeType};base64,${image.dataBase64}`} alt={image.fileName} />
                  <div className="vl-capture-img-meta">
                    <span>
                      <ImageIcon size={13} style={{ verticalAlign: "middle", marginRight: 4 }} />
                      {image.fileName}
                    </span>
                    <button
                      type="button"
                      className="btn-ghost btn-sm"
                      onClick={() => setImage(null)}
                      aria-label="移除截图"
                    >
                      <X size={13} />
                      移除
                    </button>
                  </div>
                </div>
              ) : (
                <div className="vl-capture-hint">提示：聚焦输入框后可直接粘贴剪贴板截图，支持 ⌘+Enter 快速存入 _inbox/。</div>
              )}

              {error && (
                <div className="error-banner" role="alert">
                  {error}
                </div>
              )}

              <div className="vl-dialog-footer" style={{ justifyContent: "space-between" }}>
                <button type="button" className="btn-ghost" disabled={saving} onClick={handleSendDirect}>
                  <MessageSquare size={14} />
                  发往对话
                </button>
                <div style={{ display: "flex", gap: 8 }}>
                  <button type="button" className="btn-ghost" disabled={saving} onClick={onClose}>
                    取消
                  </button>
                  <button type="button" className="btn-ghost" disabled={saving} onClick={() => void saveToInbox(false)}>
                    <Inbox size={14} />
                    存入 _inbox/
                  </button>
                  <button type="button" className="btn-primary" disabled={saving} onClick={() => void saveToInbox(true)}>
                    <Sparkles size={14} />
                    {saving ? "保存中…" : "存入并提炼到脉络"}
                  </button>
                </div>
              </div>
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
