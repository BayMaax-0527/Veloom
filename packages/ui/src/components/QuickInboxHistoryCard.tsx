import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, ExternalLink, FolderInput } from "lucide-react";
import type { QuickInboxDayDetail, QuickInboxDaySummary } from "../../../shared/src/Types.js";
import { useFloatingToast } from "./FloatingToast.js";

interface QuickInboxHistoryCardProps {
  projectId: string;
  refreshSignal?: number;
  requestedDate?: string | null;
}

export function QuickInboxHistoryCard({
  projectId,
  refreshSignal = 0,
  requestedDate,
}: QuickInboxHistoryCardProps) {
  const activeDay = useRef<HTMLButtonElement>(null);
  const [issue, setIssue] = useState("");
  const [days, setDays] = useState<QuickInboxDaySummary[]>([]);
  const [selectedDate, setSelectedDate] = useState<string | null>(requestedDate ?? null);
  const [detail, setDetail] = useState<QuickInboxDayDetail | null>(null);
  const [busy, setBusy] = useState(false);
  const toast = useFloatingToast();

  useEffect(() => {
    if (requestedDate) setSelectedDate(requestedDate);
  }, [requestedDate]);

  useEffect(() => {
    let active = true;
    setIssue("");
    void window.veloom.quickInbox
      .listDays(projectId)
      .then((list) => {
        if (!active) return;
        setDays(list);
        setSelectedDate((prev) => (prev && list.some((d) => d.date === prev) ? prev : null));
      })
      .catch(() => {
        if (active) {
          setIssue("无法读取本机记录，请稍后重试。");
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
    setDetail(null);
    if (!selectedDate) return;
    let active = true;
    void window.veloom.quickInbox
      .readDay(projectId, selectedDate)
      .then((res) => {
        if (active) setDetail(res);
      })
      .catch(() => {
        if (active) setDetail(null);
      });
    return () => {
      active = false;
    };
  }, [projectId, selectedDate, refreshSignal]);

  async function handlePromote(date: string) {
    setBusy(true);
    try {
      const res = await window.veloom.quickInbox.promoteDayToProject(projectId, date);
      if (res.ok && res.relativePath) {
        toast.success(`已转存到当前工作区：${res.relativePath}`);
      } else {
        toast.error(res.error || "转存失败");
      }
    } catch {
      toast.error("转存失败，请重试");
    } finally {
      setBusy(false);
    }
  }

  // The archive preserves its original on-disk heading. This reader already shows the date.
  const markdown = detail?.markdown ?? "";
  const heading = "# " + detail?.date + " 本地快速收集记录\n\n";
  const body = markdown.startsWith(heading) ? markdown.slice(heading.length) : markdown;
  return (
    <section className="vl-settings-section vl-loom-embedded">
      <header>
        <h3>Velo 本机记录</h3>
      </header>
      <div className="vl-settings-list">
        {days.length === 0 ? (
          <div className="vl-settings-row-empty">
            {issue || "还没有记录。在 Velo 输入框选择「记一条」，可以保留文字、截图和文件。"}
          </div>
        ) : (
          <div className="vl-inbox-history">
            <div className="vl-inbox-day-strip" role="tablist" aria-label="按日期查看本地收集原件">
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
                    <span className="vl-inbox-day-count">{day.entryCount} 条</span>
                  </button>
                );
              })}
            </div>

            {detail && detail.date === selectedDate && (
              <div className="vl-inbox-day-viewer">
                <div className="vl-inbox-day-viewer-head">
                  <strong>{detail.date} 原件记录</strong>
                  <div className="vl-inbox-day-actions">
                    <button
                      type="button"
                      className="vl-modal-text-btn"
                      onClick={() =>
                        void window.veloom.quickInbox.revealLocalPath(projectId, detail.filePath, detail.date)
                      }
                    >
                      <span>访达打开</span>
                      <ArrowUpRight size={12} />
                    </button>
                    <button
                      type="button"
                      className="vl-modal-text-btn"
                      disabled={busy}
                      onClick={() => void handlePromote(detail.date)}
                    >
                      <FolderInput size={12} />
                      <span>转存工作区</span>
                    </button>
                  </div>
                </div>

                <pre className="vl-inbox-day-body">{body}</pre>

                {detail.externalPaths.length > 0 && (
                  <div className="vl-inbox-ext-links">
                    <span>原地引用的外部文件：</span>
                    {detail.externalPaths.map((extPath) => {
                      const name = extPath.split(/[\\/]/).pop() || extPath;
                      return (
                        <button
                          key={extPath}
                          type="button"
                          className="vl-inbox-ext-link"
                          title={extPath}
                          onClick={() =>
                            void window.veloom.quickInbox.revealLocalPath(projectId, extPath, detail.date)
                          }
                        >
                          <ExternalLink size={11} />
                          <span>{name}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
