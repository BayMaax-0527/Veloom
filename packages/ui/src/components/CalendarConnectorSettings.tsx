import type {
  CalendarFeedConfig,
  CalendarFeedTestResult,
  CalendarSourceKind,
  MacCalendarListResult,
  MacCalendarOption,
} from "@veloom/shared/OfficeConnectorTypes";
import {
  Calendar,
  CheckCircle2,
  Eye,
  EyeOff,
  FolderOpen,
  Loader2,
  Plus,
  RefreshCw,
  Trash2,
  Wifi,
} from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { confirmAction } from "./ConfirmDialog.js";
import { saveBeforeLoomScopeChange } from "./LoomEditorSaves.js";
import { isMacPlatform } from "./LoomiShortcut.js";
import styles from "./OfficeConnectors.module.css";

const MASKED_SECRET = "••••••••";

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
  const { t } = useT();
  const [showCalForm, setShowCalForm] = useState(false);
  const [editingCalId, setEditingCalId] = useState<string | undefined>(undefined);
  const [calEnabled, setCalEnabled] = useState(true);
  const [calName, setCalName] = useState("");
  const [calKind, setCalKind] = useState<CalendarSourceKind>("ics_url");
  const [calLocation, setCalLocation] = useState("");
  const [hasStoredIcsUrl, setHasStoredIcsUrl] = useState(false);
  const [icsUrlTouched, setIcsUrlTouched] = useState(false);
  const [showIcsUrl, setShowIcsUrl] = useState(false);
  const [calIdentifier, setCalIdentifier] = useState<string | undefined>(undefined);
  const [calSourceTitle, setCalSourceTitle] = useState<string | undefined>(undefined);
  const [calSourceIdentifier, setCalSourceIdentifier] = useState<string | undefined>(undefined);
  const [calAllowsWrite, setCalAllowsWrite] = useState<boolean | undefined>(undefined);
  const [calDomain, setCalDomain] = useState<"work" | "personal">("work");
  const [testingCal, setTestingCal] = useState(false);
  const [calTestResult, setCalTestResult] = useState<CalendarFeedTestResult | null>(null);
  const [savingCal, setSavingCal] = useState(false);
  const [calActionError, setCalActionError] = useState<string | null>(null);
  const [busyFeedIds, setBusyFeedIds] = useState<ReadonlySet<string>>(() => new Set());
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
      const label = cal.sourceTitle || t("pc.cal.localCalendar");
      const existing = groups.get(key);
      if (existing) {
        existing.items.push(cal);
      } else {
        groups.set(key, { label, items: [cal] });
      }
    }
    return Array.from(groups.entries());
  }, [macCalList, t]);

  function resetCalendarForm() {
    setEditingCalId(undefined);
    setCalEnabled(true);
    setCalName("");
    setCalKind("ics_url");
    setCalLocation("");
    setHasStoredIcsUrl(false);
    setIcsUrlTouched(false);
    setShowIcsUrl(false);
    setCalIdentifier(undefined);
    setCalSourceTitle(undefined);
    setCalSourceIdentifier(undefined);
    setCalAllowsWrite(undefined);
    setCalDomain("work");
    setCalTestResult(null);
    setCalActionError(null);
  }

  function startEditCalendar(feed: CalendarFeedConfig) {
    setEditingCalId(feed.id);
    setCalEnabled(feed.enabled);
    setCalName(feed.name);
    setCalKind(feed.sourceKind);
    const storedIcs = feed.sourceKind === "ics_url" && Boolean(feed.location?.trim());
    setHasStoredIcsUrl(storedIcs);
    setIcsUrlTouched(false);
    setShowIcsUrl(false);
    setCalLocation(storedIcs ? "" : feed.location);
    setCalIdentifier(feed.calendarIdentifier);
    setCalSourceTitle(feed.sourceTitle);
    setCalSourceIdentifier(feed.sourceIdentifier);
    setCalAllowsWrite(feed.allowsWrite);
    setCalDomain(feed.domainScope === "personal" ? "personal" : "work");
    setCalTestResult(null);
    setCalActionError(null);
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

  const effectiveCalLocation =
    calKind === "ics_url" && hasStoredIcsUrl && !icsUrlTouched ? MASKED_SECRET : calLocation.trim();

  async function handleTestCalendar() {
    if (!effectiveCalLocation && !calIdentifier) return;
    setTestingCal(true);
    setCalTestResult(null);
    try {
      const client = getVeloomClient();
      const res = await client.extensions.testCalendarFeed({
        id: editingCalId,
        name: calName.trim() || t("pc.cal.testDefaultName"),
        sourceKind: calKind,
        location: effectiveCalLocation,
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
    if (!calName.trim() || (!effectiveCalLocation && !calIdentifier)) return;
    setCalActionError(null);
    setSavingCal(true);
    try {
      if (editingCalId && !(await saveBeforeLoomScopeChange())) return;
      const client = getVeloomClient();
      await client.extensions.upsertCalendarFeed({
        id: editingCalId,
        name: calName.trim(),
        sourceKind: calKind,
        location: effectiveCalLocation || calName.trim(),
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
    } catch (err) {
      setCalActionError(err instanceof Error && err.message.trim() ? err.message : t("error.saveFailed"));
    } finally {
      setSavingCal(false);
    }
  }

  async function handleToggleCalendar(feed: CalendarFeedConfig) {
    if (busyFeedIds.has(feed.id)) return;
    setCalActionError(null);
    setBusyFeedIds((prev) => new Set(prev).add(feed.id));
    try {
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
    } catch (err) {
      setCalActionError(err instanceof Error && err.message.trim() ? err.message : t("error.actionFailed"));
    } finally {
      setBusyFeedIds((prev) => {
        const next = new Set(prev);
        next.delete(feed.id);
        return next;
      });
    }
  }

  async function handleDeleteCalendar(feed: CalendarFeedConfig) {
    if (busyFeedIds.has(feed.id)) return;
    const ok = await confirmAction({
      title: t("pc.cal.deleteConfirmTitle", { name: feed.name }),
      description: t("pc.cal.deleteConfirmDesc"),
      confirmLabel: t("pc.common.delete"),
      tone: "danger",
    });
    if (!ok) return;
    setCalActionError(null);
    setBusyFeedIds((prev) => new Set(prev).add(feed.id));
    try {
      if (!(await saveBeforeLoomScopeChange())) return;
      const client = getVeloomClient();
      await client.extensions.deleteCalendarFeed(feed.id);
      await onReload();
      onChanged?.();
    } catch (err) {
      setCalActionError(err instanceof Error && err.message.trim() ? err.message : t("error.actionFailed"));
    } finally {
      setBusyFeedIds((prev) => {
        const next = new Set(prev);
        next.delete(feed.id);
        return next;
      });
    }
  }

  const calTestPassedDetail = calTestResult?.ok
    ? `${t("pc.cal.testEventCount", { count: calTestResult.eventCount ?? 0 })}${
        calTestResult.sampleTitles?.length
          ? t("pc.cal.testSamples", { samples: calTestResult.sampleTitles.join(t("pc.sep.list")) })
          : ""
      }${calTestResult.migratedCalendarIdentifier ? t("pc.cal.testMigrated") : ""}`
    : "";

  return (
    <section className={cardClass} aria-label={t("pc.cal.aria")}>
      <div className="lv2-card-title">
        <span className={styles.titleGroup}>
          <Calendar size={15} />
          {t("pc.cal.title")}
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
          {t("pc.cal.add")}
        </button>
      </div>

      <p className={styles.intro}>{t("pc.cal.intro")}</p>

      {calActionError && !showCalForm && (
        <div className="lv2-callout danger" role="alert">
          {calActionError}
        </div>
      )}

      {showCalForm && (
        <form className={`lv2-thought-block ${styles.form}`} onSubmit={(e) => void handleSaveCalendar(e)}>
          <div className="lv2-form-grid">
            <label className="lv2-field">
              <span>{t("pc.cal.fieldName")}</span>
              <input
                className="lv2-input"
                required
                placeholder={t("pc.cal.fieldNamePlaceholder")}
                value={calName}
                onChange={(e) => setCalName(e.target.value)}
              />
            </label>
            <label className="lv2-field">
              <span>{t("pc.cal.fieldKind")}</span>
              <select
                className="lv2-input"
                value={calKind}
                onChange={(e) => {
                  setCalKind(e.target.value as CalendarSourceKind);
                  setCalLocation("");
                  setHasStoredIcsUrl(false);
                  setIcsUrlTouched(false);
                  setShowIcsUrl(false);
                  setCalIdentifier(undefined);
                  setCalSourceTitle(undefined);
                  setCalSourceIdentifier(undefined);
                  setCalAllowsWrite(undefined);
                  setCalTestResult(null);
                }}
              >
                <option value="ics_url">{t("pc.cal.kindIcsUrl")}</option>
                <option value="ics_file">{t("pc.cal.kindIcsFile")}</option>
                {isMacPlatform() && <option value="macos_calendar">{t("pc.cal.kindMacos")}</option>}
              </select>
            </label>
            <label className="lv2-field">
              <span>{t("pc.cal.fieldScope")}</span>
              <select
                className="lv2-input"
                value={calDomain}
                onChange={(e) => setCalDomain(e.target.value === "personal" ? "personal" : "work")}
              >
                <option value="work">{t("pc.cal.scopeWork")}</option>
                <option value="personal">{t("pc.cal.scopePersonal")}</option>
              </select>
            </label>

            {calKind === "macos_calendar" ? (
              <div className={`lv2-field full ${styles.macCalPickerBox}`}>
                <label className="lv2-field">
                  <span>{t("pc.cal.macSelectLabel")}</span>
                  <div className={styles.inlineRow}>
                    <select
                      className={`lv2-input ${styles.macCalSelect}`}
                      aria-label={t("pc.cal.macSelectAria")}
                      value={calIdentifier ?? ""}
                      disabled={macCalLoading || groupedMacCalendars.length === 0}
                      onChange={(e) => handleSelectMacCalendar(e.target.value)}
                    >
                      <option value="">
                        {macCalLoading
                          ? t("pc.cal.macLoading")
                          : groupedMacCalendars.length > 0
                            ? t("pc.cal.macPlaceholder")
                            : t("pc.cal.macEmpty")}
                      </option>
                      {groupedMacCalendars.map(([sourceKey, group]) => (
                        <optgroup key={sourceKey} label={group.label}>
                          {group.items.map((item) => (
                            <option key={item.calendarIdentifier} value={item.calendarIdentifier}>
                              {t("pc.cal.macOptionLabel", {
                                title: item.title,
                                access: item.allowsContentModifications
                                  ? t("connector.calendar.writable")
                                  : t("connector.calendar.readOnly"),
                              })}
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
                      {t("pc.cal.refreshList")}
                    </button>
                  </div>
                </label>

                {macCalList?.permissionDenied && (
                  <div className="lv2-callout danger" role="status">
                    <span>{t("pc.cal.permissionDenied")}</span>
                    <button
                      type="button"
                      className="lv2-btn sm"
                      onClick={() => void getVeloomClient().computerUse.openPermissionSettings("calendars")}
                    >
                      {t("pc.cal.openPermissionSettings")}
                    </button>
                  </div>
                )}
                {macCalList?.unsupportedPlatform && (
                  <p className={styles.hint}>{t("pc.cal.unsupportedPlatform")}</p>
                )}
                {macCalList &&
                  !macCalList.ok &&
                  !macCalList.permissionDenied &&
                  !macCalList.unsupportedPlatform && (
                    <p className={styles.errorText} role="alert">
                      {macCalList.error || t("pc.cal.listFailed")}
                    </p>
                  )}

                <label className="lv2-field">
                  <span>{t("pc.cal.manualNameLabel")}</span>
                  <input
                    className="lv2-input"
                    required
                    placeholder={t("pc.cal.manualNamePlaceholder")}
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
                    {t("pc.cal.boundHint", {
                      source: calSourceTitle || t("pc.cal.systemCalendar"),
                      access: calAllowsWrite
                        ? t("connector.calendar.writable")
                        : t("connector.calendar.readOnly"),
                    })}
                  </span>
                )}
              </div>
            ) : (
              <label className="lv2-field full">
                <span>{calKind === "ics_url" ? t("pc.cal.icsUrlLabel") : t("pc.cal.icsFileLabel")}</span>
                <div className={styles.inlineRow}>
                  <input
                    className="lv2-input"
                    type={calKind === "ics_url" && !showIcsUrl ? "password" : "text"}
                    autoComplete="off"
                    spellCheck={false}
                    required={!(calKind === "ics_url" && hasStoredIcsUrl && !icsUrlTouched)}
                    placeholder={
                      calKind === "ics_url"
                        ? hasStoredIcsUrl && !icsUrlTouched
                          ? t("settings.secret.icsUrlKeepHint")
                          : "https://calendar.example.com/private/basic.ics"
                        : "/Users/.../schedule.ics"
                    }
                    value={calLocation}
                    onChange={(e) => {
                      setCalLocation(e.target.value);
                      if (calKind === "ics_url") setIcsUrlTouched(true);
                      setCalTestResult(null);
                    }}
                  />
                  {calKind === "ics_url" && icsUrlTouched && calLocation.length > 0 && (
                    <button
                      type="button"
                      className="lv2-btn sm"
                      aria-label={
                        showIcsUrl ? t("settings.secret.hideValue") : t("settings.secret.showValue")
                      }
                      onClick={() => setShowIcsUrl((v) => !v)}
                    >
                      {showIcsUrl ? <EyeOff size={13} /> : <Eye size={13} />}
                    </button>
                  )}
                  {calKind === "ics_file" && (
                    <button
                      type="button"
                      className="lv2-btn sm"
                      onClick={() => void handlePickCalendarIcsFile()}
                    >
                      <FolderOpen size={13} />
                      {t("pc.cal.pickFile")}
                    </button>
                  )}
                </div>
              </label>
            )}
          </div>

          {calActionError && (
            <div className="lv2-callout danger" role="alert">
              {calActionError}
            </div>
          )}

          {calTestResult && (
            <div
              className={calTestResult.ok ? "lv2-toast" : "lv2-callout danger"}
              role={calTestResult.ok ? "status" : "alert"}
            >
              {calTestResult.ok ? (
                <span>
                  <CheckCircle2 size={13} className={styles.statusIcon} />
                  {t("pc.cal.testPassed", { detail: calTestPassedDetail })}
                </span>
              ) : (
                <span>
                  {t("pc.cal.testFailed", { error: calTestResult.error || t("pc.cal.testFailedDefault") })}
                </span>
              )}
            </div>
          )}

          <div className={`lv2-action-group ${styles.footerRow}`}>
            <button
              type="button"
              className="lv2-btn sm"
              disabled={testingCal || (!effectiveCalLocation && !calIdentifier)}
              onClick={() => void handleTestCalendar()}
            >
              <Wifi size={13} />
              {testingCal ? t("pc.common.testing") : t("pc.cal.testRead")}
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
                {t("common.cancel")}
              </button>
              <button
                type="submit"
                className="lv2-btn sm primary"
                disabled={savingCal || !calName.trim() || (!effectiveCalLocation && !calIdentifier)}
              >
                {savingCal
                  ? t("pc.common.saving")
                  : editingCalId
                    ? t("pc.common.saveChanges")
                    : t("pc.cal.saveFeed")}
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
                    {feed.domainScope === "personal" ? t("common.personal") : t("common.work")}
                  </span>
                  <span className="lv2-badge">
                    {feed.sourceKind === "ics_url"
                      ? t("pc.cal.badgeIcsUrl")
                      : feed.sourceKind === "ics_file"
                        ? t("pc.cal.badgeIcsFile")
                        : feed.sourceTitle
                          ? t("pc.cal.badgeMacSource", { source: feed.sourceTitle })
                          : t("pc.cal.systemCalendar")}
                  </span>
                  {feed.sourceKind === "macos_calendar" && typeof feed.allowsWrite === "boolean" && (
                    <span className="lv2-badge">
                      {feed.allowsWrite ? t("connector.calendar.writable") : t("connector.calendar.readOnly")}
                    </span>
                  )}
                  {feed.calendarIdentifier && (
                    <span className="lv2-badge">{t("connector.calendar.boundId")}</span>
                  )}
                  <span className="lv2-badge">
                    {feed.enabled ? t("common.enabled") : t("common.disabled")}
                  </span>
                </div>
                <div className="lv2-action-group">
                  <button type="button" className="lv2-btn sm" onClick={() => startEditCalendar(feed)}>
                    {t("pc.common.edit")}
                  </button>
                  <button
                    type="button"
                    className="lv2-btn sm"
                    disabled={busyFeedIds.has(feed.id)}
                    onClick={() => void handleToggleCalendar(feed)}
                  >
                    {feed.enabled ? t("pc.common.disable") : t("pc.common.enable")}
                  </button>
                  <button
                    type="button"
                    className="lv2-btn sm danger"
                    disabled={busyFeedIds.has(feed.id)}
                    data-tooltip={t("pc.cal.deleteAria", { name: feed.name })}
                    aria-label={t("pc.cal.deleteAria", { name: feed.name })}
                    onClick={() => void handleDeleteCalendar(feed)}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>
              {feed.lastError && (
                <div className={styles.errorText} role="alert">
                  {feed.lastError}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
