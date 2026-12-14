import React, { useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { GLOBAL_LOOM_ID } from "../../../shared/src/LoomTypes.js";
import type { CoreSelection, CoreState, SourceOption } from "../../../shared/src/LoomCoreTypes.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { saveBeforeLoomScopeChange } from "./LoomEditorSaves.js";
import { QuickInboxHistoryCard } from "./QuickInboxHistoryCard.js";
import { CoreSettingsAutomation, CoreSettingsManage } from "./CoreSettingsManage.js";
import { CoreSettingsSources } from "./CoreSettingsSources.js";
import { sameScope, settingsForSave } from "./CoreSettingsScope.js";
import { pushFloatingToast } from "./FloatingToast.js";
import { CoreSettingsSection } from "./CoreSettingsSection.js";
import "./CoreSettings.css";

type Section = "sources" | "records" | "manage" | "updates";
const sections: [Section,string][] = [["sources","身份与范围"],["manage","来源管理"],["updates","更新与提醒"],["records","收集记录"]];
interface Props {
  state: CoreState;
  section: Section;
  diagnostics?: (dirty: boolean) => React.ReactNode;
  date?: string;
  refreshSignal: number;
  onSaved(): Promise<void>;
  close(): void;
}

export function LoomConfigModal({ state, section, date, refreshSignal, onSaved, close, diagnostics }: Props) {
  const [options] = useState(state.options);
  const [initial] = useState(() => ({ ...options.selection,
    paused: options.selection.paused ?? options.sources?.filter(s => s.paused).map(s => s.source) }));
  const [form, setForm] = useState<CoreSelection>(initial);
  const [tab, setTab] = useState(section);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const committing = useRef(false);
  const patch = (value: Partial<CoreSelection>) => setForm(old => ({ ...old, ...value }));
  const scope = { form,options,patch };
  const { next,lost } = settingsForSave(form,options);
  const dirty = !sameScope(initial,form);
  const stale = options.revision !== state.options.revision;
  const modelLabel = (provider?: string,model?: string) =>
    [options.engines?.find(e => e.id === provider)?.label, model === "default" ? "引擎默认模型" : model].filter(Boolean).join(" · ");

  async function commit(item?: SourceOption) {
    if (committing.current || stale || (item && dirty)) return;
    committing.current = true;
    setSaving(true);
    setError("");
    try {
      if (!(await saveBeforeLoomScopeChange())) {
        setError("有编辑尚未保存。请先核对脉络或对话右栏中的输入。");
        return;
      }
      if (item) {
        const result = await window.veloom.loom2.core.clearSource(item.source,options.revision);
        if (!result.cleared) return;
        pushFloatingToast("已清除该来源的脉络数据。",{ tone:"success" });
      } else {
        await window.veloom.loom2.core.configure(next,options.revision);
      }
      try { await onSaved(); }
      catch { pushFloatingToast("更改已生效，请重新打开脉络查看最新状态。",{ tone:"error" }); }
      close();
    } catch (e) { setError(formatIpcError(e,item ? "未能清除，请核对来源" : "未能保存，请核对来源")); }
    finally { committing.current = false; setSaving(false); }
  }

  return <Dialog.Root open onOpenChange={open => { if (!open && !saving) close(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="vl-settings-mask" />
      <Dialog.Content className="vl-loom-cfg-panel lc-config" aria-describedby={undefined}>
        <div className="vl-loom-cfg-top">
          <Dialog.Title className="vl-loom-cfg-title">脉络设置</Dialog.Title>
          <nav className="vl-loom-cfg-tabs" aria-label="脉络设置选项">
            {sections.map(([id,label]) => <button key={id} type="button" aria-pressed={tab === id} disabled={saving}
              className={"vl-loom-cfg-tab" + (tab === id ? " active" : "")}
              onClick={() => { setError(""); setTab(id); }}>{label}</button>)}
          </nav>
          <div className="vl-loom-cfg-right">
            <Dialog.Close asChild><button className="vl-settings-close" aria-label="关闭设置" disabled={saving}><X size={17}/></button></Dialog.Close>
          </div>
        </div>
        <div className="vl-loom-cfg-scroll" key={tab}>
          {tab === "records" ? <QuickInboxHistoryCard projectId={GLOBAL_LOOM_ID} requestedDate={date} refreshSignal={refreshSignal} /> :
            <fieldset className="lc-settings-body" disabled={saving || stale}>
            {tab === "updates" ? <><CoreSettingsAutomation {...scope} status={state.background}/>{diagnostics?.(dirty)}</> :
            tab === "manage" ? <CoreSettingsManage {...scope} dirty={dirty} clear={item => commit(item)}/> : <>
            <CoreSettingsSection title="关于我">
              <div className="vl-settings-row lc-pair">
                <label className="vl-setting-label">我的姓名<input placeholder="材料中如何称呼你" maxLength={80} value={form.name}
                  onChange={e => patch({ name: e.target.value })}/></label>
                <label className="vl-setting-label">职责<input placeholder="例如，项目负责人" maxLength={180} value={form.role}
                  onChange={e => patch({ role: e.target.value })}/></label>
              </div>
              {!form.name.trim() && options.suggestedIdentity && <div className="vl-settings-row">
                <small>已从「{options.suggestedIdentity.source}」自动检测到身份：{options.suggestedIdentity.name}{options.suggestedIdentity.role ? `（${options.suggestedIdentity.role}）` : ""}</small>
                <button type="button" className="vl-modal-pill-btn" onClick={() => patch({
                  name: options.suggestedIdentity!.name,
                  ...(options.suggestedIdentity!.role && !form.role.trim() ? { role: options.suggestedIdentity!.role } : {}),
                })}>一键填入</button>
              </div>}
              <label className="vl-settings-row lc-rules"><span className="vl-setting-label">需要遵守的规则</span><textarea aria-label="需要遵守的规则" aria-describedby="loom-mail-rule" placeholder="例如，实名名册不发群" rows={2} maxLength={2000} value={form.rules}
                onChange={e => patch({ rules: e.target.value })}/>
                <small id="loom-mail-rule">单独写一行“禁止发送邮件”可阻止脉络签发回信。一般保密提醒不影响生成草稿。</small></label>
            </CoreSettingsSection>
            <div className="lc-config-intro">
              <strong>允许读取</strong>
              <small>近 7 天深入整理，往前至 30 天了解概况。更早只按明确线索核对曾读过的原件。工作和个人分开归纳。取消勾选并保存后，相关判断和预览随即停用。</small>
            </div>
            <CoreSettingsSources {...scope}/>
            {options.scopeIssue && <div className="lc-alert">{options.scopeIssue}</div>}
            <CoreSettingsSection title="整理模型">
                <div className="vl-settings-row"><div>
                  <div className="vl-setting-label">{options.model || options.provider ? modelLabel(options.provider,options.model || "默认模型") : "尚未选择"}</div>
                  {options.lightModel && <p>初筛模型 · {modelLabel(options.lightProvider,options.lightModel)}</p>}
                  <p>除仅在本机比对忙闲的日历外，更新时会把授权材料、身份和规则交给所选模型。可在「设置 → 模型与引擎」中调整。</p>
                  {options.unavailable && <small className="lc-warn">{options.unavailable}</small>}
                </div></div>
            </CoreSettingsSection>
          </>}
          </fieldset>}
        </div>
        {lost && <div className="lc-alert">部分原有来源已不可用。保存时将移除这些授权。</div>}
        {stale && <div className="lc-alert" role="alert">读取范围已变化，请关闭并重新打开设置。</div>}
        {error && <div role="alert" className="lc-alert">{error}</div>}
        <div className="lc-config-footer">
          <button className="vl-modal-text-btn" onClick={close} disabled={saving}>{tab === "records" && !dirty ? "关闭" : "取消"}</button>
          {(tab !== "records" || dirty) && <button className="vl-modal-pill-btn is-primary" onClick={() => commit()} disabled={saving || stale}>{saving ? "保存中" : tab === "updates" ? "保存设置" : "保存范围"}</button>}
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
