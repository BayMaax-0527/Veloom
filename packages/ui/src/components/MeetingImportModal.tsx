import React, { useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { FileText, Sparkles } from "lucide-react";

interface MeetingImportModalProps {
  open: boolean;
  projectId: string;
  onClose: () => void;
  onImported: (result: { relativePath: string; cycleTriggered: boolean }) => void;
}

export function MeetingImportModal({ open, projectId, onClose, onImported }: MeetingImportModalProps) {
  const [title, setTitle] = useState("");
  const [meetingDate, setMeetingDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [participants, setParticipants] = useState("");
  const [content, setContent] = useState("");
  const [triggerCycle, setTriggerCycle] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!content.trim()) {
      setError("请先粘贴会议纪要或逐字稿内容");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await window.veloom.loom2.importMeetingNote(projectId, {
        title: title.trim() || "会议纪要",
        meetingDate,
        participants: participants.trim() || undefined,
        content: content.trim(),
        triggerFastCycle: triggerCycle,
      });
      if (!res.ok || !res.relativePath) {
        setError(res.error || "导入失败");
        return;
      }
      setTitle("");
      setParticipants("");
      setContent("");
      onImported({ relativePath: res.relativePath, cycleTriggered: Boolean(res.cycleTriggered) });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={(next) => !next && !submitting && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="vl-dialog-overlay" />
        <Dialog.Content className="vl-dialog-content vl-office-modal">
          <Dialog.Title className="vl-dialog-title">导入会议纪要 / 逐字稿到脉络</Dialog.Title>
          <Dialog.Description className="vl-dialog-desc">
            自动存档为空间内的结构化会议记录（_meetings/），并由脉络提炼决议、行动项、负责人与截止时间进入待办中心。
          </Dialog.Description>
          <form style={{ display: "flex", flexDirection: "column", gap: 10 }} onSubmit={(e) => void handleSubmit(e)}>
            <div className="lv2-form-grid">
              <label className="lv2-field">
                <span>会议主题</span>
                <input
                  className="text-input"
                  autoFocus
                  placeholder="例如：Q2 客户续约复盘会"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </label>
              <label className="lv2-field">
                <span>会议日期</span>
                <input
                  className="text-input"
                  type="date"
                  value={meetingDate}
                  onChange={(e) => setMeetingDate(e.target.value)}
                />
              </label>
              <label className="lv2-field full">
                <span>参会人（可选）</span>
                <input
                  className="text-input"
                  placeholder="例如：张明、李华、王芳"
                  value={participants}
                  onChange={(e) => setParticipants(e.target.value)}
                />
              </label>
            </div>

            <label className="lv2-field">
              <span>会议纪要或逐字稿正文</span>
              <textarea
                className="lv2-textarea"
                rows={8}
                placeholder="直接粘贴会议纪要、语音转写文本或关键讨论记录…"
                value={content}
                onChange={(e) => setContent(e.target.value)}
              />
            </label>

            <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={triggerCycle}
                onChange={(e) => setTriggerCycle(e.target.checked)}
              />
              <span>保存后立即触发脉络快循环，自动抽取行动项与 DDL</span>
            </label>

            {error && (
              <div className="error-banner" role="alert">
                {error}
              </div>
            )}

            <div className="vl-dialog-footer">
              <button type="button" className="btn-ghost" disabled={submitting} onClick={onClose}>
                取消
              </button>
              <button type="submit" className="btn-primary" disabled={submitting || !content.trim()}>
                {triggerCycle ? <Sparkles size={14} /> : <FileText size={14} />}
                {submitting ? "正在导入并提炼…" : "保存并抽取行动项"}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
