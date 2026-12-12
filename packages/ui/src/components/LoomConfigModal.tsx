import React, { useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { Folder, Inbox, Mail, X } from "lucide-react";
import { GLOBAL_LOOM_ID } from "../../../shared/src/LoomTypes.js";
import type { CoreSelection, CoreState } from "../../../shared/src/LoomCoreTypes.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { saveBeforeLoomScopeChange } from "./LoomEditorSaves.js";
import { QuickInboxHistoryCard } from "./QuickInboxHistoryCard.js";

type Section = "sources" | "records";
interface Props {
  state: CoreState;
  section: Section;
  date?: string;
  refreshSignal: number;
  onSaved(): Promise<void>;
  close(): void;
}

function select(items: string[], id: string, included: boolean) {
  return included ? [...new Set([...items, id])] : items.filter(x => x !== id);
}

export function LoomConfigModal({ state, section, date, refreshSignal, onSaved, close }: Props) {
  const [options] = useState(state.options);
  const [form, setForm] = useState(options.selection);
  const [tab, setTab] = useState(section);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const patch = (value: Partial<CoreSelection>) => setForm(old => ({ ...old, ...value }));
  const projects = options.projects;
  const mail = options.mail;
  const selected = form.projectIds.filter(id => projects.some(item => item.id === id));
  const accounts = form.mailIds.filter(id => mail.some(item => item.id === id && !item.unavailable));
  const lost = selected.length !== form.projectIds.length || accounts.length !== form.mailIds.length;

  async function save() {
    setSaving(true);
    setError("");
    try {
      if (!(await saveBeforeLoomScopeChange())) {
        setError("有编辑尚未保存。请先核对脉络或对话右栏中的输入。");
        return;
      }
      await window.veloom.loom2.core.configure({
        ...form, projectIds: selected, mailIds: accounts,
        personalProjectIds: form.personalProjectIds?.filter(id => selected.includes(id)),
      }, options.revision);
      await onSaved();
      close();
    } catch (e) { setError(formatIpcError(e, "未能保存，请核对来源")); }
    finally { setSaving(false); }
  }

  return <Dialog.Root open onOpenChange={open => { if (!open && !saving) close(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="lc-shade" />
      <Dialog.Content className="lc lc-modal" aria-describedby={undefined}>
        <div className="lc-bar">
          <Dialog.Title>脉络设置</Dialog.Title>
          <Dialog.Close asChild><button className="lc-icon" aria-label="关闭设置"><X size={17}/></button></Dialog.Close>
        </div>
        <div className="lc-tabs">
          <button aria-pressed={tab === "sources"} onClick={() => setTab("sources")}>身份与范围</button>
          <button aria-pressed={tab === "records"} onClick={() => setTab("records")}>收集记录</button>
        </div>
        <div className="lc-settings">
          {tab === "records" ? <QuickInboxHistoryCard projectId={GLOBAL_LOOM_ID} requestedDate={date} refreshSignal={refreshSignal} /> : <>
            <div className="lc-pair">
              <label>我的姓名<input placeholder="材料中如何称呼你" maxLength={80} value={form.name}
                onChange={e => patch({ name: e.target.value })}/></label>
              <label>职责<input placeholder="例如，项目负责人" maxLength={180} value={form.role}
                onChange={e => patch({ role: e.target.value })}/></label>
            </div>
            <label>需要遵守的规则<textarea placeholder="例如，实名名册不发群" rows={2} maxLength={2000} value={form.rules}
              onChange={e => patch({ rules: e.target.value })}/></label>
            <h3>允许读取</h3>
            <p className="lc-secondary">点击更新时，近 7 天深入整理，再往前至 30 天了解概况。工作与个人分开归纳。取消勾选并保存后，相关判断和预览随即停用。</p>
            <h4><Folder size={15}/>工作区</h4>
            <p className="lc-secondary">读取选定目录内的 Markdown、纯文本和表格文本。跳过链接、隐藏目录和备份。</p>
            {!projects.length && <small>还没有可选的工作区，请先在空间中打开一个文件夹。</small>}
            {projects.map(p => <div key={p.id} className="lc-check">
              <label title={p.path}><input type="checkbox" checked={selected.includes(p.id)} onChange={e => patch({
                projectIds: select(form.projectIds, p.id, e.target.checked),
                personalProjectIds: !e.target.checked ? select(form.personalProjectIds ?? [], p.id, false) : form.personalProjectIds,
              })}/><span>{p.name}<small>{p.path}</small></span></label>
              {selected.includes(p.id) && <select aria-label={p.name + "归属"} value={form.personalProjectIds?.includes(p.id) ? "personal" : "work"}
                onChange={e => patch({ personalProjectIds: select(form.personalProjectIds ?? [], p.id, e.target.value === "personal") })}>
                <option value="work">工作</option><option value="personal">个人</option>
              </select>}
            </div>)}
            <h4><Mail size={15}/>邮箱</h4>
            <p className="lc-secondary">只读收件箱和已发送。读取邮件时可能包含附件，仅归纳正文，不改变已读状态。</p>
            {!mail.length && <small>可在插件的邮箱设置里添加账户。</small>}
            {mail.map(m => <div className="lc-check" key={m.id}>
              <label><input type="checkbox" disabled={!!m.unavailable} checked={accounts.includes(m.id)} onChange={e => patch({
                mailIds: select(form.mailIds, m.id, e.target.checked),
              })}/><span>{m.name} · {m.email}{m.unavailable && <small>{m.unavailable}</small>}</span></label>
            </div>)}
            <h4><Inbox size={15}/>快速收集</h4>
            <div className="lc-check"><label><input type="checkbox" checked={form.captures}
              onChange={e => patch({ captures: e.target.checked })}/>工作和个人速记的文字</label></div>
            {options.scopeIssue && <div className="lc-alert">{options.scopeIssue}</div>}
            {lost && <div className="lc-alert">原有来源中有项目或账户已不可用。保存时将移除这些授权。</div>}
            <div className="lc-summary">
              <b>{options.model || "尚未选择模型"}</b>
              <p>更新会将选中的材料、你的身份和规则交给此模型。建议选择能准确引用原文、区分责任人并稳定返回结构化结果的模型。</p>
              {options.unavailable && <p>{options.unavailable}</p>}
            </div>
          </>}
        </div>
        {error && <div role="alert" className="lc-alert">{error}</div>}
        <div className="lc-footer">
          <button onClick={close} disabled={saving}>{tab === "records" ? "关闭" : "取消"}</button>
          {tab === "sources" && <button className="lc-primary" onClick={save} disabled={saving}>{saving ? "保存中" : "保存范围"}</button>}
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
