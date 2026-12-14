import { date, key, type Block, type StoredOriginal } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import { blockSize, dayMs } from "./Journal.js";

type Candidate = { id: string; parent: string; offset: number; tier: number; attempted: number };
type Lane = { source: string; account: string; blocks: Candidate[]; turns: number };

/** Allocate whole requests, not rows. Eight short blocks and two long ones can both fill a
 * request. Sibling tools share an account's turn and individual sources never share a prompt. */
export function batches(db: CoreDatabase, at: string, maxGroups = 21, priority: string[] = []): Block[][] {
  const auth = db.auth;
  // Rank identifiers only. Even if a single source fills the whole budget, no more than
  // 8 * maxGroups rows from it could be dispatched. Load bodies only for chosen requests.
  const rows = db.sql
    .prepare(`WITH routes AS (SELECT key AS source,value AS engine FROM json_each(?)), candidates AS (
    SELECT b.id,b.offset,b.parent,b.attempted,o.source,o.occurred,o.object,
      CASE WHEN b.attempted>0 THEN 3 WHEN o.occurred<=? THEN 2
        WHEN o.id IN (SELECT value FROM json_each(?)) THEN 0 ELSE 1 END AS tier
    FROM blocks b JOIN originals o ON b.parent=o.id
    WHERE b.result IS NULL AND o.active=1 AND o.seen=? AND o.occurred<=?
      AND NOT EXISTS (SELECT 1 FROM originals twin JOIN blocks other ON other.parent=twin.id
        WHERE twin.active=1 AND twin.seen=o.seen AND twin.identity=o.identity AND twin.rowid<o.rowid
        AND other.offset=b.offset AND other.result IS NULL
        AND (SELECT engine FROM routes WHERE source=twin.source) IS (SELECT engine FROM routes WHERE source=o.source))
  ), ranked AS (
    SELECT *, row_number() OVER (PARTITION BY source ORDER BY tier,attempted,occurred DESC,object,offset) AS position
    FROM candidates
  ) SELECT source,id,offset,parent,tier,attempted FROM ranked WHERE position<=? ORDER BY source,position`)
    .iterate(
      JSON.stringify(auth.models?.readers ?? {}),
      date(at) - 7 * dayMs,
      JSON.stringify(priority),
      db.meta<number>("generation"),
      date(at),
      maxGroups * 8
    );
  const sources = new Map<string, Lane>();
  for (const b of auth.bindings) {
    const kind = b.category === "sent" ? "mail" : b.category;
    sources.set(b.source, {
      source: b.source,
      account: key(kind, b.resource, b.account),
      blocks: [],
      turns: 0,
    });
  }
  for (const row of rows) {
    sources.get(String(row.source))?.blocks.push({
      id: String(row.id),
      parent: String(row.parent),
      offset: Number(row.offset),
      tier: Number(row.tier),
      attempted: Number(row.attempted),
    });
  }
  const turns = new Map<string, number>();
  const originals = new Map<string, StoredOriginal>();
  const queue: Block[][] = [];
  // A permanently malformed recent block must not use up the next run before any
  // previously untouched material gets a turn. Events and recent inputs share a fair round.
  const band = (row: Candidate) => Math.max(1, row.tier);
  function order(a: Lane, b: Lane) {
    const x = a.blocks[0],
      y = b.blocks[0];
    return (
      band(x) - band(y) ||
      x.attempted - y.attempted ||
      (turns.get(a.account) ?? 0) - (turns.get(b.account) ?? 0) ||
      a.turns - b.turns ||
      x.tier - y.tier ||
      (a.source < b.source ? -1 : a.source === b.source ? 0 : 1)
    );
  }
  while (queue.length < maxGroups) {
    const eligible = [...sources.values()].filter((lane) => lane.blocks.length).sort(order);
    if (!eligible.length) break;
    const lane = eligible[0];
    const otherBand = eligible[1] ? band(eligible[1].blocks[0]) : Infinity;
    const group: Block[] = [];
    let size = 0;
    while (lane.blocks.length && group.length < 8) {
      const row = lane.blocks[0];
      // Allow the last recent batch to use spare room without displacing another recent source.
      if (band(row) > otherBand) break;
      const o =
        originals.get(row.parent) ??
        db.get<StoredOriginal>("SELECT data FROM originals WHERE id=?", row.parent);
      if (!o || date(o.collected) > date(at)) {
        lane.blocks.shift();
        continue;
      }
      originals.set(row.parent, o);
      const content = o.text.slice(row.offset, row.offset + blockSize);
      if (size + content.length > 5600) break;
      group.push({ id: row.id, evidence: o, offset: row.offset, content });
      lane.blocks.shift();
      size += content.length;
    }
    if (!group.length) continue;
    queue.push(group);
    lane.turns++;
    turns.set(lane.account, (turns.get(lane.account) ?? 0) + 1);
  }
  return queue;
}

/** A free provider lane for old material must not reserve the last S1 slot before a
 * different lane finishes a queue of newer blocks. Preserve parallelism within each wave. */
export function extractionWaves(queue: Block[][], at: string) {
  const threshold = date(at) - 7 * dayMs;
  const boundary = queue.findIndex((batch) => date(batch[0].evidence.when) <= threshold);
  return boundary < 1 ? [queue] : [queue.slice(0, boundary), queue.slice(boundary)];
}
