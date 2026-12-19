import { useCallback, useEffect, useRef, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import { defaultEventBatchLimit, eventBatchLimits, eventBatchNames } from "@veloom/shared/LoomCoreTypes.js";
import type {
  BackgroundStatus,
  CoreAutomation,
  CoreOptions,
  CoreSelection,
  CoreState,
} from "@veloom/shared/LoomCoreTypes.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { saveLoomiSelection } from "../app/SaveLoomiSelection.js";
import { manualOnly } from "./CoreSettingsScope.js";
import { TimePickerPopover } from "./TimePickerPopover.js";
import { scopeTime } from "./LoomiScopeDetails.js";

export interface LoomiSettings {
  displayName?: string;
  options?: CoreOptions;
  saving: boolean;
  save(patch: Partial<CoreSelection>): Promise<boolean>;
  refresh?: () => Promise<void>;
}

export function useLoomiSettings(
  active: boolean,
  state: CoreState | null,
  onRefresh: (() => Promise<void>) | undefined,
  notice: (message: string) => void,
  displayName = "Loomi"
): LoomiSettings {
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const requested = useRef(false);
  const options = state?.options;

  const refresh = useCallback(async () => {
    try {
      await onRefresh?.();
    } catch (error) {
      notice(formatIpcError(error, `无法刷新 ${displayName} 设置，请重试。`));
    }
  }, [onRefresh, notice, displayName]);

  useEffect(() => {
    if (!active || state) {
      requested.current = false;
    } else if (onRefresh && !requested.current) {
      requested.current = true;
      void refresh();
    }
  }, [active, state, onRefresh, refresh]);

  async function save(patch: Partial<CoreSelection>) {
    if (pending.current || !options || !onRefresh) return false;
    pending.current = true;
    setSaving(true);
    try {
      await saveLoomiSelection(options, patch);
      return true;
    } catch (error) {
      notice(formatIpcError(error, `未能保存 ${displayName} 设置`));
      return false;
    } finally {
      await refresh();
      pending.current = false;
      setSaving(false);
    }
  }
  return { options, displayName, saving, save, refresh: onRefresh && refresh };
}

export function LoomiUnavailable({ loomi }: { loomi?: LoomiSettings }) {
  if (!loomi?.options)
    return (
      <div className="vl-settings-row">
        <div>
          <p role="status">尚未读取 {loomi?.displayName ?? "Loomi"} 配置。</p>
        </div>
        {loomi?.refresh && (
          <button type="button" className="vl-modal-pill-btn" onClick={() => void loomi.refresh?.()}>
            重新读取
          </button>
        )}
      </div>
    );
  return null;
}

function settingsHint(options?: CoreOptions, displayName = "Loomi") {
  if (!options) return null;
  if (!options.enabled) return `请先在「视野」启用 ${displayName}。`;
  if (options.scopeIssue) return "部分来源不可用，请先在「视野」核对。";
  return null;
}

export function canConfigureLoomi(loomi?: LoomiSettings) {
  return Boolean(loomi?.options && !settingsHint(loomi.options) && !loomi.saving && loomi.refresh);
}

const CADENCE_OPTIONS: Array<{ value: CoreAutomation["cadence"]; label: string }> = [
  { value: "manual", label: "手动" },
  { value: "daily", label: "每天 09:00" },
  { value: "weekly", label: "每周一 09:00" },
];

export function LoomiCadenceRows({ loomi, status }: { loomi?: LoomiSettings; status?: BackgroundStatus }) {
  const settings = loomi?.options?.selection.automation ?? manualOnly;
  const disabled = !canConfigureLoomi(loomi);
  const name = loomi?.displayName ?? "Loomi";
  const hint = settingsHint(loomi?.options, name);
  const limit = settings.eventBatchLimit ?? defaultEventBatchLimit;
  const quota = status?.eventQuota;
  const runnerSummary = loomi?.options?.enabled
    ? [
        status?.running ? (status.independent ? "独立后台运行中" : "应用内运行中") : "后台待命",
        status?.waiting ? `${status.waiting} 项等待` : "",
        status?.pausedUntil ? `暂停至 ${scopeTime(status.pausedUntil)}` : "",
        status?.nextUpdate ? `下次更新 ${scopeTime(status.nextUpdate)}` : "",
        status?.lastScan ? `上次检查 ${scopeTime(status.lastScan)}` : "",
      ]
        .filter(Boolean)
        .join(" · ")
    : `启用 ${name} 后按此频率自动整理`;

  const patchAutomation = (value: Partial<CoreAutomation>) =>
    void loomi?.save({ automation: { ...settings, ...value } });

  return (
    <>
      <div className="vl-settings-row">
        <div>
          <div className="vl-setting-label">定期整理</div>
          <p>{runnerSummary}</p>
          {status?.issue && <p>{status.issue}</p>}
          {hint && <p>{hint}</p>}
        </div>
        <div className="vl-segmented" role="group" aria-label="定期整理">
          {CADENCE_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              className="vl-segmented-tab"
              aria-pressed={settings.cadence === opt.value}
              disabled={disabled}
              onClick={() => settings.cadence !== opt.value && patchAutomation({ cadence: opt.value })}
            >
              <span>{opt.label}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="vl-settings-row">
        <div>
          <div className="vl-setting-label">发现变化时自动更新</div>
          <p>合并短时变化后再整理。自动更新会调用所选模型，可能产生费用。</p>
        </div>
        <Switch.Root
          className="switch-root"
          aria-label="发现变化时自动更新"
          disabled={disabled}
          checked={settings.events}
          onCheckedChange={(events) => patchAutomation({ events })}
        >
          <Switch.Thumb className="switch-thumb" />
        </Switch.Root>
      </div>
      <div className="vl-settings-row">
        <div>
          <div className="vl-setting-label">每日事件采集上限</div>
          <p>按滚动 24 小时计算，普通批次至少间隔 5 分钟。手动交办、约定检查和定期整理单独计算。</p>
          {settings.events && quota?.limit === limit && (
            <p>
              还可采集 {quota.remaining} 批
              {!quota.remaining && quota.nextAvailableAt
                ? `，${scopeTime(quota.nextAvailableAt)} 后继续`
                : ""}
              。
            </p>
          )}
        </div>
        <div className="vl-segmented" role="group" aria-label="每日事件采集上限">
          {eventBatchLimits.map((value) => (
            <button
              key={value}
              type="button"
              className="vl-segmented-tab"
              aria-pressed={limit === value}
              disabled={disabled}
              onClick={() => limit !== value && patchAutomation({ eventBatchLimit: value })}
            >
              <span>
                {eventBatchNames[value]} {value} 批
              </span>
            </button>
          ))}
        </div>
      </div>
      <div className="vl-settings-row">
        <div>
          <div className="vl-setting-label">关联工作与个人资料</div>
          <p>让整理模型核对两边的相关安排，例如出差和机票。仅本机资料除外，外发权限不变。</p>
        </div>
        <Switch.Root
          className="switch-root"
          aria-label="关联工作与个人资料"
          disabled={disabled}
          checked={settings.crossDomain === true}
          onCheckedChange={(crossDomain) => patchAutomation({ crossDomain })}
        >
          <Switch.Thumb className="switch-thumb" />
        </Switch.Root>
      </div>
      <div className="vl-settings-row">
        <div>
          <div className="vl-setting-label">允许联网求证</div>
          <p>
            仅针对有原件依据的具体事件，向 Bing
            发送经隐私复核的公开关键词并读取公开网页。未查到结果时可在限定期限内复查。
          </p>
        </div>
        <Switch.Root
          className="switch-root"
          aria-label="允许联网求证"
          disabled={disabled}
          checked={settings.publicResearch === true}
          onCheckedChange={(publicResearch) => patchAutomation({ publicResearch })}
        >
          <Switch.Thumb className="switch-thumb" />
        </Switch.Root>
      </div>
    </>
  );
}

export function LoomiBackground({
  loomi,
  showUnavailable = true,
}: {
  loomi?: LoomiSettings;
  showUnavailable?: boolean;
}) {
  const settings = loomi?.options?.selection.automation ?? manualOnly;
  const inactive = settings.cadence === "manual" && !settings.events;
  const name = loomi?.displayName ?? "Loomi";
  const hint = settingsHint(loomi?.options, name);
  return (
    <>
      <div className="vl-settings-row">
        <div>
          <div className="vl-setting-label">退出 Veloom 后继续运行 {name}</div>
          <p>独立后台按已授权的范围和模型更新，可能产生费用。开机自动启动需另行开启。</p>
          {hint ? <p>{hint}</p> : settings.independent && inactive && <p>尚未开启定期或变化更新。</p>}
        </div>
        <Switch.Root
          className="switch-root"
          aria-label={`退出 Veloom 后继续运行 ${name}`}
          disabled={!canConfigureLoomi(loomi)}
          checked={settings.independent}
          onCheckedChange={(independent) => void loomi?.save({ automation: { ...settings, independent } })}
        >
          <Switch.Thumb className="switch-thumb" />
        </Switch.Root>
      </div>
      {showUnavailable && <LoomiUnavailable loomi={loomi} />}
    </>
  );
}

export function LoomiReminderRows({ loomi }: { loomi?: LoomiSettings }) {
  const settings: CoreAutomation = loomi?.options?.selection.automation ?? manualOnly;
  const disabled = !canConfigureLoomi(loomi);
  const name = loomi?.displayName ?? "Loomi";
  const hint = settingsHint(loomi?.options, name);
  const { digestTime, ...timely } = settings;
  const setTime = (time?: string) => {
    const automation = time ? { ...timely, digestTime: time } : timely;
    void loomi?.save({ automation });
  };
  return (
    <>
      <div className="vl-settings-row">
        <div>
          <div className="vl-setting-label">提醒节拍</div>
          <p>
            {digestTime
              ? "每天按本机时间汇总重要变化，减少打断。"
              : "有重要变化时及时提醒，重复消息自动合并。"}
          </p>
          {hint && <p>{hint}</p>}
        </div>
        <div className="vl-loomi-reminder-controls">
          <div className="vl-segmented" role="group" aria-label={`${name} 提醒时间`}>
            <button
              className="vl-segmented-tab"
              type="button"
              aria-pressed={!digestTime}
              disabled={disabled}
              onClick={() => digestTime && setTime()}
            >
              及时提醒
            </button>
            <button
              className="vl-segmented-tab"
              type="button"
              aria-pressed={!!digestTime}
              disabled={disabled}
              onClick={() => !digestTime && setTime("09:00")}
            >
              每天汇总
            </button>
          </div>
          {digestTime && (
            <TimePickerPopover
              ariaLabel="每天汇总时间"
              value={digestTime}
              disabled={disabled}
              onChange={setTime}
            />
          )}
        </div>
      </div>
      <div className="vl-settings-row">
        <div>
          <div className="vl-setting-label">{name} 桌面提醒</div>
          <p>
            仅展示重要变化数量，不含正文。普通提醒至少间隔 3 小时，24 小时内最多 2
            次。请同时开启「后台对话完成与 {name} 提醒」。
          </p>
        </div>
        <Switch.Root
          className="switch-root"
          aria-label={`${name} 桌面提醒`}
          disabled={disabled}
          checked={settings.notifications}
          onCheckedChange={(notifications) =>
            void loomi?.save({ automation: { ...settings, notifications } })
          }
        >
          <Switch.Thumb className="switch-thumb" />
        </Switch.Root>
      </div>
      <div className="vl-settings-row">
        <div>
          <div className="vl-setting-label">允许重大风险提醒突破勿扰</div>
          <p>
            仅当你现在能介入，且等到勿扰结束可能造成可避免的重大损失时提醒。仍遵守系统通知权限和专注模式。
          </p>
        </div>
        <Switch.Root
          className="switch-root"
          aria-label="允许重大风险提醒突破勿扰"
          disabled={disabled}
          checked={settings.allowQuietOverride === true}
          onCheckedChange={(allowQuietOverride) =>
            void loomi?.save({ automation: { ...settings, allowQuietOverride } })
          }
        >
          <Switch.Thumb className="switch-thumb" />
        </Switch.Root>
      </div>
    </>
  );
}

export function LoomiReminders({ loomi }: { loomi?: LoomiSettings }) {
  return (
    <section className="vl-settings-section">
      <header>
        <h3>{loomi?.displayName ?? "Loomi"} 提醒</h3>
      </header>
      <div className="vl-settings-list">
        {LoomiReminderRows({ loomi })}
        <LoomiUnavailable loomi={loomi} />
      </div>
    </section>
  );
}
