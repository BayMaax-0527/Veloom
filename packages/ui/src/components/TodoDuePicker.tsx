import { useT } from "../app/UseLocale.js";
import { DatePickerPopover } from "./DatePickerPopover.js";
import { TimePickerPopover } from "./TimePickerPopover.js";
import { localDateOffsetIso, nextFridayIso } from "./TodoReviewHubHelpers.js";

interface Props {
  date: string;
  time: string;
  disabled?: boolean;
  closed?: boolean;
  onDate(value: string): void;
  onTime(value: string): void;
}

export function TodoDuePicker({ date, time, onDate, onTime, disabled, closed }: Props) {
  const { t } = useT();
  const choices = [
    ["today", t("lt.due.today"), localDateOffsetIso(0)],
    ["tomorrow", t("lt.due.tomorrow"), localDateOffsetIso(1)],
    ["friday", t("lt.due.thisFriday"), nextFridayIso()],
  ] as const;
  return (
    <div className="vl-todo-due-row">
      <div className="vl-todo-due-inputs">
        <DatePickerPopover
          ariaLabel={t("lt.due.dateAria")}
          value={date}
          onChange={onDate}
          disabled={disabled || closed}
        />
        {date && (!closed || time) && (
          <TimePickerPopover
            ariaLabel={t("lt.due.timeAria")}
            optional
            value={time}
            onChange={onTime}
            disabled={disabled || closed}
          />
        )}
      </div>
      {!closed && (
        <div className="vl-todo-due-presets">
          {choices.map(([id, label, value]) => (
            <button
              key={id}
              type="button"
              disabled={disabled}
              className={"vl-todo-preset-chip" + (date === value ? " is-active" : "")}
              onClick={() => onDate(value)}
            >
              {label}
            </button>
          ))}
          {date && (
            <button
              type="button"
              className="vl-modal-text-btn vl-todo-due-clear"
              disabled={disabled}
              onClick={() => onDate("")}
            >
              {t("lt.common.clear")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
