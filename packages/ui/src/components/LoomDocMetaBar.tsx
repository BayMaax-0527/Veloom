import React, { useEffect, useState } from "react";
import { CalendarClock, Check, Lock, Shield, X } from "lucide-react";
import type {
  LoomCyclicFrequency,
  LoomDocCadence,
  LoomDocFullRecord,
  LoomDocMetaPatch,
  LoomDocRhythm,
} from "../../../shared/src/Types.js";

const FREQ_LABEL: Record<LoomCyclicFrequency, string> = {
  weekly: "每周",
  monthly: "每月",
  quarterly: "季度",
  semiannual: "半年度",
  yearly: "年度",
};

const DEFAULT_LEAD: Record<LoomCyclicFrequency, number> = {
  weekly: 1,
  monthly: 4,
  quarterly: 14,
  semiannual: 21,
  yearly: 28,
};

const WEEKDAY_OPTIONS = [
  { value: 1, label: "周一" },
  { value: 2, label: "周二" },
  { value: 3, label: "周三" },
  { value: 4, label: "周四" },
  { value: 5, label: "周五" },
  { value: 6, label: "周六" },
  { value: 0, label: "周日" },
];

function summarizeCadence(cadence: LoomDocCadence, rhythm: LoomDocRhythm | null): string {
  if (cadence === "evergreen") return "常青滚动";
  if (cadence === "one_off") return "一次性事项";
  const r = rhythm ?? { frequency: "quarterly" as const, leadDays: 14 };
  const lead = r.leadDays ?? DEFAULT_LEAD[r.frequency];
  if (r.anchorHint) return `${FREQ_LABEL[r.frequency]} · ${r.anchorHint}（提前 ${lead} 天）`;
  if (r.frequency === "weekly") {
    const wd = WEEKDAY_OPTIONS.find((w) => w.value === (r.anchorWeekday ?? 5))?.label ?? "周五";
    return `每${wd}（提前 ${lead} 天）`;
  }
  if (r.anchorMonths && r.anchorMonths.length > 0) {
    return `${FREQ_LABEL[r.frequency]} · ${r.anchorMonths.map((m) => `${m}月`).join("/")}（提前 ${lead} 天）`;
  }
  return `${FREQ_LABEL[r.frequency]}（提前 ${lead} 天预热）`;
}

export interface LoomDocMetaBarProps {
  doc: LoomDocFullRecord;
  busy?: boolean;
  onUpdateMeta: (patch: LoomDocMetaPatch) => Promise<void>;
}

/**
 * Lightly transparent rhythm & sensitivity bar inside Loom document detail.
 * Stays unobtrusive by default; clicking opens a compact inline editor to tweak cyclic cadence or toggle confidentiality.
 */
export function LoomDocMetaBar({ doc, busy = false, onUpdateMeta }: LoomDocMetaBarProps) {
  const [editingRhythm, setEditingRhythm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [cadence, setCadence] = useState<LoomDocCadence>(doc.index.cadence);
  const [frequency, setFrequency] = useState<LoomCyclicFrequency>(doc.index.rhythm?.frequency ?? "semiannual");
  const [monthsText, setMonthsText] = useState((doc.index.rhythm?.anchorMonths ?? []).join(", "));
  const [weekday, setWeekday] = useState<number>(doc.index.rhythm?.anchorWeekday ?? 5);
  const [leadDays, setLeadDays] = useState<number>(
    doc.index.rhythm?.leadDays ?? DEFAULT_LEAD[doc.index.rhythm?.frequency ?? "semiannual"]
  );
  const [anchorHint, setAnchorHint] = useState(doc.index.rhythm?.anchorHint ?? "");

  useEffect(() => {
    setEditingRhythm(false);
    setCadence(doc.index.cadence);
    const freq = doc.index.rhythm?.frequency ?? "semiannual";
    setFrequency(freq);
    setMonthsText((doc.index.rhythm?.anchorMonths ?? []).join(", "));
    setWeekday(doc.index.rhythm?.anchorWeekday ?? 5);
    setLeadDays(doc.index.rhythm?.leadDays ?? DEFAULT_LEAD[freq]);
    setAnchorHint(doc.index.rhythm?.anchorHint ?? "");
  }, [doc.index.docId, doc.index.cadence, doc.index.rhythm]);

  const isConfidential = doc.semantics.sensitivity === "confidential";

  const handleToggleSensitivity = async () => {
    if (saving || busy) return;
    setSaving(true);
    try {
      await onUpdateMeta({ sensitivity: isConfidential ? "internal" : "confidential" });
    } finally {
      setSaving(false);
    }
  };

  const handleSaveRhythm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving || busy) return;
    setSaving(true);
    try {
      if (cadence !== "cyclic") {
        await onUpdateMeta({ cadence, rhythm: null });
      } else {
        const parsedMonths = monthsText
          .split(/[,，/\s]+/)
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isInteger(n) && n >= 1 && n <= 12);
        const nextRhythm: LoomDocRhythm = {
          frequency,
          anchorHint: anchorHint.trim() || undefined,
          anchorMonths: frequency !== "weekly" && parsedMonths.length > 0 ? parsedMonths : undefined,
          anchorWeekday: frequency === "weekly" ? weekday : undefined,
          leadDays: Math.max(0, Math.min(60, Math.trunc(leadDays || 0))),
        };
        await onUpdateMeta({ cadence: "cyclic", rhythm: nextRhythm });
      }
      setEditingRhythm(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="lv2-doc-meta-strip">
      <div className="lv2-doc-meta-pills">
        <button
          type="button"
          className={`lv2-doc-meta-pill${doc.index.cadence === "cyclic" ? " is-cyclic" : ""}`}
          disabled={saving || busy}
          onClick={() => setEditingRhythm((v) => !v)}
          title="查看或微调此文档的生命节律（常青滚动 / 一次性 / 周期预热唤醒）"
        >
          <CalendarClock size={12} />
          <span>节律：{summarizeCadence(doc.index.cadence, doc.index.rhythm)}</span>
        </button>

        <button
          type="button"
          className={`lv2-doc-meta-pill${isConfidential ? " is-confidential" : ""}`}
          disabled={saving || busy}
          onClick={() => void handleToggleSensitivity()}
          title={
            isConfidential
              ? "高敏文档：可供 AI 内部推理参考，严禁自动引用到任何对外邮件或群消息草稿（点击切回常规）"
              : "常规文档：点击切换为高敏（仅限内部理解，禁止外发引用）"
          }
        >
          {isConfidential ? <Lock size={12} /> : <Shield size={12} />}
          <span>{isConfidential ? "高敏 · 禁外发引用" : "常规可见"}</span>
        </button>
      </div>

      {editingRhythm && (
        <form className="lv2-doc-meta-editor" onSubmit={(e) => void handleSaveRhythm(e)}>
          <label className="lv2-doc-meta-field">
            <span>节律类型</span>
            <select
              className="lv2-input sm"
              value={cadence}
              onChange={(e) => setCadence(e.target.value as LoomDocCadence)}
            >
              <option value="evergreen">常青滚动（免淘汰）</option>
              <option value="one_off">一次性事项（45天降冷）</option>
              <option value="cyclic">周期复现（到期前预热）</option>
            </select>
          </label>

          {cadence === "cyclic" && (
            <>
              <label className="lv2-doc-meta-field">
                <span>频率</span>
                <select
                  className="lv2-input sm"
                  value={frequency}
                  onChange={(e) => {
                    const nextFreq = e.target.value as LoomCyclicFrequency;
                    setFrequency(nextFreq);
                    setLeadDays(DEFAULT_LEAD[nextFreq]);
                  }}
                >
                  {(Object.keys(FREQ_LABEL) as LoomCyclicFrequency[]).map((k) => (
                    <option key={k} value={k}>
                      {FREQ_LABEL[k]}
                    </option>
                  ))}
                </select>
              </label>

              {frequency === "weekly" ? (
                <label className="lv2-doc-meta-field">
                  <span>周期日</span>
                  <select
                    className="lv2-input sm"
                    value={weekday}
                    onChange={(e) => setWeekday(Number(e.target.value))}
                  >
                    {WEEKDAY_OPTIONS.map((w) => (
                      <option key={w.value} value={w.value}>
                        每{w.label}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <label className="lv2-doc-meta-field">
                  <span>关键月份</span>
                  <input
                    className="lv2-input sm"
                    style={{ width: 92 }}
                    placeholder="如 4, 10"
                    value={monthsText}
                    onChange={(e) => setMonthsText(e.target.value)}
                  />
                </label>
              )}

              <label className="lv2-doc-meta-field">
                <span>提前预热(天)</span>
                <input
                  className="lv2-input sm"
                  type="number"
                  min={0}
                  max={60}
                  style={{ width: 64 }}
                  value={leadDays}
                  onChange={(e) => setLeadDays(Number(e.target.value))}
                />
              </label>

              <label className="lv2-doc-meta-field">
                <span>周期备注</span>
                <input
                  className="lv2-input sm"
                  style={{ width: 120 }}
                  placeholder="如 每年4月/10月"
                  value={anchorHint}
                  onChange={(e) => setAnchorHint(e.target.value)}
                />
              </label>
            </>
          )}

          <div className="lv2-doc-meta-actions">
            <button type="submit" className="lv2-btn sm primary" disabled={saving}>
              <Check size={12} />
              保存
            </button>
            <button type="button" className="lv2-btn sm subtle" onClick={() => setEditingRhythm(false)}>
              <X size={12} />
              取消
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
