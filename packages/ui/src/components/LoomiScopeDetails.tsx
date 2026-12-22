import { formatLocaleDateTime } from "@veloom/shared/I18n.js";
import type { CoreOptions, CoreSelection, SourceOption } from "@veloom/shared/LoomCoreTypes";
import { Pause, Play, Sparkles } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { Button } from "../primitives/Button.js";
import { Input } from "../primitives/Input.js";
import { DomainPicker, isMail, pauseGroup, type ScopeProps } from "./CoreSettingsScope.js";
import styles from "./SettingsLoomiScopeSections.module.css";
import { type ReadReview, sourceLabel } from "./LoomiScopePermissions.js";

export function scopeTime(value?: string) {
  return value && Number.isFinite(Date.parse(value))
    ? formatLocaleDateTime(Date.parse(value), {
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "";
}

export function LoomiSourceActions({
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
  const metaText = [
    item.domain === "work" ? "工作" : "个人",
    isMail(item) && "收件箱和已发送",
    paused && "已暂停",
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <>
      {group.map((s) => s.unavailable && <small key={s.source}>{s.unavailable}</small>)}
      <div className={styles.sourceActions}>
        <span className={styles.sourceActionsMeta}>{metaText}</span>
        <div className={styles.sourceActionsBtns}>
          <button
            type="button"
            className={styles.sourceActionBtn}
            aria-label={state + " " + label}
            disabled={disabled}
            onClick={() => patch(pauseGroup(form, group, !paused))}
          >
            {paused ? <Play size={11} aria-hidden /> : <Pause size={11} aria-hidden />}
            <span>{state}</span>
          </button>
          <button
            type="button"
            className={`${styles.sourceActionBtn} ${styles.sourceActionDanger}`}
            aria-label={"清除 " + label + " 的 Loomi 数据"}
            disabled={disabled}
            onClick={() => clear(item)}
          >
            <span>清除…</span>
          </button>
        </div>
      </div>
    </>
  );
}

type Change = { options: CoreOptions; patch: Partial<CoreSelection>; review?: ReadReview };
type Save = (options: CoreOptions, patch: Partial<CoreSelection>) => Promise<void>;

export function LoomiReadReview({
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
    <div className={`${styles.reviewBanner} lc-config`}>
      {review && (
        <>
          <strong className={styles.reviewTitle}>{review.title}</strong>
          <p className={styles.reviewText}>{review.detail}</p>
          {domain && (
            <div className={styles.reviewRow}>
              <span>归属</span>
              {review.setDomain ? (
                <DomainPicker label={review.title} domain={domain} change={setDomain} />
              ) : (
                <span>{domain === "work" ? "工作" : "个人"}</span>
              )}
            </div>
          )}
          {!review.localOnly && (
            <p className={styles.reviewText}>
              更新时，授权材料、身份与规则会交给所选模型，工作和个人分开整理。
              {models && "默认模型：" + models}
              {!!options.selection.readers?.length && "；已单独指定的初筛模型优先。"}
            </p>
          )}
        </>
      )}
      {options.scopeIssue && (
        <div className={styles.reviewWarn}>{options.scopeIssue} 确认后将移除这些失效授权。</div>
      )}
      {stale && (
        <p className={styles.reviewWarn} role="alert">
          视野已变化，请取消后重新核对。
        </p>
      )}
      <div className={styles.reviewFooter}>
        <Button size="sm" variant="ghost" onClick={cancel}>
          取消
        </Button>
        <Button
          size="sm"
          variant="primary"
          disabled={stale}
          onClick={() => void save(options, { ...patch, ...(domain && review?.setDomain?.(domain)) })}
        >
          {review ? "确认授权" : "确认移除失效授权"}
        </Button>
      </div>
    </div>
  );
}

export function LoomiIdentity({ options, save }: { options: CoreOptions; save: Save }) {
  const nameId = useId();
  const roleId = useId();
  const rulesId = useId();
  const [base, setBase] = useState(options);
  const { name, role, rules } = base.selection;
  const [draft, setDraft] = useState({ name, role, rules });
  const [saving, setSaving] = useState(false);

  const suggestion = options.suggestedIdentity;
  const modified = draft.name !== name || draft.role !== role || draft.rules !== rules;

  useEffect(() => {
    if (options.revision === base.revision) return;
    const syncedWithLive =
      draft.name === options.selection.name &&
      draft.role === options.selection.role &&
      draft.rules === options.selection.rules;
    if (!modified || syncedWithLive) {
      setBase(options);
      setDraft({
        name: options.selection.name,
        role: options.selection.role,
        rules: options.selection.rules,
      });
    }
  }, [options, base.revision, modified, draft.name, draft.role, draft.rules]);

  const stale = modified && base.revision !== options.revision;

  async function handleSave() {
    if (stale || !modified || saving) return;
    setSaving(true);
    try {
      await save(base, draft);
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <div className={styles.identityGrid}>
        <div className={styles.field}>
          <label htmlFor={nameId} className={styles.fieldLabel}>
            我的姓名
          </label>
          <Input
            id={nameId}
            maxLength={80}
            value={draft.name}
            placeholder="材料中如何称呼你"
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          />
        </div>
        <div className={styles.field}>
          <label htmlFor={roleId} className={styles.fieldLabel}>
            职责
          </label>
          <Input
            id={roleId}
            maxLength={180}
            value={draft.role}
            placeholder="例如：项目负责人"
            onChange={(e) => setDraft({ ...draft, role: e.target.value })}
          />
        </div>
      </div>

      {!draft.name.trim() && suggestion && (
        <div className={styles.suggestionBar}>
          <span>
            <Sparkles size={12} aria-hidden /> 未填姓名时，Loomi 会使用{suggestion.source}中的「
            {suggestion.name}」{suggestion.role && !draft.role.trim() ? ` · ${suggestion.role}` : ""}
          </span>
          <Button
            size="sm"
            variant="secondary"
            onClick={() =>
              setDraft({
                ...draft,
                name: suggestion.name,
                role: draft.role.trim() ? draft.role : (suggestion.role ?? ""),
              })
            }
          >
            填入
          </Button>
        </div>
      )}

      <div className={styles.field}>
        <label htmlFor={rulesId} className={styles.fieldLabel}>
          需要遵守的规则
        </label>
        <textarea
          id={rulesId}
          className="text-input vl-settings-textarea"
          rows={3}
          maxLength={2000}
          value={draft.rules}
          placeholder="例如：实名名册不发群；仅同步与我直接相关的评审结论"
          onChange={(e) => setDraft({ ...draft, rules: e.target.value })}
        />
      </div>

      {stale && (
        <div className={styles.reviewWarn} role="alert">
          视野配置已在别处更新，请先加载最新内容后再保存。
        </div>
      )}

      <div className={styles.formFooter}>
        <p className={styles.formHint}>身份与规则会交给整理模型；外发限制请在「权限与安全」中设置。</p>
        <div className={styles.formActions}>
          {stale && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                setBase(options);
                setDraft({
                  name: options.selection.name,
                  role: options.selection.role,
                  rules: options.selection.rules,
                });
              }}
            >
              加载最新
            </Button>
          )}
          <Button
            size="sm"
            variant="primary"
            disabled={stale || !modified || saving}
            onClick={() => void handleSave()}
          >
            {saving ? "保存中…" : "保存身份与规则"}
          </Button>
        </div>
      </div>
    </>
  );
}
