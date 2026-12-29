import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { check, hash } from "../core/Contracts.js";
import { byRef, type Context, type Outcome } from "./LoomDecisions.js";
import { inputOriginal, type LiteIO, type Original } from "./LoomWork.js";

// Coordinates always refer to UTF-16 offsets in this immutable local version.
// Per-request model notes and the contents of other sources never cross runs.
type Range = [number, number];
const offset = z.number().int().nonnegative();
const rangesSchema = z.array(z.tuple([offset, offset]));
export const readingFields = {
  stopReading: z
    .array(z.string().regex(/^O[1-9]\d*$/))
    .max(28)
    .nullish(),
};

function merge(length: number, intervals: Range[]) {
  const result: Range[] = [];
  for (const [start, end] of intervals.sort((a, b) => a[0] - b[0])) {
    if (start >= end || end > length) continue;
    const prev = result.at(-1);
    if (prev && prev[1] >= start) prev[1] = Math.max(prev[1], end);
    else result.push([start, end]);
  }
  return result;
}

// Only previously unseen UTF-16 positions count toward progress. Ranges are
// local to one reader and version, so seeing an excerpt in another request
// cannot grant permission to use a different original or version.
export class ReadingCoverage {
  private readonly ranges = new Map<string, Range[]>();
  next(id: string, offset: number) {
    return this.ranges.get(id)?.find(([from, to]) => from <= offset && offset < to)?.[1] ?? offset;
  }
  add(id: string, start: number, end: number) {
    if (this.next(id, start) >= end) return false;
    this.ranges.set(id, merge(Number.MAX_SAFE_INTEGER, [...(this.ranges.get(id) ?? []), [start, end]]));
    return true;
  }
  // If the request points just before a covered island, expose a preceding
  // window instead of spending the next call on an almost identical page.
  window(id: string, offset: number, width: number, length: number): Range | undefined {
    let from = this.next(id, offset);
    if (from >= Math.min(offset + width, length)) return;
    const ranges = this.ranges.get(id) ?? [];
    const boundary = ranges.find(([start]) => start > from)?.[0] ?? length;
    const end = Math.min(boundary, from + width);
    if (boundary < length && end - from < width) {
      const prior = ranges.findLast(([, to]) => to <= from)?.[1] ?? 0;
      from = Math.max(prior, end - width);
    }
    return [from, end];
  }
  entries() {
    return Object.fromEntries(this.ranges);
  }
}

function position(ranges: Range[]) {
  return ranges[0]?.[0] === 0 ? ranges[0][1] : 0;
}

export class ReadingStalled extends Error {
  constructor() {
    super("补查未前进，已保留待处理材料");
  }
}

export class ReadingProgress {
  private readonly states;
  private readonly reads = new Map<string, Range[]>();
  private previewLength = 0;
  private readonly requested = new Map<string, number>();
  requestedDuringRead(o: Original) {
    return this.requested.has(o.original_id);
  }
  resume(db: DatabaseSync) {
    // A failed judgment is not evidence that any passage was understood.
    // Preserve positions for resumption separately from committed coverage.
    for (const { o, previous } of this.states) {
      const offset = this.requested.get(o.original_id);
      if (offset == null) continue;
      const seen = merge(o.raw_text.length, this.reads.get(o.original_id) ?? []);
      db.prepare(`UPDATE originals SET metadata_json=json_set(metadata_json,'$.readingResume',json(?))
        WHERE original_id=? AND version_stamp=? AND ingest_status='pending'
          AND json_extract(metadata_json,'$.readingProgress') IS ?`).run(
        JSON.stringify({ offset, seen }),
        o.original_id,
        o.version_stamp,
        previous
      );
    }
  }
  request(o: Original, offset: number) {
    if (offset < o.raw_text.length) this.requested.set(o.original_id, offset);
  }
  record(o: Original, start: number, chunk: string) {
    if (!o.raw_text.startsWith(chunk, start)) return;
    const ranges = this.reads.get(o.original_id) ?? [];
    ranges.push([start, start + chunk.length]);
    this.reads.set(o.original_id, ranges);
  }
  constructor(pending: Original[]) {
    this.states = pending.map((o) => {
      const saved = JSON.parse(o.metadata_json).readingProgress;
      const ranges = merge(o.raw_text.length, rangesSchema.safeParse(saved?.ranges).data ?? []);
      return { o, ranges, end: 0, offset: position(ranges), previous: saved ? JSON.stringify(saved) : null };
    });
  }

  preview(i: number, max: number) {
    const { o, offset, ranges } = this.states[i];
    this.previewLength = max;
    const resume = z
      .object({ offset: z.number().int().nonnegative(), seen: rangesSchema })
      .safeParse(JSON.parse(o.metadata_json).readingResume).data;
    const input = { ...inputOriginal(o, "O" + (i + 1), max), resume };
    // End at the next covered island when a previous lookup jumped ahead.
    const end = Math.min(offset + max, ranges.find(([start]) => start > offset)?.[0] ?? o.raw_text.length);
    this.states[i].end = end;
    if (!ranges.length) return input;
    return {
      ...input,
      offset,
      previouslyRead: ranges,
      text: o.raw_text.slice(offset, end),
      truncated: end < o.raw_text.length,
    };
  }

  // Run in the same transaction as the model decisions. Only successful final
  // judgments can advance the saved cursor or explicitly stop a partial read.
  save(db: DatabaseSync, now: number, stops?: string[] | null) {
    const unfinished = new Set<string>();
    const update = db.prepare(
      `UPDATE originals SET ingest_status=?,
       metadata_json=json_set(metadata_json,'$.readingProgress',json(?))
       WHERE original_id=? AND json_extract(metadata_json,'$.readingProgress') IS ?`
    );
    for (const [i, { o, ranges, end, offset, previous }] of this.states.entries()) {
      const length = o.raw_text.length;
      db.prepare(
        "UPDATE originals SET metadata_json=json_remove(metadata_json,'$.readingResume') WHERE original_id=?"
      ).run(o.original_id);
      if (!previous && length <= this.previewLength) continue;
      const covered = merge(length, [...ranges, [offset, end], ...(this.reads.get(o.original_id) ?? [])]);
      const next = position(covered);
      const stopped = stops?.includes("O" + (i + 1)) === true;
      const more = next < length && !stopped;
      const progress = JSON.stringify({ ranges: covered, next: more ? next : undefined, stopped });
      check(
        update.run(more ? "pending" : "processed", progress, o.original_id, previous).changes === 1,
        "分段读取进度已变化，请刷新"
      );
      if (more) {
        unfinished.add(o.original_id);
        db.prepare(
          "UPDATE originals SET metadata_json=json_set(metadata_json,'$.deferredUntil',?) WHERE original_id=?"
        ).run(now + (o.fast_wake ? 90000 : 300000), o.original_id);
      }
    }
    return unfinished;
  }
}

type Fragment = { id: string; offset: number; text: string; next?: number; gap?: string };
export class EvidenceReader {
  private readonly coverage = new ReadingCoverage();
  private readonly reads = new Map<string, { text?: string; gap?: string }>();
  private readonly fragments: Fragment[] = [];
  private readonly validated = new Set<string>();
  private readonly attempted = new Set<string>();
  expanded = 0;
  note?: string;
  constructor(
    private readonly ctx: Context,
    private readonly io: LiteIO,
    private readonly progress?: ReadingProgress
  ) {}
  // Record only passages from prompts actually accepted by the model.
  displayed(
    shown: Array<{ id: string; offset?: number; text: string }>,
    fragments: Fragment[],
    changes?: Array<{ from: string; to: string; before: { excerpt: string }; after: { excerpt: string } }>
  ) {
    const history = (this.ctx.shownText ??= []);
    for (const [i, o] of shown.entries()) {
      const text = (history[i] ??= []);
      if (!text.includes(o.text)) text.push(o.text);
      this.coverage.add(o.id, o.offset ?? 0, (o.offset ?? 0) + o.text.length);
    }
    for (const c of changes ?? []) {
      history[Number(c.from.slice(1)) - 1].push(c.before.excerpt);
      history[Number(c.to.slice(1)) - 1].push(c.after.excerpt);
    }
    for (const f of fragments) {
      if (f.gap) continue;
      const index = Number(f.id.slice(1)) - 1;
      const text = (history[index] ??= []);
      if (!text.includes(f.text)) text.push(f.text);
      if (!this.validated.has(f.id + ":" + f.offset)) {
        this.progress?.record(this.ctx.os[index], f.offset, f.text);
        this.validated.add(f.id + ":" + f.offset);
      }
    }
  }
  visible(compact: boolean) {
    // Preserve recent fragments and earlier excerpts within the prompt budget.
    // The exact ranges and citation ledger survive excerpt eviction.
    let remaining = compact ? 22000 : 54000;
    const out: Fragment[] = [];
    for (const f of this.fragments) {
      if (remaining <= 0) break;
      const text = f.text.slice(0, remaining);
      out.push(text.length === f.text.length ? f : { ...f, text, next: f.offset + text.length });
      remaining -= text.length;
    }
    return out;
  }
  get ranges() {
    return this.coverage.entries();
  }
  async read(out: Pick<Outcome, "lookup" | "readMore" | "readingNote">, compact: boolean) {
    const { ctx, io } = this;
    const requests = [
      ...out.lookup.map((id) => ({ id, offset: 0, verify: true })),
      ...out.readMore.map((r) => ({ ...r, verify: false })),
    ];
    const previous = this.expanded;
    const visible = ctx.os.slice(0, ctx.shownOriginals);
    const pages: { o: Original; offset: number; id: string; verify: boolean }[] = [];
    for (const { id, offset, verify } of requests) {
      const o = id.startsWith("D") ? byRef(ctx.directory ?? [], "D", id) : byRef(visible, "O", id);
      const key = o.original_id + ":" + offset;
      if (this.attempted.has(key)) continue;
      this.attempted.add(key);
      this.progress?.request(o, offset);
      pages.push({ o, offset, id, verify });
    }
    if (!pages.length) throw new ReadingStalled();
    check(pages.length <= (compact ? 20000 : 48000), "补查请求超出本轮上下文预算");
    const ids = [
      ...new Set(
        pages.flatMap(({ o }) =>
          o.active && !this.reads.has(o.original_id) && o.category !== "temporary" ? [o.original_id] : []
        )
      ),
    ];
    if (ids.length && io.lookup) {
      for (const row of await io.lookup(ids))
        if (ids.includes(row.originalId)) this.reads.set(row.originalId, row);
      for (const id of ids) {
        const found = this.reads.get(id);
        if (!found?.gap && found?.text === undefined)
          this.reads.set(id, { gap: "未能核实此版本，仅有本地原件" });
      }
    }
    io.signal?.throwIfAborted();
    const width = Math.max(1, Math.floor((compact ? 20000 : 48000) / pages.length));
    const fresh: Fragment[] = [];
    for (const { o, id: requestedId, offset, verify } of pages) {
      const item = this.reads.get(o.original_id);
      const text = item?.text ?? o.raw_text;
      const verifiedCompactedFull = (() => {
        if (text === o.raw_text) return true;
        try {
          const meta = JSON.parse(o.metadata_json || "{}") as {
            compacted?: boolean;
            fullDigest?: string;
          };
          return (
            Boolean(meta.compacted) &&
            typeof meta.fullDigest === "string" &&
            /^[0-9a-f]{64}$/.test(meta.fullDigest) &&
            text.startsWith(o.raw_text) &&
            hash(text) === meta.fullDigest
          );
        } catch {
          return false;
        }
      })();
      const gap = item?.gap ?? (!verifiedCompactedFull ? "无法核实此版本的原件" : undefined);
      if (gap) {
        if (![...this.fragments, ...fresh].some((f) => f.id === requestedId && f.gap))
          fresh.push({ id: requestedId, offset, text: "", gap });
        continue;
      }
      check(offset === 0 || offset < text.length, "补查位置超出原件，已保留待处理材料");
      if (!ctx.os.includes(o)) {
        // Only a successful lookup promotes a directory entry to a readable O
        // identifier. Keep the compact prefix continuous and hidden IDs private.
        ctx.os.splice(visible.length + (this.expanded++ - previous), 0, o);
      }
      const id = "O" + (ctx.os.indexOf(o) + 1);
      const verified = verify && ids.includes(o.original_id) && !!io.lookup;
      const window = verified
        ? [offset, Math.min(offset + width, text.length)]
        : this.coverage.window(id, offset, width, text.length);
      if (!window) continue;
      const [from, end] = window;
      if (!this.coverage.add(id, from, end) && !verified) continue;
      fresh.push({
        id,
        offset: from,
        text: text.slice(from, end),
        next: end < text.length ? end : undefined,
      });
    }
    if (!fresh.length) throw new ReadingStalled();
    this.fragments.unshift(...fresh);
    this.note = out.readingNote ?? this.note;
  }
}
