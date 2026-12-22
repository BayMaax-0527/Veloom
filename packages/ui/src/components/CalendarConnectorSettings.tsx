import type React from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Calendar, CheckCircle2, FolderOpen, Loader2, Plus, RefreshCw, Trash2, Wifi } from "lucide-react";
import type {
  CalendarFeedConfig,
  CalendarFeedTestResult,
  CalendarSourceKind,
  MacCalendarListResult,
  MacCalendarOption,
} from "@veloom/shared/OfficeConnectorTypes";
import { getVeloomClient } from "../services/VeloomClient.js";
import { saveBeforeLoomScopeChange } from "./LoomEditorSaves.js";
import styles from "./OfficeConnectors.module.css";

export interface CalendarConnectorSettingsProps {
  calendarFeeds: CalendarFeedConfig[];
  cardClass: string;
  onReload: () => Promise<void>;
  onChanged?: () => void;
}

export function CalendarConnectorSettings({
  calendarFeeds,
  cardClass,
  onReload,
  onChanged,
}: CalendarConnectorSettingsProps) {
  const [showCalForm, setShowCalForm] = useState(false);
  const [editingCalId, setEditingCalId] = useState<string | undefined>(undefined);
  const [calEnabled, setCalEnabled] = useState(true);
  const [calName, setCalName] = useState("");
  const [calKind, setCalKind] = useState<CalendarSourceKind>("ics_url");
  const [calLocation, setCalLocation] = useState("");
  const [calIdentifier, setCalIdentifier] = useState<string | undefined>(undefined);
  const [calSourceTitle, setCalSourceTitle] = useState<string | undefined>(undefined);
  const [calSourceIdentifier, setCalSourceIdentifier] = useState<string | undefined>(undefined);
  const [calAllowsWrite, setCalAllowsWrite] = useState<boolean | undefined>(undefined);
  const [calDomain, setCalDomain] = useState<"work" | "personal">("work");
  const [testingCal, setTestingCal] = useState(false);
  const [calTestResult, setCalTestResult] = useState<CalendarFeedTestResult | null>(null);
  const [savingCal, setSavingCal] = useState(false);
  const [macCalLoading, setMacCalLoading] = useState(false);
  const [macCalList, setMacCalList] = useState<MacCalendarListResult | null>(null);

  const loadMacCalendars = useCallback(async () => {
    setMacCalLoading(true);
    try {
      const client = getVeloomClient();
      const res = await client.extensions.listMacCalendars();
      setMacCalList(res);
    } catch (err) {
      setMacCalList({
        ok: false,
        calendars: [],
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setMacCalLoading(false);
    }
  }, []);

  useEffect(() => {
    if (showCalForm && calKind === "macos_calendar") {
      void loadMacCalendars();
    }
  }, [showCalForm, calKind, loadMacCalendars]);

  const groupedMacCalendars = useMemo(() => {
    const groups = new Map<string, { label: string; items: MacCalendarOption[] }>();
    for (const cal of macCalList?.calendars ?? []) {
      const key = cal.sourceIdentifier || cal.sourceTitle || "local";
      const label = cal.sourceTitle || "本机日历";
      const existing = groups.get(key);
      if (existing) {
        existing.items.push(cal);
      } else {
        groups.set(key, { label, items: [cal] });
      }
    }
    return Array.from(groups.entries());
  }, [macCalList]);

  function resetCalendarForm() {
    setEditingCalId(undefined);
    setCalEnabled(true);
    setCalName("");
    setCalKind("ics_url");
    setCalLocation("");
    setCalIdentifier(undefined);
    setCalSourceTitle(undefined);
    setCalSourceIdentifier(undefined);
    setCalAllowsWrite(undefined);
    setCalDomain("work");
    setCalTestResult(null);
  }

  function startEditCalendar(feed: CalendarFeedConfig) {
    setEditingCalId(feed.id);
    setCalEnabled(feed.enabled);
    setCalName(feed.name);
    setCalKind(feed.sourceKind);
    setCalLocation(feed.location);
    setCalIdentifier(feed.calendarIdentifier);
    setCalSourceTitle(feed.sourceTitle);
    setCalSourceIdentifier(feed.sourceIdentifier);
    setCalAllowsWrite(feed.allowsWrite);
    setCalDomain(feed.domainScope === "personal" ? "personal" : "work");
    setCalTestResult(null);
    setShowCalForm(true);
  }

  function handleSelectMacCalendar(identifier: string) {
    const picked = macCalList?.calendars.find((c) => c.calendarIdentifier === identifier);
    if (!picked) {
      setCalIdentifier(undefined);
      setCalSourceTitle(undefined);
      setCalSourceIdentifier(undefined);
      setCalAllowsWrite(undefined);
      return;
    }
    setCalIdentifier(picked.calendarIdentifier);
    setCalLocation(picked.title);
    setCalSourceTitle(picked.sourceTitle);
    setCalSourceIdentifier(picked.sourceIdentifier);
    setCalAllowsWrite(picked.allowsContentModifications);
    if (!calName.trim()) {
      setCalName(picked.title);
    }
    setCalTestResult(null);
  }

  async function handlePickCalendarIcsFile() {
    try {
      const client = getVeloomClient();
      const picked = await client.extensions.pickCalendarIcsFile();
      if (picked) {
        setCalLocation(picked);
        setCalTestResult(null);
        if (!calName.trim()) {
          const base =
            picked
              .split(/[\\/]/)
              .pop()
              ?.replace(/\.ics$/i, "") ?? "";
          if (base) setCalName(base);
        }
      }
    } catch (err) {
      setCalTestResult({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async function handleTestCalendar() {
    if (!calLocation.trim() && !calIdentifier) return;
    setTestingCal(true);
    setCalTestResult(null);
    try {
      const client = getVeloomClient();
      const res = await client.extensions.testCalendarFeed({
        id: editingCalId,
        name: calName.trim() || "日程测试",
        sourceKind: calKind,
        location: calLocation.trim(),
        calendarIdentifier: calKind === "macos_calendar" ? calIdentifier : undefined,
        sourceTitle: calKind === "macos_calendar" ? calSourceTitle : undefined,
        sourceIdentifier: calKind === "macos_calendar" ? calSourceIdentifier : undefined,
        allowsWrite: calKind === "macos_calendar" ? calAllowsWrite : undefined,
        enabled: true,
        domainScope: calDomain,
      });
      setCalTestResult(res);
      if (res.ok && res.migratedCalendarIdentifier) {
        setCalIdentifier(res.migratedCalendarIdentifier);
        if (res.sourceTitle) setCalSourceTitle(res.sourceTitle);
        if (res.sourceIdentifier) setCalSourceIdentifier(res.sourceIdentifier);
        if (typeof res.allowsWrite === "boolean") setCalAllowsWrite(res.allowsWrite);
        if (editingCalId) {
          await onReload();
          onChanged?.();
        }
      }
    } catch (err) {
      setCalTestResult({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTestingCal(false);
    }
  }

  async function handleSaveCalendar(event: React.FormEvent) {
    event.preventDefault();
    if (!calName.trim() || (!calLocation.trim() && !calIdentifier)) return;
    if (editingCalId && !(await saveBeforeLoomScopeChange())) return;
    setSavingCal(true);
    try {
      const client = getVeloomClient();
      await client.extensions.upsertCalendarFeed({
        id: editingCalId,
        name: calName.trim(),
        sourceKind: calKind,
        location: calLocation.trim() || calName.trim(),
        calendarIdentifier: calKind === "macos_calendar" ? calIdentifier : undefined,
        sourceTitle: calKind === "macos_calendar" ? calSourceTitle : undefined,
        sourceIdentifier: calKind === "macos_calendar" ? calSourceIdentifier : undefined,
        allowsWrite: calKind === "macos_calendar" ? calAllowsWrite : undefined,
        enabled: editingCalId ? calEnabled : true,
        domainScope: calDomain,
      });
      resetCalendarForm();
      setShowCalForm(false);
      await onReload();
      onChanged?.();
    } finally {
      setSavingCal(false);
    }
  }

  async function handleToggleCalendar(feed: CalendarFeedConfig) {
    if (feed.enabled && !(await saveBeforeLoomScopeChange())) return;
    const client = getVeloomClient();
    await client.extensions.upsertCalendarFeed({
      id: feed.id,
      name: feed.name,
      sourceKind: feed.sourceKind,
      location: feed.location,
      calendarIdentifier: feed.calendarIdentifier,
      sourceTitle: feed.sourceTitle,
      sourceIdentifier: feed.sourceIdentifier,
      allowsWrite: feed.allowsWrite,
      enabled: !feed.enabled,
      domainScope: feed.domainScope === "personal" ? "personal" : "work",
    });
    await onReload();
    onChanged?.();
  }

  async function handleDeleteCalendar(id: string) {
    if (!(await saveBeforeLoomScopeChange())) return;
    const client = getVeloomClient();
    await client.extensions.deleteCalendarFeed(id);
    await onReload();
    onChanged?.();
  }

  return (
    <section className={cardClass} aria-label="日历与会议上下文">
      <div className="lv2-card-title">
        <span className={styles.titleGroup}>
          <Calendar size={15} />
          日历与会议上下文（只读）
        </span>
        <button
          type="button"
          className="lv2-btn sm"
          onClick={() => {
            resetCalendarForm();
            setShowCalForm((v) => !v);
          }}
        >
          <Plus size={13} />
          添加日程源
        </button>
      </div>

      <p className={styles.intro}>
        可添加 HTTPS 订阅、本地 .ics 文件或已授权的 macOS 日历。默认不采集。请在「Loomi →
        视野」核实并勾选日历，选择只在本机比对忙闲，或将详情交给所选模型整理。
      </p>

      {showCalForm && (
        <form className={`lv2-thought-block ${styles.form}`} onSubmit={(e) => void handleSaveCalendar(e)}>
          <div className="lv2-form-grid">
            <label className="lv2-field">
              <span>日程源名称</span>
              <input
                className="lv2-input"
                required
                placeholder="例如：工作日历"
                value={calName}
                onChange={(e) => setCalName(e.target.value)}
              />
            </label>
            <label className="lv2-field">
              <span>接入方式</span>
              <select
                className="lv2-input"
                value={calKind}
                onChange={(e) => {
                  setCalKind(e.target.value as CalendarSourceKind);
                  setCalLocation("");
                  setCalIdentifier(undefined);
                  setCalSourceTitle(undefined);
                  setCalSourceIdentifier(undefined);
                  setCalAllowsWrite(undefined);
                  setCalTestResult(null);
                }}
              >
                <option value="ics_url">.ics 订阅链接 (HTTPS)</option>
                <option value="ics_file">本地 .ics 文件路径</option>
                <option value="macos_calendar">macOS 系统「日历」应用（按账号分组选择）</option>
              </select>
            </label>
            <label className="lv2-field">
              <span>日历归属</span>
              <select
                className="lv2-input"
                value={calDomain}
                onChange={(e) => setCalDomain(e.target.value === "personal" ? "personal" : "work")}
              >
                <option value="work">工作日程</option>
                <option value="personal">个人日程</option>
              </select>
            </label>

            {calKind === "macos_calendar" ? (
              <div className={`lv2-field full ${styles.macCalPickerBox}`}>
                <label className="lv2-field">
                  <span>选择系统日历（自动绑定唯一标识，重命名后仍保持关联）</span>
                  <div className={styles.inlineRow}>
                    <select
                      className={`lv2-input ${styles.macCalSelect}`}
                      aria-label="选择系统日历"
                      value={calIdentifier ?? ""}
                      disabled={macCalLoading || groupedMacCalendars.length === 0}
                      onChange={(e) => handleSelectMacCalendar(e.target.value)}
                    >
                      <option value="">
                        {macCalLoading
                          ? "正在读取系统日历列表…"
                          : groupedMacCalendars.length > 0
                            ? "请选择一个系统日历"
                            : "暂未读取到可选日历"}
                      </option>
                      {groupedMacCalendars.map(([sourceKey, group]) => (
                        <optgroup key={sourceKey} label={group.label}>
                          {group.items.map((item) => (
                            <option key={item.calendarIdentifier} value={item.calendarIdentifier}>
                              {item.title}（{item.allowsContentModifications ? "可写" : "只读"}）
                            </option>
                          ))}
                        </optgroup>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="lv2-btn sm"
                      disabled={macCalLoading}
                      onClick={() => void loadMacCalendars()}
                    >
                      {macCalLoading ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}
                      刷新列表
                    </button>
                  </div>
                </label>

                {macCalList?.permissionDenied && (
                  <div className="lv2-callout danger" role="status">
                    <span>
                      尚未获得 macOS「日历」读取权限。请前往「系统设置 → 隐私与安全性 → 日历」允许 Veloom
                      访问，然后点击「刷新列表」。
                    </span>
                    <button
                      type="button"
                      className="lv2-btn sm"
                      onClick={() => void getVeloomClient().computerUse.openPermissionSettings("calendars")}
                    >
                      打开系统日历隐私设置
                    </button>
                  </div>
                )}
                {macCalList?.unsupportedPlatform && (
                  <p className={styles.hint}>
                    当前系统不是 macOS，无法直接读取 Apple 日历；请改用 .ics 订阅链接或本地 .ics 文件。
                  </p>
                )}
                {macCalList &&
                  !macCalList.ok &&
                  !macCalList.permissionDenied &&
                  !macCalList.unsupportedPlatform && (
                    <p className={styles.errorText}>{macCalList.error || "未能列出系统日历"}</p>
                  )}

                <label className="lv2-field">
                  <span>系统日历名称（手填备用 / 兼容旧配置）</span>
                  <input
                    className="lv2-input"
                    required
                    placeholder="与 macOS 日历中的名称完全一致"
                    value={calLocation}
                    onChange={(e) => {
                      setCalLocation(e.target.value);
                      setCalIdentifier(undefined);
                      setCalSourceTitle(undefined);
                      setCalSourceIdentifier(undefined);
                      setCalAllowsWrite(undefined);
                      setCalTestResult(null);
                    }}
                  />
                </label>
                {calIdentifier && (
                  <span className={styles.hint}>
                    已绑定唯一标识（{calSourceTitle || "系统日历"} · {calAllowsWrite ? "可写" : "只读"}）
                  </span>
                )}
              </div>
            ) : (
              <label className="lv2-field full">
                <span>{calKind === "ics_url" ? "ICS 订阅地址" : "本地 .ics 文件绝对路径"}</span>
                <div className={styles.inlineRow}>
                  <input
                    className="lv2-input"
                    required
                    placeholder={
                      calKind === "ics_url"
                        ? "https://calendar.example.com/private/basic.ics"
                        : "/Users/.../schedule.ics"
                    }
                    value={calLocation}
                    onChange={(e) => {
                      setCalLocation(e.target.value);
                      setCalTestResult(null);
                    }}
                  />
                  {calKind === "ics_file" && (
                    <button
                      type="button"
                      className="lv2-btn sm"
                      onClick={() => void handlePickCalendarIcsFile()}
                    >
                      <FolderOpen size={13} />
                      选择文件
                    </button>
                  )}
                </div>
              </label>
            )}
          </div>

          {calTestResult && (
            <div className={calTestResult.ok ? "lv2-toast" : "lv2-callout danger"} role="status">
              {calTestResult.ok ? (
                <span>
                  <CheckCircle2 size={13} className={styles.statusIcon} />
                  日程源读取正常（近期窗口共解析到 {calTestResult.eventCount ?? 0} 条日程
                  {calTestResult.sampleTitles?.length
                    ? `，例如：${calTestResult.sampleTitles.join("、")}`
                    : ""}
                  {calTestResult.migratedCalendarIdentifier ? "；已自动关联日历唯一标识" : ""}）
                </span>
              ) : (
                <span>读取失败：{calTestResult.error || "请核对订阅地址、文件路径或系统日历名称"}</span>
              )}
            </div>
          )}

          <div className={`lv2-action-group ${styles.footerRow}`}>
            <button
              type="button"
              className="lv2-btn sm"
              disabled={testingCal || (!calLocation.trim() && !calIdentifier)}
              onClick={() => void handleTestCalendar()}
            >
              <Wifi size={13} />
              {testingCal ? "测试中…" : "测试读取"}
            </button>
            <div className="lv2-action-group">
              <button
                type="button"
                className="lv2-btn sm"
                onClick={() => {
                  resetCalendarForm();
                  setShowCalForm(false);
                }}
              >
                取消
              </button>
              <button
                type="submit"
                className="lv2-btn sm primary"
                disabled={savingCal || !calName.trim() || (!calLocation.trim() && !calIdentifier)}
              >
                {savingCal ? "保存中…" : editingCalId ? "保存修改" : "保存日程源"}
              </button>
            </div>
          </div>
        </form>
      )}

      {calendarFeeds.length > 0 && (
        <div className={styles.listStack}>
          {calendarFeeds.map((feed) => (
            <div key={feed.id} className="lv2-rule-item">
              <div className={styles.itemHeader}>
                <div className="lv2-chip-row">
                  <strong>{feed.name}</strong>
                  <span className={`lv2-badge ${feed.domainScope === "personal" ? "tone-blue" : ""}`}>
                    {feed.domainScope === "personal" ? "个人" : "工作"}
                  </span>
                  <span className="lv2-badge">
                    {feed.sourceKind === "ics_url"
                      ? "ICS 订阅"
                      : feed.sourceKind === "ics_file"
                        ? "本地 ICS"
                        : feed.sourceTitle
                          ? `系统日历 · ${feed.sourceTitle}`
                          : "系统日历"}
                  </span>
                  {feed.sourceKind === "macos_calendar" && typeof feed.allowsWrite === "boolean" && (
                    <span className="lv2-badge">{feed.allowsWrite ? "可写" : "只读"}</span>
                  )}
                  {feed.calendarIdentifier && <span className="lv2-badge">已绑定唯一标识</span>}
                  <span className="lv2-badge">{feed.enabled ? "已启用" : "已停用"}</span>
                </div>
                <div className="lv2-action-group">
                  <button type="button" className="lv2-btn sm" onClick={() => startEditCalendar(feed)}>
                    编辑
                  </button>
                  <button
                    type="button"
                    className="lv2-btn sm"
                    onClick={() => void handleToggleCalendar(feed)}
                  >
                    {feed.enabled ? "停用" : "启用"}
                  </button>
                  <button
                    type="button"
                    className="lv2-btn sm danger"
                    data-tooltip={`删除日程源 ${feed.name}`}
                    aria-label={`删除日程源 ${feed.name}`}
                    onClick={() => void handleDeleteCalendar(feed.id)}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>
              {feed.lastError && <div className={styles.errorText}>{feed.lastError}</div>}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
