import type { LiteDomain, LiteSearchHit, LiteSearchResult } from "@veloom/shared/LoomLite";
import { Calendar, Package, Search, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import type { AgentController } from "../app/UseProactiveAgent.js";
import { stamp } from "./LoomiHeader.js";
import styles from "./LoomiTimelineSearchBar.module.css";

function localTodayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export interface LoomiTimelineSearchBarProps {
  agent: AgentController;
  hasFace?: boolean;
  onClose: () => void;
  onOpenRightPane?: () => void;
}

export function LoomiTimelineSearchBar({
  agent,
  hasFace = false,
  onClose,
  onOpenRightPane,
}: LoomiTimelineSearchBarProps) {
  const { locale, t } = useT();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [domain, setDomain] = useState<LiteDomain | "all">("all");
  const [date, setDate] = useState("");
  const [deliverablesOnly, setDeliverablesOnly] = useState(false);
  const [result, setResult] = useState<LiteSearchResult | null>(null);
  const [hits, setHits] = useState<LiteSearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [revokedNotice, setRevokedNotice] = useState("");
  const [listCollapsed, setListCollapsed] = useState(false);

  const activeFilters = Boolean(query.trim() || date || deliverablesOnly || domain !== "all");

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const { searchTimeline } = agent;
  const request = useRef(0);
  const openSeq = useRef(0);
  const runSearch = useCallback(
    async (cursor?: LiteSearchResult["nextCursor"]) => {
      const current = ++request.current;
      setLoading(true);
      setRevokedNotice("");
      const res = await searchTimeline({
        query: query.trim() || undefined,
        domain,
        date: date || undefined,
        deliverablesOnly,
        limit: 20,
        cursor,
      });
      if (current !== request.current) return;
      setLoading(false);
      if (!res) {
        setRevokedNotice(t("loomi.search.unavailable"));
        return;
      }
      setResult(res);
      if (cursor) {
        setHits((prev) => {
          const seen = new Set(prev.map((h) => h.id));
          return [...prev, ...res.hits.filter((h) => !seen.has(h.id))];
        });
      } else {
        setHits(res.hits);
        setActiveIndex(0);
      }
    },
    [searchTimeline, query, domain, date, deliverablesOnly, t]
  );

  useEffect(() => {
    setHits([]);
    setResult(null);
    setLoading(true);
    setRevokedNotice("");
    setListCollapsed(false);
    setActiveIndex(0);
    const timer = window.setTimeout(
      () => {
        void runSearch();
      },
      query ? 120 : 0
    );
    return () => {
      ++request.current;
      window.clearTimeout(timer);
    };
  }, [runSearch, query]);

  const handleOpenHit = useCallback(
    async (hit: LiteSearchHit) => {
      setRevokedNotice("");
      if (hit.kind === "fact" || hit.targetId.startsWith("fact:")) {
        const factId = hit.targetId.startsWith("fact:")
          ? hit.targetId.slice("fact:".length)
          : hit.id.startsWith("loom2:fact:")
            ? hit.id.slice("loom2:fact:".length)
            : hit.targetId;
        const linkedCard =
          (hit.cardId ? agent.view?.cards.find((c) => c.id === hit.cardId) : undefined) ??
          agent.view?.cards.find(
            (c) =>
              c.id !== `fact-inspect:${factId}` &&
              (c.facts.some((f) => f.id === factId) ||
                c.facets.memoryInspect?.includes(factId) ||
                c.citations.some((r) => r.factId === factId))
          ) ??
          agent.view?.cards.find((c) => c.id === `fact-inspect:${factId}`);
        const targetCardId = hit.cardId ?? linkedCard?.id ?? `fact-inspect:${factId}`;
        const targetWorkId = hit.workId ?? linkedCard?.workId;
        const targetTurnId = hit.turnId ?? linkedCard?.turnId;
        const current = request.current;
        const seq = ++openSeq.current;
        if (targetTurnId) {
          const jump = await agent.jumpToTurn({
            turnId: targetTurnId,
            cardId: targetCardId,
            workId: targetWorkId,
            query: query.trim() || undefined,
          });
          if (current !== request.current || seq !== openSeq.current) return;
          if (!jump.found) {
            setActiveIndex(0);
            setHits((prev) => prev.filter((item) => item.id !== hit.id));
            setRevokedNotice(t("loom.search.revoked"));
            return;
          }
        } else if (!agent.view?.cards.some((c) => c.id === targetCardId)) {
          await agent.refresh();
          if (current !== request.current || seq !== openSeq.current) return;
        }
        agent.focus({ cardId: targetCardId, workId: targetWorkId, basis: true });
        onOpenRightPane?.();
        setListCollapsed(true);
        return;
      }
      if (hit.turnId) {
        const current = request.current;
        const seq = ++openSeq.current;
        const jump = await agent.jumpToTurn({
          turnId: hit.turnId,
          cardId: hit.cardId,
          workId: hit.workId,
          productId: hit.productId,
          query: query.trim() || undefined,
        });
        if (current !== request.current || seq !== openSeq.current) return;
        if (!jump.found) {
          setActiveIndex(0);
          setHits((prev) => prev.filter((item) => item.id !== hit.id));
          setRevokedNotice(t("loom.search.revoked"));
          return;
        }
        if (hit.cardId || hit.productId || hit.workId) {
          onOpenRightPane?.();
        }
        setListCollapsed(true);
        return;
      }
      if (hit.workId) {
        agent.focusWork(hit.workId);
        onOpenRightPane?.();
        setListCollapsed(true);
      } else if (hit.cardId) {
        agent.focus({ cardId: hit.cardId, productId: hit.productId });
        onOpenRightPane?.();
        setListCollapsed(true);
      }
    },
    [agent, onOpenRightPane, query, t]
  );

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.key !== "Escape" && event.target !== inputRef.current) return;
    if (isImeComposing(event)) return;
    if (event.key === "ArrowDown" && !listCollapsed && hits.length > 0) {
      event.preventDefault();
      setActiveIndex((idx) => (idx + 1) % hits.length);
      return;
    }
    if (event.key === "ArrowUp" && !listCollapsed && hits.length > 0) {
      event.preventDefault();
      setActiveIndex((idx) => (idx - 1 + hits.length) % hits.length);
      return;
    }
    if (event.key === "Enter" && !listCollapsed && hits.length > 0) {
      event.preventDefault();
      const target = hits[activeIndex];
      if (target) void handleOpenHit(target);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      // Layered Esc exit: collapse open results first, then clear highlight, then close bar.
      if (!listCollapsed && hits.length > 0 && (query.trim() || activeFilters)) {
        setListCollapsed(true);
        return;
      }
      if (agent.highlightedTurnId) {
        agent.clearHighlight();
        return;
      }
      onClose();
    }
  };

  const indexingIncomplete = Boolean(result && !result.indexing.complete);
  const indexedCount = result ? result.indexing.indexedTurns + result.indexing.indexedCards : 0;
  const totalCount = result ? result.indexing.totalTurns + result.indexing.totalCards : 0;

  return (
    <section
      className={styles.bar}
      role="search"
      aria-label={t("loom.search.open")}
      data-has-face={hasFace || undefined}
      data-testid="loomi-timeline-search"
      onKeyDown={handleKeyDown}
    >
      <div className={styles.shell}>
        <div className={styles.topRow}>
          <div className={styles.inputWrap}>
            <Search size={14} className={styles.iconMuted} aria-hidden="true" />
            <input
              ref={inputRef}
              type="search"
              className={styles.input}
              value={query}
              placeholder={t("loom.search.placeholder")}
              aria-label={t("loom.search.placeholder")}
              onChange={(e) => {
                setQuery(e.target.value);
                setListCollapsed(false);
              }}
              onFocus={() => setListCollapsed(false)}
            />
          </div>
          <button
            type="button"
            className={styles.closeBtn}
            aria-label={t("loom.search.close")}
            title={t("loom.search.close")}
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </div>

        <div className={styles.filtersRow}>
          <div className={styles.segGroup} role="group" aria-label={t("loom.scopeLabel")}>
            {(
              [
                ["all", t("loom.search.allDomains")],
                ["work", t("loom.search.work")],
                ["personal", t("loom.search.personal")],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                className={styles.chip}
                aria-pressed={domain === val}
                onClick={() => setDomain(val)}
              >
                {label}
              </button>
            ))}
          </div>

          <button
            type="button"
            className={styles.chip}
            aria-pressed={deliverablesOnly}
            onClick={() => setDeliverablesOnly((v) => !v)}
          >
            <Package size={13} aria-hidden="true" />
            <span>{t("loom.search.deliverablesOnly")}</span>
          </button>

          <div className={styles.dateWrap}>
            <Calendar size={13} className={styles.iconMuted} aria-hidden="true" />
            <input
              type="date"
              className={styles.dateInput}
              aria-label={t("loom.search.dateLabel")}
              value={date}
              onChange={(e) => setDate(e.target.value)}
            />
            <button
              type="button"
              className={styles.chip}
              aria-pressed={date === localTodayIso()}
              onClick={() => setDate(localTodayIso())}
            >
              {t("loom.search.today")}
            </button>
            {date && (
              <button type="button" className={styles.chip} onClick={() => setDate("")}>
                {t("loom.search.clearDate")}
              </button>
            )}
          </div>
        </div>

        {indexingIncomplete && (
          <div role="status" className={styles.statusNotice}>
            {t("loom.search.indexing", { indexed: indexedCount, total: totalCount })}
          </div>
        )}

        {revokedNotice && (
          <div role="alert" className={styles.revokedNotice}>
            {revokedNotice}
          </div>
        )}

        {!listCollapsed && (
          <div className={styles.results} role="listbox" aria-label={t("loomi.search.resultsAria")}>
            {hits.map((hit, idx) => (
              <button
                key={hit.id}
                type="button"
                role="option"
                aria-selected={idx === activeIndex}
                data-active={idx === activeIndex ? "true" : undefined}
                className={styles.hit}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => void handleOpenHit(hit)}
              >
                <span className={styles.hitHead}>
                  <span className={styles.hitTitle}>{hit.title}</span>
                  <span className={styles.hitMeta}>
                    {hit.subtitle} · {stamp(hit.createdAt, locale)}
                  </span>
                </span>
                {hit.snippet && <span className={styles.hitSnippet}>{hit.snippet}</span>}
              </button>
            ))}

            {!loading && !revokedNotice && hits.length === 0 && !indexingIncomplete && (
              <div className={styles.empty}>{t("loom.search.empty")}</div>
            )}

            {result?.nextCursor && (
              <button
                type="button"
                className={styles.moreBtn}
                disabled={loading}
                onClick={() => void runSearch(result.nextCursor)}
              >
                {t("loomi.search.loadMore")}
              </button>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
