import { t } from "@veloom/shared/I18n.js";
import {
  cloneDefaultPromptTemplates,
  detectPromptTemplateConflicts,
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
import { useOptionalVeloomClient } from "../services/VeloomClient.js";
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

const VARIABLE_TOKENS = [
  { token: "{{date}}", label: "{{date}} 本地日期" },
  { token: "{{project}}", label: "{{project}} 当前项目" },
  { token: "{{selection}}", label: "{{selection}} 已带入选区" },
] as const;

export function SettingsPromptTemplatesSection({
  preferences,
  onUpdatePreferences,
  projectPath = null,
  engineCommands = [],
  skills: propSkills,
  onNotice,
}: SettingsPromptTemplatesSectionProps) {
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
      }),
    [activeSkills, draft.editingId, draft.trigger, engineCommands, templates]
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
      setFormError(
        "触发词仅支持小写字母、数字、连字符或下划线（1–32 个字符），如 weekly 或 contract-review。"
      );
      return;
    }
    if (!title) {
      setFormError("请填写模板标题。");
      return;
    }
    if (!body.trim()) {
      setFormError("请填写模板正文。");
      return;
    }
    if (hasDuplicateTemplate) {
      setFormError(`触发词 /${trigger} 与已有个人模板重名，请更换触发词后再保存。`);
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
      onNotice?.(`已保存模板 /${trigger}`);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "保存模板失败");
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(item: PromptTemplateItem) {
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
      onNotice?.(`已删除模板 /${item.trigger}`);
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
        onNotice?.("默认示例模板均已存在");
        return;
      }
      await onUpdatePreferences({
        promptTemplates: [...templates, ...defaultsToAdd],
        promptTemplatesCustomized: true,
      });
      onNotice?.(`已恢复 ${defaultsToAdd.length} 条默认示例模板`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="vl-settings-section" aria-label={t("template.sectionTitle")}>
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
            在常规对话或 Loomi（含小窗）输入 <code>/触发词</code>{" "}
            按回车仅展开到草稿并定位首个待填槽位，不会自动发送。支持 <code>{"{{date}}"}</code>、
            <code>{"{{project}}"}</code>、<code>{"{{selection}}"}</code>
            （仅使用已显式带入的选区，绝不自动读取剪贴板）。
          </p>

          {editorOpen && (
            <div className={styles.editor} role="form" aria-label="编辑提示词模板">
              <div className={styles.gridTwo}>
                <label className={styles.field}>
                  <span className={styles.label}>{t("template.triggerLabel")}</span>
                  <input
                    className={styles.input}
                    aria-label={t("template.triggerLabel")}
                    placeholder="如 weekly、contract-review"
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
                    placeholder="如 周报整理"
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
                  placeholder="简要描述适用场景"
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
                      + {item.label}
                    </button>
                  ))}
                </div>
                <textarea
                  id="vl-prompt-template-body"
                  ref={bodyRef}
                  className={styles.textarea}
                  aria-label={t("template.bodyLabel")}
                  placeholder="输入常用提示词正文，可使用 {{date}}、{{project}}、{{selection}}"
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
                    <AlertTriangle size={12} aria-hidden="true" /> 触发词 <code>/{normalizedTrigger}</code>{" "}
                    检测到同名冲突：
                    {editorConflicts.map((c) => `${c.sourceLabel}（${c.name}）`).join("、")}。
                  </span>
                  <span>
                    {hasDuplicateTemplate
                      ? "个人模板触发词不可重复，请更换触发词后再保存。"
                      : "输入 / 时将同时展示冲突来源供你明确选择，不会静默误触发。"}
                  </span>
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
              当前暂无个人提示词模板，可点击「{t("template.add")}」创建或「{t("template.restoreDefaults")}」。
            </div>
          ) : (
            templates.map((item) => {
              const conflicts = detectPromptTemplateConflicts(item.trigger, {
                engineCommands,
                skills: activeSkills,
                templates,
                excludeTemplateId: item.id,
              });
              return (
                <div key={item.id} className={styles.card}>
                  <div className={styles.cardHead}>
                    <div className={styles.cardInfo}>
                      <div className={styles.titleLine}>
                        <code className={styles.triggerCode}>/{item.trigger}</code>
                        <span className={styles.cardTitle}>{item.title}</span>
                        {item.builtInId && <span className={styles.badge}>内置示例</span>}
                        {conflicts.length > 0 && (
                          <span className={styles.conflictBadge}>
                            {t("template.conflictBadge")} · {conflicts.map((c) => c.sourceLabel).join("/")}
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
