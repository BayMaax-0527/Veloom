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
  const choices = [
    ["今天", localDateOffsetIso(0)],
    ["明天", localDateOffsetIso(1)],
    ["本周五", nextFridayIso()],
  ];
  return (
    <div className="vl-todo-due-row">
      <div className="vl-todo-due-inputs">
        <DatePickerPopover
          ariaLabel="截止日期"
          value={date}
          onChange={onDate}
          disabled={disabled || closed}
        />
        {date && (!closed || time) && (
          <TimePickerPopover
            ariaLabel="截止时间"
            optional
            value={time}
            onChange={onTime}
            disabled={disabled || closed}
          />
        )}
      </div>
      {!closed && (
        <div className="vl-todo-due-presets">
          {choices.map(([label, value]) => (
            <button
              key={label}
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
              清除
            </button>
          )}
        </div>
      )}
    </div>
  );
}
