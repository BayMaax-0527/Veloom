import { X } from "lucide-react";
import { useEffect, useState } from "react";
import type { ManagedPersonalSkill, SavePersonalSkillInput } from "@veloom/shared";
import { useT } from "../app/UseLocale.js";
import styles from "./PersonalSkillEditorModal.module.css";

export interface PersonalSkillDraftPreview {
  name: string;
  description: string;
  body: string;
  risks?: string[];
}

export interface PersonalSkillEditorModalProps {
  open: boolean;
  editingSkill?: ManagedPersonalSkill;
  initialBody?: string;
  initialDraft?: PersonalSkillDraftPreview;
  onClose: () => void;
  onSubmit: (input: SavePersonalSkillInput) => Promise<string | null>;
}

export function PersonalSkillEditorModal({
  open,
  editingSkill,
  initialBody = "",
  initialDraft,
  onClose,
  onSubmit,
}: PersonalSkillEditorModalProps) {
  const { t } = useT();
  const [name, setName] = useState(editingSkill?.name ?? initialDraft?.name ?? "");
  const [description, setDescription] = useState(
    editingSkill?.description ?? initialDraft?.description ?? ""
  );
  const [body, setBody] = useState(initialDraft?.body ?? initialBody);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setName(editingSkill?.name ?? initialDraft?.name ?? "");
    setDescription(editingSkill?.description ?? initialDraft?.description ?? "");
    setBody(initialDraft?.body ?? initialBody);
    setError(null);
  }, [open, editingSkill, initialBody, initialDraft]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !saving) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, saving, onClose]);

  if (!open) return null;

  const canSave = Boolean(name.trim() && description.trim() && body.trim()) && !saving;

  const handleSave = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      const err = await onSubmit({
        name: name.trim(),
        description: description.trim(),
        body: body.trim(),
        ...(editingSkill ? { overwriteManagedId: editingSkill.id } : {}),
      });
      if (err) setError(err);
      else onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className={styles.backdrop}
      role="presentation"
      onClick={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="personal-skill-editor-title"
      >
        <div className={styles.header}>
          <h2 id="personal-skill-editor-title" className={styles.title}>
            {editingSkill
              ? t("pc.skills.modalEditTitle")
              : initialDraft
                ? t("pc.skills.modalReviewTitle")
                : t("pc.skills.modalCreateTitle")}
          </h2>
          <button
            type="button"
            className={styles.closeBtn}
            aria-label={t("common.close")}
            disabled={saving}
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </div>

        <div className={styles.body}>
          <p className={styles.hint}>{t("pc.skills.modalScopeHint")}</p>
          {editingSkill?.externallyModified && (
            <div className={styles.warnBanner}>{t("pc.skills.modalModifiedWarn")}</div>
          )}
          {Boolean(initialDraft?.risks?.length) && (
            <div className={styles.warnBanner}>
              {t("pc.skills.modalRiskWarn", { risks: initialDraft!.risks!.join(", ") })}
            </div>
          )}
          {error && <div className={styles.errorBanner}>{error}</div>}

          <label className={styles.field}>
            <span className={styles.label}>{t("pc.skills.fieldName")}</span>
            <input
              type="text"
              className={styles.input}
              maxLength={64}
              value={name}
              placeholder={t("pc.skills.fieldNamePlaceholder")}
              onChange={(e) => setName(e.target.value)}
            />
          </label>

          <label className={styles.field}>
            <span className={styles.label}>{t("pc.skills.fieldDesc")}</span>
            <input
              type="text"
              className={styles.input}
              maxLength={220}
              value={description}
              placeholder={t("pc.skills.fieldDescPlaceholder")}
              onChange={(e) => setDescription(e.target.value)}
            />
          </label>

          <label className={styles.field}>
            <span className={styles.label}>{t("pc.skills.fieldBody")}</span>
            <textarea
              className={styles.textarea}
              value={body}
              placeholder={t("pc.skills.fieldBodyPlaceholder")}
              onChange={(e) => setBody(e.target.value)}
            />
          </label>
        </div>

        <div className={styles.footer}>
          <button type="button" className={styles.cancelBtn} disabled={saving} onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className={styles.saveBtn}
            disabled={!canSave}
            onClick={() => void handleSave()}
          >
            {t("pc.skills.modalSave")}
          </button>
        </div>
      </div>
    </div>
  );
}
