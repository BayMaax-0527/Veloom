import React, { useEffect } from "react";
import { AlertTriangle, ArrowUpRight, CalendarClock, FileText, History, Link2, Sparkles, X } from "lucide-react";
import type { LoomActivityEntry, LoomActivityKind } from "../../../shared/src/Types.js";

export interface LoomActivityDrawerProps {
  open: boolean;
  activities: LoomActivityEntry[];
  formatDate: (iso: string | null | undefined) => string;
  onClose: () => void;
  onOpenDoc: (docId: string) => void;
}

function renderKindIcon(kind: LoomActivityKind) {
  switch (kind) {
    case "doc_upserted":
      return <FileText size={13} />;
    case "link_created":
    case "link_removed":
      return <Link2 size={13} />;
    case "cyclic_woken":
      return <CalendarClock size={13} />;
    case "source_error":
      return <AlertTriangle size={13} />;
    default:
      return <Sparkles size={13} />;
  }
}

/**
 * Lightly transparent recent Loom activity drawer.
 * Lets users inspect what background fast/slow cycles updated, linked, woke up, or errored on
 * without cluttering the primary Star Map or catalog views.
 */
export function LoomActivityDrawer({
  open,
  activities,
  formatDate,
  onClose,
  onOpenDoc,
}: LoomActivityDrawerProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="lv2-activity-backdrop" role="presentation" onClick={onClose}>
      <aside
        className="lv2-activity-drawer"
        role="dialog"
        aria-label="脉络最近动态"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="lv2-activity-head">
          <div className="lv2-activity-title">
            <History size={15} />
            <span>脉络最近动态</span>
            <span className="lv2-badge">{activities.length}</span>
          </div>
          <button
            type="button"
            className="vl-settings-close"
            data-tooltip="关闭动态面板"
            aria-label="关闭动态面板"
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </header>

        <div className="lv2-activity-body">
          {activities.length === 0 ? (
            <div className="lv2-activity-empty">
              暂无脉络动态记录。点击「立即更新」或开启对话脉络沉淀后，每次文档更新、线索关联与周期唤醒都会记录在这里。
            </div>
          ) : (
            activities.map((item) => (
              <div
                key={item.id}
                className={`lv2-activity-item${item.kind === "source_error" ? " is-error" : ""}`}
              >
                <div className="lv2-activity-icon" aria-hidden="true">
                  {renderKindIcon(item.kind)}
                </div>
                <div className="lv2-activity-content">
                  <div className="lv2-activity-row-top">
                    <strong className="lv2-activity-item-title">{item.title}</strong>
                    <span className="lv2-activity-time">{formatDate(item.createdAt)}</span>
                  </div>
                  {item.detail && <p className="lv2-activity-detail">{item.detail}</p>}
                  {item.docId && (
                    <button
                      type="button"
                      className="lv2-activity-jump"
                      onClick={() => {
                        onOpenDoc(item.docId!);
                        onClose();
                      }}
                    >
                      <span>查看文档</span>
                      <ArrowUpRight size={11} />
                    </button>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      </aside>
    </div>
  );
}
