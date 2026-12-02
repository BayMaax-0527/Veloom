import React, { useEffect, useState } from "react";

const FREQUENCIES = { daily: "每天", workdays: "工作日", weekly: "每周", hourly: "每小时", custom: "自定义 Cron" } as const;
const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
type Frequency = keyof typeof FREQUENCIES;
interface Timing { frequency: Frequency; hour: string; minute: string; weekday: number }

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
  if (frequency === "hourly") return `每小时 ${minute} 分`;
  return `${frequency === "weekly" ? `每${WEEKDAYS[weekday]}` : FREQUENCIES[frequency]} ${hour}:${minute}`;
}

type Preview = Awaited<ReturnType<Window["veloom"]["schedules"]["previewCron"]>>;

export function ScheduleTiming({ cron, onChange, onValidityChange }: {
  cron: string;
  onChange: (value: string) => void;
  onValidityChange: (value: string | null) => void;
}) {
  const [custom, setCustom] = useState(false);
  const [preview, setPreview] = useState<{ expression: string; result: Preview } | null>(null);
  const timing = parseTiming(cron);
  const frequency = custom ? "custom" : timing.frequency;
  const current = preview?.expression === cron ? preview.result : null;

  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(() => {
      void window.veloom.schedules.previewCron(cron)
        .catch(() => ({ valid: false, error: "暂时无法预览运行时间", nextRunAt: null }))
        .then((result) => {
          if (!active) return;
          setPreview({ expression: cron, result });
          onValidityChange(result.valid ? cron : null);
        });
    }, 140);
    return () => { active = false; window.clearTimeout(timer); };
  }, [cron, onValidityChange]);

  return (
    <section className="schedule-field" aria-label="运行时间">
      <h3>运行时间</h3>
      <div className="schedule-rule">
        <label className="schedule-rule-row">
          <span>重复</span>
          <select value={frequency} onChange={(event) => {
            const value = event.target.value as Frequency;
            setCustom(value === "custom");
            if (value !== "custom") onChange(cronFromTiming({ ...timing, frequency: value }));
          }}>
            {Object.entries(FREQUENCIES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        {frequency === "weekly" && (
          <label className="schedule-rule-row">
            <span>星期</span>
            <select value={timing.weekday} onChange={(event) => onChange(cronFromTiming({ ...timing, weekday: Number(event.target.value) }))}>
              {WEEKDAYS.map((label, index) => <option key={label} value={index}>{label}</option>)}
            </select>
          </label>
        )}
        {frequency === "custom" ? (
          <label className="schedule-cron-field">
            <span>Cron 表达式（分 时 日 月 周）</span>
            <input value={cron} autoCapitalize="off" spellCheck={false} onChange={(event) => onChange(event.target.value)} />
          </label>
        ) : frequency === "hourly" ? (
          <label className="schedule-rule-row">
            <span>触发分钟</span>
            <select value={Number(timing.minute)} onChange={(event) => onChange(cronFromTiming({ ...timing, minute: event.target.value }))}>
              {Array.from({ length: 60 }, (_, i) => <option key={i} value={i}>{String(i).padStart(2, "0")} 分</option>)}
            </select>
          </label>
        ) : (
          <label className="schedule-rule-row">
            <span>时间</span>
            <input type="time" required value={`${timing.hour}:${timing.minute}`} onChange={(event) => {
              const [hour, minute] = event.target.value.split(":");
              if (hour && minute) onChange(cronFromTiming({ ...timing, hour, minute }));
            }} />
          </label>
        )}
        <div className="schedule-rule-row schedule-next-run">
          <span>下次触发</span>
          <span role="status" data-invalid={current?.valid === false || undefined}>
            {!current ? "正在计算…" : !current.valid ? current.error || "Cron 格式无效" : current.nextRunAt
              ? new Date(current.nextRunAt).toLocaleString("zh-CN", { month: "long", day: "numeric", hour: "2-digit", minute: "2-digit" })
              : "未找到下次触发时间"}
          </span>
        </div>
      </div>
    </section>
  );
}
