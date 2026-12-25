import { t } from "@veloom/shared/I18n.js";
import type { MarketplaceCatalogResponse, VeloomApi } from "../../shared/src/Types.js";

type CatalogApi = Pick<VeloomApi["extensions"], "listMarketplace" | "loadMoreMarketplace">;
type Page = Awaited<ReturnType<CatalogApi["loadMoreMarketplace"]>>;

interface Snapshot {
  query: string;
  catalog: MarketplaceCatalogResponse | null;
  installedCatalog: MarketplaceCatalogResponse | null;
  loading: boolean;
  error: string | null;
}

const stalePage = (): Page => ({
  ok: false,
  items: [],
  nextCursor: null,
  hasMore: false,
  error: t("pc.catalog.stalePage"),
});

export class MarketplaceCatalog {
  private view: Snapshot = { query: "", catalog: null, installedCatalog: null, loading: false, error: null };
  private home: MarketplaceCatalogResponse | null = null;
  private homeStale = false;
  private searches = new Map<string, MarketplaceCatalogResponse>();
  private generation = 0;
  private request?: Promise<void>;
  private pages = new Map<string, Promise<Page>>();
  private consumed = new Map<string, Set<string>>();
  private listeners = new Set<() => void>();

  constructor(private readonly api: CatalogApi) {}

  getSnapshot = () => this.view;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private publish(changes: Partial<Snapshot>) {
    this.view = { ...this.view, ...changes };
    for (const listener of this.listeners) listener();
  }

  private accept(query: string, catalog: MarketplaceCatalogResponse) {
    if (!query) {
      this.home = catalog;
      this.homeStale = false;
    } else {
      this.searches.delete(query);
      this.searches.set(query, catalog);
      // Keep recent search pages available to the workspace Back/Forward controls.
      if (this.searches.size > 8) this.searches.delete(this.searches.keys().next().value!);
    }
    const byId = new Map(this.home?.items.map((item) => [item.id, item]));
    for (const item of catalog.items) byId.set(item.id, item);
    this.publish({
      query,
      catalog,
      loading: false,
      error: null,
      installedCatalog: query && this.home ? { ...catalog, items: [...byId.values()] } : catalog,
    });
  }

  ensureLoaded = () => (this.generation === 0 ? this.refresh(false, "") : this.request);

  refresh = (forceRefresh = false, selection?: string): Promise<void> => {
    const query = (selection ?? this.view.query).trim();
    const selecting = selection !== undefined && !forceRefresh;
    if (selecting && query === this.view.query) {
      if (this.request) return this.request;
      if (this.view.catalog && !this.view.error) return Promise.resolve();
    }

    const version = ++this.generation;
    this.request = undefined;
    this.pages.clear();
    this.consumed.clear();
    // An implicit refresh follows a mutation. Mark home stale so returning home fetches fresh data,
    // while keeping prior home items available to merge into installedCatalog during search refreshes.
    if (!selecting) {
      this.homeStale = true;
      this.searches.clear();
    }
    const cached = query ? this.searches.get(query) : this.homeStale ? null : this.home;
    if (selecting && cached) {
      this.accept(query, cached);
      return Promise.resolve();
    }

    this.publish({
      query,
      catalog: this.view.query === query ? this.view.catalog : null,
      loading: true,
      error: null,
    });
    this.request = this.api
      .listMarketplace({ forceRefresh, query: query || undefined })
      .then((result) => {
        if (version === this.generation) this.accept(query, result);
      })
      .catch((error: unknown) => {
        if (version === this.generation)
          this.publish({ loading: false, error: error instanceof Error ? error.message : String(error) });
      })
      .finally(() => {
        if (version === this.generation) this.request = undefined;
      });
    return this.request;
  };

  loadMore = (sourceId: string, cursor: string, selection?: string): Promise<Page> => {
    const query = (selection ?? this.view.query).trim();
    const source = this.view.catalog?.sources.find((entry) => entry.id === sourceId);
    if (
      this.view.loading ||
      query !== this.view.query ||
      !source?.enabled ||
      !source.available ||
      !source.hasMore ||
      !cursor ||
      cursor !== source.nextCursor
    )
      return Promise.resolve(stalePage());
    const pending = this.pages.get(sourceId);
    if (pending) return pending;

    const version = this.generation;
    const request = this.api
      .loadMoreMarketplace({ sourceId, cursor, query: query || undefined })
      .then((page) => {
        const catalog = this.view.catalog;
        if (version !== this.generation || !catalog) return stalePage();
        if (!page.ok) return page;
        const used = this.consumed.get(sourceId) ?? new Set<string>();
        used.add(cursor);
        this.consumed.set(sourceId, used);
        const hasMore = Boolean(page.hasMore && page.nextCursor && !used.has(page.nextCursor));
        const nextCursor = hasMore ? page.nextCursor : null;
        const byId = new Map(catalog.items.map((item) => [item.id, item]));
        const previousCount = byId.size;
        for (const item of page.items) byId.set(item.id, item);
        this.accept(query, {
          ...catalog,
          items: [...byId.values()],
          sources: catalog.sources.map((entry) =>
            entry.id !== sourceId
              ? entry
              : { ...entry, count: entry.count + byId.size - previousCount, nextCursor, hasMore }
          ),
        });
        return { ...page, nextCursor, hasMore };
      })
      .catch((error: unknown) => ({
        ok: false,
        items: [],
        nextCursor: cursor,
        hasMore: true,
        error: error instanceof Error ? error.message : String(error),
      }))
      .finally(() => {
        if (version === this.generation) this.pages.delete(sourceId);
      });
    this.pages.set(sourceId, request);
    return request;
  };
}
