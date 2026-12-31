import {
  type Binding,
  check,
  date,
  hash,
  iso,
  key,
  type LookbackTarget,
  liteOriginalId,
  lookupLimit,
  type Original,
  type ReadIndex,
  type ReadPage,
  validTarget,
} from "@veloom/context-loom/core/Contracts";
import { pairedTargets, readResource, runLanes } from "@veloom/context-loom/core/ReadPlan";
import { dayMs, windowStart } from "@veloom/context-loom/core/WindowAging";
import type { LiteOriginal, LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { validLiteOriginalId } from "@veloom/context-loom/lite/LoomOriginalVersions";
import type { CoreCall } from "@veloom/shared/LoomCoreTypes.js";
import type { ReadSession } from "./CoreAccess.js";
import type { HostQuery } from "./CoreReadSession.js";
import { type SourceCursor, skippedAfterClear, sourceCursor, syncLiteSources } from "./LiteSourcesScope.js";

export { importLiteClear, readingsLite, syncLiteSources } from "./LiteSourcesScope.js";

export function toLiteOriginal(
  binding: Binding,
  item: Original,
  now = Date.now()
): LiteOriginal & { original_id: string } {
  const { source, category, domain, account } = binding;
  const {
    object,
    version,
    actor,
    mail,
    audience,
    captureRole,
    stamp,
    calendar,
    taskState,
    dispatch,
    origin,
  } = item;
  const isExternalClip = captureRole === "external_clip";
  const owner =
    !isExternalClip &&
    (!!mail?.sentBySelf ||
      !!audience?.sentBySelf ||
      category === "chat" ||
      (category === "capture" && !object.startsWith("asset:")));
  const direct = !isExternalClip && (!!mail?.direct || !!audience?.direct);
  const channel = dispatch?.params?.chatId ?? audience?.thread;
  const thread = mail ? mail.threadRoot || mail.replyTo || mail.message : channel;
  return {
    original_id: liteOriginalId(binding, object, version),
    source_id: source,
    domain,
    external_object: object,
    version_stamp: version,
    origin_class: isExternalClip ? "group_or_cc" : owner ? "owner" : direct ? "direct" : "group_or_cc",
    channel_kind: mail?.autoSubmitted || calendar || taskState ? "system_notice" : "human",
    actor_id: audience?.actorId ?? actor,
    actor_name: actor,
    recipient_scope: mail?.recipient ?? String(channel ?? ""),
    thread_key: thread
      ? key(account, thread)
      : category === "chat"
        ? source
        : category === "workspace"
          ? object
          : "",
    title: item.title,
    locator: item.locator,
    raw_text: item.text,
    metadata_json: JSON.stringify({
      origin,
      stamp,
      calendar,
      taskState,
      mail: mail && { ...mail, account },
      dispatch,
      ...(audience ? { audience } : {}),
      ...(captureRole ? { captureRole } : {}),
      ...(category === "capture" && item.captureDocument ? { captureDocument: item.captureDocument } : {}),
    }),
    occurred_at: date(item.when),
    observed_at: now,
    est_tokens: Math.ceil(Buffer.byteLength(item.text) / 3),
    fast_wake: direct && !owner ? 1 : 0,
  };
}

function readIndex(store: LoomLiteDb, b: Binding, until: string, mark: SourceCursor) {
  const rows = store.db
    .prepare(
      "SELECT original_id,external_object,version_stamp,title,observed_at,occurred_at,json_extract(metadata_json,'$.occurrenceNonce') occurrenceNonce,json_extract(metadata_json,'$.stamp') stamp FROM originals WHERE active=1 AND source_id=? AND occurred_at BETWEEN ? AND ?"
    )
    .all(b.source, date(windowStart(until)), date(until));
  const known: ReadIndex = [];
  // Readers compare source-version keys. Keep local occurrence IDs private to this snapshot.
  const local = new Map<string, string>();
  for (const row of rows) {
    const object = String(row.external_object),
      version = String(row.version_stamp);
    if (!validLiteOriginalId(b, row)) continue;
    const id = liteOriginalId(b, object, version);
    local.set(id, String(row.original_id));
    known.push({
      id,
      object,
      version,
      title: b.localOnly ? undefined : String(row.title).slice(0, 120),
      stamp: typeof row.stamp === "string" ? row.stamp : undefined,
    });
  }
  if (b.category === "capture") {
    const cleared = mark.cleared ?? 0;
    known.capture = { cleared, through: Math.max(cleared, mark.through ?? 0) };
  }
  return { known, local };
}

function request(session: ReadSession, query: HostQuery, signal = session.controller.signal) {
  return session.handle({ type: "request", id: 0, token: session.token, query }, signal);
}

function addGap(list: Set<string>, note: string) {
  if (list.size >= 19 && !list.has(note)) list.add("还有读取缺口待核实");
  else if (!note.trim() || note.length > 300 || /[\r\n]/.test(note)) list.add("有记录未能完整核实");
  else list.add(note);
}

function validatePage(page: ReadPage, b: Binding, cursor: string, until: string, known: ReadIndex) {
  check(page.source === b.source && page.fingerprint === b.fingerprint, "来源或身份已改变");
  check(page.until === until && page.from === windowStart(until), "读取时间窗口已改变");
  check(page.cursor === cursor && (!page.next || page.next !== cursor), "分页未前进");
  check(page.complete ? !page.next && !page.gaps.length : page.next || page.gaps.length, "来源覆盖不完整");
  const through = page.captureThrough;
  if (through !== undefined)
    check(
      known.capture &&
        Number.isSafeInteger(through) &&
        through >= known.capture.through &&
        through <= date(until),
      "收集箱补录范围无效"
    );
  for (const item of page.items) {
    check(
      item.object &&
        item.version &&
        item.origin &&
        item.locator &&
        item.text.trim() &&
        item.text.length <= 256000,
      "原件缺失"
    );
    const when = date(item.when);
    const historical =
      through !== undefined &&
      known.capture &&
      when > known.capture.through &&
      when <= through &&
      item.origin === key(b.source, item.object) &&
      !item.mail &&
      !item.calendar;
    check(when <= date(until) && (when >= date(page.from) || historical), "原件超出授权时间窗");
    check(
      !item.calendar || (b.category === "calendar" && date(item.calendar.end) >= date(item.calendar.start)),
      "日历实例无效"
    );
    check(!item.mail || b.category === "mail" || b.category === "sent", "邮件原件来源错误");
  }
}

/** Each reader owns its iterator. Reopening starts a new listing with durable version hints.
 * Only the final gap-free page can retire missing objects, and only inside its listed window. */
export async function collectLiteSources(
  store: LoomLiteDb,
  session: ReadSession,
  focus?: string[],
  priority?: Record<string, string[]>
) {
  const { access } = session;
  const { bindings, selection } = access.auth;
  const signal = session.controller.signal;
  signal.throwIfAborted();
  check(access.enabled, "脉络已停用");
  const only = focus
    ? new Set(
        pairedTargets(
          bindings.filter((b) => !selection.paused?.includes(b.source)),
          focus
        )
      )
    : undefined;
  if (only)
    for (const id of only)
      check(bindings.some((b) => b.source === id) && !selection.paused?.includes(id), "来源不在本轮授权内");
  const selected = bindings.filter(
    (b) => (!only || only.has(b.source)) && !selection.paused?.includes(b.source)
  );
  const now = Date.now(),
    until = iso(now);
  const result = {
    added: 0,
    gaps: [] as string[],
    sources: selected.map((b) => b.source),
    calls: [] as CoreCall[],
  };
  await request(session, { kind: "check" });
  syncLiteSources(store, access);
  await runLanes(selected, readResource, signal, async (b) => {
    const source = b.source;
    const marker = sourceCursor(store, b);
    const { known, local } = readIndex(store, b, until, marker);
    const hints = new Map(known.map((k) => [k.id, k]));
    const stillActive = store.db.prepare("SELECT 1 FROM originals WHERE original_id=? AND active=1");
    const seen = new Set<string>(),
      objects = new Set<string>(),
      pages = new Set<string>(),
      gaps = new Set<string>();
    let cursor = "";
    const mark: SourceCursor = { ...marker, at: now, received: 0, skipped: 0, next: undefined };
    const save = (note: string, complete = false) => {
      sourceCursor(store, b);
      store.db
        .prepare(
          "UPDATE sources_cursor SET cursor_token=?,last_gap_note=?,last_synced_at=CASE WHEN ? THEN ? ELSE last_synced_at END WHERE source_id=?"
        )
        .run(JSON.stringify(mark), note, Number(complete), now, source);
    };
    const unfinished = "本轮读取尚未完成";
    save(unfinished);
    try {
      do {
        check(!pages.has(cursor), "分页游标重复");
        pages.add(cursor);
        const response = await request(session, {
          kind: "pull",
          binding: b,
          cursor,
          until,
          ...(!cursor ? { known, priority: priority?.[source] } : {}),
        });
        signal.throwIfAborted();
        check(response && "items" in response, "来源缺少结束页");
        const page = response;
        if (page.calls) result.calls.push(...page.calls);
        validatePage(page, b, cursor, until, known);
        for (const note of page.gaps) addGap(gaps, note);
        // The grant may have changed while the connector or Office parser was busy.
        await request(session, { kind: "check" });
        signal.throwIfAborted();
        const added = store.tx(() => {
          const live = sourceCursor(store, b);
          check(live.at === mark.at && live.next === mark.next, "来源进度已经改变");
          let count = 0;
          for (const id of page.unchanged ?? []) {
            const hint = hints.get(id);
            check(hint && !objects.has(hint.object), "增量依据失效或来源分页重复");
            check(stillActive.get(local.get(id)!), "增量读取期间原件已变化");
            objects.add(hint.object);
            seen.add(id);
          }
          for (const item of page.items) {
            check(!objects.has(item.object), "同一列表返回多个冲突版本");
            objects.add(item.object);
            if (skippedAfterClear(item, mark)) {
              mark.skipped = (mark.skipped ?? 0) + 1;
              continue;
            }
            const row = toLiteOriginal(b, item, now);
            if (page.priority?.includes(row.original_id)) row.fast_wake = 1;
            const outcome = store.ingestVersion(row, "current");
            if (outcome.cleared) {
              mark.skipped = (mark.skipped ?? 0) + 1;
              continue;
            }
            if (outcome.gap) {
              addGap(gaps, outcome.gap);
              continue;
            }
            if (outcome.added) count++;
            seen.add(row.original_id);
          }
          const closed = page.complete && !gaps.size;
          if (closed)
            for (const item of known) if (!seen.has(item.id)) store.retire(local.get(item.id)!, now);
          if (!page.next && !page.captureIncomplete && page.captureThrough !== undefined)
            mark.through = page.captureThrough;
          mark.next = page.next || undefined;
          mark.received = seen.size;
          save(page.next ? unfinished : [...gaps].join("\n"), closed);
          return count;
        });
        result.added += added;
        cursor = page.next;
      } while (cursor);
    } catch {
      signal.throwIfAborted();
      // Transport errors may include credentials or message text. Keep only the coverage gap.
      addGap(gaps, "未能核实完整读取范围，可稍后重试该来源");
      try {
        const live = sourceCursor(store, b);
        if (live.at === now)
          store.db
            .prepare("UPDATE sources_cursor SET last_gap_note=? WHERE source_id=?")
            .run([...gaps].join("\n"), source);
      } catch {
        // Store may already be closing after cancellation
      }
    } finally {
      if (!signal.aborted) await request(session, { kind: "release", source });
    }
    for (const note of gaps) result.gaps.push(b.label + " · " + note);
  });
  return result;
}

type LookupResult = { originalId: string; text?: string; gap?: string };

// The host limits a single page of I/O. The model may request subsequent
// pages within the same session and budget, with the same scope on every read.
export async function lookupRequestedOriginals(store: LoomLiteDb, session: ReadSession, ids: string[]) {
  const requested = [...new Set(ids)];
  const results: LookupResult[] = [];
  for (let i = 0; i < requested.length; i += lookupLimit) {
    session.controller.signal.throwIfAborted();
    results.push(...(await lookupLiteOriginals(store, session, requested.slice(i, i + lookupLimit))));
  }
  return results;
}

/** Only known IDs, never a path, client-supplied address, generated search query or command. */
export async function lookupLiteOriginals(
  store: LoomLiteDb,
  session: ReadSession,
  ids: string[]
): Promise<LookupResult[]> {
  const output: LookupResult[] = [];
  const until = iso(Date.now());
  const auth = session.access.auth;
  check(session.access.enabled, "脉络已停用");
  for (const originalId of [...new Set(ids)].slice(0, lookupLimit)) {
    const missing = { originalId, gap: "无法核实此版本的原件" };
    try {
      await request(session, { kind: "check" });
      const row = store.db
        .prepare(
          "SELECT o.* FROM originals o JOIN sources_cursor s ON s.source_id=o.source_id AND s.domain=o.domain WHERE original_id=? AND active=1 AND collection_state='active' AND access_tier='full'"
        )
        .get(originalId);
      const binding = auth.bindings.find((b) => b.source === row?.source_id);
      check(row && binding && !binding.localOnly && session.includesSource(binding.source), "来源不可用");
      sourceCursor(store, binding);
      const object = String(row.external_object),
        version = String(row.version_stamp);
      const when = iso(Number(row.occurred_at)),
        text = String(row.raw_text);
      check(text && validLiteOriginalId(binding, row), "原件身份无效");
      if (date(when) >= date(until) - 30 * dayMs) {
        output.push({ originalId, text });
        continue;
      }
      const meta = JSON.parse(String(row.metadata_json)) as {
        stamp?: string;
        compacted?: boolean;
        fullDigest?: string;
        fullLength?: number;
      };
      const { stamp, compacted, fullDigest, fullLength } = meta;
      const detailId = String(row.locator).slice((binding.label + " · ").length);
      const quote = text.slice(0, 420);
      const hasFullDigest =
        Boolean(compacted) && typeof fullDigest === "string" && /^[0-9a-f]{64}$/.test(fullDigest);
      const allowOffice =
        binding.category === "workspace"
          ? Boolean(auth.selection.officeProjectIds?.includes(binding.account))
          : false;
      const target: LookbackTarget = {
        source: binding.source,
        object,
        version,
        when,
        origin: liteOriginalId(binding, object, version),
        stamp,
        ...(binding.category === "cli" || binding.category === "mcp" ? { detailId } : {}),
        start: 0,
        end: hasFullDigest
          ? Math.min(256000, Math.max(quote.length, Number(fullLength) || 256000))
          : quote.length,
        digest: hash(quote),
        ...(hasFullDigest ? { fullDigest } : {}),
      };
      check(validTarget(binding, target, { allowOffice }), "不支持按原件核对");
      const response = await request(session, { kind: "lookback", binding, target, until });
      session.controller.signal.throwIfAborted();
      check(
        response &&
          "quote" in response &&
          response.origin === target.origin &&
          (hasFullDigest
            ? response.quote.startsWith(quote) && hash(response.quote) === fullDigest
            : response.quote === quote),
        "原件版本已变化"
      );
      sourceCursor(store, binding);
      check(
        store.db.prepare("SELECT 1 FROM originals WHERE original_id=? AND active=1").get(originalId),
        "原件已失效"
      );
      output.push(
        compacted
          ? hasFullDigest
            ? { originalId, text: response.quote }
            : { originalId, text: response.quote, gap: "该历史原件已精简，仅保留前 420 字摘要" }
          : { originalId, text }
      );
    } catch {
      session.controller.signal.throwIfAborted();
      output.push(missing);
    }
  }
  return output;
}
