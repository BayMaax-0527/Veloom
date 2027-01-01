import type { I18nKey } from "@veloom/shared/I18n.js";
import {
  cloneDefaultPromptTemplates,
  detectPromptTemplateConflicts,
  formatPromptTemplateConflictSource,
  normalizePromptTemplateTrigger,
  type PromptTemplateItem,
} from "@veloom/shared/PromptTemplates.js";
import type {
  AppPreferences,
  AppPreferencesPatch,
  AvailableCommandItem,
  SkillInfo,
} from "@veloom/shared/Types.js";
import { AlertTriangle, Pencil, Plus, RotateCcw, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { useOptionalVeloomClient } from "../services/VeloomClient.js";
import { confirmAction } from "./ConfirmDialog.js";
import styles from "./SettingsPromptTemplatesSection.module.css";

export interface SettingsPromptTemplatesSectionProps {
  preferences: AppPreferences;
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  projectPath?: string | null;
  engineCommands?: ReadonlyArray<Pick<AvailableCommandItem, "name">>;
  skills?: ReadonlyArray<Pick<SkillInfo, "name" | "scope">>;
  onNotice?: (message: string | null) => void;
}

interface DraftState {
  editingId: string | null;
  builtInId?: PromptTemplateItem["builtInId"];
  trigger: string;
  title: string;
  description: string;
  body: string;
}

const EMPTY_DRAFT: DraftState = {
  editingId: null,
  trigger: "",
  title: "",
  description: "",
  body: "",
};

const VARIABLE_TOKENS: ReadonlyArray<{ token: string; labelKey: I18nKey }> = [
  { token: "{{date}}", labelKey: "template.varDate" },
  { token: "{{project}}", labelKey: "template.varProject" },
  { token: "{{selection}}", labelKey: "template.varSelection" },
];

export function SettingsPromptTemplatesSection({
  preferences,
  onUpdatePreferences,
  projectPath = null,
  engineCommands = [],
  skills: propSkills,
  onNotice,
}: SettingsPromptTemplatesSectionProps) {
  const { locale, t } = useT();
  const client = useOptionalVeloomClient();
  const templates = useMemo(() => preferences.promptTemplates ?? [], [preferences.promptTemplates]);
  const [loadedSkills, setLoadedSkills] = useState<Array<Pick<SkillInfo, "name" | "scope">>>([]);
  const [editorOpen, setEditorOpen] = useState(false);
  const [draft, setDraft] = useState<DraftState>(EMPTY_DRAFT);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const bodyRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (propSkills) {
      setLoadedSkills([...propSkills]);
      return;
    }
    const listSkills = client?.extensions?.listSkills;
    if (typeof listSkills !== "function") {
      return;
    }
    let active = true;
    void Promise.resolve(listSkills(projectPath ?? undefined))
      .then((list) => {
        if (active && Array.isArray(list)) {
          setLoadedSkills(list.map((s) => ({ name: s.name, scope: s.scope })));
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [client, projectPath, propSkills]);

  const activeSkills = propSkills ?? loadedSkills;

  const normalizedTrigger = normalizePromptTemplateTrigger(draft.trigger);
  const editorConflicts = useMemo(
    () =>
      detectPromptTemplateConflicts(draft.trigger, {
        engineCommands,
        skills: activeSkills,
        templates,
        excludeTemplateId: draft.editingId ?? undefined,
        locale,
      }),
    [activeSkills, draft.editingId, draft.trigger, engineCommands, locale, templates]
  );
  const hasDuplicateTemplate = editorConflicts.some((c) => c.kind === "template");

  function openNew() {
    setDraft(EMPTY_DRAFT);
    setFormError(null);
    setEditorOpen(true);
  }

  function openEdit(item: PromptTemplateItem) {
    setDraft({
      editingId: item.id,
      builtInId: item.builtInId,
      trigger: item.trigger,
      title: item.title,
      description: item.description,
      body: item.body,
    });
    setFormError(null);
    setEditorOpen(true);
  }

  function insertVariable(token: string) {
    const el = bodyRef.current;
    if (!el) {
      setDraft((prev) => ({ ...prev, body: `${prev.body}${token}` }));
      return;
    }
    const start = el.selectionStart ?? draft.body.length;
    const end = el.selectionEnd ?? start;
    const nextBody = `${draft.body.slice(0, start)}${token}${draft.body.slice(end)}`;
    setDraft((prev) => ({ ...prev, body: nextBody }));
    const caret = start + token.length;
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(caret, caret);
    });
  }

  async function handleSave() {
    const trigger = normalizePromptTemplateTrigger(draft.trigger);
    const title = draft.title.trim();
    const description = draft.description.trim();
    const body = draft.body;
    if (!trigger) {
      setFormError(t("template.errInvalidTrigger"));
      return;
    }
    if (!title) {
      setFormError(t("template.errMissingTitle"));
      return;
    }
    if (!body.trim()) {
      setFormError(t("template.errMissingBody"));
      return;
    }
    if (hasDuplicateTemplate) {
      setFormError(t("template.errDuplicateTrigger", { trigger }));
      return;
    }

    const now = new Date().toISOString();
    const nextItem: PromptTemplateItem = {
      id: draft.editingId ?? `tpl-${crypto.randomUUID()}`,
      trigger,
      title,
      description,
      body,
      ...(draft.builtInId ? { builtInId: draft.builtInId } : {}),
      updatedAt: now,
    };
    const nextList = draft.editingId
      ? templates.map((item) => (item.id === draft.editingId ? nextItem : item))
      : [...templates, nextItem];

    setSaving(true);
    setFormError(null);
    try {
      await onUpdatePreferences({
        promptTemplates: nextList,
        promptTemplatesCustomized: true,
      });
      setEditorOpen(false);
      setDraft(EMPTY_DRAFT);
      onNotice?.(t("template.noticeSaved", { trigger }));
    } catch (err) {
      setFormError(err instanceof Error ? err.message : t("template.errSaveFailed"));
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(item: PromptTemplateItem) {
    const confirmed = await confirmAction({
      title: t("template.deleteConfirmTitle", { title: item.title }),
      description: t("template.deleteConfirmDesc", { trigger: item.trigger }),
      confirmLabel: t("template.delete"),
      tone: "danger",
    });
    if (!confirmed) return;
    setSaving(true);
    try {
      const nextList = templates.filter((tpl) => tpl.id !== item.id);
      await onUpdatePreferences({
        promptTemplates: nextList,
        promptTemplatesCustomized: true,
      });
      if (draft.editingId === item.id) {
        setEditorOpen(false);
        setDraft(EMPTY_DRAFT);
      }
      onNotice?.(t("template.noticeDeleted", { trigger: item.trigger }));
    } catch (err) {
      const message = err instanceof Error ? err.message : t("template.errDeleteFailed");
      setFormError(message);
      onNotice?.(message);
    } finally {
      setSaving(false);
    }
  }

  async function handleRestoreDefaults() {
    setSaving(true);
    try {
      const existingTriggers = new Set(templates.map((item) => normalizePromptTemplateTrigger(item.trigger)));
      const defaultsToAdd = cloneDefaultPromptTemplates().filter(
        (def) => !existingTriggers.has(normalizePromptTemplateTrigger(def.trigger))
      );
      if (defaultsToAdd.length === 0) {
        onNotice?.(t("template.noticeAllExist"));
        return;
      }
      await onUpdatePreferences({
        promptTemplates: [...templates, ...defaultsToAdd],
        promptTemplatesCustomized: true,
      });
      onNotice?.(t("template.noticeRestored", { count: defaultsToAdd.length }));
    } catch (err) {
      const message = err instanceof Error ? err.message : t("template.errRestoreFailed");
      setFormError(message);
      onNotice?.(message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section
      className="vl-settings-section"
      data-setting-id="chat-prompt-templates"
      aria-label={t("template.sectionTitle")}
    >
      <header>
        <h3>{t("template.sectionTitle")}</h3>
        <div className={styles.actions}>
          <button
            type="button"
            className="vl-modal-text-btn"
            disabled={saving}
            onClick={() => void handleRestoreDefaults()}
          >
            <RotateCcw size={12} />
            <span>{t("template.restoreDefaults")}</span>
          </button>
          <button type="button" className="vl-modal-text-btn" disabled={saving} onClick={openNew}>
            <Plus size={12} />
            <span>{t("template.add")}</span>
          </button>
        </div>
      </header>

      <div className="vl-settings-list">
        <div className={styles.list}>
          <p className={styles.hint}>
            {t("sc.tpl.hintPrefix")}
            <code>{t("sc.tpl.hintTriggerToken")}</code>
            {t("sc.tpl.hintMiddle")}
            <code>{"{{date}}"}</code>
            {t("sc.tpl.hintSep")}
            <code>{"{{project}}"}</code>
            {t("sc.tpl.hintSep")}
            <code>{"{{selection}}"}</code>
            {t("sc.tpl.hintSuffix")}
          </p>

          {editorOpen && (
            <div className={styles.editor} role="form" aria-label={t("template.editorAria")}>
              <div className={styles.gridTwo}>
                <label className={styles.field}>
                  <span className={styles.label}>{t("template.triggerLabel")}</span>
                  <input
                    className={styles.input}
                    aria-label={t("template.triggerLabel")}
                    placeholder={t("template.triggerPlaceholder")}
                    value={draft.trigger}
                    onChange={(e) => {
                      setDraft((prev) => ({ ...prev, trigger: e.target.value }));
                      setFormError(null);
                    }}
                  />
                </label>
                <label className={styles.field}>
                  <span className={styles.label}>{t("template.titleLabel")}</span>
                  <input
                    className={styles.input}
                    aria-label={t("template.titleLabel")}
                    placeholder={t("template.titlePlaceholder")}
                    value={draft.title}
                    onChange={(e) => {
                      setDraft((prev) => ({ ...prev, title: e.target.value }));
                      setFormError(null);
                    }}
                  />
                </label>
              </div>

              <label className={styles.field}>
                <span className={styles.label}>{t("template.descLabel")}</span>
                <input
                  className={styles.input}
                  aria-label={t("template.descLabel")}
                  placeholder={t("template.descPlaceholder")}
                  value={draft.description}
                  onChange={(e) => setDraft((prev) => ({ ...prev, description: e.target.value }))}
                />
              </label>

              <div className={styles.field}>
                <label className={styles.label} htmlFor="vl-prompt-template-body">
                  {t("template.bodyLabel")}
                </label>
                <div className={styles.varRow}>
                  {VARIABLE_TOKENS.map((item) => (
                    <button
                      key={item.token}
                      type="button"
                      className={styles.varChip}
                      onClick={() => insertVariable(item.token)}
                    >
                      + {t(item.labelKey)}
                    </button>
                  ))}
                </div>
                <textarea
                  id="vl-prompt-template-body"
                  ref={bodyRef}
                  className={styles.textarea}
                  aria-label={t("template.bodyLabel")}
                  placeholder={t("template.bodyPlaceholder")}
                  value={draft.body}
                  onChange={(e) => {
                    setDraft((prev) => ({ ...prev, body: e.target.value }));
                    setFormError(null);
                  }}
                />
              </div>

              {normalizedTrigger && editorConflicts.length > 0 && (
                <div className={styles.warningBox} role="alert">
                  <span>
                    <AlertTriangle size={12} aria-hidden="true" /> {t("sc.tpl.conflictPrefix")}
                    <code>/{normalizedTrigger}</code>
                    {t("sc.tpl.conflictDetected", {
                      list: editorConflicts
                        .map((c) =>
                          t("sc.tpl.conflictItem", {
                            source: formatPromptTemplateConflictSource(c, locale),
                            name: c.name,
                          })
                        )
                        .join(t("sc.tpl.hintSep")),
                    })}
                  </span>
                  <span>{hasDuplicateTemplate ? t("sc.tpl.conflictDup") : t("sc.tpl.conflictExplain")}</span>
                </div>
              )}

              {formError && (
                <div className={styles.warningBox} role="alert">
                  {formError}
                </div>
              )}

              <div className={styles.editorFoot}>
                <button
                  type="button"
                  className={styles.btn}
                  disabled={saving}
                  onClick={() => {
                    setEditorOpen(false);
                    setDraft(EMPTY_DRAFT);
                    setFormError(null);
                  }}
                >
                  {t("common.cancel")}
                </button>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  disabled={saving || hasDuplicateTemplate}
                  onClick={() => void handleSave()}
                >
                  {t("template.save")}
                </button>
              </div>
            </div>
          )}

          {templates.length === 0 ? (
            <div className={styles.empty}>
              {t("template.emptyHint", { add: t("template.add"), restore: t("template.restoreDefaults") })}
            </div>
          ) : (
            templates.map((item) => {
              const conflicts = detectPromptTemplateConflicts(item.trigger, {
                engineCommands,
                skills: activeSkills,
                templates,
                excludeTemplateId: item.id,
                locale,
              });
              return (
                <div key={item.id} className={styles.card}>
                  <div className={styles.cardHead}>
                    <div className={styles.cardInfo}>
                      <div className={styles.titleLine}>
                        <code className={styles.triggerCode}>/{item.trigger}</code>
                        <span className={styles.cardTitle}>{item.title}</span>
                        {item.builtInId && <span className={styles.badge}>{t("template.builtInBadge")}</span>}
                        {conflicts.length > 0 && (
                          <span className={styles.conflictBadge}>
                            {t("template.conflictBadge")} ·{" "}
                            {conflicts.map((c) => formatPromptTemplateConflictSource(c, locale)).join("/")}
                          </span>
                        )}
                      </div>
                      {item.description && <p className={styles.cardDesc}>{item.description}</p>}
                    </div>
                    <div className={styles.actions}>
                      <button
                        type="button"
                        className={styles.btn}
                        aria-label={`${t("template.edit")} ${item.title}`}
                        disabled={saving}
                        onClick={() => openEdit(item)}
                      >
                        <Pencil size={12} />
                        <span>{t("template.edit")}</span>
                      </button>
                      <button
                        type="button"
                        className={styles.btn}
                        aria-label={`${t("template.delete")} ${item.title}`}
                        disabled={saving}
                        onClick={() => void handleDelete(item)}
                      >
                        <Trash2 size={12} />
                        <span>{t("template.delete")}</span>
                      </button>
                    </div>
                  </div>
                  <pre className={styles.previewBody}>{item.body}</pre>
                </div>
              );
            })
          )}
        </div>
      </div>
    </section>
  );
}
