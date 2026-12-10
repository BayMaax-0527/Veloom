import React, { useEffect, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import { Clock } from "lucide-react";
import type { LoomAutoCadenceConfig, QuietHoursConfig } from "../../../shared/src/Types.js";

const DEFAULT_CADENCE: LoomAutoCadenceConfig = {
  enabled: true,
  fastIntervalMinutes: 45,
  slowIntervalHours: 24,
  respectQuietHours: true,
};

export function LoomAutoCadenceCard() {
  const [cadence, setCadence] = useState<LoomAutoCadenceConfig>(DEFAULT_CADENCE);
  const [quietHours, setQuietHours] = useState<QuietHoursConfig | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    void window.veloom.settings
      .getPreferences()
      .then((prefs) => {
        if (!alive) return;
        if (prefs.loomCadence) setCadence({ ...DEFAULT_CADENCE, ...prefs.loomCadence });
        if (prefs.quietHours) setQuietHours(prefs.quietHours);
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

  const quietWindowLabel =
    quietHours?.enabled && quietHours.start && quietHours.end
      ? `${quietHours.start} – ${quietHours.end}`
      : cadence.respectQuietHours
        ? "跟随勿扰设置"
        : "不暂停";

  return (
    <section className="vl-settings-section">
      <header>
        <h3>自动整理频率</h3>
      </header>
      <div className="vl-settings-list">
        <div className="vl-settings-row">
          <div className="vl-loom-src-left">
            <span className="vl-loom-src-ico" aria-hidden="true">
              <Clock size={16} />
            </span>
            <div className="vl-loom-src-info">
              <div className="vl-setting-label">后台自动同步与整理</div>
              <p>按设定频率同步已开启的信息来源并整理脉络；没有新内容时自动跳过，不消耗额度。</p>
            </div>
          </div>
          <Switch.Root
            className="vl-switch"
            checked={cadence.enabled}
            disabled={saving}
            onCheckedChange={(checked) => void patchCadence({ enabled: checked })}
            aria-label="开启后台自动同步与整理"
          >
            <Switch.Thumb className="vl-switch-thumb" />
          </Switch.Root>
        </div>

        {cadence.enabled && (
          <div className="vl-cadence-strip">
            <label className="vl-cadence-col">
              <span className="vl-cadence-k">新内容同步</span>
              <span className="vl-cadence-v">
                <select
                  className="vl-cadence-select"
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
              </span>
            </label>

            <label className="vl-cadence-col">
              <span className="vl-cadence-k">脉络深度整理</span>
              <span className="vl-cadence-v">
                <select
                  className="vl-cadence-select"
                  disabled={saving}
                  value={cadence.slowIntervalHours}
                  onChange={(e) => void patchCadence({ slowIntervalHours: Number(e.target.value) })}
                >
                  <option value={12}>每 12 小时</option>
                  <option value={24}>每日一次</option>
                  <option value={72}>每 3 天</option>
                  <option value={168}>每周一次</option>
                </select>
              </span>
            </label>

            <div className="vl-cadence-col">
              <span className="vl-cadence-k">勿扰时段暂停</span>
              <div className="vl-cadence-v">
                <span>{quietWindowLabel}</span>
                <Switch.Root
                  className="vl-switch"
                  checked={cadence.respectQuietHours}
                  disabled={saving}
                  onCheckedChange={(checked) => void patchCadence({ respectQuietHours: checked })}
                  aria-label="勿扰时段暂停后台整理"
                >
                  <Switch.Thumb className="vl-switch-thumb" />
                </Switch.Root>
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
