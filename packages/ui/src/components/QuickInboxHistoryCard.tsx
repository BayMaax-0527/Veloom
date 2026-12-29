import type { QuickInboxDayDetail, QuickInboxDaySummary } from "@veloom/shared";
import { ArrowUpRight, ExternalLink, FolderInput } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { confirmAction } from "./ConfirmDialog.js";
import { useFloatingToast } from "./FloatingToast.js";

interface QuickInboxHistoryCardProps {
  projectId: string;
  refreshSignal?: number;
  requestedDate?: string | null;
  embedded?: boolean;
}

export function QuickInboxHistoryCard({
  projectId,
  refreshSignal = 0,
  requestedDate,
  embedded = false,
}: QuickInboxHistoryCardProps) {
  const { t } = useT();
  const activeDay = useRef<HTMLButtonElement>(null);
  const prevProjectIdRef = useRef<string>(projectId);
  const [loadFailed, setLoadFailed] = useState(false);
  const [detailLoadFailed, setDetailLoadFailed] = useState(false);
  const [days, setDays] = useState<QuickInboxDaySummary[]>([]);
  const [selectedDate, setSelectedDate] = useState<string | null>(requestedDate ?? null);
  const [detail, setDetail] = useState<QuickInboxDayDetail | null>(null);
  const [busy, setBusy] = useState(false);
  const [scope, setScope] = useState<"personal" | "work">("work");
  const toast = useFloatingToast();

  useEffect(() => {
    if (requestedDate) setSelectedDate(requestedDate);
  }, [requestedDate]);

  const lastRefreshSignalRef = useRef(refreshSignal);
  useEffect(() => {
    lastRefreshSignalRef.current = refreshSignal;
    let active = true;
    const projectChanged = prevProjectIdRef.current !== projectId;
    prevProjectIdRef.current = projectId;
    if (projectChanged) {
      setDays([]);
      setDetail(null);
      setDetailLoadFailed(false);
      setSelectedDate(requestedDate ?? null);
    }
    setLoadFailed(false);
    void getVeloomClient()
      .quickInbox.listDays(projectId)
      .then((list) => {
        if (!active) return;
        setDays(list);
        setSelectedDate((prev) => (prev && list.some((d) => d.date === prev) ? prev : null));
      })
      .catch(() => {
        if (active) {
          setLoadFailed(true);
          setDays([]);
        }
      });
    return () => {
      active = false;
    };
  }, [projectId, refreshSignal, requestedDate]);

  useEffect(() => {
    if (days.some((day) => day.date === selectedDate)) {
      activeDay.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  }, [days, selectedDate]);

  useEffect(() => {
    lastRefreshSignalRef.current = refreshSignal;
    setDetail(null);
    setDetailLoadFailed(false);
    if (!selectedDate) return;
    let active = true;
    void getVeloomClient()
      .quickInbox.readDay(projectId, selectedDate)
      .then((res) => {
        if (!active) return;
        setDetail(res);
        const target = res?.preview?.target?.domain;
        setScope(
          res?.preview?.entries.some((e) => e.domain === target) && target
            ? target
            : (res?.preview?.entries[0]?.domain ?? "work")
        );
      })
      .catch(() => {
        if (active) {
          setDetail(null);
          setDetailLoadFailed(true);
        }
      });
    return () => {
      active = false;
    };
  }, [projectId, selectedDate, refreshSignal]);

  function handleRevealLocalPath(filePath: string, date: string) {
    void Promise.resolve(getVeloomClient().quickInbox.revealLocalPath(projectId, filePath, date)).catch(
      (err) => {
        toast.error(formatIpcError(err, t("error.actionFailed")));
      }
    );
  }

  const target = detail?.preview?.target;
  const entries = detail?.preview?.entries ?? [];
  const selected = entries.filter((entry) => entry.domain === scope);
  const files = [...new Set(selected.flatMap((entry) => entry.externalPaths))];
  const labels = { work: t("cc.common.work"), personal: t("cc.common.personal") };
  const count = t("cc.inbox.recordCount", { count: selected.length, domain: labels[scope] });

  async function handlePromote(date: string) {
    if (!target || target.id !== projectId || !selected.length || busy) return;
    setBusy(true);
    try {
      if (
        scope !== target.domain &&
        !(await confirmAction({
          title: t("cc.inbox.promoteTitle", { domain: labels[target.domain] }),
          description: t("cc.inbox.promoteDesc", { summary: count, name: target.name }),
          confirmLabel: t("cc.inbox.confirmPromote"),
        }))
      )
        return;
      const res = await getVeloomClient().quickInbox.promoteDayToProject(projectId, date, {
        revision: target.revision,
        domain: scope,
      });
      const path = res.path;
      if (res.ok && path) {
        toast.show(t("cc.inbox.promotedToast", { name: target.name }), {
          tone: "success",
          action: {
            label: t("cc.inbox.revealFile"),
            onClick: () => void getVeloomClient().files.revealInFinder(path, target.path),
          },
        });
      } else {
        toast.error(res.error || t("cc.inbox.promoteFailed"));
      }
    } catch {
      toast.error(t("cc.inbox.promoteFailedRetry"));
    } finally {
      setBusy(false);
    }
  }

  const content =
    days.length === 0 ? (
      <div className="vl-settings-row-empty">
        {loadFailed ? t("cc.inbox.loadFailed") : t("cc.inbox.emptyHint")}
      </div>
    ) : (
      <div className="vl-inbox-history">
        <div className="vl-inbox-day-strip" role="tablist" aria-label={t("cc.inbox.daysAria")}>
          {days.map((day) => {
            const active = selectedDate === day.date;
            return (
              <button
                key={day.date}
                ref={active ? activeDay : undefined}
                type="button"
                role="tab"
                aria-selected={active}
                className={`vl-inbox-day-pill${active ? " active" : ""}`}
                onClick={() => setSelectedDate(active ? null : day.date)}
              >
                <span>{day.date}</span>
                <span className="vl-inbox-day-count">
                  {t("cc.inbox.entryCount", { count: day.entryCount })}
                </span>
              </button>
            );
          })}
        </div>

        {detailLoadFailed && selectedDate && (
          <div className="vl-settings-row-empty" role="alert">
            {t("cc.inbox.loadFailed")}
          </div>
        )}

        {detail && detail.date === selectedDate && (
          <div className="vl-inbox-day-viewer">
            <div className="vl-inbox-day-viewer-head">
              <div className="vl-inbox-day-actions" role="group" aria-label={t("cc.inbox.scopeAria")}>
                {(["work", "personal"] as const).map((domain) => {
                  const total = entries.filter((entry) => entry.domain === domain).length;
                  return total ? (
                    <button
                      key={domain}
                      type="button"
                      aria-pressed={scope === domain}
                      className={"vl-inbox-day-pill" + (scope === domain ? " active" : "")}
                      onClick={() => setScope(domain)}
                    >
                      {labels[domain]} · {total}
                    </button>
                  ) : null;
                })}
              </div>
              <button
                type="button"
                className="vl-modal-text-btn"
                title={t("cc.inbox.revealDayTooltip")}
                onClick={() => handleRevealLocalPath(detail.filePath, detail.date)}
              >
                {t("cc.inbox.viewOriginal")} <ArrowUpRight size={12} />
              </button>
            </div>
            {detail.preview ? (
              <>
                <div className="vl-inbox-day-body">
                  {selected.length
                    ? selected.map(({ time, text }, index) => (
                        <div key={time + ":" + index}>
                          <time>{time}</time>　<span>{text}</span>
                        </div>
                      ))
                    : t("cc.inbox.noDomainRecords", { domain: labels[scope] })}
                </div>
                {files.length > 0 && (
                  <div className="vl-inbox-ext-links">
                    {files.map((path) => (
                      <button
                        type="button"
                        key={path}
                        className="vl-inbox-ext-link"
                        title={path}
                        onClick={() => handleRevealLocalPath(path, detail.date)}
                      >
                        <ExternalLink size={12} />
                        {path.split(/[\\/]/).pop()}
                      </button>
                    ))}
                  </div>
                )}
                <div className="vl-inbox-day-actions">
                  {target && target.id === projectId ? (
                    <button
                      type="button"
                      className="vl-modal-text-btn"
                      title={target.path}
                      disabled={busy || !selected.length}
                      onClick={() => void handlePromote(detail.date)}
                    >
                      <FolderInput size={12} />
                      {t("cc.inbox.promoteBtn", { summary: count, name: target.name })}
                    </button>
                  ) : (
                    <span className="vl-settings-row-empty">{t("cc.inbox.openProjectHint")}</span>
                  )}
                </div>
              </>
            ) : (
              <span className="vl-settings-row-empty">{t("cc.inbox.corruptFormat")}</span>
            )}
          </div>
        )}
      </div>
    );

  if (embedded) return content;

  return (
    <section className="vl-settings-section vl-loom-embedded">
      <header>
        <h3>{t("cc.inbox.sectionTitle")}</h3>
      </header>
      <div className="vl-settings-list">{content}</div>
    </section>
  );
}
