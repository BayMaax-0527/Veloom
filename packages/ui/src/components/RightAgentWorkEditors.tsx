import { formatLocaleDateTime } from "@veloom/shared/I18n.js";
import type {
  LiteCitation,
  LiteFactView,
  LiteFilePlan,
  LiteReplyDraft,
  LiteWorkView,
} from "@veloom/shared/LoomLite";
import { Clock3 } from "lucide-react";
import { useEffect, useState } from "react";
import type { AgentController } from "../app/UseProactiveAgent.js";
import { Button } from "../primitives/Button.js";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../primitives/Dialog.js";
import { Input } from "../primitives/Input.js";
import { MarkdownEditor } from "./LazyMarkdownEditor.js";
import { isValidMailAddress, MailAttachmentPicker, MailCcEditor } from "./MailDraftExtras.js";
import { MarkdownView } from "./MarkdownView.js";
import styles from "./ProactiveAgentView.module.css";

export const workDateFormatter = {
  format: (value: Date | number) =>
    formatLocaleDateTime(value, {
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }),
};

const localInput = (at?: number) =>
  at == null ? "" : new Date(at - new Date(at).getTimezoneOffset() * 60000).toISOString().slice(0, 16);

export type QuickPresetId = "today_evening" | "tomorrow_morning" | "friday_evening" | "next_monday";

export function computeRelativePresetAt(preset: QuickPresetId, baseMs = Date.now()): number {
  const base = new Date(baseMs);
  const d = new Date(base.getFullYear(), base.getMonth(), base.getDate());
  if (preset === "today_evening") {
    d.setHours(18, 0, 0, 0);
    if (d.getTime() <= baseMs) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  if (preset === "tomorrow_morning") {
    d.setDate(d.getDate() + 1);
    d.setHours(9, 30, 0, 0);
    return d.getTime();
  }
  if (preset === "friday_evening") {
    const day = d.getDay();
    const offset = day <= 5 ? 5 - day : 6;
    d.setDate(d.getDate() + offset);
    d.setHours(18, 0, 0, 0);
    if (d.getTime() <= baseMs) d.setDate(d.getDate() + 7);
    return d.getTime();
  }
  const day = d.getDay();
  const offset = day === 0 ? 1 : 8 - day;
  d.setDate(d.getDate() + offset);
  d.setHours(9, 30, 0, 0);
  return d.getTime();
}

const presetIds: QuickPresetId[] = ["today_evening", "tomorrow_morning", "friday_evening", "next_monday"];

export function duePresets(now: number) {
  const midnight = new Date(now);
  midnight.setHours(24, 0, 0, 0);
  const dayAfter = new Date(midnight);
  dayAfter.setDate(midnight.getDate() + 1);
  const seen = new Set<number>();
  return presetIds.flatMap((id) => {
    const at = computeRelativePresetAt(id, now);
    if (seen.has(at)) return [];
    seen.add(at);
    const date = new Date(at);
    const day =
      at < +midnight
        ? "今天"
        : at < +dayAfter
          ? "明天"
          : (id === "friday_evening" ? "周五" : "周一") + " " + (date.getMonth() + 1) + "/" + date.getDate();
    return [{ id, at, label: day + " " + localInput(at).slice(-5) }];
  });
}

export function DuePresetButtons({
  disabled,
  onSelect,
}: {
  disabled?: boolean;
  onSelect: (at: number) => void;
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const refresh = () => setNow(Date.now());
    const boundary = new Date(now);
    boundary.setHours(boundary.getHours() < 18 ? 18 : 24, 0, 0, 0);
    const timer = window.setTimeout(refresh, Math.max(1, +boundary - Date.now() + 1));
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [now]);
  return duePresets(now).map(({ id, at, label }) => (
    <button
      key={id}
      type="button"
      className={styles.presetChip}
      disabled={disabled}
      onClick={() => {
        const current = Date.now();
        // After sleep never apply a different day than the one still on screen.
        if (computeRelativePresetAt(id, current) !== at) return setNow(current);
        onSelect(at);
      }}
    >
      <Clock3 size={12} />
      {label}
    </button>
  ));
}

export type WorkProduct = LiteReplyDraft | LiteFilePlan;
export type WorkProductEdit = {
  cardId: string;
  product: WorkProduct | { id: string; revision: number; content: string };
};

export function ProductEditDialog({
  agent,
  edit,
  close,
}: {
  agent: AgentController;
  edit: WorkProductEdit;
  close(): void;
}) {
  const draft = "bodyText" in edit.product ? edit.product : undefined;
  const initial =
    "bodyText" in edit.product
      ? edit.product.bodyText
      : "content" in edit.product
        ? edit.product.content
        : edit.product.intent.op === "replace_text"
          ? edit.product.intent.after
          : "";
  const initialSubject = draft?.subject ?? "";
  const initialCc = draft?.cc ?? [];
  const initialAttachmentRefs = draft?.attachmentRefs ?? [];
  const initialTaskAssignee = draft?.taskMeta?.assignee ?? "";
  const initialTaskDueAt = draft?.taskMeta?.dueAt ?? "";
  const initialTaskList = draft?.taskMeta?.tasklist ?? "";
  const isEmailDraft = draft?.channel === "email";
  const isPluginTaskDraft =
    draft?.channel === "plugin" &&
    (draft.pluginActionName === "create_task" || draft.pluginActionName === "create_todo");
  const [text, setText] = useState(initial);
  const [subject, setSubject] = useState(initialSubject);
  const [cc, setCc] = useState<string[]>(initialCc);
  const [pendingCcText, setPendingCcText] = useState("");
  const [ccSaveError, setCcSaveError] = useState("");
  const [attachmentRefs, setAttachmentRefs] = useState<string[]>(initialAttachmentRefs);
  const [taskAssignee, setTaskAssignee] = useState(initialTaskAssignee);
  const [taskDueAt, setTaskDueAt] = useState(initialTaskDueAt);
  const [taskListName, setTaskListName] = useState(initialTaskList);
  const [saving, setSaving] = useState(false);
  const title = draft ? "编辑回信" : "content" in edit.product ? "编辑文档" : "编辑修订内容";
  const ccDirty =
    isEmailDraft && (JSON.stringify(cc) !== JSON.stringify(initialCc) || Boolean(pendingCcText.trim()));
  const attDirty = isEmailDraft && JSON.stringify(attachmentRefs) !== JSON.stringify(initialAttachmentRefs);
  const taskMetaDirty =
    isPluginTaskDraft &&
    (taskAssignee.trim() !== initialTaskAssignee ||
      taskDueAt.trim() !== initialTaskDueAt ||
      taskListName.trim() !== initialTaskList);
  const dirty =
    text !== initial || (!!draft && subject !== initialSubject) || ccDirty || attDirty || taskMetaDirty;
  const canSave =
    dirty &&
    (draft
      ? Boolean(text.trim()) && (draft.channel !== "email" || Boolean(subject.trim()))
      : "content" in edit.product
        ? Boolean(text.trim())
        : true);
  const draftDomain = agent.card?.domain ?? agent.focusedDomain ?? "work";
  async function save() {
    if (saving || !canSave) return false;
    let finalCc = cc;
    if (isEmailDraft && pendingCcText.trim()) {
      const parts = pendingCcText
        .split(/[,，;\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const primaryLower = draft?.recipient?.trim().toLowerCase() ?? "";
      const seen = new Set(cc.map((s) => s.toLowerCase()));
      const merged = [...cc];
      for (const addr of parts) {
        if (!isValidMailAddress(addr)) {
          setCcSaveError(`抄送邮箱格式无效：${addr}`);
          return false;
        }
        const lower = addr.toLowerCase();
        if (primaryLower && lower === primaryLower) {
          setCcSaveError("抄送地址不能与主收件人重复");
          return false;
        }
        if (!seen.has(lower)) {
          seen.add(lower);
          merged.push(addr);
        }
      }
      if (merged.length > 10) {
        setCcSaveError("抄送人数最多 10 人");
        return false;
      }
      finalCc = merged;
      setCc(merged);
      setPendingCcText("");
    }
    setCcSaveError("");
    setSaving(true);
    const saved = await agent.run({
      op: "edit",
      cardId: edit.cardId,
      productId: edit.product.id,
      revision: edit.product.revision,
      bodyText: text,
      subject: draft ? subject : undefined,
      ...(ccDirty ? { cc: finalCc } : {}),
      ...(attDirty ? { attachmentRefs } : {}),
      ...(taskMetaDirty
        ? {
            taskMeta: {
              ...(taskAssignee.trim() ? { assignee: taskAssignee.trim() } : {}),
              ...(taskDueAt.trim() ? { dueAt: taskDueAt.trim() } : {}),
              ...(taskListName.trim() ? { tasklist: taskListName.trim() } : {}),
            },
          }
        : {}),
    });
    setSaving(false);
    if (saved) close();
    return saved;
  }
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !saving && !dirty) close();
      }}
    >
      <DialogContent size="lg">
        <DialogHeader showClose={!saving && !dirty}>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>仅保存草稿，实际执行需要另行确认。</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <div className={styles.stack}>
            {draft && (
              <label className={styles.fieldLabel} htmlFor="agent-subject">
                主题
                <Input id="agent-subject" value={subject} onChange={(e) => setSubject(e.target.value)} />
              </label>
            )}
            {isEmailDraft && (
              <>
                <MailCcEditor
                  value={cc}
                  primaryRecipient={draft.recipient}
                  disabled={saving}
                  onChange={setCc}
                  onPendingChange={(pending) => {
                    setPendingCcText(pending);
                    if (ccSaveError) setCcSaveError("");
                  }}
                />
                {ccSaveError && (
                  <div role="alert" className={styles.warning}>
                    {ccSaveError}
                  </div>
                )}
                <MailAttachmentPicker
                  domain={draftDomain}
                  selectedIds={attachmentRefs}
                  disabled={saving}
                  onChange={setAttachmentRefs}
                />
              </>
            )}
            {isPluginTaskDraft && (
              <div className={styles.stack}>
                <label className={styles.fieldLabel} htmlFor="agent-task-assignee">
                  负责人 ID（可选）
                  <Input
                    id="agent-task-assignee"
                    placeholder="例如：ou_xxx"
                    value={taskAssignee}
                    disabled={saving}
                    onChange={(e) => setTaskAssignee(e.target.value)}
                  />
                </label>
                <label className={styles.fieldLabel} htmlFor="agent-task-due">
                  截止时间（可选）
                  <Input
                    id="agent-task-due"
                    placeholder="例如：2026-12-30T18:00:00+08:00"
                    value={taskDueAt}
                    disabled={saving}
                    onChange={(e) => setTaskDueAt(e.target.value)}
                  />
                </label>
                <label className={styles.fieldLabel} htmlFor="agent-task-list">
                  目标任务清单（可选）
                  <Input
                    id="agent-task-list"
                    placeholder="任务清单 ID 或名称"
                    value={taskListName}
                    disabled={saving}
                    onChange={(e) => setTaskListName(e.target.value)}
                  />
                </label>
              </div>
            )}
            <div className={styles.editor}>
              <MarkdownEditor
                compact
                initialMode="edit"
                value={initial}
                documentTitle={title}
                managed={{
                  manualSave: true,
                  id: edit.cardId + ":" + edit.product.id,
                  dirty,
                  saving,
                  change: setText,
                  flush: save,
                  actions: [],
                  titleInput: null,
                  preview: (body) => <MarkdownView passive content={body} />,
                }}
              />
            </div>
            {agent.error && (
              <div role="alert" className={styles.warning}>
                {agent.error}
              </div>
            )}
          </div>
        </DialogBody>
        <DialogFooter>
          <Button onClick={close} disabled={saving}>
            取消
          </Button>
          <Button variant="primary" onClick={() => void save()} loading={saving} disabled={!canSave}>
            保存
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function InlineWorkEditor({
  agent,
  work,
  close,
}: {
  agent: AgentController;
  work: LiteWorkView;
  close(): void;
}) {
  const initialWhen = localInput(work.dueAt);
  const [text, setText] = useState(work.title);
  const [when, setWhen] = useState(initialWhen);
  const [saving, setSaving] = useState(false);
  const dirty = text !== work.title || when !== initialWhen;
  async function save() {
    if (saving || !dirty || !text.trim()) return;
    setSaving(true);
    const at = when ? new Date(when).getTime() : undefined;
    const saved = await agent.run({
      op: "update",
      workId: work.id,
      revision: work.revision,
      title: text.trim(),
      ...(when !== initialWhen ? { dueAt: at ?? null } : {}),
    });
    setSaving(false);
    if (saved) close();
  }
  return (
    <div className={styles.inlineCard} role="group" aria-label="编辑工作">
      <label className={styles.fieldLabel} htmlFor="agent-title">
        工作内容
        <Input
          id="agent-title"
          aria-label="工作内容"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      </label>
      <label className={styles.fieldLabel} htmlFor="agent-date">
        截止时间（可选）
        <Input id="agent-date" type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} />
      </label>
      <div className={styles.presetRow} role="group" aria-label="快捷截止时间">
        <DuePresetButtons disabled={saving} onSelect={(at) => setWhen(localInput(at))} />
        {when && (
          <button type="button" className={styles.presetChip} onClick={() => setWhen("")}>
            清除截止期
          </button>
        )}
      </div>
      <div className={styles.controls}>
        <Button size="sm" onClick={close} disabled={saving}>
          取消
        </Button>
        <Button
          size="sm"
          variant="primary"
          loading={saving}
          disabled={!dirty || !text.trim()}
          onClick={() => void save()}
        >
          保存
        </Button>
      </div>
    </div>
  );
}

export function InlineFactEditor({
  agent,
  fact,
  close,
}: {
  agent: AgentController;
  fact: LiteFactView;
  close(): void;
}) {
  const [text, setText] = useState(fact.text);
  const [when, setWhen] = useState("");
  const [saving, setSaving] = useState(false);
  const dirty = text !== fact.text || Boolean(when);
  async function save() {
    if (saving || !dirty || !text.trim()) return;
    setSaving(true);
    const at = when ? new Date(when).getTime() : undefined;
    const saved = await agent.run({
      op: "correct",
      factId: fact.id,
      text: text.trim(),
      validFrom: at,
    });
    setSaving(false);
    if (saved) close();
  }
  return (
    <div className={styles.inlineCard} role="group" aria-label="更正记忆">
      <textarea
        aria-label="更正内容"
        className={styles.note}
        rows={4}
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      <label className={styles.fieldLabel} htmlFor={"fact-date-" + fact.id}>
        生效时间（可选）
        <Input
          id={"fact-date-" + fact.id}
          type="datetime-local"
          value={when}
          onChange={(e) => setWhen(e.target.value)}
        />
      </label>
      <div className={styles.controls}>
        <Button size="sm" onClick={close} disabled={saving}>
          取消
        </Button>
        <Button
          size="sm"
          variant="primary"
          loading={saving}
          disabled={!dirty || !text.trim()}
          onClick={() => void save()}
        >
          保存
        </Button>
      </div>
    </div>
  );
}

export function WorkSources({ list }: { list: LiteCitation[] }) {
  const [chosen, setOpen] = useState<LiteCitation>();
  const open =
    chosen &&
    list.find(
      (r) => r.originalId === chosen.originalId && r.quote === chosen.quote && r.text === chosen.text
    );
  const index = open?.quote && open.text ? open.text.indexOf(open.quote) : -1;
  return (
    <>
      {list.map((c, i) => (
        <blockquote key={c.originalId + ":" + i} className={styles.source}>
          <div className={styles.meta}>
            {c.title || "原始记录"}
            {c.at && <time>{workDateFormatter.format(c.at)}</time>}
          </div>
          {c.quote && <div>{c.quote}</div>}
          {c.text && (
            <Button size="sm" variant="ghost" onClick={() => setOpen(c)}>
              查看原文
            </Button>
          )}
        </blockquote>
      ))}
      {open && (
        <Dialog open onOpenChange={() => setOpen(undefined)}>
          <DialogContent size="lg">
            <DialogHeader>
              <DialogTitle>{open.title || "原始记录"}</DialogTitle>
              <DialogDescription>
                {open.at ? workDateFormatter.format(open.at) : "原文依据"}
              </DialogDescription>
            </DialogHeader>
            <DialogBody>
              <div className={styles.copy}>
                {open.quote && index >= 0 ? (
                  <>
                    {open.text?.slice(0, index)}
                    <mark>{open.quote}</mark>
                    {open.text?.slice(index + open.quote.length)}
                  </>
                ) : (
                  open.text
                )}
              </div>
            </DialogBody>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
