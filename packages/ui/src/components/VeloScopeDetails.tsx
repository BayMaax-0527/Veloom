import { useState } from "react";
import { Pause, Play } from "lucide-react";
import type {
  BackgroundStatus,
  CoreAutomation,
  CoreOptions,
  CoreSelection,
  SourceOption,
} from "@veloom/shared/LoomCoreTypes";
import { Button } from "../primitives/Button.js";
import { DomainPicker, isMail, manualOnly, pauseGroup, type ScopeProps } from "./CoreSettingsScope.js";
import { sourceLabel, type ReadReview } from "./VeloScopePermissions.js";
import styles from "./VeloScope.module.css";

export function scopeTime(value?: string) {
  return value && Number.isFinite(Date.parse(value))
    ? new Date(value).toLocaleString("zh-CN", {
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "";
}

export function VeloCadence({ options, form, patch, status }: ScopeProps & { status?: BackgroundStatus }) {
  const settings = form.automation ?? manualOnly;
  const change = (value: Partial<CoreAutomation>) => patch({ automation: { ...settings, ...value } });
  return (
    <>
      <label className={styles.split}>
        定期整理
        <select
          value={settings.cadence}
          aria-label="定期整理"
          onChange={(e) => change({ cadence: e.target.value as CoreAutomation["cadence"] })}
        >
          <option value="manual">关闭定期更新</option>
          <option value="daily">每天上午 9 点</option>
          <option value="weekly">每周一上午 9 点</option>
        </select>
      </label>
      <label className={styles.split}>
        发现变化时更新
        <input
          type="checkbox"
          checked={settings.events}
          onChange={(e) => change({ events: e.target.checked })}
        />
      </label>
      <p>每 5 分钟检查支持此功能的来源，合并短时间内的变化。自动整理会调用所选模型，可能产生费用。</p>
      <div className={styles.section}>
        <strong>{!options.enabled ? "Velo 已停用" : status?.running ? "后台运行中" : "后台未运行"}</strong>
        <p>
          {[
            status?.independent ? "独立后台" : "应用内",
            status?.waiting ? status.waiting + " 项等待" : "",
            status?.pausedUntil && "暂停至 " + scopeTime(status.pausedUntil),
            status?.nextUpdate && "下次更新 " + scopeTime(status.nextUpdate),
            status?.lastScan && "上次检查 " + scopeTime(status.lastScan),
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
        {status?.issue && <small>{status.issue}</small>}
      </div>
    </>
  );
}

export function VeloSourceActions({
  options,
  form,
  patch,
  group,
  clear,
  disabled,
}: ScopeProps & {
  group: SourceOption[];
  disabled: boolean;
  clear(item: SourceOption): Promise<void>;
}) {
  const item = group[0];
  const paused = group.every((s) => form.paused?.includes(s.source) ?? s.paused);
  const label = sourceLabel(item, options);
  const state = paused ? "恢复" : "暂停";
  return (
    <>
      {group.map((s) => s.unavailable && <small key={s.source}>{s.unavailable}</small>)}
      <div className={styles.actions}>
        <small>
          {[item.domain === "work" ? "工作" : "个人", isMail(item) && "收件箱和已发送", paused && "已暂停"]
            .filter(Boolean)
            .join(" · ")}
        </small>
        <button
          type="button"
          aria-label={state + " " + label}
          disabled={disabled}
          onClick={() => patch(pauseGroup(form, group, !paused))}
        >
          {paused ? <Play size={12} aria-hidden /> : <Pause size={12} aria-hidden />}
          {state}
        </button>
        <button
          type="button"
          aria-label={"清除 " + label + " 的 Velo 数据"}
          disabled={disabled}
          onClick={() => clear(item)}
        >
          清除…
        </button>
      </div>
    </>
  );
}

type Change = { options: CoreOptions; patch: Partial<CoreSelection>; review?: ReadReview };
type Save = (options: CoreOptions, patch: Partial<CoreSelection>) => Promise<void>;

export function VeloReadReview({
  change,
  save,
  cancel,
  stale,
}: {
  change: Change;
  save: Save;
  cancel(): void;
  stale: boolean;
}) {
  const { review, options, patch } = change;
  const [domain, setDomain] = useState(review?.domain);
  const describe = (id: string, model?: string) =>
    [options.engines?.find((e) => e.id === id)?.label ?? id, model === "default" ? "默认模型" : model]
      .filter(Boolean)
      .join(" · ");
  const models = [
    describe(options.provider, options.model),
    options.defaultReader
      ? "初筛 " + describe(options.defaultReader.provider, options.defaultReader.model)
      : options.lightProvider && "初筛 " + describe(options.lightProvider, options.lightModel),
    ...new Set(
      options.selection.readers?.map((reader) => "指定初筛 " + describe(reader.provider, reader.model))
    ),
  ]
    .filter(Boolean)
    .join("，");
  return (
    <>
      {review && (
        <>
          <strong>{review.title}</strong>
          <p>{review.detail}</p>
          {domain && (
            <div className={styles.split}>
              归属
              {review.setDomain ? (
                <DomainPicker label={review.title} domain={domain} change={setDomain} />
              ) : (
                <span>{domain === "work" ? "工作" : "个人"}</span>
              )}
            </div>
          )}
          {!review.localOnly && (
            <p>
              更新时，授权材料、身份与规则会交给所选模型。工作和个人分开整理。
              {models && "默认模型 · " + models}
              {!!options.selection.readers?.length && "。已单独指定的初筛模型优先。"}
            </p>
          )}
        </>
      )}
      {options.scopeIssue && (
        <div className={styles.error}>{options.scopeIssue} 确认后将移除这些失效授权。</div>
      )}
      {stale && <p role="alert">视野已变化，请返回重新核对。</p>}
      <div className={styles.footer}>
        <Button size="sm" variant="ghost" onClick={cancel}>
          取消
        </Button>
        <Button
          size="sm"
          variant="primary"
          disabled={stale}
          onClick={() => save(options, { ...patch, ...(domain && review?.setDomain?.(domain)) })}
        >
          {review ? "确认授权" : "确认移除失效授权"}
        </Button>
      </div>
    </>
  );
}

export function VeloIdentity({ options, save }: { options: CoreOptions; save: Save }) {
  const [base] = useState(options);
  const { name, role, rules } = base.selection;
  const [draft, setDraft] = useState({ name, role, rules });
  const suggestion = base.suggestedIdentity;
  const stale = base.revision !== options.revision;
  const modified = draft.name !== name || draft.role !== role || draft.rules !== rules;
  return (
    <>
      <label className={styles.field}>
        我的姓名
        <input
          maxLength={80}
          value={draft.name}
          placeholder="材料中如何称呼你"
          onChange={(e) => setDraft({ ...draft, name: e.target.value })}
        />
      </label>
      {!draft.name.trim() && suggestion && (
        <div className={styles.suggestion}>
          <span>
            未填姓名时，Velo 会使用{suggestion.source}中的姓名「{suggestion.name}」。
            {suggestion.role && !draft.role.trim() && "建议职责 · " + suggestion.role}
          </span>
          <button
            type="button"
            onClick={() =>
              setDraft({
                ...draft,
                name: suggestion.name,
                role: draft.role.trim() ? draft.role : (suggestion.role ?? ""),
              })
            }
          >
            填入
          </button>
        </div>
      )}
      <label className={styles.field}>
        职责
        <input
          maxLength={180}
          value={draft.role}
          placeholder="例如，项目负责人"
          onChange={(e) => setDraft({ ...draft, role: e.target.value })}
        />
      </label>
      <label className={styles.field}>
        需要遵守的规则
        <textarea
          rows={4}
          maxLength={2000}
          value={draft.rules}
          placeholder="例如，实名名册不发群"
          onChange={(e) => setDraft({ ...draft, rules: e.target.value })}
        />
      </label>
      <p>身份和规则会交给整理模型。外发限制请在「权限与安全」中设置。</p>
      {stale && <p role="alert">视野已变化，请返回重新核对。</p>}
      <Button size="sm" variant="primary" disabled={stale || !modified} onClick={() => save(base, draft)}>
        保存身份与规则
      </Button>
    </>
  );
}
