import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isAbsolute, resolve } from "node:path";
import type { CalendarFeedConfig } from "@veloom/shared/OfficeConnectorTypes.js";
import {
  check,
  date,
  hash,
  iso,
  key,
  type Binding,
  type Original,
  type ReadIndex,
  type ReadPage,
} from "@veloom/context-loom/core/Contracts.js";
import { dayMs, windowStart } from "@veloom/context-loom/core/WindowAging.js";
import { parseCalendar, type CalendarInstance, type CalendarRemoval } from "./CoreCalendarIcs.js";
import { macCalendar } from "./CoreCalendarMac.js";
import { pinnedWebSocketOptions, type PublicWebRoute } from "./PublicWebDns.js";
import { resolveEffectiveProxyActive, resolveSafePublicHttpTarget } from "./WorkspaceToolsExtra.js";

const maxBytes = 4 * 1024 * 1024;
const readLimit = "日历过大或读取不完整，未更新此来源";
function subscription(value: string) {
  const url = URL.parse(value);
  const allowLocalhostHttp =
    process.env.VELOOM_ALLOW_LOCALHOST_ICS === "1" ||
    Boolean(process.env.NODE_TEST_CONTEXT || process.env.VITEST);
  check(
    url &&
      !url.username &&
      !url.password &&
      !url.hash &&
      (url.protocol === "https:" ||
        (allowLocalhostHttp && url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname))),
    "日历订阅需使用 HTTPS，不支持内嵌账号或重定向"
  );
  return url;
}

export function calendarBinding(feed: CalendarFeedConfig, mode?: "busy" | "details"): Binding {
  const macTarget =
    feed.sourceKind === "macos_calendar"
      ? feed.calendarIdentifier?.trim() || feed.location.trim()
      : feed.location.trim();
  check(
    feed.enabled && feed.id.trim() && macTarget,
    feed.sourceKind === "macos_calendar"
      ? "日历未启用或缺少完整日历名称或唯一标识"
      : "日历未启用或缺少所选文件、订阅地址或具体日历绑定"
  );
  const domain = feed.domainScope ?? "work";
  check(domain === "personal" || domain === "work", "日历范围不明确");
  if (feed.sourceKind === "ics_url") subscription(feed.location);
  else if (feed.sourceKind === "ics_file") {
    check(isAbsolute(feed.location) && /\.ics$/i.test(feed.location), "请选择单个日历 .ics 文件");
  } else check(feed.sourceKind === "macos_calendar", "不受支持的日历来源");
  // Do not persist a subscription URL (often a bearer secret), a local path or user credentials.
  const fingerprint = hash(feed.id, feed.sourceKind, macTarget, domain, ...(mode ? [mode] : []));
  const label = /:\/\/|[\\/]/.test(feed.name) ? "日历" : feed.name.trim().slice(0, 120) || "日历";
  return {
    category: "calendar" as Binding["category"],
    source: "calendar:" + key(fingerprint),
    fingerprint,
    clearScope: key(feed.sourceKind, macTarget),
    label: mode === "busy" ? "仅在本机核对忙闲" : label,
    domain,
    account: feed.id,
    ...(mode ? { localOnly: mode === "busy" } : {}),
  };
}

async function loadFile(location: string, signal: AbortSignal) {
  const abs = resolve(location);
  check((await realpath(abs)) === abs, "日历文件包含链接");
  const handle = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    signal.throwIfAborted();
    const before = await handle.stat();
    check(before.isFile() && before.nlink === 1 && before.size > 0 && before.size <= maxBytes, readLimit);
    const buffer = Buffer.alloc(before.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const same = (info: typeof before) =>
      info.ino === before.ino &&
      info.dev === before.dev &&
      info.size === before.size &&
      info.nlink === 1 &&
      info.mtimeMs === before.mtimeMs &&
      info.ctimeMs === before.ctimeMs;
    check(
      bytesRead === before.size &&
        same(await handle.stat()) &&
        same(await lstat(abs)) &&
        (await realpath(abs)) === abs,
      "日历文件在读取期间已变化"
    );
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function pinnedCalendarGet(
  targetUrl: URL,
  route: PublicWebRoute,
  signal: AbortSignal
): Promise<{ status: number; headers: Headers; body: Buffer }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const reqFn = targetUrl.protocol === "https:" ? httpsRequest : httpRequest;
    const req = reqFn(
      targetUrl,
      {
        method: "GET",
        ...pinnedWebSocketOptions(targetUrl, route),
        headers: { Accept: "text/calendar, text/plain;q=0.8" },
        signal,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const headers = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) headers.set(k, v.join(", "));
          else if (typeof v === "string") headers.set(k, v);
        }
        if (status >= 300 && status < 400) {
          res.resume();
          resolvePromise({ status, headers, body: Buffer.alloc(0) });
          return;
        }
        if (
          status !== 200 ||
          headers.has("content-range") ||
          Number(headers.get("content-length") || 0) > maxBytes
        ) {
          res.resume();
          rejectPromise(new Error(readLimit));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer | Uint8Array) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.byteLength;
          if (total > maxBytes) {
            res.destroy();
            rejectPromise(new Error(readLimit));
            return;
          }
          chunks.push(buf);
        });
        res.on("end", () => {
          resolvePromise({ status, headers, body: Buffer.concat(chunks) });
        });
        res.on("error", rejectPromise);
      }
    );
    req.on("error", rejectPromise);
    req.end();
  });
}

async function loadUrl(location: string, signal: AbortSignal) {
  const fetchImpl = process.versions.electron ? (await import("./MainRuntime.js")).electronFetch : fetch;
  let current = subscription(location);
  const isExplicitLoopbackHttp = (url: URL) =>
    url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname);
  for (let hop = 0; hop <= 2; hop += 1) {
    if (!isExplicitLoopbackHttp(current)) {
      const proxyActive = await resolveEffectiveProxyActive({ targetUrl: current.href });
      const target = await resolveSafePublicHttpTarget(
        current.href,
        undefined,
        proxyActive,
        !proxyActive ? signal : undefined
      );
      if (!proxyActive && target.pinnedAddress) {
        const pinnedRes = await pinnedCalendarGet(
          target.url,
          { pinnedAddress: target.pinnedAddress, localAddress: target.localAddress },
          signal
        );
        if (pinnedRes.status >= 300 && pinnedRes.status < 400) {
          const nextLoc = pinnedRes.headers.get("location");
          check(current.protocol === "https:" && hop < 2 && !!nextLoc, readLimit);
          const resolved = new URL(nextLoc, current);
          check(resolved.protocol === "https:", readLimit);
          current = subscription(resolved.href);
          continue;
        }
        check(pinnedRes.status === 200, readLimit);
        return pinnedRes.body;
      }
    }
    const response = await fetchImpl(current, {
      signal,
      redirect: "manual",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      headers: { Accept: "text/calendar, text/plain;q=0.8" },
    });
    if (response.status >= 300 && response.status < 400) {
      const nextLoc = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      check(current.protocol === "https:" && hop < 2 && !!nextLoc, readLimit);
      const resolved = new URL(nextLoc, current);
      check(resolved.protocol === "https:", readLimit);
      current = subscription(resolved.href);
      continue;
    }
    const reader = response.body?.getReader();
    try {
      check(
        reader &&
          response.status === 200 &&
          !response.headers.has("content-range") &&
          Number(response.headers.get("content-length") || 0) <= maxBytes,
        readLimit
      );
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        signal.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        check(total <= maxBytes, readLimit);
        chunks.push(value);
      }
      return Buffer.concat(chunks);
    } finally {
      await reader?.cancel().catch(() => {});
    }
  }
  throw new Error(readLimit);
}

type Timed = Original & {
  calendar: {
    start: string;
    end: string;
    cancelled: boolean;
    allDay?: boolean;
    tentative?: boolean;
    free?: boolean;
  };
};
const localClock = new Intl.DateTimeFormat("sv-SE", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
function calendarTime(event: CalendarInstance) {
  const zone = localClock.resolvedOptions().timeZone;
  if (event.allDay) {
    // RFC 5545 DTEND is exclusive. Use the source civil dates even across DST.
    const first = event.civilDate?.first ?? localClock.format(event.start).slice(0, 10);
    const last =
      event.civilDate?.last ?? localClock.format(Math.max(event.start, event.end - 1)).slice(0, 10);
    return (
      "全天 " + first + (first === last ? "" : " 至 " + last) + "（" + (event.civilDate?.zone || zone) + "）"
    );
  }
  return localClock.format(event.start) + " 至 " + localClock.format(event.end) + "（" + zone + "）";
}
function original(
  event: CalendarInstance,
  binding: Binding,
  from: string,
  until: string,
  brief: boolean
): Timed {
  const { uid, instance, changed, sequence, cancelled, allDay } = event;
  const object = key("series", uid) + "/" + instance;
  const origin = key("calendar", uid, instance);
  const privateEvent =
    event.private || binding.localOnly || (binding.domain === "personal" && binding.localOnly !== false);
  const title = privateEvent ? "忙碌" : event.title || "未命名日程";
  const start = iso(event.start),
    end = iso(event.end);
  const state = cancelled ? "已取消" : event.free ? "不占用时间" : event.tentative ? "暂定" : "已安排";
  const calendar = {
    start,
    end,
    cancelled,
    allDay,
    tentative: event.tentative || event.free,
    ...(event.free === true ? { free: true } : {}),
    ...(!privateEvent && !cancelled && !brief && event.organizer ? { organizer: event.organizer } : {}),
    ...(!privateEvent && !cancelled && event.location ? { location: event.location } : {}),
    ...(!privateEvent && !cancelled && !brief && event.attendees.length
      ? { attendees: event.attendees.slice(0, 32) }
      : {}),
  };
  const text = [
    "日程 · " + state + " · " + title,
    calendarTime(event),
    ...(!privateEvent && !cancelled
      ? [
          !brief && event.organizer && "组织者 " + event.organizer,
          event.location && "地点 " + event.location,
          !brief && event.attendees.length ? "受邀者 " + event.attendees.join("、") : "",
          !brief && event.description,
        ]
      : []),
  ]
    .filter(Boolean)
    .join("\n");
  const locator = "日程 " + origin.slice(0, 12) + " · " + start;
  // The event interval can be in the future. The evidence time records knowledge of that interval.
  // A long-standing recurring series is confirmed by this read, not back-dated outside the receipt.
  const when = changed && changed >= date(from) ? iso(changed) : until;
  const stamp = [
    "ics2",
    sequence,
    changed,
    event.start,
    event.end,
    Number(allDay),
    hash(object, calendar, text),
  ].join(":");
  return {
    object,
    origin,
    when,
    version: hash(stamp, when),
    stamp,
    calendar,
    locator,
    text,
    title,
    actor: "",
  };
}

const revisionHint = /^ics2:(\d+):(\d+):(\d+):(\d+):([01]):[a-f0-9]{64}$/;

// Some servers cancel a whole series with only its UID and SEQUENCE. A signed earlier
// receipt in this binding can identify the affected intervals. Never invent a time or repeat the old text.
function cancellations(
  removed: CalendarRemoval[],
  known: ReadIndex,
  binding: Binding,
  from: string,
  until: string
) {
  const bySeries = new Map(removed.map((r) => [key("series", r.uid), r]));
  const events: CalendarInstance[] = [];
  for (const prior of known) {
    const [series, instance] = prior.object.split("/");
    const record = bySeries.get(series);
    const meta = prior.stamp?.match(revisionHint);
    if (
      !record ||
      !instance ||
      !meta ||
      prior.id !== key(binding.source, binding.fingerprint, prior.object, prior.version)
    )
      continue;
    const start = Number(meta[3]),
      end = Number(meta[4]);
    if (start >= date(until) + 7 * dayMs || (end <= date(from) && start < date(from))) continue;
    events.push({
      ...record,
      instance,
      start,
      end,
      allDay: meta[5] === "1",
      cancelled: true,
      tentative: false,
      free: false,
      private: false,
      title: "日程已取消",
      location: "",
      description: "",
      attendees: [],
      organizer: "",
    });
  }
  return events;
}

/** One bounded snapshot per pull sequence. Only a fully listed window may retire missing instances. */
export async function* readCalendar(
  feed: CalendarFeedConfig,
  binding: Binding,
  until: string,
  signal: AbortSignal,
  known: ReadIndex = [],
  view: "full" | "brief" = "full",
  queryRange?: { from: number; until: number }
): AsyncGenerator<ReadPage> {
  signal.throwIfAborted();
  const mode = binding.localOnly == null ? undefined : binding.localOnly ? "busy" : "details";
  check(hash(calendarBinding(feed, mode)) === hash(binding), "日历授权、账号或读取范围已改变");
  const from = queryRange ? new Date(queryRange.from).toISOString() : windowStart(until);
  const range = { from: date(from), until: queryRange?.until ?? date(until) + 7 * dayMs, asOf: date(until) };
  const timed = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
  const snapshot =
    feed.sourceKind === "macos_calendar"
      ? await macCalendar({ calendarIdentifier: feed.calendarIdentifier, name: feed.location }, range, timed)
      : await (async () => {
          try {
            const bytes =
              feed.sourceKind === "ics_file"
                ? await loadFile(feed.location, timed)
                : await loadUrl(feed.location, timed);
            timed.throwIfAborted();
            return parseCalendar(new TextDecoder("utf-8", { fatal: true }).decode(bytes), range);
          } catch {
            signal.throwIfAborted();
            throw new Error(
              timed.aborted
                ? "日历读取超时"
                : "日历未读完，请核对文件、订阅格式、大小与连接。未跟随重定向或链接"
            );
          }
        })();
  timed.throwIfAborted();
  const prior = new Map(known.map((row) => [row.object, row]));
  const gaps = new Set(snapshot.gaps);
  const rows = new Map<string, Timed | null>();
  const { removed } = snapshot;
  const clear = removed.length ? cancellations(removed, known, binding, from, until) : [];
  const listed = new Set(snapshot.items.map((e) => key("series", e.uid) + "/" + e.instance));
  for (const event of [
    ...snapshot.items,
    ...clear.filter((e) => !listed.has(key("series", e.uid) + "/" + e.instance)),
  ]) {
    const item = original(event, binding, from, until, view === "brief");
    const previous = prior.get(item.object);
    const meta = previous?.stamp?.match(revisionHint);
    if (
      meta &&
      (event.sequence < Number(meta[1]) ||
        (event.sequence === Number(meta[1]) && event.changed < Number(meta[2])))
    ) {
      gaps.add("日程返回较旧修订，未恢复旧版安排");
      continue;
    }
    if (rows.has(item.object) && rows.get(item.object)?.version !== item.version) {
      gaps.add("日历实例存在多个冲突版本");
      rows.set(item.object, null);
    } else rows.set(item.object, item);
  }
  // Upcoming meetings first, then the most recent past events. Never cap by the underlying UID alone.
  const sorted = [...rows.values()]
    .filter((r): r is Timed => !!r)
    .sort((a, b) => {
      const left = date(a.calendar.start) - range.asOf,
        right = date(b.calendar.start) - range.asOf;
      return (
        (left < 0 ? -left + 7 * dayMs : left) - (right < 0 ? -right + 7 * dayMs : right) ||
        a.object.localeCompare(b.object)
      );
    });
  let cursor = "";
  for (let offset = 0; offset < Math.max(1, sorted.length); offset += 16) {
    signal.throwIfAborted();
    const items: Timed[] = [],
      unchanged: string[] = [];
    for (const item of sorted.slice(offset, offset + 16)) {
      const old = prior.get(item.object);
      if (old && old.stamp === item.stamp) unchanged.push(old.id);
      else items.push(item);
    }
    const next = offset + 16 < sorted.length ? "calendar:" + (offset + 16) : "";
    yield {
      source: binding.source,
      fingerprint: binding.fingerprint,
      from,
      until,
      cursor,
      next,
      items,
      unchanged,
      gaps: [...gaps],
      complete: !next && !gaps.size,
    };
    cursor = next;
  }
}
