import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  check,
  date,
  hash,
  key,
  type Binding,
  type Original,
  type ReadPage,
  type Services,
  type StoredOriginal,
} from "../../packages/context-loom/src/core/Contracts.js";
import { dayMs, windowStart } from "../../packages/context-loom/src/core/Journal.js";

export const groups = ["ordinary", "mixed", "high"] as const;
export type Group = (typeof groups)[number];
export const id = z
  .string()
  .min(1)
  .max(256)
  .refine((s) => s.trim() === s && !/[\x00-\x1f]/.test(s));
export const instant = z.iso.datetime({ precision: 3 });
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const route = z.strictObject({
  provider: id,
  model: id,
  revision: id,
  thoughtLevel: id.nullable(),
});
export type Route = z.infer<typeof route>;
const source = z.strictObject({
  source: id,
  category: z.enum(["workspace", "mail", "sent", "capture", "chat", "calendar", "cli", "mcp"]),
  domain: z.enum(["work", "personal"]),
  account: id,
  label: id,
  fingerprint: id,
  coveredFrom: instant,
  localOnly: z.boolean().optional(),
});
const positive = z.number().int().positive();
const planSchema = z.strictObject({
  format: z.literal("veloom-history-1"),
  material: z.enum(["synthetic", "authorized-copy"]),
  purpose: z.enum(["calibration", "holdout"]),
  approval: id,
  timezone: z.literal("Asia/Shanghai"),
  owner: z.strictObject({ name: id.max(80), role: z.string().max(180), rules: z.string().max(2000) }),
  sources: z.array(source).min(1).max(42),
  days: z
    .array(z.strictObject({ until: instant, digest }))
    .min(1)
    .max(3660),
  models: z.strictObject({ ordinary: route, high: route }),
  budget: z.strictObject({ calls: positive, inputChars: positive, dayMs: positive.max(900000) }),
  reviewHash: digest,
});
export type HistoryPlan = z.infer<typeof planSchema>;

const original = z.strictObject({
  object: id,
  origin: id,
  version: id,
  when: instant,
  title: z.string().max(2048),
  locator: id,
  text: z
    .string()
    .max(256000)
    .refine((s) => !!s.trim()),
  actor: z.string().max(512),
  calendar: z
    .strictObject({
      start: instant,
      end: instant,
      cancelled: z.boolean(),
      allDay: z.boolean().optional(),
      tentative: z.boolean().optional(),
    })
    .optional(),
  mail: z
    .strictObject({
      message: id,
      replyTo: z.string().max(512),
      recipient: z.string().max(512),
      direct: z.boolean(),
      sentBySelf: z.boolean(),
    })
    .optional(),
});
const event = z.discriminatedUnion("op", [
  z.strictObject({ at: instant, op: z.literal("put"), item: original }),
  z.strictObject({ at: instant, op: z.literal("remove"), object: id }),
]);
const sliceSchema = z.strictObject({
  until: instant,
  sources: z.array(
    z.strictObject({
      source: id,
      state: z.enum(["listed", "gap", "revoked", "restored"]),
      events: z.array(event),
    })
  ),
});
export type HistorySlice = z.infer<typeof sliceSchema>;
export interface Archive {
  plan: HistoryPlan;
  readSlice(day: number): unknown;
}

export function parsePlan(raw: unknown): HistoryPlan {
  const parsed = planSchema.safeParse(raw);
  check(parsed.success, "历史清单格式不正确");
  const p = parsed.data;
  check(new Set(p.sources.map((b) => b.source)).size === p.sources.length, "历史来源重复");
  check(
    p.days.every((d, i) => !i || date(d.until) - date(p.days[i - 1].until) === dayMs),
    "回放日不连续"
  );
  check(
    p.sources.every((s) => date(s.coveredFrom) <= date(p.days[0].until)),
    "首日覆盖时点无效"
  );
  check(p.models.ordinary.model !== p.models.high.model, "两个对照型号须独立锁定");
  return p;
}

/** No archive-controlled file names, directory listing, URL or connector reads. */
export function readJsonFile(root: string, name: string): unknown {
  check(/^[A-Za-z0-9]+\.json$/.test(name), "只允许读取指定的回放副本");
  const filePath = join(root, name);
  const canonicalRoot = realpathSync(root);
  const entry = lstatSync(filePath);
  check(
    !entry.isSymbolicLink() && entry.isFile() && realpathSync(filePath) === join(canonicalRoot, name),
    "回放文件不安全或过大"
  );
  const fd = openSync(
    filePath,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  );
  try {
    const stat = fstatSync(fd);
    check(
      stat.isFile() &&
        stat.nlink === 1 &&
        stat.size <= 64 * 1024 * 1024 &&
        stat.dev === entry.dev &&
        stat.ino === entry.ino,
      "回放文件不安全或过大"
    );
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(fd)));
  } catch {
    throw new Error("回放文件无效");
  } finally {
    closeSync(fd);
  }
}

export const fileName = (day: number) => "Day" + String(day).padStart(4, "0") + ".json";
export function openArchive(path: string): Archive {
  const root = realpathSync(path);
  const plan = parsePlan(readJsonFile(root, "Plan.json"));
  return { plan, readSlice: (day) => readJsonFile(root, fileName(day)) };
}

/** The reader only exposes the current closed listing. A later-dated appointment belongs in the text.
 * The document's creation date and its first visibility are checked independently. */
export class HistoryClock {
  private day = 0;
  private readonly events = new Map<string, string>();
  private readonly active = new Map<string, Map<string, Original>>();
  private readonly state = new Map<string, HistorySlice["sources"][number]["state"]>();
  private visible = new Map<string, Original>();
  readonly plan: HistoryPlan;
  constructor(private readonly archive: Archive) {
    this.plan = parsePlan(archive.plan);
  }

  advance() {
    const seal = this.plan.days[this.day];
    check(seal, "回放已结束");
    const result = sliceSchema.safeParse(this.archive.readSlice(this.day + 1));
    check(
      result.success && result.data.until === seal.until && hash(result.data) === seal.digest,
      "当日副本或封存摘要不符"
    );
    const { until, sources } = result.data;
    const previous = this.day ? date(this.plan.days[this.day - 1].until) : -Infinity;
    const lower = date(windowStart(until));
    const bindings: Binding[] = [];
    const current = new Map<string, Original>();
    const gaps = new Set<string>();
    let changes = 0;
    check(sources.length === this.plan.sources.length, "缺少来源的当日读取凭证");
    for (const { coveredFrom, ...binding } of this.plan.sources) {
      const { source, fingerprint } = binding;
      const row = sources.find((s) => s.source === source);
      check(row, "缺少来源的当日读取凭证");
      const last = this.state.get(source);
      this.state.set(source, row.state);
      if (row.state !== "revoked") bindings.push(binding);
      if (row.state === "revoked" || row.state === "gap") {
        check(!row.events.length, "无权或缺页的来源不能携带正文");
        this.active.delete(source);
        if (last !== row.state) changes++;
        if (row.state === "gap") gaps.add(source);
        continue;
      }
      check(
        (row.state === "restored") === (last === "revoked" || last === "gap"),
        "来源恢复须重报当时的完整可见范围"
      );
      if (date(coveredFrom) > lower) gaps.add(source);
      const items = this.active.get(source) ?? new Map<string, Original>();
      this.active.set(source, items);
      let seenAt = previous;
      for (const change of row.events) {
        const at = date(change.at);
        check(at > previous && at >= seenAt && at <= date(until), "事件可见时间不属于当日");
        seenAt = at;
        if (change.op === "remove") {
          if (items.delete(change.object)) changes++;
          continue;
        }
        const { item } = change;
        check(date(item.when) <= at, "原件版本晚于可见时间");
        check(!item.mail || binding.category === "sent" || binding.category === "mail", "邮件身份与来源不符");
        check(!item.calendar || binding.category === "calendar", "日程与来源不符");
        check(
          !binding.localOnly || (binding.category === "calendar" && !!item.calendar),
          "仅限本机的忙闲来源缺少时段"
        );
        const identity = key(source, fingerprint, item.object, item.version);
        const digest = hash(item);
        check(!this.events.has(identity) || this.events.get(identity) === digest, "同一原件版本发生静默替换");
        this.events.set(identity, digest);
        if (items.get(item.object)?.version !== item.version) changes++;
        items.set(item.object, item);
      }
      for (const [name, item] of items) {
        if (date(item.when) < lower) {
          items.delete(name);
          continue;
        }
        current.set(key(source, fingerprint, name, item.version), item);
      }
    }
    this.visible = current;
    this.day++;
    const selection = {
      ...this.plan.owner,
      projectIds: bindings.filter((b) => b.category === "workspace").map((b) => b.account),
      personalProjectIds: bindings
        .filter((b) => b.category === "workspace" && b.domain === "personal")
        .map((b) => b.account),
      mailIds: bindings.filter((b) => b.category === "mail").map((b) => b.account),
      calendarIds: bindings.filter((b) => b.category === "calendar").map((b) => b.account),
      chatIds: bindings.filter((b) => b.category === "chat").map((b) => b.account),
      busyCalendarIds: bindings.filter((b) => b.category === "calendar" && b.localOnly).map((b) => b.account),
      captures: bindings.some((b) => b.category === "capture"),
    };
    return {
      day: this.day,
      until,
      selection,
      bindings,
      gaps: gaps.size,
      changes,
      count: current.size,
      visibleHash: hash(
        [...current].sort(([a], [b]) => a.localeCompare(b)),
        bindings,
        [...gaps].sort()
      ),
      read: this.reader(this.day, bindings, gaps, until),
    };
  }

  verify(original: Pick<StoredOriginal, "id" | "when" | "version" | "text">) {
    const visible = this.visible.get(original.id);
    check(
      visible &&
        visible.when === original.when &&
        visible.version === original.version &&
        visible.text === original.text,
      "引用或索引越过当日可见范围"
    );
  }

  private reader(day: number, bindings: Binding[], gaps: Set<string>, cutoff: string): Services["read"] {
    const maps = this.active;
    const valid = () => this.day === day;
    return async function* (binding, { cursor, until, signal, known }) {
      check(
        valid() && !cursor && until === cutoff && bindings.some((b) => hash(b) === hash(binding)),
        "回放页与当前授权不符"
      );
      const index = new Map(known.map((o) => [o.object, o]));
      const entries = [...(maps.get(binding.source)?.values() ?? [])].sort((a, b) =>
        a.object.localeCompare(b.object)
      );
      const same: string[] = [],
        fresh: Original[] = [];
      for (const item of entries) {
        const last = index.get(item.object);
        if (
          last &&
          last.version === item.version &&
          last.id === key(binding.source, binding.fingerprint, item.object, item.version)
        ) {
          same.push(last.id);
        } else fresh.push(item);
      }
      for (let i = 0; ; i += 128) {
        signal.throwIfAborted();
        check(valid(), "回放授权已过期");
        const next = i + 128 < fresh.length ? String(i + 128) : "";
        const gap = gaps.has(binding.source);
        const page: ReadPage = {
          source: binding.source,
          fingerprint: binding.fingerprint,
          from: windowStart(until),
          until,
          items: fresh.slice(i, i + 128),
          unchanged: i ? [] : same,
          cursor: i ? String(i) : "",
          next,
          gaps: gap ? ["当日历史副本存在覆盖缺口"] : [],
          complete: !gap && !next,
        };
        yield page;
        if (!next) break;
      }
    };
  }
}
