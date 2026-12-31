import type {
  LiteDomain,
  LitePreMeetingBriefView,
  LiteUpcomingMeetingSummary,
} from "@veloom/shared/LoomLite.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { Button } from "../primitives/Button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../primitives/Dialog.js";
import { useVeloomClient } from "../services/VeloomClient.js";
import { pushFloatingToast } from "./FloatingToast.js";
import styles from "./LoomiPreMeetingSheet.module.css";

interface LoomiPreMeetingSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  domain?: LiteDomain;
  initialMeeting?: LiteUpcomingMeetingSummary | null;
  initialQuery?: string;
}

function formatRange(startAt: number, endAt: number): string {
  try {
    const start = new Date(startAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
    const end = new Date(endAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
    return `${start} – ${end}`;
  } catch {
    return "";
  }
}

export function LoomiPreMeetingSheet({
  open,
  onOpenChange,
  domain = "work",
  initialMeeting = null,
  initialQuery = "",
}: LoomiPreMeetingSheetProps) {
  const { t } = useT();
  const client = useVeloomClient();
  const [query, setQuery] = useState(initialQuery);
  const [brief, setBrief] = useState<LitePreMeetingBriefView | null>(null);
  const [loading, setLoading] = useState(false);
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);

  const runBrief = useCallback(
    async (opts: { meetingOriginalId?: string; personQuery?: string }) => {
      if (!opts.meetingOriginalId && !opts.personQuery?.trim()) return;
      const seq = ++requestSeqRef.current;
      setLoading(true);
      try {
        const res = await client.loom2.core.lite({
          op: "preMeetingBrief",
          domain,
          ...(opts.meetingOriginalId ? { meetingOriginalId: opts.meetingOriginalId } : {}),
          ...(opts.personQuery?.trim() ? { personQuery: opts.personQuery.trim() } : {}),
        });
        if (!mountedRef.current || requestSeqRef.current !== seq) return;
        setBrief(res.preMeetingBrief ?? null);
      } catch (error) {
        if (!mountedRef.current || requestSeqRef.current !== seq) return;
        pushFloatingToast(formatIpcError(error, t("error.actionFailed")), { tone: "error" });
      } finally {
        if (mountedRef.current && requestSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [client, domain, t]
  );

  useEffect(() => {
    if (!open) {
      requestSeqRef.current += 1;
      setLoading(false);
      return;
    }
    setQuery(initialQuery);
    if (initialMeeting?.originalId) {
      void runBrief({ meetingOriginalId: initialMeeting.originalId });
    } else if (initialQuery.trim()) {
      void runBrief({ personQuery: initialQuery.trim() });
    } else {
      requestSeqRef.current += 1;
      setLoading(false);
      setBrief(null);
    }
  }, [open, initialMeeting?.originalId, initialQuery, runBrief]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="md" className={styles.dialog}>
        <DialogHeader>
          <DialogTitle>{t("lt.brief.title")}</DialogTitle>
          <DialogDescription>{t("lt.brief.subtitle")}</DialogDescription>
        </DialogHeader>

        <form
          className={styles.searchBar}
          onSubmit={(e) => {
            e.preventDefault();
            void runBrief({ personQuery: query });
          }}
        >
          <input
            type="text"
            className={styles.searchInput}
            aria-label={t("lt.brief.searchAria")}
            placeholder={t("lt.brief.searchPlaceholder")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <Button type="submit" size="sm" variant="primary" disabled={loading || !query.trim()}>
            {t("lt.brief.searchAction")}
          </Button>
        </form>

        <div className={styles.body}>
          {loading ? (
            <div className={styles.empty}>{t("lt.brief.loading")}</div>
          ) : !brief ? (
            <div className={styles.empty}>{t("lt.brief.emptyPrompt")}</div>
          ) : (
            <>
              {brief.meeting && (
                <section className={styles.meetingCard}>
                  <h4 className={styles.meetingTitle}>{brief.meeting.title}</h4>
                  <p className={styles.metaLine}>
                    {formatRange(brief.meeting.startAt, brief.meeting.endAt)}
                    {brief.meeting.location ? ` · ${brief.meeting.location}` : ""}
                  </p>
                  {brief.meeting.attendees.length > 0 && (
                    <p className={styles.metaLine}>
                      {t("lt.brief.attendees", { list: brief.meeting.attendees.join(", ") })}
                    </p>
                  )}
                </section>
              )}

              {brief.coverageNote && <div className={styles.coverageNote}>{brief.coverageNote}</div>}

              <section className={styles.section}>
                <h4 className={styles.sectionHeading}>
                  {t("lt.brief.openTodos")} ({brief.openTodos.length})
                </h4>
                {brief.openTodos.length > 0 ? (
                  brief.openTodos.map((w) => (
                    <div key={w.id} className={styles.itemCard}>
                      <p className={styles.itemText}>{w.title}</p>
                      {(w.dueLabel || w.note) && (
                        <p className={styles.metaLine}>{[w.dueLabel, w.note].filter(Boolean).join(" · ")}</p>
                      )}
                    </div>
                  ))
                ) : (
                  <p className={styles.metaLine}>{t("lt.brief.emptySection")}</p>
                )}
              </section>

              <section className={styles.section}>
                <h4 className={styles.sectionHeading}>
                  {t("lt.brief.awaitingOthers")} ({brief.awaitingOthers.length})
                </h4>
                {brief.awaitingOthers.length > 0 ? (
                  brief.awaitingOthers.map((w) => (
                    <div key={w.id} className={styles.itemCard}>
                      <p className={styles.itemText}>{w.title}</p>
                      {(w.dueLabel || w.note) && (
                        <p className={styles.metaLine}>{[w.dueLabel, w.note].filter(Boolean).join(" · ")}</p>
                      )}
                    </div>
                  ))
                ) : (
                  <p className={styles.metaLine}>{t("lt.brief.emptySection")}</p>
                )}
              </section>

              <section className={styles.section}>
                <h4 className={styles.sectionHeading}>
                  {t("lt.brief.ownCommitments")} ({brief.ownCommitments.length})
                </h4>
                {brief.ownCommitments.length > 0 ? (
                  brief.ownCommitments.map((f) => (
                    <div key={f.id} className={styles.itemCard}>
                      <p className={styles.itemText}>{f.text}</p>
                    </div>
                  ))
                ) : (
                  <p className={styles.metaLine}>{t("lt.brief.emptySection")}</p>
                )}
              </section>

              <section className={styles.section}>
                <h4 className={styles.sectionHeading}>
                  {t("lt.brief.recentOriginals")} ({brief.recentOriginals.length})
                </h4>
                {brief.recentOriginals.length > 0 ? (
                  brief.recentOriginals.map((c) => (
                    <div key={c.originalId} className={styles.itemCard}>
                      <p className={styles.itemText}>{c.title || c.locator || c.originalId}</p>
                      {c.text && <p className={styles.metaLine}>{c.text.slice(0, 140)}</p>}
                    </div>
                  ))
                ) : (
                  <p className={styles.metaLine}>{t("lt.brief.emptySection")}</p>
                )}
              </section>

              <section className={styles.section}>
                <h4 className={styles.sectionHeading}>
                  {t("lt.brief.constraints")} ({brief.applicableConstraints.length})
                </h4>
                {brief.applicableConstraints.length > 0 ? (
                  brief.applicableConstraints.map((f) => (
                    <div key={f.id} className={styles.itemCard}>
                      <p className={styles.itemText}>{f.text}</p>
                    </div>
                  ))
                ) : (
                  <p className={styles.metaLine}>{t("lt.brief.emptySection")}</p>
                )}
              </section>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
