import type { PublicResearch } from "@veloom/context-loom/lite/LoomResearch";
import { publicTarget } from "@veloom/context-loom/lite/ResearchContract";
import type { ReadSession } from "./CoreAccess.js";
import { fetchPublicWebPage } from "./WorkspaceToolsExtra.js";

function field(raw: string) {
  return raw
    .trim()
    .replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, "$1")
    .replaceAll("&amp;", "&");
}

// Some gateways return Atom or add namespace attributes to RSS. Accept only
// explicit item fields. No HTML fallback, entity expansion or tracking URLs.
function links(text: string, host: string) {
  const atom = /<feed(?:\s[^>]*)?>/i.test(text);
  if (!atom && !(/<rss(?:\s[^>]*)?>/i.test(text) && /<channel(?:\s[^>]*)?>/i.test(text)))
    throw new Error("搜索服务未返回结果列表");
  const results = new Map<string, string>();
  const entries = atom
    ? /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi
    : /<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi;
  for (const [, item] of text.matchAll(entries)) {
    const link = field(
      (atom ? /<link\s[^>]*?\bhref=["']([^"']+)["']/i : /<link(?:\s[^>]*)?>([\s\S]*?)<\/link>/i).exec(
        item
      )?.[1] ?? ""
    );
    if (link.length > 1024 || !URL.canParse(link)) continue;
    const url = new URL(link);
    if (url.origin !== "https://" + host || url.username || url.password || url.search) continue;
    url.hash = "";
    const title = field(/<title(?:\s[^>]*)?>([\s\S]*?)<\/title>/i.exec(item)?.[1] ?? "");
    results.set(url.href, title.slice(0, 160));
    if (results.size >= 8) break;
  }
  return Array.from(results, ([url, title]) => ({ url, title }));
}

export function createPublicResearch(
  session: ReadSession,
  read = fetchPublicWebPage
): PublicResearch | undefined {
  const { auth } = session.access;
  if (!session.access.enabled || auth.selection.automation?.publicResearch !== true) return;
  let consumed = false;
  return {
    revision: auth.revision,
    async search(target, source, until, valid, signal) {
      const { host, terms } = publicTarget.parse(target);
      if (consumed) throw new Error("本轮已执行公开求证");
      consumed = true;
      const available = () =>
        valid() &&
        session.includesSource(source) &&
        auth.bindings.some((b) => b.source === source && !b.localOnly) &&
        Date.now() < until;
      const get = async (url: string, maxChars: number) => {
        const interrupt = AbortSignal.any([session.controller.signal, ...(signal ? [signal] : [])]);
        await session.handle(
          { type: "request", id: 0, token: session.token, query: { kind: "check" } },
          interrupt
        );
        interrupt.throwIfAborted();
        if (!available()) throw new Error("求证已过期或权限已变化");
        const response = await read({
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
      const search = new URL("https://www.bing.com/search");
      search.searchParams.set("format", "rss");
      search.searchParams.set("q", "site:" + host + " " + terms);
      const feed = await get(search.href, 24000);
      const items = links(feed.text, host);
      const readIds = new Set<number>();
      return {
        items: items.map((item) => ({ ...item })),
        gap: feed.truncated,
        async page(index) {
          if (!Number.isSafeInteger(index) || index < 0) throw new Error("无效网页序号");
          const link = items[index];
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
    },
  };
}
