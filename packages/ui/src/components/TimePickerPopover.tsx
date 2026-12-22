import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Clock } from "lucide-react";
import { useT } from "../app/UseLocale.js";

export interface TimePickerPopoverProps {
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  ariaLabel?: string;
  optional?: boolean;
  className?: string;
}

const HOURS = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, "0"));
const MINUTES = Array.from({ length: 60 }, (_, i) => String(i).padStart(2, "0"));

function parseTime(raw: string): { hour: string; minute: string } {
  const m = /^(\d{1,2}):(\d{1,2})$/.exec(raw.trim());
  if (!m) return { hour: "09", minute: "00" };
  const h = Math.max(0, Math.min(23, Number(m[1])));
  const min = Math.max(0, Math.min(59, Number(m[2])));
  return { hour: String(h).padStart(2, "0"), minute: String(min).padStart(2, "0") };
}

export function TimePickerPopover({
  value,
  onChange,
  disabled = false,
  ariaLabel,
  optional = false,
  className = "",
}: TimePickerPopoverProps) {
  const { t } = useT();
  const resolvedAriaLabel = ariaLabel ?? t("cc.timePicker.aria");
  const { hour, minute } = useMemo(() => parseTime(value), [value]);
  const empty = optional && !value;
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const hourListRef = useRef<HTMLDivElement | null>(null);
  const minListRef = useRef<HTMLDivElement | null>(null);

  const syncPosition = useCallback(() => {
    const btn = triggerRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const popW = 172;
    const popH = popoverRef.current?.offsetHeight || 246;
    const gap = 6;

    let left = rect.left;
    if (left + popW > window.innerWidth - 12) {
      left = Math.max(12, window.innerWidth - popW - 12);
    }
    if (left < 12) left = 12;

    let top = rect.bottom + gap;
    if (top + popH > window.innerHeight - 12 && rect.top - gap - popH >= 12) {
      top = rect.top - gap - popH;
    }
    top = Math.max(12, Math.min(top, window.innerHeight - popH - 12));
    setPos({ left: Math.round(left), top: Math.round(top) });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    syncPosition();
    const scrollSelected = (el: HTMLDivElement | null) => {
      const active = el?.querySelector<HTMLElement>(".is-selected");
      if (el && active) {
        el.scrollTop = Math.max(0, active.offsetTop - el.clientHeight / 2 + active.offsetHeight / 2);
      }
    };
    scrollSelected(hourListRef.current);
    scrollSelected(minListRef.current);
  }, [open, syncPosition]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onBlur = () => setOpen(false);
    const onResize = () => syncPosition();

    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onBlur);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("resize", onResize);
    };
  }, [open, syncPosition]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-label={resolvedAriaLabel}
        title={
          optional
            ? empty
              ? t("cc.timePicker.optionalTooltip")
              : t("cc.timePicker.dueTimeTooltip", { time: value })
            : undefined
        }
        aria-haspopup="dialog"
        aria-expanded={open}
        className={`vl-picker-trigger vl-time-trigger${empty ? " is-placeholder" : ""}${className ? ` ${className}` : ""}`}
        onClick={() => !disabled && setOpen((v) => !v)}
      >
        <span>{empty ? t("cc.timePicker.placeholder") : `${hour}:${minute}`}</span>
        <Clock size={12.5} className="vl-picker-trigger-icon" aria-hidden="true" />
      </button>

      {open &&
        createPortal(
          <div
            ref={popoverRef}
            className="vl-picker-popover vl-time-popover"
            role="dialog"
            aria-label={resolvedAriaLabel}
            style={{ left: pos.left, top: pos.top }}
          >
            <div className="vl-time-columns">
              <div className="vl-time-col">
                <div className="vl-time-col-label">{t("cc.timePicker.hourShort")}</div>
                <div
                  ref={hourListRef}
                  className="vl-time-list"
                  role="listbox"
                  aria-label={t("cc.timePicker.hourAria")}
                >
                  {HOURS.map((h) => (
                    <button
                      key={h}
                      type="button"
                      role="option"
                      aria-selected={h === hour}
                      className={`vl-time-cell${h === hour ? " is-selected" : ""}`}
                      onClick={() => onChange(`${h}:${minute}`)}
                    >
                      {h}
                    </button>
                  ))}
                </div>
              </div>
              <div className="vl-time-col">
                <div className="vl-time-col-label">{t("cc.timePicker.minuteShort")}</div>
                <div
                  ref={minListRef}
                  className="vl-time-list"
                  role="listbox"
                  aria-label={t("cc.timePicker.minuteAria")}
                >
                  {MINUTES.map((m) => (
                    <button
                      key={m}
                      type="button"
                      role="option"
                      aria-selected={m === minute}
                      className={`vl-time-cell${m === minute ? " is-selected" : ""}`}
                      onClick={() => {
                        onChange(`${hour}:${m}`);
                        setOpen(false);
                      }}
                    >
                      {m}
                    </button>
                  ))}
                </div>
              </div>
            </div>
            {optional && (
              <div className="vl-date-foot">
                <button
                  type="button"
                  className="vl-modal-text-btn"
                  onClick={() => {
                    onChange("");
                    setOpen(false);
                    triggerRef.current?.focus();
                  }}
                >
                  {t("cc.timePicker.noTimeLimit")}
                </button>
              </div>
            )}
          </div>,
          document.body
        )}
    </>
  );
}
