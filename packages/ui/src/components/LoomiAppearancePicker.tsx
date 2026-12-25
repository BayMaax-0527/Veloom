import { PencilLine } from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import {
  DEFAULT_LOOMI_NAME,
  getLoomiDisplayName,
  MAX_LOOMI_NAME_LENGTH,
  normalizeLoomiAppearance,
  normalizeLoomiName,
  type LoomiAppearanceConfig,
  type LoomiAppearancePatch,
} from "@veloom/shared";
import { LoomiAvatar, LoomiSwatch } from "./LoomiAvatar.js";
import {
  LOOMI_ICON_STYLE_CATALOG,
  LOOMI_MOUTH_CATALOG,
  LOOMI_PALETTE_CATALOG,
  LOOMI_SPECIES_CATALOG,
} from "./LoomiCatalog.js";
import { LoomiNavIcon } from "./LoomiNavIcon.js";
import { useT } from "../app/UseLocale.js";
import styles from "./LoomiAppearancePicker.module.css";

export interface LoomiAppearancePickerProps {
  value?: Partial<LoomiAppearanceConfig> | null;
  onChange: (patch: LoomiAppearancePatch) => void | Promise<unknown>;
}

const mouths = { smile: "◡", cat: "ω", none: "·" };

function navigate(event: KeyboardEvent<HTMLDivElement>, columns = 1) {
  const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }[event.key];
  if (!step || !(event.target instanceof HTMLButtonElement)) return;
  const radios = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
  const index = radios.indexOf(event.target);
  if (index < 0) return;
  event.preventDefault();
  const next = radios[(index + step + radios.length) % radios.length];
  next.focus();
  next.click();
}

export function LoomiAppearancePicker({ value, onChange }: LoomiAppearancePickerProps) {
  const { t } = useT();
  const appearance = normalizeLoomiAppearance(value);
  const displayName = getLoomiDisplayName(appearance);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(displayName);
  const inputRef = useRef<HTMLInputElement>(null);
  const namePillRef = useRef<HTMLButtonElement>(null);
  const draftRef = useRef(draft);
  const editingRef = useRef(editing);
  const cancelledRef = useRef(false);
  const committedRef = useRef(false);
  const displayNameRef = useRef(displayName);
  const onChangeRef = useRef(onChange);

  draftRef.current = draft;
  editingRef.current = editing;
  displayNameRef.current = displayName;
  onChangeRef.current = onChange;

  useEffect(() => {
    if (!editing) setDraft(displayName);
  }, [displayName, editing]);

  useEffect(() => {
    if (!editing) return;
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
    const onNativeKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      cancelledRef.current = true;
      editingRef.current = false;
      setEditing(false);
      setDraft(displayNameRef.current);
      requestAnimationFrame(() => namePillRef.current?.focus({ preventScroll: true }));
    };
    input.addEventListener("keydown", onNativeKeyDown);
    return () => input.removeEventListener("keydown", onNativeKeyDown);
  }, [editing]);

  // Flush any in-progress rename when the popover closes via outside pointerdown before input blur fires.
  useEffect(
    () => () => {
      if (!editingRef.current || committedRef.current || cancelledRef.current) return;
      committedRef.current = true;
      editingRef.current = false;
      const nextNormalized = normalizeLoomiName(draftRef.current);
      const nextDisplay = nextNormalized ?? DEFAULT_LOOMI_NAME;
      if (nextDisplay !== displayNameRef.current) {
        void onChangeRef.current({ name: nextNormalized ?? "" });
      }
    },
    []
  );

  function startEdit() {
    cancelledRef.current = false;
    committedRef.current = false;
    draftRef.current = displayName;
    setDraft(displayName);
    setEditing(true);
  }

  function commitEdit() {
    if (!editingRef.current || committedRef.current || cancelledRef.current) return;
    committedRef.current = true;
    editingRef.current = false;
    const nextNormalized = normalizeLoomiName(draftRef.current);
    const nextDisplay = nextNormalized ?? DEFAULT_LOOMI_NAME;
    setEditing(false);
    setDraft(nextDisplay);
    if (nextDisplay !== displayNameRef.current) {
      void onChangeRef.current({ name: nextNormalized ?? "" });
    }
  }

  const index = LOOMI_ICON_STYLE_CATALOG.findIndex((style) => style.id === appearance.iconStyle);
  const current = LOOMI_ICON_STYLE_CATALOG[index];
  const next = LOOMI_ICON_STYLE_CATALOG[(index + 1) % LOOMI_ICON_STYLE_CATALOG.length];
  return (
    <div className={styles.picker}>
      <div className={styles.header}>
        <div className={styles.nameControl}>
          {editing ? (
            <div className={styles.nameField}>
              <input
                ref={inputRef}
                type="text"
                className={styles.nameInput}
                value={draft}
                placeholder={DEFAULT_LOOMI_NAME}
                maxLength={MAX_LOOMI_NAME_LENGTH}
                aria-label={t("lc.appear.renameAria")}
                onChange={(event) => {
                  draftRef.current = event.target.value;
                  setDraft(event.target.value);
                }}
                onBlur={commitEdit}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === "Enter") {
                    event.preventDefault();
                    commitEdit();
                  }
                }}
              />
              <PencilLine size={12} className={styles.nameEditIcon} aria-hidden="true" />
            </div>
          ) : (
            <button
              ref={namePillRef}
              type="button"
              className={styles.namePill}
              aria-label={t("lc.appear.renameCurrentAria", { name: displayName })}
              title={t("lc.appear.renameTitle")}
              onClick={startEdit}
            >
              <span className={styles.nameText}>{displayName}</span>
              <PencilLine size={12} className={styles.nameEditIcon} aria-hidden="true" />
            </button>
          )}
        </div>
        <button
          className={styles.preview}
          type="button"
          aria-label={t("lc.appear.iconCurrentAria", { label: current.label })}
          title={t("lc.appear.iconNextTitle", { label: next.label })}
          onClick={() => void onChange({ iconStyle: next.id })}
        >
          <LoomiNavIcon appearance={appearance} />
          {current.label}
        </button>
      </div>
      <div
        className={styles.species}
        role="radiogroup"
        aria-label={t("lc.appear.speciesAria", { name: displayName })}
        onKeyDown={(event) => navigate(event, 4)}
      >
        {LOOMI_SPECIES_CATALOG.map((item) => (
          <button
            key={item.id}
            type="button"
            role="radio"
            tabIndex={item.id === appearance.species ? 0 : -1}
            aria-checked={item.id === appearance.species}
            onClick={() => void onChange({ species: item.id })}
          >
            <LoomiAvatar
              species={item.id}
              palette={appearance.palette}
              mouth={appearance.mouth}
              size={46}
              showShadow={false}
              animated={false}
            />
            {item.name}
          </button>
        ))}
      </div>
      <div className={styles.controls}>
        <div
          className={styles.swatches}
          role="radiogroup"
          aria-label={t("lc.appear.paletteAria", { name: displayName })}
          onKeyDown={navigate}
        >
          {LOOMI_PALETTE_CATALOG.map((item) => (
            <button
              key={item.id}
              type="button"
              role="radio"
              tabIndex={item.id === appearance.palette ? 0 : -1}
              aria-checked={item.id === appearance.palette}
              aria-label={item.label}
              title={item.label}
              onClick={() => void onChange({ palette: item.id })}
            >
              <LoomiSwatch palette={item.id} selected={item.id === appearance.palette} />
            </button>
          ))}
        </div>
        <span className={styles.mouthLabel} aria-hidden="true">
          {LOOMI_MOUTH_CATALOG.find((item) => item.id === appearance.mouth)?.label}
        </span>
        <div
          className={styles.mouths}
          role="radiogroup"
          aria-label={t("lc.appear.mouthAria")}
          onKeyDown={navigate}
        >
          {LOOMI_MOUTH_CATALOG.map((item) => (
            <button
              key={item.id}
              type="button"
              role="radio"
              tabIndex={item.id === appearance.mouth ? 0 : -1}
              aria-checked={item.id === appearance.mouth}
              aria-label={item.label}
              title={item.label}
              onClick={() => void onChange({ mouth: item.id })}
            >
              {mouths[item.id]}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
