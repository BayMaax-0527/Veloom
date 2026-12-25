import { CalendarClock } from "lucide-react";
import { useT } from "../app/UseLocale.js";
import {
  canSchedulePending,
  defaultSchedule,
  type ReviewMaterial,
  type Schedule,
} from "./CoreDeliveryReviewParts.js";
import { DatePickerPopover } from "./DatePickerPopover.js";
import { TimePickerPopover } from "./TimePickerPopover.js";

function SchedulePoint({
  kind,
  value,
  change,
}: {
  kind: "start" | "end";
  value: string;
  change: (value: string) => void;
}) {
  const { t } = useT();
  const [date, time] = value.split("T");
  const timeLabel = kind === "start" ? t("dr.sched.startTime") : t("dr.sched.endTime");
  const dateLabel = kind === "start" ? t("dr.sched.startDate") : t("dr.sched.endDate");
  return (
    <div role="group" aria-label={timeLabel}>
      <small>{timeLabel}</small>
      <div className="lc-row">
        <DatePickerPopover
          required
          ariaLabel={dateLabel}
          value={date}
          onChange={(next) => change(next + "T" + time)}
        />
        <TimePickerPopover
          ariaLabel={timeLabel}
          value={time}
          onChange={(next) => change(date + "T" + next)}
        />
      </div>
    </div>
  );
}

export function Timing({
  value,
  update,
  reviews,
}: {
  value: Schedule | null;
  update: (schedule: Schedule | null) => void;
  reviews: ReviewMaterial[];
}) {
  const { t } = useT();
  const eligible = canSchedulePending(reviews);
  return (
    <div className="lc-delivery-time">
      <div className="lc-bar">
        <b>{value ? t("dr.timing.scheduled") : t("dr.timing.immediate")}</b>
        <button
          type="button"
          className="vl-modal-pill-btn"
          aria-pressed={!!value}
          disabled={value?.onlyIfPending}
          onClick={() => update(value ? null : defaultSchedule(Date.now()))}
        >
          <CalendarClock size={14} />
          {value ? t("dr.timing.switchImmediate") : t("dr.timing.setWindow")}
        </button>
      </div>
      {value && (
        <div className="lc-delivery-fields">
          <SchedulePoint
            kind="start"
            value={value.start}
            change={(start) => update({ ...value, ...defaultSchedule(Date.now(), start) })}
          />
          <SchedulePoint kind="end" value={value.end} change={(end) => update({ ...value, end })} />
        </div>
      )}
      {value && (eligible || value.onlyIfPending) && (
        <>
          <label className="lc-delivery-choice">
            <input
              type="checkbox"
              checked={!!value.onlyIfPending}
              onChange={(e) => update({ ...value, onlyIfPending: e.target.checked ? true : undefined })}
            />
            <span>
              {t("dr.timing.onlyIfPending")}
              <small>{t("dr.timing.onlyIfPendingHint")}</small>
            </span>
          </label>
          {value.onlyIfPending &&
            (eligible ? (
              reviews.map(({ view }) => (
                <small key={view.reviewId}>
                  <bdi dir="ltr">{view.target}</bdi> · <bdi>{view.pendingSubject}</bdi>
                </small>
              ))
            ) : (
              <div className="lc-alert" role="alert">
                {t("dr.timing.pendingChanged")}
              </div>
            ))}
        </>
      )}
      <small>
        {value ? t("dr.timing.windowHint") : t("dr.timing.ttlHint")}
        {t("dr.timing.onceHint")}
      </small>
    </div>
  );
}
