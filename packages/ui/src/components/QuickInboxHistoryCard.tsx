import { useEffect, useState } from "react";
import { ArrowUpRight, ExternalLink, FolderInput, Inbox } from "lucide-react";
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
    void window.veloom.quickInbox
      .listDays(projectId)
      .then((list) => {
        if (!active) return;
        setDays(list);
        setSelectedDate((prev) => (prev && list.some((d) => d.date === prev) ? prev : null));
      })
      .catch(() => {
        if (active) setDays([]);
      });
    return () => {
      active = false;
    };
  }, [projectId, refreshSignal]);

  useEffect(() => {
    if (!selectedDate) {
      setDetail(null);
      return;
    }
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
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="vl-settings-section">
      <header>
        <h3>本机快速收集原件 · 按天留存</h3>
        <button
          type="button"
          className="vl-modal-pill-btn"
          onClick={() => void window.veloom.quickInbox.openWindow(projectId)}
        >
          <Inbox size={12} />
          <span>打开收集浮窗</span>
        </button>
      </header>
      <div className="vl-settings-list">
        {days.length === 0 ? (
          <div className="vl-settings-row-empty">
            暂无本地收集记录。随时按下 ⌥Space
            唤起独立悬浮窗，丢入想法、截图或本地文件后，原件按天保存在本机，允许读取后可在脉络中手动更新。
          </div>
        ) : (
          <div className="vl-inbox-history">
            <div className="vl-inbox-day-strip" role="tablist" aria-label="按日期查看本地收集原件">
              {days.map((day) => {
                const active = selectedDate === day.date;
                return (
                  <button
                    key={day.date}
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

            {detail && (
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

                <pre className="vl-inbox-day-body">{detail.markdown}</pre>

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
