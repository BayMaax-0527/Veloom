import { check, date, hash, key, readableError, type Block, type Grant, type Request } from "./Contracts.js";
import {
  extractRequest,
  reviewedBlock,
  type BlockResult,
  type Claim,
  type Observation,
  observations,
} from "./Evidence.js";
import { blockSize, dayMs, type Journal } from "./Journal.js";
import { selectedForRun } from "./ReadPlan.js";
import { confirmedSources } from "./RevisionAccess.js";

// An explicit reopening or question about a missing condition can make one
// overview insufficient. Neither an event hint nor a matching title alone can.
const reopen =
  /重启|重新启动|恢复推进|重新推进|继续推进|重新讨论|接着办理|恢复办理|重开|重新评估|重新提交|补齐依据|还缺.{0,12}(?:条件|依据|条款|明细)/;
const resolved =
  /无需|不用|暂不|停止|暂缓|不再|不要|取消|已解决|已完成|已关闭|已办结|如果|假如|可能|计划中|尚未重启|未重启/;
function scene(f: Observation) {
  const { group, period, topic } = f.claim;
  return group && period && topic.length >= 2
    ? key(f.original.domain, f.original.source, f.original.account, f.original.actor, group, period, topic)
    : "";
}
function trusted(f: Observation) {
  const o = f.original;
  if (o.category === "capture" || o.category === "chat" || o.category === "sent") return f.ownerAuthored;
  if (o.category === "mail") return o.mail?.direct && !!o.actor;
  return true;
}
function older(c: Claim) {
  return (
    c.kind === "open" ||
    c.kind === "request" ||
    (c.kind === "fact" && /未完成|待核准|待定|待补充|未决|待确认|待办理/.test(c.quote))
  );
}

function targets(journal: Journal, grant: Grant) {
  const { db } = journal;
  const now = date(grant.asOf),
    recent = now - 7 * dayMs;
  const approved = confirmedSources(db, grant);
  const facts = observations(db, grant.asOf, grant.focus).filter(
    (f) =>
      selectedForRun(grant, f.original.source) &&
      approved.has(f.original.source) &&
      trusted(f) &&
      date(f.original.when) >= now - 30 * dayMs
  );
  const events = new Set<string>(),
    closed = new Set<string>();
  const pending = new Map<string, Map<string, Block>>();
  for (const f of facts) {
    const id = scene(f);
    if (!id) continue;
    const { original: o, claim: c } = f;
    const when = date(o.when);
    if (when > recent) {
      if (
        ["decision", "result", "correction"].includes(c.kind) ||
        /已办结|无需继续|取消重启|已撤回/.test(c.quote)
      )
        closed.add(id);
      else if (
        ["fact", "change", "request", "open"].includes(c.kind) &&
        reopen.test(c.quote) &&
        !resolved.test(c.quote)
      )
        events.add(id);
    } else if (date(o.collected) - when >= 7 * dayMs && older(c)) {
      const offset = Math.floor(c.start / blockSize) * blockSize;
      const block = key(o.id, offset);
      const group = pending.get(id) ?? new Map<string, Block>();
      group.set(block, { id: block, evidence: o, offset, content: o.text.slice(offset, offset + blockSize) });
      pending.set(id, group);
    }
  }
  const selected = new Map<string, Block>();
  for (const id of events) {
    const group = pending.get(id);
    if (!group || group.size !== 1 || closed.has(id)) continue;
    for (const [key, b] of group) selected.set(key, b);
  }
  return [...selected.values()];
}

/** At most three exact blocks, after the normal extraction queue. Only the
 * original reader is eligible. A bad answer never displaces its overview. */
export async function reviewOverviews(
  journal: Journal,
  grant: Grant,
  spare: number,
  ask: (request: Request, validate: (raw: unknown) => void) => Promise<void>
) {
  const issues: string[] = [];
  const { db } = journal;
  if (
    spare < 1 ||
    grant.recheck ||
    !db.sql
      .prepare("SELECT 1 FROM originals WHERE active=1 AND seen=? AND occurred BETWEEN ? AND ? LIMIT 1")
      .get(grant.generation, date(grant.asOf) - 30 * dayMs, date(grant.asOf) - 7 * dayMs)
  )
    return issues;
  let limit = Math.min(3, spare);
  for (const block of targets(journal, grant)) {
    if (limit < 1 || grant.expires - journal.now() < 2000) break;
    const { id, evidence: o } = block;
    const prior = db.get<BlockResult>(
      "SELECT result AS data FROM blocks WHERE id=? AND parent=? AND result IS NOT NULL",
      id,
      o.id
    );
    if (!prior) continue;
    const request = { ...extractRequest([block], grant.asOf, true), source: o.source };
    if (request.hash === prior.hash) continue;
    const fingerprint = hash(prior.hash, request.hash);
    const last = db.cached<number>("overview", id, fingerprint);
    if (last !== undefined && (date(grant.asOf) - last < dayMs || (grant.trigger ?? "manual") !== "manual"))
      continue;
    limit--;
    try {
      await ask(request, (raw) => {
        const result = reviewedBlock(block, prior, raw, request.hash);
        db.tx(() => {
          journal.assert(grant, "S1");
          const changed = db.run(
            "UPDATE blocks SET result=? WHERE id=? AND parent=? AND result=? " +
              "AND EXISTS(SELECT 1 FROM originals WHERE id=? AND active=1 AND seen=?)",
            JSON.stringify(result),
            id,
            o.id,
            JSON.stringify(prior),
            o.id,
            grant.generation
          );
          check(changed.changes === 1, "复核材料已变化");
          db.run("DELETE FROM work WHERE stage='overview' AND subject=?", id);
        });
      });
    } catch (error) {
      journal.assert(grant, "S1");
      db.tx(() => db.remember("overview", id, fingerprint, date(grant.asOf)));
      issues.push("旧记录复核 · " + readableError(error));
    }
  }
  return issues;
}
