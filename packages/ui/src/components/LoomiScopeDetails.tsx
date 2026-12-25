import { formatLocaleDateTime } from "@veloom/shared/I18n.js";
import type { CoreOptions, CoreSelection, SourceOption } from "@veloom/shared/LoomCoreTypes";
import { Pause, Play, Sparkles } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { useT } from "../app/UseLocale.js";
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
  const { t } = useT();
  const item = group[0];
  const paused = group.every((s) => form.paused?.includes(s.source) ?? s.paused);
  const label = sourceLabel(item, options);
  const state = paused ? t("lc.scope.resume") : t("lc.scope.pause");
  const metaText = [
    item.domain === "work" ? t("common.work") : t("common.personal"),
    isMail(item) && t("lc.scope.inboxAndSent"),
    paused && t("loomi.statusPaused"),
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
            aria-label={t("lc.scope.clearSourceAria", { label })}
            disabled={disabled}
            onClick={() => clear(item)}
          >
            <span>{t("lc.scope.clearEllipsis")}</span>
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
  const { t } = useT();
  const { review, options, patch } = change;
  const [domain, setDomain] = useState(review?.domain);

  useEffect(() => {
    setDomain(review?.domain);
  }, [review]);
  const describe = (id: string, model?: string) =>
    [
      options.engines?.find((e) => e.id === id)?.label ?? id,
      model === "default" ? t("lc.defaultModel") : model,
    ]
      .filter(Boolean)
      .join(" · ");
  const models = [
    describe(options.provider, options.model),
    options.defaultReader
      ? t("lc.readerPrefix", { model: describe(options.defaultReader.provider, options.defaultReader.model) })
      : options.lightProvider &&
        t("lc.readerPrefix", { model: describe(options.lightProvider, options.lightModel) }),
    ...new Set(
      options.selection.readers?.map((reader) =>
        t("lc.scope.assignedReader", { model: describe(reader.provider, reader.model) })
      )
    ),
  ]
    .filter(Boolean)
    .join(t("lc.commaSep"));

  return (
    <div className={`${styles.reviewBanner} lc-config`}>
      {review && (
        <>
          <strong className={styles.reviewTitle}>{review.title}</strong>
          <p className={styles.reviewText}>{review.detail}</p>
          {domain && (
            <div className={styles.reviewRow}>
              <span>{t("lc.domainLabel")}</span>
              {review.setDomain ? (
                <DomainPicker label={review.title} domain={domain} change={setDomain} />
              ) : (
                <span>{domain === "work" ? t("common.work") : t("common.personal")}</span>
              )}
            </div>
          )}
          {!review.localOnly && (
            <p className={styles.reviewText}>
              {t("lc.scope.reviewModelNote")}
              {models && t("lc.scope.defaultModelsPrefix", { models })}
              {!!options.selection.readers?.length && t("lc.scope.customReaderPriority")}
            </p>
          )}
        </>
      )}
      {options.scopeIssue && (
        <div className={styles.reviewWarn}>
          {t("lc.scope.issueRemoveSpace", { issue: options.scopeIssue })}
        </div>
      )}
      {stale && (
        <p className={styles.reviewWarn} role="alert">
          {t("lc.scope.staleRecheck")}
        </p>
      )}
      <div className={styles.reviewFooter}>
        <Button size="sm" variant="ghost" onClick={cancel}>
          {t("common.cancel")}
        </Button>
        <Button
          size="sm"
          variant="primary"
          disabled={stale}
          onClick={() => void save(options, { ...patch, ...(domain && review?.setDomain?.(domain)) })}
        >
          {review ? t("lc.confirmAuth") : t("lc.confirmRemoveStale")}
        </Button>
      </div>
    </div>
  );
}

export function LoomiIdentity({ options, save }: { options: CoreOptions; save: Save }) {
  const { t } = useT();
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
            {t("lc.id.nameLabel")}
          </label>
          <Input
            id={nameId}
            maxLength={80}
            value={draft.name}
            placeholder={t("lc.id.namePlaceholder")}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          />
        </div>
        <div className={styles.field}>
          <label htmlFor={roleId} className={styles.fieldLabel}>
            {t("lc.id.roleLabel")}
          </label>
          <Input
            id={roleId}
            maxLength={180}
            value={draft.role}
            placeholder={t("lc.id.rolePlaceholder")}
            onChange={(e) => setDraft({ ...draft, role: e.target.value })}
          />
        </div>
      </div>

      {!draft.name.trim() && suggestion && (
        <div className={styles.suggestionBar}>
          <span>
            <Sparkles size={12} aria-hidden />{" "}
            {t("lc.id.suggestion", {
              source: suggestion.source,
              name: suggestion.name,
              roleSuffix: suggestion.role && !draft.role.trim() ? ` · ${suggestion.role}` : "",
            })}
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
            {t("lc.id.fill")}
          </Button>
        </div>
      )}

      <div className={styles.field}>
        <label htmlFor={rulesId} className={styles.fieldLabel}>
          {t("lc.id.rulesLabel")}
        </label>
        <textarea
          id={rulesId}
          className="text-input vl-settings-textarea"
          rows={3}
          maxLength={2000}
          value={draft.rules}
          placeholder={t("lc.id.rulesPlaceholder")}
          onChange={(e) => setDraft({ ...draft, rules: e.target.value })}
        />
      </div>

      {stale && (
        <div className={styles.reviewWarn} role="alert">
          {t("lc.id.staleAlert")}
        </div>
      )}

      <div className={styles.formFooter}>
        <p className={styles.formHint}>{t("lc.id.footerHint")}</p>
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
              {t("lc.id.loadLatest")}
            </Button>
          )}
          <Button
            size="sm"
            variant="primary"
            disabled={stale || !modified || saving}
            onClick={() => void handleSave()}
          >
            {saving ? t("lc.id.saving") : t("lc.id.saveBtn")}
          </Button>
        </div>
      </div>
    </>
  );
}
