import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, ExternalLink, FolderInput } from "lucide-react";
import type { QuickInboxDayDetail, QuickInboxDaySummary } from "../../../shared/src/Types.js";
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
  const activeDay = useRef<HTMLButtonElement>(null);
  const [issue, setIssue] = useState("");
  const [days, setDays] = useState<QuickInboxDaySummary[]>([]);
  const [selectedDate, setSelectedDate] = useState<string | null>(requestedDate ?? null);
  const [detail, setDetail] = useState<QuickInboxDayDetail | null>(null);
  const [busy, setBusy] = useState(false);
  const [scope, setScope] = useState<"personal" | "work">("work");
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
        if (active) setDetail(null);
      });
    return () => {
      active = false;
    };
  }, [projectId, selectedDate, refreshSignal]);

  const target = detail?.preview?.target;
  const entries = detail?.preview?.entries ?? [];
  const selected = entries.filter((entry) => entry.domain === scope);
  const files = [...new Set(selected.flatMap((entry) => entry.externalPaths))];
  const labels = { work: "工作", personal: "个人" };
  const count = selected.length + " 条" + labels[scope] + "记录";

  async function handlePromote(date: string) {
    if (!target || target.id !== projectId || !selected.length || busy) return;
    setBusy(true);
    try {
      if (
        scope !== target.domain &&
        !(await confirmAction({
          title: "转存到" + labels[target.domain] + "项目？",
          description: count + "会写入「" + target.name + "」的项目目录。",
          confirmLabel: "确认转存",
        }))
      )
        return;
      const res = await window.veloom.quickInbox.promoteDayToProject(projectId, date, {
        revision: target.revision,
        domain: scope,
      });
      const path = res.path;
      if (res.ok && path) {
        toast.show("已转存到「" + target.name + "」", {
          tone: "success",
          action: {
            label: "显示文件",
            onClick: () => void window.veloom.files.revealInFinder(path, target.path),
          },
        });
      } else {
        toast.error(res.error || "转存失败");
      }
    } catch {
      toast.error("转存失败，请重试");
    } finally {
      setBusy(false);
    }
  }

  const content =
    days.length === 0 ? (
      <div className="vl-settings-row-empty">
        {issue || "还没有记录。在 Loomi 输入框选择「记一条」，可以保留文字、截图和文件。"}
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
              <div className="vl-inbox-day-actions" role="group" aria-label="查看记录范围">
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
                title="在访达中显示当天原件"
                onClick={() =>
                  void window.veloom.quickInbox.revealLocalPath(projectId, detail.filePath, detail.date)
                }
              >
                查看原件 <ArrowUpRight size={12} />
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
                    : "当天没有" + labels[scope] + "记录"}
                </div>
                {files.length > 0 && (
                  <div className="vl-inbox-ext-links">
                    {files.map((path) => (
                      <button
                        type="button"
                        key={path}
                        className="vl-inbox-ext-link"
                        title={path}
                        onClick={() =>
                          void window.veloom.quickInbox.revealLocalPath(projectId, path, detail.date)
                        }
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
                      转存 {count}到「{target.name}」
                    </button>
                  ) : (
                    <span className="vl-settings-row-empty">打开目标项目后可转存记录</span>
                  )}
                </div>
              </>
            ) : (
              <span className="vl-settings-row-empty">记录格式不完整，请查看原件</span>
            )}
          </div>
        )}
      </div>
    );

  if (embedded) return content;

  return (
    <section className="vl-settings-section vl-loom-embedded">
      <header>
        <h3>Loomi 本机记录</h3>
      </header>
      <div className="vl-settings-list">{content}</div>
    </section>
  );
}
