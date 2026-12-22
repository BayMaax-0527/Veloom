import { formatLocaleDateTime, type I18nKey, t as translate } from "@veloom/shared/I18n.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { useEffect, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { TimePickerPopover } from "./TimePickerPopover.js";

const FREQUENCY_KEYS = {
  daily: "sk.freqDaily",
  workdays: "sk.freqWorkdays",
  weekly: "sk.freqWeekly",
  hourly: "sk.freqHourly",
  custom: "sk.freqCustom",
} as const satisfies Record<string, I18nKey>;
const WEEKDAY_KEYS = [
  "sk.weekdaySun",
  "sk.weekdayMon",
  "sk.weekdayTue",
  "sk.weekdayWed",
  "sk.weekdayThu",
  "sk.weekdayFri",
  "sk.weekdaySat",
] as const satisfies readonly I18nKey[];
type Frequency = keyof typeof FREQUENCY_KEYS;
interface Timing {
  frequency: Frequency;
  hour: string;
  minute: string;
  weekday: number;
}

function parseTiming(cron: string): Timing {
  const fallback: Timing = { frequency: "custom", hour: "09", minute: "00", weekday: 1 };
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return fallback;
  const [m, h, date, month, day] = fields;
  if (!/^\d{1,2}$/.test(m) || Number(m) > 59 || date !== "*" || month !== "*") return fallback;
  const minute = m.padStart(2, "0");
  if (h === "*" && day === "*") return { ...fallback, frequency: "hourly", minute };
  if (!/^\d{1,2}$/.test(h) || Number(h) > 23) return fallback;
  const hour = h.padStart(2, "0");
  if (day === "*") return { ...fallback, frequency: "daily", hour, minute };
  if (day === "1-5" || day === "1,2,3,4,5") return { ...fallback, frequency: "workdays", hour, minute };
  if (/^[0-7]$/.test(day)) return { frequency: "weekly", hour, minute, weekday: Number(day) % 7 };
  return fallback;
}

function cronFromTiming({ frequency, hour, minute, weekday }: Timing): string {
  if (frequency === "hourly") return `${Number(minute)} * * * *`;
  const day = frequency === "weekly" ? weekday : frequency === "workdays" ? "1-5" : "*";
  return `${Number(minute)} ${Number(hour)} * * ${day}`;
}

export function scheduleFrequencyLabel(cron: string): string {
  const { frequency, hour, minute, weekday } = parseTiming(cron);
  if (frequency === "custom") return `Cron · ${cron}`;
  if (frequency === "hourly") return translate("sk.freqHourlySummary", { minute });
  if (frequency === "weekly") {
    return translate("sk.freqWeeklySummary", {
      weekday: translate(WEEKDAY_KEYS[weekday]),
      hour,
      minute,
    });
  }
  return translate("sk.freqRegularSummary", {
    frequency: translate(FREQUENCY_KEYS[frequency]),
    hour,
    minute,
  });
}

type Preview = Awaited<ReturnType<Window["veloom"]["schedules"]["previewCron"]>>;

export function ScheduleTiming({
  cron,
  onChange,
  onValidityChange,
}: {
  cron: string;
  onChange: (value: string) => void;
  onValidityChange: (value: string | null) => void;
}) {
  const { t } = useT();
  const [custom, setCustom] = useState(false);
  const [preview, setPreview] = useState<{
    expression: string;
    result: Preview;
    previewFailed?: boolean;
  } | null>(null);
  const timing = parseTiming(cron);
  const frequency = custom ? "custom" : timing.frequency;
  const current = preview?.expression === cron ? preview.result : null;

  useEffect(() => {
    let active = true;
    const delayMs = custom ? 140 : 0;
    const run = () => {
      void getVeloomClient()
        .schedules.previewCron(cron)
        .then(
          (result) => ({ result, previewFailed: false }),
          () => ({
            result: { valid: false, error: undefined, nextRunAt: null } as Preview,
            previewFailed: true,
          })
        )
        .then(({ result, previewFailed }) => {
          if (!active) return;
          setPreview({ expression: cron, result, previewFailed });
          onValidityChange(result.valid ? cron : null);
        });
    };
    if (delayMs === 0) {
      run();
      return () => {
        active = false;
      };
    }
    const timer = window.setTimeout(run, delayMs);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [cron, custom, onValidityChange]);

  const nextRunText = !current
    ? t("sk.calculating")
    : !current.valid
      ? preview?.previewFailed
        ? t("sk.previewUnavailable")
        : current.error || t("sk.invalidCron")
      : current.nextRunAt
        ? formatLocaleDateTime(new Date(current.nextRunAt), {
            month: "long",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
          })
        : t("sk.noNextRun");

  return (
    <section className="vl-sched-section" aria-label={t("sk.runTime")}>
      <header className="vl-sched-section-head">
        <h3>{t("sk.runTime")}</h3>
      </header>
      <div className="vl-sched-group">
        <label className="vl-sched-row">
          <span className="vl-sched-row-k">{t("sk.frequency")}</span>
          <select
            className="vl-sched-inline-select"
            value={frequency}
            onChange={(event) => {
              const value = event.target.value as Frequency;
              setCustom(value === "custom");
              if (value !== "custom") onChange(cronFromTiming({ ...timing, frequency: value }));
            }}
          >
            {(Object.entries(FREQUENCY_KEYS) as Array<[Frequency, I18nKey]>).map(([value, labelKey]) => (
              <option key={value} value={value}>
                {t(labelKey)}
              </option>
            ))}
          </select>
        </label>

        {frequency === "weekly" && (
          <label className="vl-sched-row">
            <span className="vl-sched-row-k">{t("sk.dayOfWeek")}</span>
            <select
              className="vl-sched-inline-select"
              value={timing.weekday}
              onChange={(event) =>
                onChange(cronFromTiming({ ...timing, weekday: Number(event.target.value) }))
              }
            >
              {WEEKDAY_KEYS.map((labelKey, index) => (
                <option key={labelKey} value={index}>
                  {t(labelKey)}
                </option>
              ))}
            </select>
          </label>
        )}

        {frequency === "custom" ? (
          <label className="vl-sched-stack-row">
            <span className="vl-sched-stack-label">{t("sk.cronExpressionLabel")}</span>
            <input
              className="vl-sched-mono-input"
              value={cron}
              autoCapitalize="off"
              spellCheck={false}
              onChange={(event) => onChange(event.target.value)}
            />
          </label>
        ) : frequency === "hourly" ? (
          <label className="vl-sched-row">
            <span className="vl-sched-row-k">{t("sk.triggerMinute")}</span>
            <select
              className="vl-sched-inline-select"
              value={Number(timing.minute)}
              onChange={(event) => onChange(cronFromTiming({ ...timing, minute: event.target.value }))}
            >
              {Array.from({ length: 60 }, (_, i) => (
                <option key={i} value={i}>
                  {t("sk.minuteOption", { minute: String(i).padStart(2, "0") })}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <div className="vl-sched-row">
            <span className="vl-sched-row-k">{t("sk.triggerTime")}</span>
            <TimePickerPopover
              ariaLabel={t("sk.triggerTime")}
              value={`${timing.hour}:${timing.minute}`}
              onChange={(next) => {
                const [hour, minute] = next.split(":");
                if (hour && minute) onChange(cronFromTiming({ ...timing, hour, minute }));
              }}
            />
          </div>
        )}

        <div className="vl-sched-row">
          <span className="vl-sched-row-k">{t("sk.nextRun")}</span>
          <span
            className="vl-sched-next-val"
            role="status"
            data-invalid={current?.valid === false || undefined}
          >
            <span
              className={`vl-dot ${!current ? "is-muted" : current.valid ? "is-green" : "is-amber"}`}
              aria-hidden="true"
            />
            <span>{nextRunText}</span>
          </span>
        </div>
      </div>
    </section>
  );
}
