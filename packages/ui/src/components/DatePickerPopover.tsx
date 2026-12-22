import type { I18nKey } from "@veloom/shared/I18n.js";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Calendar, ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { useT } from "../app/UseLocale.js";

export interface DatePickerPopoverProps {
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  ariaLabel?: string;
  placeholder?: string;
  required?: boolean;
  className?: string;
}

const WEEKDAY_KEYS = [
  "sk.dateSun",
  "sk.dateMon",
  "sk.dateTue",
  "sk.dateWed",
  "sk.dateThu",
  "sk.dateFri",
  "sk.dateSat",
] as const satisfies readonly I18nKey[];
const MONTH_KEYS = [
  "sk.month1",
  "sk.month2",
  "sk.month3",
  "sk.month4",
  "sk.month5",
  "sk.month6",
  "sk.month7",
  "sk.month8",
  "sk.month9",
  "sk.month10",
  "sk.month11",
  "sk.month12",
] as const satisfies readonly I18nKey[];

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function toIsoDate(year: number, monthIndex: number, day: number): string {
  return `${year}-${pad2(monthIndex + 1)}-${pad2(day)}`;
}

function parseIsoDate(raw: string): { year: number; month: number; day: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]) - 1;
  const day = Number(m[3]);
  const check = new Date(year, month, day);
  if (check.getFullYear() !== year || check.getMonth() !== month || check.getDate() !== day) {
    return null;
  }
  return { year, month, day };
}

function todayParts(): { year: number; month: number; day: number; iso: string } {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth();
  const day = now.getDate();
  return { year, month, day, iso: toIsoDate(year, month, day) };
}

interface DayCell {
  iso: string;
  day: number;
  outside: boolean;
}

function buildCalendarGrid(year: number, month: number): DayCell[] {
  const firstDow = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const prevMonthDate = new Date(year, month, 0);
  const prevYear = prevMonthDate.getFullYear();
  const prevMonth = prevMonthDate.getMonth();
  const prevDays = prevMonthDate.getDate();

  const nextMonthDate = new Date(year, month + 1, 1);
  const nextYear = nextMonthDate.getFullYear();
  const nextMonth = nextMonthDate.getMonth();

  const cells: DayCell[] = [];
  for (let i = firstDow - 1; i >= 0; i--) {
    const d = prevDays - i;
    cells.push({ iso: toIsoDate(prevYear, prevMonth, d), day: d, outside: true });
  }
  for (let d = 1; d <= daysInMonth; d++) {
    cells.push({ iso: toIsoDate(year, month, d), day: d, outside: false });
  }
  let trailing = 1;
  while (cells.length < 42) {
    cells.push({ iso: toIsoDate(nextYear, nextMonth, trailing), day: trailing, outside: true });
    trailing += 1;
  }
  return cells;
}

export function DatePickerPopover({
  value,
  onChange,
  disabled = false,
  ariaLabel,
  placeholder,
  required = false,
  className = "",
}: DatePickerPopoverProps) {
  const { t } = useT();
  const resolvedAriaLabel = ariaLabel ?? t("sk.dateSelect");
  const resolvedPlaceholder = placeholder ?? t("sk.datePlaceholder");
  const today = useMemo(() => todayParts(), []);
  const parsed = useMemo(() => parseIsoDate(value), [value]);

  const [open, setOpen] = useState(false);
  const [pickingMonth, setPickingMonth] = useState(false);
  const [viewYear, setViewYear] = useState(() => parsed?.year ?? today.year);
  const [viewMonth, setViewMonth] = useState(() => parsed?.month ?? today.month);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const syncPosition = useCallback(() => {
    const btn = triggerRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const popW = 268;
    const popH = popoverRef.current?.offsetHeight || 314;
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
    setPos({ left: Math.round(left), top: Math.round(top) });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    syncPosition();
  }, [open, pickingMonth, syncPosition]);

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

  const openPopover = () => {
    if (disabled) return;
    if (open) {
      setOpen(false);
      return;
    }
    const base = parseIsoDate(value);
    setViewYear(base?.year ?? today.year);
    setViewMonth(base?.month ?? today.month);
    setPickingMonth(false);
    setOpen(true);
  };

  const shiftMonth = (delta: number) => {
    const next = new Date(viewYear, viewMonth + delta, 1);
    setViewYear(next.getFullYear());
    setViewMonth(next.getMonth());
  };

  const cells = useMemo(() => buildCalendarGrid(viewYear, viewMonth), [viewYear, viewMonth]);
  const displayLabel = parsed
    ? `${parsed.year}/${pad2(parsed.month + 1)}/${pad2(parsed.day)}`
    : resolvedPlaceholder;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-label={resolvedAriaLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        className={`vl-picker-trigger vl-date-trigger${parsed ? "" : " is-placeholder"}${className ? ` ${className}` : ""}`}
        onClick={openPopover}
      >
        <span>{displayLabel}</span>
        <Calendar size={13} className="vl-picker-trigger-icon" aria-hidden="true" />
      </button>

      {open &&
        createPortal(
          <div
            ref={popoverRef}
            className="vl-picker-popover vl-date-popover"
            role="dialog"
            aria-label={resolvedAriaLabel}
            style={{ left: pos.left, top: pos.top }}
          >
            <div className="vl-date-head">
              <button
                type="button"
                className="vl-date-month-btn"
                aria-expanded={pickingMonth}
                onClick={() => setPickingMonth((v) => !v)}
              >
                <span>
                  {pickingMonth
                    ? t("sk.dateYear", { year: viewYear })
                    : t("sk.dateYearMonth", { year: viewYear, month: t(MONTH_KEYS[viewMonth]) })}
                </span>
                <ChevronDown size={13} className="vl-date-month-chevron" aria-hidden="true" />
              </button>
              <div className="vl-date-nav-group">
                <button
                  type="button"
                  className="vl-date-nav-btn"
                  aria-label={pickingMonth ? t("sk.datePrevYear") : t("sk.datePrevMonth")}
                  onClick={() => (pickingMonth ? setViewYear((y) => y - 1) : shiftMonth(-1))}
                >
                  <ChevronLeft size={14} />
                </button>
                <button
                  type="button"
                  className="vl-date-nav-btn"
                  aria-label={pickingMonth ? t("sk.dateNextYear") : t("sk.dateNextMonth")}
                  onClick={() => (pickingMonth ? setViewYear((y) => y + 1) : shiftMonth(1))}
                >
                  <ChevronRight size={14} />
                </button>
              </div>
            </div>

            {pickingMonth ? (
              <div className="vl-date-months-grid">
                {MONTH_KEYS.map((monthKey, idx) => {
                  const isSelected = parsed?.year === viewYear && parsed?.month === idx;
                  const isCurrent = today.year === viewYear && today.month === idx;
                  return (
                    <button
                      key={monthKey}
                      type="button"
                      className={`vl-date-month-cell${isSelected ? " is-selected" : isCurrent ? " is-current" : ""}`}
                      onClick={() => {
                        setViewMonth(idx);
                        setPickingMonth(false);
                      }}
                    >
                      {t(monthKey)}
                    </button>
                  );
                })}
              </div>
            ) : (
              <>
                <div className="vl-date-weekdays" aria-hidden="true">
                  {WEEKDAY_KEYS.map((dayKey) => (
                    <span key={dayKey} className="vl-date-weekday">
                      {t(dayKey)}
                    </span>
                  ))}
                </div>

                <div className="vl-date-grid" role="grid">
                  {cells.map((cell) => {
                    const isSelected = cell.iso === value;
                    const isToday = cell.iso === today.iso;
                    return (
                      <button
                        key={cell.iso}
                        type="button"
                        className={`vl-date-day${cell.outside ? " is-outside" : ""}${isToday ? " is-today" : ""}${isSelected ? " is-selected" : ""}`}
                        aria-pressed={isSelected}
                        onClick={() => {
                          onChange(cell.iso);
                          setOpen(false);
                        }}
                      >
                        {cell.day}
                      </button>
                    );
                  })}
                </div>
              </>
            )}

            <div className="vl-date-foot">
              {!required && (
                <button
                  type="button"
                  className="vl-modal-text-btn"
                  disabled={!value}
                  onClick={() => {
                    onChange("");
                    setOpen(false);
                  }}
                >
                  {t("sk.dateClear")}
                </button>
              )}
              <button
                type="button"
                className="vl-modal-text-btn"
                onClick={() => {
                  onChange(today.iso);
                  setOpen(false);
                }}
              >
                {t("sk.dateToday")}
              </button>
            </div>
          </div>,
          document.body
        )}
    </>
  );
}
