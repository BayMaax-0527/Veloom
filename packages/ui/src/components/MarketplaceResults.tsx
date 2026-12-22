import { AlertCircle, Blocks, Loader2 } from "lucide-react";
import type React from "react";
import { useEffect, useRef, useState } from "react";
import type { MarketplacePluginItem, MarketplaceSourceStatus } from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";

export type LoadMarketplacePage = (
  sourceId: string,
  cursor: string,
  query?: string
) => Promise<{
  ok: boolean;
  items: MarketplacePluginItem[];
  nextCursor: string | null;
  hasMore: boolean;
  error?: string;
}>;

const PAGE_SIZE = 30;

interface Props {
  items: MarketplacePluginItem[];
  sources: MarketplaceSourceStatus[];
  query: string;
  category: string | null;
  ready: boolean;
  failed: boolean;
  initialCount: number;
  matches: (item: MarketplacePluginItem) => boolean;
  onLoad?: LoadMarketplacePage;
  card: (item: MarketplacePluginItem) => React.ReactNode;
}

// The parent keys this list by the filters and search, isolating in-flight pages from later views.
export function MarketplaceResults({
  items,
  sources,
  query,
  category,
  ready,
  failed,
  initialCount,
  matches,
  onLoad,
  card,
}: Props) {
  const { t } = useT();
  const [count, setCount] = useState(Math.max(PAGE_SIZE, initialCount));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [nearEnd, setNearEnd] = useState(false);
  const [emptyPages, setEmptyPages] = useState(0);
  const seen = useRef(new Set<string>());
  const pending = useRef(false);
  const sentinel = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  const priorLength = useRef(items.length);
  const moreLocal = count < items.length;
  const source =
    onLoad &&
    sources.find((s) => s.hasMore && s.nextCursor && !seen.current.has(JSON.stringify([s.id, s.nextCursor])));
  const moreRemote = Boolean(source);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    const target = sentinel.current;
    if (!target) return;
    const observer = new IntersectionObserver(([entry]) => setNearEnd(entry.isIntersecting), {
      root: target.closest(".vl-plugins-workbench"),
      rootMargin: "140px 0px",
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (items.length > priorLength.current) setEmptyPages(0);
    priorLength.current = items.length;
  }, [items.length]);

  async function advance() {
    if (pending.current || !ready || failed) return;
    if (moreLocal) {
      setCount(count + PAGE_SIZE);
      return;
    }
    if (!source?.nextCursor || !onLoad) return;
    const key = JSON.stringify([source.id, source.nextCursor]);
    if (seen.current.has(key)) return;
    seen.current.add(key);
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await onLoad(source.id, source.nextCursor, query || undefined);
      if (!result.ok) throw new Error(result.error || t("pc.results.loadFailed"));
      if (!mounted.current) return;
      const hadNewMatch = result.items.some(
        (item) => matches(item) && !items.some((old) => old.id === item.id)
      );
      setEmptyPages((n) => (hadNewMatch ? 0 : n + 1));
      if (
        result.hasMore &&
        result.nextCursor &&
        seen.current.has(JSON.stringify([source.id, result.nextCursor]))
      ) {
        setError(t("pc.results.duplicateCursor"));
      }
    } catch (err) {
      seen.current.delete(key);
      if (mounted.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  useEffect(() => {
    if (nearEnd && ready && !failed && !busy && !error && (moreLocal || (moreRemote && emptyPages < 2))) {
      void advance();
    }
  }, [
    nearEnd,
    ready,
    failed,
    busy,
    error,
    moreLocal,
    moreRemote,
    emptyPages,
    count,
    items.length,
    source?.id,
    source?.nextCursor,
  ]);

  return (
    <section aria-label={category || t("pc.common.searchResults")} aria-busy={!ready || busy}>
      {!category && (
        <h2 className="vl-mp-section-title">
          {t("pc.common.searchResults")}
          <span className="vl-mp-section-count">{items.length}</span>
        </h2>
      )}
      {items.length > 0 && <div className="vl-mp-grid">{items.slice(0, count).map(card)}</div>}
      {!items.length && ready && !busy && !error && !moreRemote && !failed && (
        <div className="vl-mp-empty">
          <Blocks size={20} />
          <span>{query ? t("pc.results.noMatchQuery", { query }) : t("pc.results.emptyCategory")}</span>
        </div>
      )}
      <div ref={sentinel} className="vl-mp-scroll-sentinel" aria-live="polite">
        {failed ? null : !ready || busy ? (
          <span className="vl-mp-scroll-status">
            <Loader2 size={14} className="spin" />
            {t("pc.results.loading")}
          </span>
        ) : error ? (
          <span className="vl-mp-scroll-status is-error">
            <AlertCircle size={14} />
            {error}
            {source && (
              <button type="button" className="vl-inline-link" onClick={() => void advance()}>
                {t("pc.common.retry")}
              </button>
            )}
          </span>
        ) : moreLocal || moreRemote ? (
          <button
            type="button"
            className="vl-inline-link"
            onClick={() => {
              setEmptyPages(0);
              void advance();
            }}
          >
            {t("connector.groups.loadMore")}
          </button>
        ) : (
          items.length > 0 && (
            <span className="vl-mp-scroll-end">{t("pc.results.allShown", { count: items.length })}</span>
          )
        )}
      </div>
    </section>
  );
}
