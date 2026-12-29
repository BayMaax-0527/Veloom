import { check, iso, key } from "@veloom/context-loom/core/Contracts";
import { dueWork } from "@veloom/context-loom/lite/LoomSchedule";
import { reviewable } from "@veloom/context-loom/lite/LoomFactReview";
import { refsOf, steps } from "@veloom/context-loom/lite/LoomWork";
import type { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import type { ReadSession } from "./CoreAccess.js";
import { collectLiteSources, toLiteOriginal } from "./LiteSources.js";
import { skippedAfterClear, sourceCursor } from "./LiteSourcesScope.js";

// Return only explicitly due sources. A pair is valid for the same account,
// scope and fingerprint, and must still pass the session's own allow-list.
export function watchTargets(store: LoomLiteDb, now: number, digestTime?: string) {
  const db = store.db;
  const targets = new Map<string, Set<string> | null>();
  const find = db.prepare("SELECT source_id FROM originals WHERE original_id=?");
  const sources =
    db.prepare(`SELECT b.source_id,b.category FROM sources_cursor a JOIN sources_cursor b ON b.source_id=a.source_id OR
    (a.category IN ('mail','sent') AND b.category IN ('mail','sent') AND a.domain=b.domain AND
      json_extract(a.cursor_token,'$.fingerprint')=json_extract(b.cursor_token,'$.fingerprint'))
    WHERE a.source_id=? AND a.collection_state='active' AND b.collection_state='active' AND b.access_tier='full'
    AND b.category NOT IN ('temporary','agent_decision')`);
  function add(source: string, thread?: string) {
    for (const row of sources.all(source)) {
      const id = String(row.source_id);
      if (!thread || !["mail", "sent"].includes(String(row.category))) targets.set(id, null);
      else if (targets.get(id) !== null) targets.set(id, (targets.get(id) ?? new Set<string>()).add(thread));
    }
  }
  for (const w of dueWork(db, now, digestTime)) {
    const s = steps(w) as ReturnType<typeof steps> & {
      settling?: { source: string; thread?: string; until: number };
    };
    if ((s.checkAt ?? Infinity) > now || w.muted || !reviewable(db, w)) continue;
    if (s.watch && s.watch.until >= now) add(s.watch.source, s.watch.thread);
    else if (s.settling && (s.checkAt ?? Infinity) <= now) add(s.settling.source, s.settling.thread);
    else if (s.condition)
      for (const ref of refsOf(w)) {
        const source = find.get(ref.originalId)?.source_id;
        if (source) add(String(source));
      }
  }
  return targets;
}

export async function collectWatched(
  store: LoomLiteDb,
  session: ReadSession,
  focus: string[],
  priority?: Record<string, string[]>
) {
  const now = Date.now();
  const { auth } = session.access;
  const targets = watchTargets(store, now, auth.selection.automation?.digestTime);
  const threads = new Set<string>();
  const ordinary = focus.filter((id) => targets.get(id) === null);
  const result = await collectLiteSources(store, session, ordinary, priority);
  const ids = new Set<string>();
  const checked: string[] = [];
  const gaps: { domain: string; note: string }[] = [];
  const lookup =
    store.db.prepare(`SELECT o.metadata_json,o.occurred_at FROM originals o JOIN sources_cursor s USING(source_id)
    WHERE o.thread_key=? AND o.active=1 AND o.external_object<>'' AND o.domain=? AND s.collection_state='active'
    AND s.access_tier='full' AND json_extract(s.cursor_token,'$.fingerprint')=? AND s.category IN ('mail','sent')
    ORDER BY o.occurred_at LIMIT 1`);
  for (const [source, keys] of targets) {
    if (!keys) continue;
    const b = auth.bindings.find((b) => b.source === source);
    if (!b || !focus.includes(source) || b.localOnly) continue;
    const gap = (message: string) => gaps.push({ domain: b.domain, note: b.label + " · " + message });
    const before = gaps.length;
    const pair = auth.bindings.some(
      (p) =>
        p.category !== b.category &&
        ["mail", "sent"].includes(p.category) &&
        p.domain === b.domain &&
        p.fingerprint === b.fingerprint &&
        focus.includes(p.source) &&
        !p.localOnly &&
        !auth.selection.paused?.includes(p.source)
    );
    if (!pair) gap("配对邮箱未授权或已暂停，仅核实当前文件夹");
    for (const thread of keys) {
      threads.add(thread);
      try {
        const anchor = lookup.get(thread, b.domain, b.fingerprint);
        const mail = JSON.parse(String(anchor?.metadata_json ?? "{}")).mail;
        const root = mail?.threadRoot || mail?.replyTo || mail?.message;
        check(root && key(b.account, root) === thread, "线程标识不可用");
        const start = Math.max(Number(anchor!.occurred_at), (sourceCursor(store, b).cleared ?? 0) + 1);
        let complete = false;
        for await (const page of session.thread(
          source,
          root,
          start,
          iso(now),
          sourceCursor(store, b).cleared ?? 0
        )) {
          const marker = sourceCursor(store, b);
          for (const note of page.gaps) gap(note);
          complete = page.complete;
          for (const item of page.items) {
            if (skippedAfterClear(item, marker)) continue;
            const row = toLiteOriginal(b, item, now);
            check(row.thread_key === thread, "邮件线程不一致");
            const change = store.ingestVersion(row, "current");
            if (change.gap) gap(change.gap);
            else if (!change.cleared) ids.add(change.id);
            if (change.added) result.added++;
          }
        }
        if (!complete) gap("线程回读未完成");
      } catch {
        session.controller.signal.throwIfAborted();
        gap("未能核实该线程，未扩大读取范围");
      }
    }
    if (before === gaps.length) checked.push(source);
  }
  result.gaps.push(...gaps.map((g) => g.note));
  return { ...result, watch: { sources: ordinary, ids: [...ids], checked, threads: [...threads], gaps } };
}
