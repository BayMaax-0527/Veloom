import React, { useEffect, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import { Clock } from "lucide-react";
import type { LoomAutoCadenceConfig } from "../../../shared/src/Types.js";

const DEFAULT_CADENCE: LoomAutoCadenceConfig = {
  enabled: true,
  fastIntervalMinutes: 45,
  slowIntervalHours: 24,
  respectQuietHours: true,
};

export function LoomAutoCadenceCard() {
  const [cadence, setCadence] = useState<LoomAutoCadenceConfig>(DEFAULT_CADENCE);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    void window.veloom.settings
      .getPreferences()
      .then((prefs) => {
        if (!alive) return;
        if (prefs.loomCadence) setCadence({ ...DEFAULT_CADENCE, ...prefs.loomCadence });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  async function patchCadence(patch: Partial<LoomAutoCadenceConfig>) {
    const next = { ...cadence, ...patch };
    setCadence(next);
    setSaving(true);
    try {
      const updated = await window.veloom.settings.setPreferences({ loomCadence: patch });
      if (updated.loomCadence) setCadence({ ...DEFAULT_CADENCE, ...updated.loomCadence });
    } catch {
      // keep optimistic UI fallback
    } finally {
      setSaving(false);
    }
  }

  const selectStyle: React.CSSProperties = {
    padding: "3px 8px",
    borderRadius: 6,
    border: "1px solid var(--vl-border)",
    background: "var(--vl-surface)",
    color: "var(--vl-ink)",
    fontSize: 12,
  };

  return (
    <section className="vl-settings-section">
      <header>
        <h3>自动后台节律</h3>
      </header>
      <div className="vl-settings-list">
        <div className="vl-settings-row">
          <div className="vl-loom-src-info">
            <div className="vl-setting-label">
              <Clock size={14} />
              <span>自动静默巡检与园丁整理</span>
            </div>
            <p>无需手动建 Cron：按设定节律巡检已开启的信息来源并唤醒周期文档；无新增量时 0 Token 自动跳过。</p>
          </div>
          <Switch.Root
            className="vl-switch"
            checked={cadence.enabled}
            disabled={saving}
            onCheckedChange={(checked) => void patchCadence({ enabled: checked })}
            aria-label="开启脉络自动后台节律"
          >
            <Switch.Thumb className="vl-switch-thumb" />
          </Switch.Root>
        </div>

        {cadence.enabled && (
          <div className="vl-settings-row" style={{ flexWrap: "wrap", gap: 12 }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--vl-ink-2)" }}>
              <span>快循环巡检</span>
              <select
                style={selectStyle}
                disabled={saving}
                value={cadence.fastIntervalMinutes}
                onChange={(e) => void patchCadence({ fastIntervalMinutes: Number(e.target.value) })}
              >
                <option value={15}>每 15 分钟</option>
                <option value={30}>每 30 分钟</option>
                <option value={45}>每 45 分钟</option>
                <option value={60}>每 1 小时</option>
                <option value={120}>每 2 小时</option>
              </select>
            </label>

            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--vl-ink-2)" }}>
              <span>慢循环园丁</span>
              <select
                style={selectStyle}
                disabled={saving}
                value={cadence.slowIntervalHours}
                onChange={(e) => void patchCadence({ slowIntervalHours: Number(e.target.value) })}
              >
                <option value={12}>每 12 小时</option>
                <option value={24}>每日一次</option>
                <option value={72}>每 3 天</option>
                <option value={168}>每周一次</option>
              </select>
            </label>

            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--vl-ink-2)", marginLeft: "auto" }}>
              <input
                type="checkbox"
                disabled={saving}
                checked={cadence.respectQuietHours}
                onChange={(e) => void patchCadence({ respectQuietHours: e.target.checked })}
              />
              <span>遵守勿扰时段</span>
            </label>
          </div>
        )}
      </div>
    </section>
  );
}
