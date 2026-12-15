import assert from "node:assert/strict";
import test from "node:test";
import { MarketplaceCatalog } from "../packages/ui/src/MarketplaceCatalog.js";
import type {
  MarketplaceCatalogResponse,
  MarketplacePluginItem,
  VeloomApi,
} from "../packages/shared/src/Types.js";

type Page = Awaited<ReturnType<VeloomApi["extensions"]["loadMoreMarketplace"]>>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function item(id: string): MarketplacePluginItem {
  return {
    id,
    name: id,
    displayName: id,
    shortDescription: "",
    category: "工具",
    sourceId: "registry",
    sourceKind: "mcp_registry",
    sourceName: "Registry",
    engineScope: "all",
    capabilities: ["mcp"],
    installed: false,
    installSpec: { kind: "mcp_http", url: "https://example.test/" + id },
  };
}

function result(id: string, cursor: string | null): MarketplaceCatalogResponse {
  return {
    items: [item(id)],
    discoveredInstalled: [item("installed")],
    fetchedAt: "now",
    sources: [
      {
        id: "registry",
        name: "Registry",
        kind: "mcp_registry",
        enabled: true,
        available: true,
        count: 1,
        hasMore: Boolean(cursor),
        nextCursor: cursor,
        fetchedAt: "now",
      },
    ],
  };
}

test("startup failure waits for an explicit retry and never clears installed entries during a search", async () => {
  let attempts = 0;
  const response = deferred<MarketplaceCatalogResponse>();
  const store = new MarketplaceCatalog({
    listMarketplace: async (input) => {
      if (++attempts === 1) throw Error("offline");
      return input?.query ? response.promise : result("home", "h2");
    },
    loadMoreMarketplace: async () => assert.fail("unexpected page"),
  });
  await Promise.all([store.ensureLoaded(), store.ensureLoaded()]);
  await store.ensureLoaded();
  assert.equal(attempts, 1);
  assert.equal(store.getSnapshot().error, "offline");
  await store.refresh(true);
  const searching = store.refresh(false, " work ");
  assert.equal(store.getSnapshot().query, "work");
  assert.equal(store.getSnapshot().catalog, null);
  assert.equal(store.getSnapshot().installedCatalog?.discoveredInstalled[0].id, "installed");
  response.resolve(result("work", "w2"));
  await searching;
  assert.equal(store.getSnapshot().error, null);
  assert.deepEqual(
    store.getSnapshot().catalog?.items.map((i) => i.id),
    ["work"]
  );
});

test("home and search pages keep their own cursors, ignore late responses and restore on navigation", async () => {
  const late = deferred<MarketplaceCatalogResponse>();
  const page = deferred<Page>();
  const calls: unknown[] = [];
  const store = new MarketplaceCatalog({
    listMarketplace: async (input) =>
      input?.query === "slow"
        ? late.promise
        : result(input?.query || "home", input?.query ? "query-next" : "home-next"),
    loadMoreMarketplace: async (input) => {
      calls.push(input);
      return page.promise;
    },
  });
  await store.ensureLoaded();
  const slow = store.refresh(false, "slow");
  await store.refresh(false, "find");
  late.resolve(result("slow", null));
  await slow;
  assert.equal((await store.loadMore("registry", "home-next", "find")).ok, false);
  const first = store.loadMore("registry", "query-next", "find");
  const duplicate = store.loadMore("registry", "query-next", "find");
  assert.deepEqual(calls, [{ sourceId: "registry", cursor: "query-next", query: "find" }]);
  page.resolve({ ok: true, items: [item("extra"), item("extra")], hasMore: false, nextCursor: null });
  await Promise.all([first, duplicate]);
  assert.equal(store.getSnapshot().catalog?.sources[0].count, 2);
  await store.refresh(false, "");
  assert.equal(store.getSnapshot().catalog?.sources[0].nextCursor, "home-next");
  assert.deepEqual(
    store.getSnapshot().catalog?.items.map((i) => i.id),
    ["home"]
  );
  await store.refresh(false, "find");
  assert.deepEqual(
    store.getSnapshot().catalog?.items.map((i) => i.id),
    ["find", "extra"]
  );
});

test("clearing search rejects an in-flight page, and installation refresh invalidates cached views", async () => {
  let installed = false;
  const late = deferred<Page>();
  const store = new MarketplaceCatalog({
    listMarketplace: async (input) => {
      const data = result(input?.query || "home", "next");
      data.items[0].installed = installed;
      return data;
    },
    loadMoreMarketplace: () => late.promise,
  });
  await store.ensureLoaded();
  await store.refresh(false, "a");
  const page = store.loadMore("registry", "next", "a");
  await store.refresh(false, "");
  late.resolve({ ok: true, items: [item("late-page")], hasMore: false, nextCursor: null });
  assert.equal((await page).ok, false);
  assert.equal(store.getSnapshot().catalog?.items.length, 1);
  installed = true;
  await store.refresh();
  await store.refresh(false, "a");
  assert.equal(store.getSnapshot().catalog?.items[0].installed, true);
});

test("a page failure keeps the cursor for retry and a repeated cursor ends scrolling", async () => {
  let pages = 0;
  const store = new MarketplaceCatalog({
    listMarketplace: async () => result("one", "a"),
    loadMoreMarketplace: async () => {
      if (++pages === 1) throw Error("timeout");
      return { ok: true, items: [], hasMore: true, nextCursor: pages === 2 ? "b" : "a" };
    },
  });
  await store.ensureLoaded();
  assert.equal((await store.loadMore("registry", "a")).error, "timeout");
  assert.equal(store.getSnapshot().catalog?.sources[0].nextCursor, "a");
  await store.loadMore("registry", "a");
  await store.loadMore("registry", "b");
  assert.equal(store.getSnapshot().catalog?.sources[0].hasMore, false);
  assert.equal(store.getSnapshot().catalog?.sources[0].nextCursor, null);
});
