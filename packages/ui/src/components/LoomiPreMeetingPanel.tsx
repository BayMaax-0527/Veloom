import type {
  LiteCitation,
  LiteDomain,
  LitePreMeetingBriefView,
  LiteUpcomingMeetingSummary,
} from "@veloom/shared/LoomLite.js";
import {
  ArrowLeft,
  ArrowUpRight,
  Calendar,
  FileText,
  Headphones,
  MessageSquarePlus,
  PanelRightOpen,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import type { AgentController } from "../app/UseProactiveAgent.js";
import { Button } from "../primitives/Button.js";
import { Input } from "../primitives/Input.js";
import { useVeloomClient } from "../services/VeloomClient.js";
import { pushFloatingToast } from "./FloatingToast.js";
import {
  type LoomiBriefChatPayload,
  type LoomiBriefRightPanePayload,
  openLoomiBriefInRightPane,
  subscribeLoomiBriefInChat,
} from "./LoomiBriefEvents.js";
import styles from "./LoomiPreMeetingPanel.module.css";

const INLINE_SECTION_LIMIT = 3;
const FILE_EXT_RE = /\.[A-Za-z0-9]{1,8}$/;
const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;

export interface LoomiPreMeetingPanelProps {
  variant: "inline" | "pane";
  domain?: LiteDomain;
  loomiName?: string;
  initialMeeting?: LiteUpcomingMeetingSummary | null;
  initialQuery?: string;
  initialBrief?: LitePreMeetingBriefView | null;
  requestKey?: number;
  onOpenInRightPane?: (payload: LoomiBriefRightPanePayload) => void;
  onAskLoomi?: (prompt: string) => void;
  onOpenOriginal?: (item: LiteCitation) => void;
  onBack?: () => void;
  onClose?: () => void;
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

function hasTraversalSegment(pathText: string): boolean {
  return pathText.split(/[/\\]/).includes("..");
}

function parseLocalPathCandidate(raw: string | undefined, allowBareRelative: boolean): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;

  if (/^file:\/\//i.test(trimmed)) {
    let stripped = trimmed.replace(/^file:\/\//i, "");
    try {
      stripped = decodeURIComponent(stripped);
    } catch {
      // Keep raw stripped path when URI contains unescaped percent signs.
    }
    if (/^\/[A-Za-z]:[\\/]/.test(stripped)) {
      stripped = stripped.slice(1);
    }
    return stripped && !hasTraversalSegment(stripped) ? stripped : null;
  }

  if (trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    return hasTraversalSegment(trimmed) ? null : trimmed;
  }

  if (SCHEME_RE.test(trimmed)) return null;
  if (hasTraversalSegment(trimmed)) return null;

  const looksLikeRelativePath =
    allowBareRelative || trimmed.includes("/") || trimmed.includes("\\") || FILE_EXT_RE.test(trimmed);
  if (!looksLikeRelativePath) return null;
  return trimmed.replace(/^\.\//, "");
}

export function extractOriginalFilePath(item: LiteCitation): string | null {
  const allowBare = item.sourceCategory === "workspace";
  return (
    parseLocalPathCandidate(item.locator, allowBare) ?? parseLocalPathCandidate(item.originalId, allowBare)
  );
}

export function useLoomiInlineBrief(
  upcomingMeetings: readonly LiteUpcomingMeetingSummary[] | undefined,
  defaultDomain: LiteDomain
) {
  const [req, setReq] = useState<(LoomiBriefChatPayload & { seq: number }) | null>(null);

  useEffect(() => {
    const openBrief = (payload: LoomiBriefChatPayload = {}) => {
      const fallbackMeeting = upcomingMeetings?.[0] ?? null;
      const meeting = payload.meeting !== undefined ? payload.meeting : fallbackMeeting;
      const domain = payload.domain ?? meeting?.domain ?? defaultDomain;
      setReq((prev) => ({
        domain,
        meeting,
        query: payload.query,
        seq: (prev?.seq ?? 0) + 1,
      }));
    };
    const unsubscribe = subscribeLoomiBriefInChat(openBrief);
    const onWindowBrief = () => openBrief();
    window.addEventListener("veloom:open-loomi-brief", onWindowBrief);
    return () => {
      unsubscribe();
      window.removeEventListener("veloom:open-loomi-brief", onWindowBrief);
    };
  }, [upcomingMeetings, defaultDomain]);

  return { req, close: () => setReq(null) };
}

export function LoomiInlineBriefSlot({
  req,
  agent,
  defaultDomain,
  loomiName,
  rightPaneOpen,
  onToggleRightPane,
  onClose,
}: {
  req: LoomiBriefChatPayload & { seq: number };
  agent: AgentController;
  defaultDomain: LiteDomain;
  loomiName: string;
  rightPaneOpen?: boolean;
  onToggleRightPane?: () => void;
  onClose: () => void;
}) {
  return (
    <LoomiPreMeetingPanel
      variant="inline"
      domain={req.domain ?? defaultDomain}
      loomiName={loomiName}
      initialMeeting={req.meeting}
      initialQuery={req.query}
      requestKey={req.seq}
      onOpenInRightPane={(payload) => {
        openLoomiBriefInRightPane(payload);
        if (onToggleRightPane && !rightPaneOpen) onToggleRightPane();
      }}
      onAskLoomi={(prompt) => {
        agent.setMode("chat");
        agent.edit(agent.chatKey, (prev) => ({ ...prev, text: prompt }));
        requestAnimationFrame(() => document.getElementById("agent-input")?.focus());
      }}
      onClose={onClose}
    />
  );
}

export function LoomiPreMeetingPanel({
  variant,
  domain = "work",
  loomiName = "Loomi",
  initialMeeting = null,
  initialQuery = "",
  initialBrief = null,
  requestKey = 0,
  onOpenInRightPane,
  onAskLoomi,
  onOpenOriginal,
  onBack,
  onClose,
}: LoomiPreMeetingPanelProps) {
  const { t } = useT();
  const client = useVeloomClient();
  const [query, setQuery] = useState(initialQuery);
  const [brief, setBrief] = useState<LitePreMeetingBriefView | null>(initialBrief);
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
    void requestKey;
    setQuery(initialQuery);
    if (initialBrief) {
      requestSeqRef.current += 1;
      setLoading(false);
      setBrief(initialBrief);
      return;
    }
    if (initialMeeting?.originalId) {
      void runBrief({ meetingOriginalId: initialMeeting.originalId });
    } else if (initialQuery.trim()) {
      void runBrief({ personQuery: initialQuery.trim() });
    } else {
      requestSeqRef.current += 1;
      setLoading(false);
      setBrief(null);
    }
  }, [initialBrief, initialMeeting?.originalId, initialQuery, requestKey, runBrief]);

  const isInline = variant === "inline";
  const maxItems = isInline ? INLINE_SECTION_LIMIT : Number.POSITIVE_INFINITY;

  const askTarget =
    brief?.meeting?.title || brief?.query || initialMeeting?.title || query.trim() || t("lt.brief.title");

  const handleOpenInRightPane = () => {
    if (!onOpenInRightPane) return;
    onOpenInRightPane({
      domain,
      meeting: brief?.meeting ?? initialMeeting,
      query: query.trim() || brief?.query || "",
      initialBrief: brief,
    });
  };

  const handleAskLoomi = () => {
    if (!onAskLoomi) return;
    onAskLoomi(t("lt.brief.askPrompt", { target: askTarget }));
  };

  const searchForm = (
    <form
      className={styles.searchBar}
      onSubmit={(e) => {
        e.preventDefault();
        void runBrief({ personQuery: query });
      }}
    >
      <Input
        size="sm"
        pill
        containerClassName={styles.searchInputWrap}
        aria-label={t("lt.brief.searchAria")}
        placeholder={t("lt.brief.searchPlaceholder")}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && isImeComposing(e)) {
            e.preventDefault();
          }
        }}
      />
      <Button type="submit" size="sm" variant="primary" disabled={loading || !query.trim()}>
        {t("lt.brief.searchAction")}
      </Button>
    </form>
  );

  const renderSection = <T,>(
    heading: string,
    items: readonly T[],
    renderItem: (item: T, index: number) => React.ReactNode
  ) => {
    const visible = items.slice(0, maxItems);
    const hiddenCount = Math.max(0, items.length - visible.length);
    return (
      <section className={styles.section}>
        <h4 className={styles.sectionHeading}>
          <span>{heading}</span>
          <span className={styles.sectionCount}>({items.length})</span>
        </h4>
        {visible.length > 0 ? (
          <>
            {visible.map(renderItem)}
            {hiddenCount > 0 && (
              <p className={styles.moreHint}>{t("lt.brief.moreCount", { count: hiddenCount })}</p>
            )}
          </>
        ) : (
          <p className={styles.metaLine}>{t("lt.brief.emptySection")}</p>
        )}
      </section>
    );
  };

  const content = loading ? (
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

      {renderSection(t("lt.brief.openTodos"), brief.openTodos, (w) => (
        <div key={w.id} className={styles.itemCard}>
          <p className={styles.itemText}>{w.title}</p>
          {(w.dueLabel || w.note) && (
            <p className={styles.metaLine}>{[w.dueLabel, w.note].filter(Boolean).join(" · ")}</p>
          )}
        </div>
      ))}

      {renderSection(t("lt.brief.awaitingOthers"), brief.awaitingOthers, (w) => (
        <div key={w.id} className={styles.itemCard}>
          <p className={styles.itemText}>{w.title}</p>
          {(w.dueLabel || w.note) && (
            <p className={styles.metaLine}>{[w.dueLabel, w.note].filter(Boolean).join(" · ")}</p>
          )}
        </div>
      ))}

      {renderSection(t("lt.brief.ownCommitments"), brief.ownCommitments, (f) => (
        <div key={f.id} className={styles.itemCard}>
          <p className={styles.itemText}>{f.text}</p>
        </div>
      ))}

      {renderSection(t("lt.brief.recentOriginals"), brief.recentOriginals, (c, idx) => {
        const label = c.title || c.locator || c.originalId;
        const snippet = c.text ? c.text.slice(0, 140) : "";
        const localPath = extractOriginalFilePath(c);
        const hasAudio =
          typeof c.audioSeconds === "number" && Number.isFinite(c.audioSeconds) && c.audioSeconds >= 0;
        if (onOpenOriginal && localPath) {
          return (
            <button
              key={`${c.originalId}:${idx}`}
              type="button"
              className={styles.originalBtn}
              title={t("lt.brief.openOriginalTip")}
              onClick={() => onOpenOriginal(c)}
            >
              <span className={styles.originalMain}>
                <span className={styles.originalLead}>
                  {hasAudio ? (
                    <Headphones size={13} className={styles.originalIcon} aria-hidden="true" />
                  ) : (
                    <FileText size={13} className={styles.originalIcon} aria-hidden="true" />
                  )}
                  <span className={styles.itemText}>{label}</span>
                </span>
                {snippet && <span className={styles.metaLine}>{snippet}</span>}
              </span>
              <ArrowUpRight size={13} className={styles.originalArrow} aria-hidden="true" />
            </button>
          );
        }
        return (
          <div key={`${c.originalId}:${idx}`} className={styles.itemCard}>
            <p className={styles.itemText}>{label}</p>
            {snippet && <p className={styles.metaLine}>{snippet}</p>}
          </div>
        );
      })}

      {renderSection(t("lt.brief.constraints"), brief.applicableConstraints, (f) => (
        <div key={f.id} className={styles.itemCard}>
          <p className={styles.itemText}>{f.text}</p>
        </div>
      ))}
    </>
  );

  if (isInline) {
    return (
      <section
        className={styles.inlineRoot}
        aria-label={t("lt.brief.title")}
        data-loomi-brief-variant="inline"
      >
        <header className={styles.inlineHeader}>
          <div className={styles.titleCluster}>
            <span className={styles.titleIcon} aria-hidden="true">
              <Calendar size={13} />
            </span>
            <h3 className={styles.title}>{t("lt.brief.title")}</h3>
          </div>
          <div className={styles.headerActions}>
            {onOpenInRightPane && (
              <Button size="sm" variant="secondary" onClick={handleOpenInRightPane}>
                <PanelRightOpen size={13} aria-hidden="true" />
                <span>{t("lt.brief.openRight")}</span>
              </Button>
            )}
            {onAskLoomi && (
              <Button size="sm" variant="ghost" onClick={handleAskLoomi}>
                <MessageSquarePlus size={13} aria-hidden="true" />
                <span>{t("lt.brief.askLoomi", { loomiName })}</span>
              </Button>
            )}
            {onClose && (
              <Button
                size="sm"
                variant="ghost"
                iconOnly
                aria-label={t("lt.brief.closeAria")}
                onClick={onClose}
              >
                <X size={14} aria-hidden="true" />
              </Button>
            )}
          </div>
        </header>
        <div className={styles.inlineSearchWrap}>{searchForm}</div>
        <div className={styles.inlineBody}>{content}</div>
      </section>
    );
  }

  return (
    <section className={styles.paneRoot} aria-label={t("lt.brief.title")} data-loomi-brief-variant="pane">
      <header className={styles.paneTopBar}>
        <div className={styles.paneTitleRow}>
          <div className={styles.titleCluster}>
            {onBack && (
              <Button size="sm" variant="ghost" onClick={onBack}>
                <ArrowLeft size={14} aria-hidden="true" />
                <span>{t("lt.brief.backToMatters")}</span>
              </Button>
            )}
            <h3 className={styles.title}>{t("lt.brief.title")}</h3>
          </div>
          {onAskLoomi && (
            <Button size="sm" variant="ghost" onClick={handleAskLoomi}>
              <MessageSquarePlus size={13} aria-hidden="true" />
              <span>{t("lt.brief.askLoomi", { loomiName })}</span>
            </Button>
          )}
        </div>
        {searchForm}
      </header>
      <div className={styles.paneBody}>{content}</div>
    </section>
  );
}
