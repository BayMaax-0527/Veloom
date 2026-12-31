import { lstat } from "node:fs/promises";
import {
  type Binding,
  captureFingerprint,
  check,
  date,
  hash,
  key,
  type Original,
  type ReadIndex,
  type ReadPage,
  unique,
} from "@veloom/context-loom/core/Contracts.js";
import { dayMs, windowStart } from "@veloom/context-loom/core/WindowAging.js";
import { GLOBAL_LOOM_ID } from "@veloom/shared/LoomTypes.js";
import { readDirectory, readOptional, resolveUnder } from "./BackupFiles.js";
import { CaptureAttachments, type CaptureOptions, captureBody } from "./CoreCaptureAttachments.js";
import { resolveQuickInboxDir } from "./QuickInbox.js";
import { pendingInboxDays } from "./QuickInboxMigration.js";
import { type CaptureRole, dayEntries } from "./QuickInboxStorage.js";

export function captureBinding(domain: Binding["domain"], mode?: CaptureOptions["mode"]): Binding {
  return {
    source: "capture:" + domain,
    category: "capture",
    domain,
    account: GLOBAL_LOOM_ID,
    label: domain === "work" ? "Loomi 记录 · 工作" : "Loomi 记录 · 个人",
    fingerprint: captureFingerprint(GLOBAL_LOOM_ID, domain, mode),
  };
}

export interface CaptureEntry {
  object: string;
  domain: Binding["domain"];
  when: string;
  minuteOnly: boolean;
  version: string;
  gap: string;
  attached: boolean;
  captureRole?: CaptureRole;
}
type Entry = CaptureEntry;
type Day<T> = { stamp: string; entries: T[] };
// No paths, bodies, attachment names or titles survive the read session.
export type CaptureIndex = Map<string, Day<Entry>>;
export type CaptureReads = Map<
  string,
  Day<Entry & { text: string; assets: ReturnType<typeof captureBody>["assets"] }>
>;

async function stamp(file: string) {
  const s = await lstat(file);
  check(s.isFile() && s.nlink === 1, "速记原件不是独立文件");
  return hash(s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, new Date().getTimezoneOffset());
}

function decode(day: string, bytes: Buffer) {
  const data = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const entries = dayEntries(data, true);
  check(entries.length > 0 && unique(entries.map((e) => e.id)).length === entries.length, "速记条目不完整");
  return entries.map((entry) => {
    check(/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(entry.time), "速记时间有误");
    const minute = day + "T" + entry.time;
    if (entry.at !== undefined) {
      check(
        entry.at.startsWith(minute + ":") &&
          /^:[0-5]\d\.\d{3}[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00)$/.test(entry.at.slice(minute.length)),
        "速记时间与原件不符"
      );
    }
    const when = new Date(entry.at ?? minute + ":00").toISOString();
    const domain = entry.domain;
    const body = entry.body.split("\n").slice(1).join("\n");
    const { content, assets, missing } = captureBody(body, day);
    const gap =
      content.length > 256000
        ? "单条记录过长，未读取"
        : missing
          ? "附件没有可核实的快照，未读取"
          : !content && !assets.length
            ? "没有可读正文"
            : "";
    const text = content.length > 256000 ? "" : content;
    const captureRole = entry.captureRole;
    const transcript = assets[0]?.captureDocument;
    return {
      object: entry.id,
      domain,
      when,
      minuteOnly: entry.at === undefined,
      gap,
      text,
      assets,
      attached: !!assets.length,
      ...(captureRole ? { captureRole } : {}),
      version:
        transcript && text
          ? hash(text, when, transcript, captureRole)
          : text
            ? captureRole === "external_clip"
              ? hash(text, when, "external_clip")
              : hash(text, when)
            : "",
    };
  });
}

/** List current membership every time, but parse a daily original at most once for both domains.
 * A hint only applies if the source file and each in-range record still match the worker's index. */
export async function* readCaptures(
  binding: Binding,
  dataDir: string,
  until: string,
  signal: AbortSignal,
  known: ReadIndex = [],
  hints: CaptureIndex = new Map(),
  reads: CaptureReads = new Map(),
  options: CaptureOptions = {}
): AsyncGenerator<ReadPage> {
  const expected = captureBinding(binding.domain, options.mode);
  const attachments = new CaptureAttachments(options);
  check(
    binding.source === expected.source &&
      binding.fingerprint === expected.fingerprint &&
      binding.account === expected.account,
    "速记来源或范围已变化"
  );
  signal.throwIfAborted();
  const from = windowStart(until);
  const dir = resolveQuickInboxDir(dataDir, GLOBAL_LOOM_ID);
  const active = new Map(known.map((item) => [item.object, item]));
  const left = date(from),
    right = date(until);
  // A local day may extend past the following UTC midnight. Keep just the days which can
  // overlap the window at a valid UTC offset, then apply the exact bounds per record.
  const maxOffset = 14 * 3600000;
  const bounds = known.capture;
  const floor = bounds?.through ?? left;
  const available = (name: string) => {
    if (!/^\d{4}-\d{2}-\d{2}\.md$/.test(name)) return false;
    const t = Date.parse(name.slice(0, 10));
    return t + dayMs + maxOffset > Math.min(left, floor) && t - maxOffset <= right;
  };
  const unmerged = pendingInboxDays(dataDir, available);
  const all = readDirectory(dir)
    .filter((item) => available(item.name))
    .map((item) => item.name.slice(0, 10))
    .sort();
  const currentDay = (day: string) => Date.parse(day) + dayMs + maxOffset > left;
  const older = all.filter((day) => !currentDay(day));
  // Bound out-of-window work by four local days. Stop before the earliest
  // possible instant of the following day, including across offset changes.
  const last = older.length > 4 ? Date.parse(older[4]) - maxOffset - 1 : right;
  const captureThrough = bounds && !unmerged && last >= floor ? last : undefined;
  const days = [...all.filter(currentDay).reverse(), ...older.slice(0, 4)];
  const listed = new Set(days);
  for (const day of hints.keys()) if (!listed.has(day)) hints.delete(day);
  const position = (e: Entry) => {
    if (e.domain !== binding.domain) return "outside";
    const start = date(e.when);
    const end = start + (e.minuteOnly ? 59999 : 0);
    if (start > right || end <= (bounds?.cleared ?? -Infinity)) return "outside";
    const past = end < left;
    if (past && (captureThrough === undefined || end <= floor || start > captureThrough)) return "outside";
    if (
      start <= (bounds?.cleared ?? -Infinity) ||
      end > right ||
      (past ? start <= floor || end > captureThrough! : start < left)
    )
      return "uncertain";
    return "inside";
  };
  const reuse = (e: Entry) => {
    const found = active.get(e.object);
    return found && found.version === e.version ? found.id : undefined;
  };
  let cursor = "";
  let hasGaps = false;
  let damaged = false;
  for (let i = 0; i < Math.max(1, days.length); i += 4) {
    const items: Original[] = [],
      unchanged: string[] = [],
      gaps: string[] = [];
    if (unmerged) gaps.push("有项目速记尚未合并到收集箱，请检查原件与图片后重新启动");
    for (const day of days.slice(i, i + 4)) {
      signal.throwIfAborted();
      try {
        const file = resolveUnder(dir, day + ".md");
        const current = await stamp(file);
        const previous = hints.get(day);
        let actual = reads.get(day);
        if (actual && actual.stamp !== current) throw new Error("速记在读取中已变更");
        if (
          !actual &&
          (previous?.stamp !== current ||
            previous.entries.some(
              (e) => position(e) === "inside" && (e.attached || (e.version && !reuse(e)))
            ))
        ) {
          const bytes = readOptional(file);
          check(bytes && current === (await stamp(file)), "速记在读取中已变更");
          const entries = decode(day, bytes);
          actual = { stamp: current, entries };
          reads.set(day, actual);
          hints.set(day, { stamp: current, entries: entries.map(({ text, assets, ...entry }) => entry) });
        }
        for (const e of actual?.entries ?? previous!.entries) {
          const where = position(e);
          if (where === "outside") continue;
          if (where === "uncertain") {
            gaps.push(day + " · 旧速记只记录到分钟，无法确认是否在本轮时间范围内");
            continue;
          }
          if (e.gap) gaps.push(day + " · " + e.gap);
          let captureDocument: Original["captureDocument"];
          if (e.attached) {
            const record = actual?.entries.find((record) => record.object === e.object);
            check(record, "附件待读取");
            captureDocument = record.assets[0]?.captureDocument;
            await attachments.collect(binding, dir, day, record, active, signal, items, unchanged, gaps);
          }
          if (!e.version) continue;
          const id = reuse(e);
          if (id) {
            unchanged.push(id);
            continue;
          }
          check("text" in e && typeof e.text === "string", "速记正文待核");
          const item: Original = {
            object: e.object,
            version: e.version,
            origin: key(binding.source, e.object),
            locator: day + "#" + e.object,
            actor: "本人记录",
            when: e.when,
            text: e.text,
            title: day + " 速记",
            ...(e.captureRole ? { captureRole: e.captureRole } : {}),
            ...(captureDocument ? { captureDocument } : {}),
          };
          items.push(item);
        }
      } catch {
        hints.delete(day);
        damaged = true;
        gaps.push(day + " · 收集记录已变更或未能完整读取");
      }
    }
    signal.throwIfAborted();
    const next = days[i + 4] ?? "";
    hasGaps ||= gaps.length > 0;
    if (!next && hasGaps && !gaps.length) gaps.push("前页有附件或记录未读取");
    yield {
      source: binding.source,
      fingerprint: binding.fingerprint,
      from,
      until,
      cursor,
      next,
      items,
      unchanged,
      ...(captureThrough !== undefined ? { captureThrough, captureIncomplete: damaged } : {}),
      gaps: unique(gaps),
      complete: !next && !hasGaps,
    };
    cursor = next;
  }
}
