import { CoreSettingsSection } from "./CoreSettingsSection.js";
import { Bell, Clock3, Layers3, Pause, Play, Zap } from "lucide-react";
import type { BackgroundStatus, CoreAutomation, SourceOption } from "../../../shared/src/LoomCoreTypes.js";
import {
  busyOnly,
  included,
  isMail,
  manualOnly,
  pauseGroup,
  selectReader,
  sourceGroups,
  toggleSource,
  type ScopeProps,
} from "./CoreSettingsScope.js";

function localTime(value?: string) {
  if (!value || !Number.isFinite(Date.parse(value))) return "";
  return new Date(value).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function CoreSettingsAutomation({
  options,
  form,
  patch,
  status,
  onOpenGeneralSettings,
}: ScopeProps & { status?: BackgroundStatus; onOpenGeneralSettings?: () => void }) {
  const settings = form.automation ?? manualOnly;
  const set = (values: Partial<CoreAutomation>) => patch({ automation: { ...settings, ...values } });
  const disabled = !options.enabled;
  const active = settings.cadence !== "manual" || settings.events;
  const next = localTime(status?.nextUpdate),
    last = localTime(status?.lastScan);
  return (
    <>
      <div className="lc-automation-state" role="status">
        <span>
          <i data-active={!disabled && status?.running} />
          {disabled ? "脉络已停用" : status?.running ? "后台运行中" : "后台未运行"}
        </span>
        <small>
          {[
            status?.independent ? "独立后台" : "应用内",
            status?.waiting ? status.waiting + " 项等待" : "",
            status?.pausedUntil && "暂停至 " + localTime(status.pausedUntil),
            next && "下次更新 " + next,
            last && "上次检查 " + last,
          ]
            .filter(Boolean)
            .join(" · ")}
        </small>
        {status?.issue && <small className="lc-warn">{status.issue}</small>}
      </div>
      <CoreSettingsSection title="更新频率" icon={Clock3}>
        <div className="vl-settings-row">
          <label className="vl-setting-label" htmlFor="lc-cadence">
            定期整理
          </label>
          <select
            className="vl-settings-select"
            id="lc-cadence"
            value={settings.cadence}
            onChange={(e) => set({ cadence: e.target.value as CoreAutomation["cadence"] })}
          >
            <option value="manual">关闭定期更新</option>
            <option value="daily">每天上午 9 点</option>
            <option value="weekly">每周一上午 9 点</option>
          </select>
        </div>
        <label className="vl-settings-row lc-toggle">
          <input
            type="checkbox"
            role="switch"
            aria-checked={settings.events}
            className="vl-switch"
            checked={settings.events}
            onChange={(e) => set({ events: e.target.checked })}
          />
          <span className="vl-setting-label">
            发现变化时更新<small>每 5 分钟检查支持此功能的来源，合并短时间内的变化。</small>
          </span>
        </label>
      </CoreSettingsSection>
      <CoreSettingsSection title="运行方式" icon={Zap}>
        <label className="vl-settings-row lc-toggle">
          <input
            type="checkbox"
            role="switch"
            aria-checked={settings.independent}
            className="vl-switch"
            checked={settings.independent}
            onChange={(e) => set({ independent: e.target.checked })}
          />
          <span className="vl-setting-label">
            退出 Veloom 后继续运行
            <small>
              退出应用后另起独立后台进程，按已授权的范围和模型更新。开机自动启动需在
              {onOpenGeneralSettings ? (
                <button
                  type="button"
                  className="vl-inline-link-btn"
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    onOpenGeneralSettings();
                  }}
                >
                  「设置 → 常规」
                </button>
              ) : (
                "「设置 → 常规」"
              )}
              另行开启。
            </small>
          </span>
        </label>
        {settings.independent && !active && <small>尚未开启定期或变化更新。</small>}
        {(active || settings.independent) && (
          <p className="lc-settings-cost">自动整理会调用所选模型，可能产生费用。定期更新按本机时间运行。</p>
        )}
      </CoreSettingsSection>
      <CoreSettingsSection title="桌面提醒" icon={Bell}>
        <label className="vl-settings-row lc-toggle">
          <input
            type="checkbox"
            role="switch"
            aria-checked={settings.notifications}
            className="vl-switch"
            checked={settings.notifications}
            onChange={(e) => set({ notifications: e.target.checked })}
          />
          <span className="vl-setting-label">
            允许脉络发送桌面提醒<small>只提醒重要变化，合并重复消息，并与其他提醒共享间隔。</small>
          </span>
        </label>
      </CoreSettingsSection>
    </>
  );
}

function labelFor(group: SourceOption[], options: ScopeProps["options"]) {
  const entry = group[0];
  if (isMail(entry)) {
    const mail = options.mail.find((m) => m.id === entry.selectionId);
    return mail ? mail.name + " · " + mail.email : entry.account || entry.label;
  }
  const ambiguous = options.sources?.some(
    (s) =>
      s.source !== entry.source &&
      s.label === entry.label &&
      s.selectionId !== entry.selectionId &&
      s.category === entry.category
  );
  return ambiguous && entry.selectionId ? entry.label + " · " + entry.selectionId.slice(-6) : entry.label;
}

function Reader({ options, form, patch, source }: ScopeProps & { source: SourceOption }) {
  const current = form.readers?.find((r) => r.source === source.source);
  const choices = (options.engines ?? []).flatMap((engine) =>
    [...new Set(engine.models)].map((model) => ({
      provider: engine.id,
      model,
      label: engine.label + " · " + (model === "default" ? "默认模型" : model),
    }))
  );
  const index = current
    ? choices.findIndex((c) => c.provider === current.provider && c.model === current.model)
    : -1;
  const selected = !current ? "" : index < 0 ? "retained" : String(index);
  const set = (choice: string) => {
    if (choice === "") return patch(selectReader(form, source.source));
    const item = choices[Number(choice)];
    if (item) patch(selectReader(form, source.source, { provider: item.provider, model: item.model }));
  };
  return (
    <div className="lc-check lc-reader">
      <label htmlFor={"lc-reader-" + source.source}>
        {source.category === "mail" ? "收件箱" : source.category === "sent" ? "已发送" : "初筛模型"}
      </label>
      <select
        className="vl-settings-select"
        id={"lc-reader-" + source.source}
        aria-label={source.label + "的初筛模型"}
        value={selected}
        onChange={(e) => set(e.target.value)}
      >
        <option value="">跟随初筛设置</option>
        {current && index < 0 && (
          <option value="retained">
            {current.provider} · {current.model}（未在列表中）
          </option>
        )}
        {choices.map((c, i) => (
          <option key={JSON.stringify([c.provider, c.model])} value={i}>
            {c.label}
          </option>
        ))}
      </select>
    </div>
  );
}

type ManageProps = ScopeProps & { dirty: boolean; clear(item: SourceOption): void };
function SourceRow({ group, ...props }: ManageProps & { group: SourceOption[] }) {
  const { options, form, patch, dirty, clear } = props;
  const item = group[0];
  const active = included(form, item);
  const label = labelFor(group, options);
  const stopped = group.every((s) => form.paused?.includes(s.source));
  const mixed = !stopped && group.some((s) => form.paused?.includes(s.source));
  const busy = busyOnly(form, item);
  const readers = group.filter((s) => !busyOnly(form, s) && !s.localOnly);
  const assigned = readers.filter((s) => form.readers?.some((r) => r.source === s.source));
  const channel = {
    mail: "邮箱",
    sent: "邮箱",
    workspace: "工作区",
    chat: "对话",
    calendar: "日历",
    capture: "速记",
    cli: "CLI",
    mcp: "MCP",
  };
  const subject = [
    channel[item.category],
    item.domain === "personal" ? "个人" : "工作",
    isMail(item) && "收件箱和已发送",
    item.category === "workspace" && options.projects.find((p) => p.id === item.selectionId)?.path,
    item.tool && item.account,
    item.tool,
    busy && "仅本机忙闲",
    group.some((s) => s.canSignal) && "支持变化检查",
  ]
    .filter(Boolean)
    .join(" · ");
  const changes = active && item.category === "calendar" && busy !== !!item.localOnly;
  const pauseChanged = group.some(
    (s) => !!form.paused?.includes(s.source) !== (options.selection.paused?.includes(s.source) ?? !!s.paused)
  );
  const state = !active
    ? "保存后移除"
    : pauseChanged
      ? stopped
        ? "保存后暂停"
        : "保存后恢复"
      : stopped
        ? "已暂停"
        : mixed
          ? "部分暂停"
          : "";
  return (
    <div className="lc-managed">
      <div className="lc-bar">
        <b>{label}</b>
        {state && <small>{state}</small>}
      </div>
      <small>{subject}</small>
      {[...new Set(group.map((s) => s.unavailable).filter(Boolean))].map((issue) => (
        <small key={issue} className="lc-warn">
          {issue}
        </small>
      ))}
      {item.category === "capture" && <small>暂停仅限本项。移除或清除会同时影响工作和个人速记。</small>}
      {changes && <small>仅本机比对期间不使用模型。恢复详情后，需重新指定本来源的初筛模型。</small>}
      {active &&
        !changes &&
        (assigned.length > 0 || stopped) &&
        (item.category === "workspace" || item.category === "chat" || item.tool) && (
          <small>调整归属或文件范围后，保留原有暂停状态和初筛设置。</small>
        )}
      <div className="lc-row lc-source-actions">
        {active && (
          <button
            type="button"
            className="vl-modal-pill-btn"
            aria-label={(stopped ? "恢复 " : "暂停 ") + label}
            onClick={() => patch(pauseGroup(form, group, !stopped))}
          >
            {stopped ? <Play size={12} /> : <Pause size={12} />}
            {stopped ? "恢复" : "暂停"}
          </button>
        )}
        {item.selectionId && (
          <button
            type="button"
            className="vl-modal-pill-btn"
            aria-label={(active ? "移除 " : "撤销移除 ") + label}
            onClick={() => patch(toggleSource(form, item, options.selection))}
          >
            {active ? "移除" : "撤销移除"}
          </button>
        )}
        <button
          type="button"
          className="vl-modal-text-btn is-danger lc-clear"
          aria-label={"清除 " + label + " 的脉络数据"}
          disabled={!active || dirty}
          title={dirty ? "请先保存范围" : "清除前会再次确认"}
          onClick={() => clear(item)}
        >
          清除数据…
        </button>
      </div>
      {active && readers.length > 0 && (!!options.engines?.length || !!assigned.length) && (
        <details>
          <summary>{assigned.length ? "已单独指定初筛模型" : "单独指定初筛模型"}</summary>
          {readers.map((source) => (
            <Reader {...props} key={source.source} source={source} />
          ))}
          <small>本来源的原文会交给指定模型初筛。跨来源判断仍由整理模型完成。</small>
        </details>
      )}
    </div>
  );
}

export function CoreSettingsManage(props: ManageProps) {
  const groups = sourceGroups(props.options.sources);
  return (
    <>
      <CoreSettingsSection title="已保存的来源" icon={Layers3}>
        {groups.length ? (
          <>
            <p className="lc-settings-hint">
              暂停后保留已读资料。移除后停止使用相关资料。清除会删除本机脉络中与该来源有关的数据，原始文件和消息不受影响。
            </p>
            {props.dirty && <p className="lc-settings-cost">有更改尚未保存。请先保存范围，再清除数据。</p>}
            {groups.map((group) => (
              <SourceRow {...props} group={group} key={group[0].source} />
            ))}
          </>
        ) : (
          <p className="lc-settings-hint">在「身份与范围」勾选并保存后，即可在这里管理来源。</p>
        )}
      </CoreSettingsSection>
    </>
  );
}
