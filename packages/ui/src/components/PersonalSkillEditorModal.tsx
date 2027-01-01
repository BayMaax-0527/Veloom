import type {
  ManagedPersonalSkill,
  PersonalSkillReviewDraft,
  PersonalSkillShardInput,
  SavePersonalSkillInput,
} from "@veloom/shared";
import {
  assertSkillSize,
  MAX_SKILL_BODY_BYTES,
  MAX_SKILL_SHARD_BYTES,
} from "@veloom/shared/PersonalSkillShards.js";
import { useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { confirmAction } from "./ConfirmDialog.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../primitives/Dialog.js";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../primitives/Tabs.js";
import styles from "./PersonalSkillEditorModal.module.css";

export interface PersonalSkillEditorModalProps {
  open: boolean;
  editingSkill?: ManagedPersonalSkill;
  initialBody?: string;
  initialShards?: PersonalSkillShardInput[];
  changedShards?: string[];
  bodyChanged?: boolean;
  initialDraft?: PersonalSkillReviewDraft;
  onClose: (saved?: boolean) => void;
  onSubmit: (input: SavePersonalSkillInput) => Promise<string | null>;
}

export function PersonalSkillEditorModal(props: PersonalSkillEditorModalProps) {
  return props.open ? <SkillEditor {...props} /> : null;
}

function SkillEditor({
  editingSkill,
  initialBody = "",
  initialShards,
  initialDraft,
  changedShards = initialDraft?.changedShards,
  bodyChanged = initialDraft?.bodyChanged,
  onClose,
  onSubmit,
}: PersonalSkillEditorModalProps) {
  const { t } = useT();
  const base = editingSkill ?? initialDraft;
  const reference = base?.kind === "replication";
  const overview = reference ? "REFERENCE.md" : "SKILL.md";
  const original = initialDraft?.body ?? initialBody;
  const parts = initialDraft?.shards ?? initialShards ?? [];
  const removed = initialDraft?.removeShards ?? [];
  const update = Boolean(initialDraft?.overwriteManagedId || editingSkill?.externallyModified);
  const [name, setName] = useState(base?.name ?? "");
  const [description, setDescription] = useState(base?.description ?? "");
  const [body, setBody] = useState(original);
  const [shards, setShards] = useState(parts);
  const [active, setActive] = useState(
    () =>
      (update && !bodyChanged && parts.find((part) => changedShards?.includes(part.name))?.name) || overview
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = shards.find((part) => part.name === active);
  const parameterIndex = reference ? parts.findIndex((part) => part.name === "parameters") : -1;
  const hasParameters = parameterIndex >= 0;
  const logicLabel = t("pc.references.logic");
  const parametersLabel = t("pc.references.parameters");
  const sections = [
    {
      key: overview,
      label: hasParameters ? logicLabel : t(reference ? "pc.references.overview" : "pc.skills.overview"),
      text: body,
      changed: body !== original || (update && bodyChanged),
    },
    ...shards.map((part, index) => ({
      key: part.name,
      label: index === parameterIndex ? parametersLabel : part.title || part.name,
      text: part.contentMarkdown,
      changed:
        parts[index]?.contentMarkdown !== part.contentMarkdown ||
        (update && changedShards?.includes(part.name)),
    })),
  ];
  // Only move the tab. Keep the original shard order for edits and saves.
  if (parameterIndex > 0) sections.splice(1, 0, ...sections.splice(parameterIndex + 1, 1));
  const canSave = Boolean(name.trim() && description.trim() && body.trim()) && !saving;
  const isDirty =
    name !== (base?.name ?? "") ||
    description !== (base?.description ?? "") ||
    body !== original ||
    shards.some((part, index) => part.contentMarkdown !== parts[index]?.contentMarkdown);

  function requestClose() {
    if (saving) return;
    if (!isDirty) {
      onClose();
      return;
    }
    void confirmAction({
      title: t("pc.skills.discardUnsavedTitle"),
      description: t("pc.skills.discardUnsavedDesc"),
      confirmLabel: t("sk.discardChanges"),
      tone: "danger",
    }).then((ok) => {
      if (ok) onClose();
    });
  }

  async function handleSave() {
    if (!canSave) return;
    for (const part of sections) {
      const isShard = part.key !== overview;
      try {
        assertSkillSize(part.text, isShard);
      } catch {
        setActive(part.key);
        setError(
          t("pc.skills.sectionTooLong", {
            section: part.label,
            limit: (isShard ? MAX_SKILL_SHARD_BYTES : MAX_SKILL_BODY_BYTES) / 1024,
          })
        );
        return;
      }
    }
    setSaving(true);
    setError(null);
    try {
      // Reviews send the full approved draft. A settings edit only replaces
      // changed parts so unrelated files retain their exact contents.
      const writes = initialDraft
        ? shards
        : shards.filter(
            (part, index) =>
              changedShards?.includes(part.name) || part.contentMarkdown !== parts[index]?.contentMarkdown
          );
      const err = await onSubmit({
        name: name.trim(),
        description: description.trim(),
        body,
        ...(base?.kind ? { kind: base.kind } : {}),
        ...(base?.targetFormat ? { targetFormat: base.targetFormat } : {}),
        ...(editingSkill ? { overwriteManagedId: editingSkill.id } : {}),
        ...(writes.length ? { shards: writes } : {}),
        ...(removed.length ? { removeShards: removed } : {}),
      });
      if (err) setError(err);
      else onClose(true);
    } catch (reason) {
      setError(formatIpcError(reason, t(reference ? "pc.references.saveFailed" : "pc.skills.saveFailed")));
    } finally {
      setSaving(false);
    }
  }

  const isParameterRecord = hasParameters && current?.name === "parameters";
  const isLogic = hasParameters && !current;
  const field = (
    <label className={styles.field}>
      <span className={styles.label}>
        {isLogic
          ? logicLabel
          : isParameterRecord
            ? parametersLabel
            : current
              ? t("pc.skills.partBody", { name: reference ? current.title || current.name : current.name })
              : t(reference ? "pc.references.fieldBody" : "pc.skills.fieldBody")}
      </span>
      <textarea
        key={active}
        className={styles.textarea}
        value={current?.contentMarkdown ?? body}
        disabled={saving}
        placeholder={
          isLogic
            ? t("pc.references.logicExample")
            : isParameterRecord
              ? t("pc.references.parametersExample")
              : t(reference ? "pc.references.fieldBodyPlaceholder" : "pc.skills.fieldBodyPlaceholder")
        }
        onChange={(e) => {
          const next = e.target.value;
          if (current)
            setShards((items) =>
              items.map((item) => (item.name === active ? { ...item, contentMarkdown: next } : item))
            );
          else setBody(next);
        }}
      />
    </label>
  );

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) requestClose();
      }}
    >
      <DialogContent size={shards.length ? "lg" : "md"} className={styles.editor}>
        <DialogHeader className={styles.header} showClose={!saving}>
          <DialogTitle>
            {editingSkill
              ? t(reference ? "pc.references.modalEditTitle" : "pc.skills.modalEditTitle")
              : update
                ? t(reference ? "pc.references.modalUpdateTitle" : "pc.skills.modalUpdateTitle")
                : initialDraft
                  ? t(reference ? "pc.references.modalReviewTitle" : "pc.skills.modalReviewTitle")
                  : t("pc.skills.modalCreateTitle")}
          </DialogTitle>
          <DialogDescription className={styles.hint}>
            {reference
              ? [
                  base.targetFormat?.toUpperCase(),
                  t(hasParameters ? "pc.references.logicScope" : "pc.references.scope"),
                ]
                  .filter(Boolean)
                  .join(" · ")
              : t("pc.skills.modalScopeHint")}
          </DialogDescription>
        </DialogHeader>
        <div className={styles.body}>
          {editingSkill?.externallyModified && (
            <div className={styles.warnBanner}>
              {t(reference ? "pc.references.modalModifiedWarn" : "pc.skills.modalModifiedWarn")}
            </div>
          )}
          {initialDraft?.risks?.length ? (
            <div className={styles.warnBanner}>
              {t("pc.skills.modalRiskWarn", { risks: initialDraft.risks.join(", ") })}
            </div>
          ) : null}
          {update && removed.length > 0 && (
            <div className={styles.warnBanner}>
              {t("pc.skills.removedParts", { names: removed.join(", ") })}
            </div>
          )}
          <div className={styles.metadata}>
            <label className={styles.field}>
              <span className={styles.label}>
                {t(reference ? "pc.references.fieldName" : "pc.skills.fieldName")}
              </span>
              <input
                type="text"
                className={styles.input}
                maxLength={64}
                value={name}
                disabled={saving}
                placeholder={t(
                  reference ? "pc.references.fieldNamePlaceholder" : "pc.skills.fieldNamePlaceholder"
                )}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <label className={styles.field}>
              <span className={styles.label}>
                {t(reference ? "pc.references.fieldDesc" : "pc.skills.fieldDesc")}
              </span>
              <input
                type="text"
                className={styles.input}
                maxLength={220}
                value={description}
                disabled={saving}
                placeholder={t(
                  reference ? "pc.references.fieldDescPlaceholder" : "pc.skills.fieldDescPlaceholder"
                )}
                onChange={(e) => setDescription(e.target.value)}
              />
            </label>
          </div>
          {shards.length ? (
            <Tabs value={active} onValueChange={setActive} variant="compact">
              <TabsList
                className={styles.sections}
                aria-label={t(reference ? "pc.references.skillSections" : "pc.skills.skillSections")}
              >
                {sections.map((part) => (
                  <TabsTrigger
                    key={part.key}
                    value={part.key}
                    title={part.label}
                    className={styles.section}
                    ref={active === part.key ? revealActive : undefined}
                  >
                    <span className={styles.caption}>{part.label}</span>
                    {part.changed && <span className={styles.changed}>{t("pc.skills.changedPart")}</span>}
                  </TabsTrigger>
                ))}
              </TabsList>
              <TabsContent key={active} value={active}>
                {field}
              </TabsContent>
            </Tabs>
          ) : (
            field
          )}
        </div>
        {error && (
          <div role="alert" className={styles.errorBanner}>
            {error}
          </div>
        )}
        <div className={styles.footer}>
          <button type="button" className={styles.cancelBtn} disabled={saving} onClick={() => onClose()}>
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className={styles.saveBtn}
            aria-busy={saving}
            disabled={!canSave}
            onClick={() => void handleSave()}
          >
            {t(saving ? "pc.common.saving" : reference ? "pc.references.modalSave" : "pc.skills.modalSave")}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function revealActive(button: HTMLButtonElement | null) {
  button?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
}
