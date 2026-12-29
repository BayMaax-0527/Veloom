import type { PublicResearch, SearchResultItem } from "@veloom/context-loom/lite/LoomResearch";
import {
  buildResearchPrivateLexicon,
  inspectOutboundResearchTarget,
} from "@veloom/context-loom/lite/LoomResearchFirewall";
import {
  hasInternalSubdomainLabel,
  isAllowedPublicResearchHostname,
  publicTarget,
  targetHosts,
} from "@veloom/context-loom/lite/ResearchContract";
import { findRedactions } from "@veloom/shared/LoomRedaction.js";
import {
  createDefaultWebSearchStoredConfig,
  type WebSearchProviderId,
  type WebSearchStoredConfig,
} from "@veloom/shared/WebSearchTypes.js";
import type { ReadSession } from "./CoreAccess.js";
import { listHostWebSearchDescriptors } from "./WebSearchPolicy.js";
import { fetchPublicWebPage, hasProxyEnvVars, type LookupAddressesFn } from "./WorkspaceToolsExtra.js";
import {
  executeHostWebSearch,
  type HostWebSearchInput,
  type HostWebSearchOutput,
} from "./WorkspaceWebSearch.js";

const TRACKING_QUERY_EXACT = new Set([
  "spm",
  "gclid",
  "fbclid",
  "msclkid",
  "dclid",
  "yclid",
  "igshid",
  "mc_cid",
  "mc_eid",
  "_hsenc",
  "_hsmi",
  "ref_src",
]);

const SENSITIVE_QUERY_WORDS = new Set([
  "token",
  "key",
  "apikey",
  "secret",
  "auth",
  "authorization",
  "sig",
  "signature",
  "code",
  "session",
  "sessionid",
  "sess",
  "sid",
  "password",
  "passwd",
  "pwd",
  "jwt",
  "bearer",
  "cookie",
  "ticket",
  "credential",
  "nonce",
]);

const MAX_QUERY_KEY_LEN = 32;
const MAX_QUERY_VALUE_LEN = 24;

function isTrackingParamKey(rawKey: string): boolean {
  const k = rawKey.trim().toLowerCase();
  return k.startsWith("utm_") || TRACKING_QUERY_EXACT.has(k);
}

function isSensitiveParamKey(rawKey: string): boolean {
  const k = rawKey.trim().toLowerCase();
  if (!k || k.length > MAX_QUERY_KEY_LEN) return true;
  if (SENSITIVE_QUERY_WORDS.has(k)) return true;
  const parts = k.split(/[._-]+/).filter(Boolean);
  return parts.some((part) => SENSITIVE_QUERY_WORDS.has(part));
}

function isUnsafeParamValue(rawVal: string): boolean {
  const val = rawVal.trim();
  if (val.length > MAX_QUERY_VALUE_LEN) return true;
  if (val.includes("@") || /[\r\n\0]/.test(val)) return true;
  if (findRedactions(val).length > 0) return true;
  return false;
}

export function sanitizeResearchResultUrl(
  rawUrl: string,
  hosts: readonly string[],
  privateDomains?: ReadonlySet<string>
): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 1024 || !URL.canParse(trimmed)) return null;
  const url = new URL(trimmed);
  if (url.protocol !== "https:" || url.username || url.password) return null;
  if (url.port && url.port !== "443") return null;
  const cleanHost = url.hostname.trim().toLowerCase().replace(/\.$/, "");
  if (hasInternalSubdomainLabel(cleanHost)) return null;
  if (!isAllowedPublicResearchHostname(cleanHost, hosts)) return null;
  if (privateDomains?.size) {
    for (const privDom of privateDomains) {
      if (cleanHost === privDom || cleanHost.endsWith(`.${privDom}`)) return null;
    }
  }

  const entries = [...url.searchParams.entries()];
  if (entries.length > 8) return null;
  const kept: Array<[string, string]> = [];
  for (const [k, v] of entries) {
    if (isTrackingParamKey(k)) continue;
    if (isSensitiveParamKey(k) || isUnsafeParamValue(v)) return null;
    kept.push([k, v]);
  }
  url.search = "";
  for (const [k, v] of kept) {
    url.searchParams.append(k, v);
  }
  url.hash = "";
  return url.href.length <= 1024 ? url.href : null;
}

function field(raw: string) {
  return raw
    .trim()
    .replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, "$1")
    .replaceAll("&amp;", "&");
}

// Some gateways return Atom or add namespace attributes to RSS. Accept only
// explicit item fields and sanitize all URLs against allowed hosts & query guards.
function links(
  text: string,
  hosts: readonly string[],
  privateDomains?: ReadonlySet<string>
): SearchResultItem[] {
  const atom = /<feed(?:\s[^>]*)?>/i.test(text);
  if (!atom && !(/<rss(?:\s[^>]*)?>/i.test(text) && /<channel(?:\s[^>]*)?>/i.test(text)))
    throw new Error("搜索服务未返回结果列表");
  const results = new Map<string, string>();
  const entries = atom
    ? /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi
    : /<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi;
  for (const [, item] of text.matchAll(entries)) {
    const rawLink = field(
      (atom ? /<link\s[^>]*?\bhref=["']([^"']+)["']/i : /<link(?:\s[^>]*)?>([\s\S]*?)<\/link>/i).exec(
        item
      )?.[1] ?? ""
    );
    const cleanUrl = sanitizeResearchResultUrl(rawLink, hosts, privateDomains);
    if (!cleanUrl || results.has(cleanUrl)) continue;
    const title = field(/<title(?:\s[^>]*)?>([\s\S]*?)<\/title>/i.exec(item)?.[1] ?? "");
    results.set(cleanUrl, title.slice(0, 160));
    if (results.size >= 8) break;
  }
  return Array.from(results, ([url, title]) => ({ url, title }));
}

function buildSearchQuery(hosts: readonly string[], terms: string): string {
  if (hosts.length === 1) return `site:${hosts[0]} ${terms}`;
  if (hosts.length > 1) return `(${hosts.map((h) => `site:${h}`).join(" OR ")}) ${terms}`;
  return terms;
}

export interface PublicResearchOptions {
  getSearchConfig?: () => Promise<WebSearchStoredConfig>;
  searchImpl?: (input: HostWebSearchInput) => Promise<HostWebSearchOutput>;
  fetchImpl?: typeof fetch;
  lookupImpl?: LookupAddressesFn;
  proxyActive?: boolean;
}

async function resolveSessionWebSearchConfig(
  session: ReadSession,
  options?: PublicResearchOptions
): Promise<WebSearchStoredConfig> {
  if (options?.getSearchConfig) return options.getSearchConfig();
  const maybeRuntime = (
    session as unknown as {
      rt?: { configStore?: { getWebSearchConfigWithSecrets?: () => Promise<WebSearchStoredConfig> } };
    }
  ).rt;
  const loader = maybeRuntime?.configStore?.getWebSearchConfigWithSecrets;
  if (typeof loader === "function") {
    try {
      return await loader.call(maybeRuntime?.configStore);
    } catch {
      return createDefaultWebSearchStoredConfig();
    }
  }
  return createDefaultWebSearchStoredConfig();
}

function selectHostProvider(
  config: WebSearchStoredConfig,
  proxyActive: boolean
): { provider: WebSearchProviderId; config: WebSearchStoredConfig } {
  const descriptors = listHostWebSearchDescriptors(config, proxyActive);
  const ready = descriptors.find((d) => d.available);
  if (ready) {
    return { provider: ready.providerKey as WebSearchProviderId, config };
  }
  return {
    provider: "duckduckgo",
    config: {
      ...config,
      providers: {
        ...config.providers,
        duckduckgo: { ...config.providers.duckduckgo, enabled: true },
      },
    },
  };
}

export function createPublicResearch(
  session: ReadSession,
  customRead?: typeof fetchPublicWebPage,
  options?: PublicResearchOptions
): PublicResearch | undefined {
  const { auth } = session.access;
  if (!session.access.enabled || auth.selection.automation?.publicResearch !== true) return;
  const useLegacyFeedReader =
    customRead !== undefined && !options?.searchImpl && !options?.getSearchConfig && !options?.fetchImpl;
  const readPage = customRead ?? fetchPublicWebPage;
  let consumed = false;

  return {
    revision: auth.revision,
    async search(target, source, until, valid, signal) {
      const parsedTarget = publicTarget.parse(target);
      const hosts = targetHosts(parsedTarget);
      const { terms } = parsedTarget;
      if (consumed) throw new Error("本轮已执行公开求证");
      consumed = true;

      // Host-layer defense-in-depth firewall using all local projects, mail accounts, and owner identity.
      const firewallOptions = {
        ownerName: auth.selection?.name || session.access.options?.suggestedIdentity?.name,
        projectNames: session.access.options?.projects?.map((p) => p.name),
        contactNames: session.access.options?.mail?.map((m) => m.name),
        contactEmails: session.access.options?.mail?.map((m) => m.email),
      };
      const firewall = inspectOutboundResearchTarget(undefined, parsedTarget, firewallOptions);
      if (!firewall.allowed) {
        throw new Error("公开求证词触及本机私有范围");
      }
      const privateDomains = buildResearchPrivateLexicon(undefined, firewallOptions).privateDomains;

      const available = () =>
        valid() &&
        session.includesSource(source) &&
        auth.bindings.some((b) => b.source === source && !b.localOnly) &&
        Date.now() < until;

      const checkAuthorized = async () => {
        const interrupt = AbortSignal.any([session.controller.signal, ...(signal ? [signal] : [])]);
        await session.handle(
          { type: "request", id: 0, token: session.token, query: { kind: "check" } },
          interrupt
        );
        interrupt.throwIfAborted();
        if (!available()) throw new Error("求证已过期或权限已变化");
        return interrupt;
      };

      const get = async (url: string, maxChars: number) => {
        const interrupt = await checkAuthorized();
        const response = await readPage({
          url,
          maxChars,
          pinResolvedIp: true,
          allowRedirects: false,
          allowProxyDnsFallback: false,
          signal: AbortSignal.any([
            interrupt,
            AbortSignal.timeout(Math.max(1, Math.min(15000, until - Date.now()))),
          ]),
        });
        interrupt.throwIfAborted();
        if (!available() || response.status < 200 || response.status >= 300 || response.finalUrl !== url)
          throw new Error("求证范围已变化");
        return response;
      };

      const makePageReader = (lockedItems: readonly SearchResultItem[], gap: boolean) => {
        const readIds = new Set<number>();
        return {
          items: lockedItems.map((item) => ({ ...item })),
          gap,
          async page(index: number) {
            if (!Number.isSafeInteger(index) || index < 0) throw new Error("无效网页序号");
            const link = lockedItems[index];
            if (!link || readIds.has(index) || readIds.size >= 2) throw new Error("网页不在核查范围内");
            readIds.add(index);
            const result = await get(link.url, 7000);
            return {
              url: link.url,
              readAt: new Date().toISOString(),
              text: result.text,
              truncated: result.truncated,
            };
          },
        };
      };

      const query = buildSearchQuery(hosts, terms);

      if (useLegacyFeedReader) {
        const search = new URL("https://www.bing.com/search");
        search.searchParams.set("format", "rss");
        search.searchParams.set("q", query);
        const feed = await get(search.href, 24000);
        const items = links(feed.text, hosts, privateDomains);
        return makePageReader(items, feed.truncated);
      }

      const interrupt = await checkAuthorized();
      const storedConfig = await resolveSessionWebSearchConfig(session, options);
      interrupt.throwIfAborted();
      if (!available()) throw new Error("求证已过期或权限已变化");

      const proxyActive = options?.proxyActive ?? hasProxyEnvVars();
      const { provider, config } = selectHostProvider(storedConfig, proxyActive);
      const searchFn = options?.searchImpl ?? executeHostWebSearch;
      const callSignal = AbortSignal.any([
        interrupt,
        AbortSignal.timeout(Math.max(1, Math.min(15000, until - Date.now()))),
      ]);

      let searchOut: HostWebSearchOutput | undefined;
      try {
        searchOut = await searchFn({
          provider,
          config,
          query,
          maxResults: 8,
          timeRange: "all",
          proxyActive,
          fetchImpl: options?.fetchImpl,
          lookupImpl: options?.lookupImpl,
          signal: callSignal,
        });
      } catch {
        interrupt.throwIfAborted();
        if (!available()) throw new Error("求证范围已变化");
        if (storedConfig.allowControlledFallback && provider !== "duckduckgo") {
          try {
            searchOut = await searchFn({
              provider: "duckduckgo",
              config: {
                ...config,
                providers: {
                  ...config.providers,
                  duckduckgo: { ...config.providers.duckduckgo, enabled: true },
                },
              },
              query,
              maxResults: 8,
              timeRange: "all",
              proxyActive,
              fetchImpl: options?.fetchImpl,
              lookupImpl: options?.lookupImpl,
              signal: callSignal,
            });
          } catch {
            interrupt.throwIfAborted();
            return makePageReader([], true);
          }
        } else {
          // Keyless CAPTCHA / 403 / 202 / 429 or transient search outage converts cleanly to gap=true.
          return makePageReader([], true);
        }
      }

      interrupt.throwIfAborted();
      if (!available()) throw new Error("求证范围已变化");

      const sanitized: SearchResultItem[] = [];
      const seen = new Set<string>();
      for (const item of searchOut?.results ?? []) {
        const cleanUrl = sanitizeResearchResultUrl(item.url, hosts, privateDomains);
        if (!cleanUrl || seen.has(cleanUrl)) continue;
        seen.add(cleanUrl);
        sanitized.push({
          url: cleanUrl,
          title: item.title.slice(0, 160),
          ...(item.snippet?.trim() ? { snippet: item.snippet.trim().slice(0, 360) } : {}),
        });
        if (sanitized.length >= 8) break;
      }
      return makePageReader(sanitized, false);
    },
  };
}
