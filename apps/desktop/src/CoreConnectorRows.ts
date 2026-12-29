import {
  type Binding,
  hash,
  key,
  type Original,
  type ReadIndex,
  type ReadPage,
} from "@veloom/context-loom/core/Contracts.js";
import { eventDigest } from "@veloom/context-loom/core/ReadPlan.js";
import { dayMs, windowStart } from "@veloom/context-loom/core/WindowAging.js";
import type { ConnectorChangeSet } from "@veloom/shared/ConnectorReadTypes.js";
import {
  type Capability,
  ConnectorIssue,
  ensure,
  matchesSafePattern,
  type Query,
  type RecordPaths,
  record,
  type Session,
} from "./CoreConnectorSession.js";

export function pathValue(data: unknown, path: string) {
  for (const key of path.split(".")) {
    if (!record(data) || !Object.hasOwn(data, key) || /^(?:__proto__|prototype|constructor)$/.test(key))
      return undefined;
    data = data[key];
  }
  return data;
}
export function field(data: unknown, names: string) {
  for (const path of names.split("|")) {
    const value = pathValue(data, path.trim());
    if (typeof value === "string" && value.trim()) return value.trim();
    if (Number.isSafeInteger(value)) return String(value);
  }
  return "";
}
function success(raw: unknown) {
  if (!record(raw)) return;
  const empty = (v: unknown) => v == null || v === false || v === "" || (Array.isArray(v) && v.length === 0);
  const okFlag = (v: unknown) =>
    v == null || v === true || (typeof v === "string" && v.trim().toLowerCase() === "true");
  ensure(
    okFlag(raw.success) &&
      okFlag(raw.ok) &&
      empty(raw.error) &&
      empty(raw.isError) &&
      empty(raw.failed) &&
      empty(raw.errors) &&
      empty(raw.warnings) &&
      (raw.outcome == null || raw.outcome === "success") &&
      (raw.code == null || ["0", "200", "OK", "success"].includes(String(raw.code))),
    "插件报告读取失败，未确认本页"
  );
}
export function payload(raw: unknown) {
  if (Array.isArray(raw)) return raw;
  ensure(record(raw), "插件未返回结构化结果");
  success(raw);
  ensure(raw.data == null || raw.result == null, "插件同时返回不同的结果载荷");
  const data = raw.data ?? raw.result ?? raw;
  if (data !== raw) success(data);
  return data;
}
function accountOf(raw: unknown, account: string) {
  if (!record(raw)) return;
  for (const name of ["account", "accountId", "account_id", "profile"]) {
    if (Object.hasOwn(raw, name)) ensure(field(raw, name) === account, "插件结果与选定账号不符");
  }
}
function completeRecord(raw: unknown) {
  for (const path of [
    "truncated",
    "isTruncated",
    "is_truncated",
    "partial",
    "incomplete",
    "meta.truncated",
    "meta.partial",
    "meta.incomplete",
    "pagination.truncated",
    "meta.pagination.truncated",
  ]) {
    const value = pathValue(raw, path);
    ensure(value === undefined || value === false, "插件报告内容不完整");
  }
}

type Count = { received: number; total?: number };
function pageResult(raw: unknown, cap: Capability, input: Query, count: Count) {
  const data = payload(raw);
  const fallback =
    "items|results|records|messages|events|tasks|todos|minutes|files|pages|documents|docs|nodes|issues|pulls|commits|channels|users|contacts|calendars|emails|threads|rows|entries|list|notes";
  const roots = data === raw ? [raw] : [raw, data];
  let items: unknown[] | undefined;
  const cursors = new Set<string>();
  const flags = new Set<boolean>();
  for (const root of roots) {
    accountOf(root, cap.option.grant!.account);
    completeRecord(root);
    if (input.metadataOnly && record(root))
      ensure(
        !["body", "content", "text", "snippet", "snippets", "summary", "description"].some((name) =>
          Object.hasOwn(root, name)
        ),
        "插件未按约定返回纯变化元数据"
      );
    if (Array.isArray(root)) {
      ensure(!items || items === root, "插件返回多个结果列表");
      items = root;
    }
    for (const path of (cap.paths.itemsPath || fallback).split("|")) {
      const found = pathValue(root, path);
      if (found == null) continue;
      ensure(Array.isArray(found) && (!items || items === found), "插件列表缺失或有歧义");
      items = found;
    }
    for (const path of [
      cap.paths.nextCursorPath,
      "nextCursor",
      "next_cursor",
      "nextToken",
      "nextPageToken",
      "next_page_token",
      "next_token",
      "meta.pagination.next_token",
      "pagination.nextCursor",
      "pagination.next_cursor",
      "pagination.next_token",
      "page_token",
      "next",
    ]) {
      if (!path) continue;
      const value = pathValue(root, path);
      if (value == null || value === "") continue;
      ensure(
        typeof value === "string" && value.length <= 1024 && !/[\s\p{Cc}]/u.test(value),
        "插件分页游标无效"
      );
      cursors.add(value);
    }
    for (const path of [
      "hasMore",
      "has_more",
      "more",
      "pagination.hasMore",
      "pagination.has_more",
      "meta.pagination.has_more",
      "meta.pagination.hasMore",
      "complete",
    ]) {
      const value = pathValue(root, path);
      if (value === undefined) continue;
      ensure(typeof value === "boolean", "插件翻页标识无效");
      flags.add(path === "complete" ? !value : value);
    }
    for (const path of ["total", "totalCount", "total_count", "pagination.total", "meta.pagination.total"]) {
      const n = pathValue(root, path);
      if (n === undefined) continue;
      const total = typeof n === "string" && /^\d+$/.test(n) ? Number(n) : n;
      ensure(
        typeof total === "number" &&
          Number.isSafeInteger(total) &&
          total >= 0 &&
          (count.total === undefined || count.total === total),
        "插件分页总数不一致"
      );
      count.total = total;
    }
  }
  ensure(items && items.length <= 256, "插件未返回明确的列表或单页条数超限");
  ensure(cursors.size <= 1 && flags.size <= 1 && !(cursors.size && flags.has(false)), "插件分页状态不一致");
  const cursor = [...cursors][0] ?? "";
  ensure(!cursor || (cap.cursor && !cap.numbered), "插件返回了未授权的翻页方式");
  const more = !!cursor || flags.has(true) || (cap.numbered && !flags.has(false) && items.length > 0);
  ensure(!more || !!cursor || cap.numbered, "插件仍有下一页，但缺少可用游标");
  count.received += items.length;
  ensure(
    count.total === undefined || (more ? count.received <= count.total : count.received === count.total),
    "插件返回数量与总数不符，未确认读取完整"
  );
  return { items, more, cursor, page: input.page + 1 };
}

function timeOf(raw: string) {
  const trimmed = raw.trim();
  let n: number;
  if (/^\d{10}(?:\d{3})?$/.test(trimmed)) {
    n = Number(trimmed) * (trimmed.length === 10 ? 1000 : 1);
  } else {
    const iso = trimmed.match(
      /^(\d{4}-\d\d-\d\d)(?:[T ](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:?\d\d)?)?$/i
    );
    ensure(iso && new Date(iso[1]).toISOString().slice(0, 10) === iso[1], "原件时间不可核实");
    const normalized =
      trimmed.length === 10
        ? `${trimmed}T00:00:00.000Z`
        : trimmed.includes(" ")
          ? trimmed.replace(" ", "T")
          : trimmed;
    n = Date.parse(normalized);
  }
  ensure(Number.isFinite(n), "原件时间不可核实");
  return new Date(n).toISOString();
}
const idPaths = "id|objectId|recordId|messageId|taskId|taskUuid|eventId";
const timePaths =
  "updatedAt|updated_at|modifiedAt|gmtModified|modifiedTime|updateTime|editTime|lastEditTime|eventAt|createdAt|createTime|gmtCreate|createdTime|recordStartTime|meetingStartTime|startTime|beginTime|accessTime|lastAccessTime|sentTime|sendTime|msgTime|msgtime|when|timestamp";
const revPaths = "version|revision|etag|updatedAt|updated_at|modifiedAt|gmtModified|modifiedTime";
const secretUrl =
  /https?:\/\/[^\s<>"\]]+(?:[?&](?:x-(?:oss|amz)-[^=]+|signature|access_token|token|api_key|key)=[^\s<>"\]]*)/gi;
const connectorEmailRe = /^[a-z\d.!#$%&'*+/=?^_{|}~+-]+@[a-z\d-]+(?:\.[a-z\d-]+)+$/i;
function optionalValidEmail(raw: unknown): string | undefined {
  const candidate = field(
    raw,
    "sender.email|senderEmail|sender_email|author.email|authorEmail|actor.email|actorEmail|from.email|from.address|user.email|email"
  );
  const clean = candidate.trim().toLowerCase();
  return clean.length >= 5 && clean.length <= 254 && connectorEmailRe.test(clean) ? clean : undefined;
}
function textOf(raw: unknown, path: string) {
  for (const p of path.split("|")) {
    const value = pathValue(raw, p);
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}
// An outstanding-task listing describes current responsibility. An old
// modification is distinct from today's observation and a future deadline.
function openTask(item: unknown, paths: RecordPaths, q: Query) {
  if (q.metadataOnly || !paths.timePath || !/(?:due|finishdate)/i.test(paths.timePath)) return;
  const done = [
    "todoTask.done",
    "todoTask.completed",
    "completed",
    "done",
    "isCompleted",
    "todoTask.isCompleted",
    "todoTask.status",
    "status",
  ].some((path) =>
    /^(true|completed|closed|done|cancelled|canceled|已完成|已取消|已办结)$/i.test(
      String(pathValue(item, path))
    )
  );
  if (done) return null;
  const raw = field(item, paths.timePath);
  const changed = field(
    item,
    "todoTask.modifiedAt|todoTask.updatedAt|todoTask.modifiedTime|todoTask.gmtModified|updatedAt|updated_at|modifiedAt|modifiedTime|gmtModified|updateTime|todoTask.createTime|todoTask.createdTime|todoTask.gmtCreate|createdAt|createTime|createdTime|gmtCreate"
  );
  const deadline = raw ? timeOf(raw) : undefined;
  const updated = changed ? timeOf(changed) : undefined;
  ensure(!updated || updated <= q.until, "待办变更时间晚于本次读取");
  const who = field(
    item,
    "todoTask.assignee.name|assignee.name|todoTask.assignee|assignee|executor.name|executor|owner.name"
  );
  ensure(who.length <= 100 && !/[\p{Cc}]/u.test(who), "待办执行人字段无效");
  const taskState = {
    ...(updated ? { updated } : {}),
    ...(deadline ? { deadline } : {}),
    ...(who ? { assignee: who } : {}),
  };
  // Only revive an old, still-open listing for a specific approaching deadline.
  if (
    (!updated || updated < q.from) &&
    deadline &&
    (deadline < q.from || Date.parse(deadline) > Date.parse(q.until) + 30 * dayMs)
  )
    return null;
  // Undated open tasks remain active responsibility anchored to this run's observation time.
  if (updated && updated < q.from && !deadline) return null;
  return { taskState, when: updated && updated >= q.from ? updated : q.until };
}
function lineage(
  item: unknown,
  paths: RecordPaths,
  input: Query,
  account: string,
  scope?: string,
  allowDeferredTime = false
) {
  ensure(record(item), "原件不是对象");
  accountOf(item, account);
  completeRecord(item);
  const id = field(item, paths.idPath || idPaths);
  ensure(id && id.length <= 320 && !/[\p{Cc}]|^https?:/iu.test(id), "缺少可核实的原件编号");
  // A task deadline may be months ahead of a change to the task itself.
  const changed =
    paths.timePath && /(?:due|finishdate)/i.test(paths.timePath)
      ? field(
          item,
          timePaths +
            "|todoTask.modifiedAt|todoTask.updatedAt|todoTask.modifiedTime|todoTask.gmtModified|todoTask.createTime|todoTask.createdTime|todoTask.gmtCreate"
        )
      : "";
  const task = openTask(item, paths, input);
  if (task === null) return null;
  const rawWhen = changed || field(item, paths.timePath || timePaths);
  let when: string;
  let timeDeferred = false;
  if (task) {
    when = task.when;
  } else if (rawWhen) {
    when = timeOf(rawWhen);
  } else if (allowDeferredTime) {
    when = input.until;
    timeDeferred = true;
  } else {
    when = timeOf("");
  }
  const thread = field(item, paths.threadPath || "threadId|chatId|conversationId");
  if (scope) ensure(thread === scope, "无法确认原件在选定的范围内");
  if (when < input.from || when > input.until) return null;
  return {
    id,
    when,
    timeDeferred,
    revision: field(item, paths.versionPath || revPaths),
    thread,
    taskState: task?.taskState,
  };
}

type ReadOutcome = Original | { object: string; deferred: true } | { object: string; unchanged: string };
type Listed = NonNullable<ReturnType<typeof lineage>> & {
  object: string;
  title: string;
  actor: string;
  text: string;
  token: string;
  proof: string;
  hit: boolean;
  rank: number;
  audience?: Original["audience"];
};
async function original(
  row: Listed,
  cap: Capability,
  input: Query,
  binding: Binding,
  hints: ReadonlyMap<string, ReadIndex[number]>,
  session: Session
): Promise<ReadOutcome> {
  const { id, revision, thread, object, title, actor, token, proof } = row;
  let when = row.when;
  let versionTime = row.timeDeferred ? "" : row.when;
  let text = row.text;
  let detailVersion = "";
  let stamp: string | undefined;
  if (cap.detail) {
    // Reuse only an explicit immutable revision previously confirmed on both the
    // list and detail. A timestamp or the fact a title did not change is insufficient.
    const previous = hints.get(object);
    if (proof && previous?.stamp?.startsWith(proof + ".")) return { object, unchanged: previous.id };
    if (!session.available(cap.cost)) return { object, deferred: true };
    const raw = await cap.detail(id, input);
    const detail = payload(raw);
    for (const root of [raw, detail]) {
      accountOf(root, binding.account);
      completeRecord(root);
    }
    const returnedId = field(detail, cap.paths.idPath || idPaths) || field(detail, idPaths);
    if (returnedId) ensure(returnedId === id, "详情与列表对象不符");
    const detailTime = field(detail, cap.paths.timePath || timePaths) || field(detail, timePaths);
    if (detailTime) {
      const parsedDetailTime = timeOf(detailTime);
      if (row.timeDeferred) {
        ensure(parsedDetailTime <= input.until, "详情时间晚于本次读取");
        versionTime = parsedDetailTime;
        when = parsedDetailTime >= input.from ? parsedDetailTime : input.until;
      } else {
        ensure(parsedDetailTime === when, "详情与列表时间不符");
      }
    }
    detailVersion = field(detail, cap.paths.versionPath || revPaths);
    if (revision && detailVersion) ensure(revision === detailVersion, "详情与列表版本不符");
    text = textOf(detail, cap.paths.detailTextPath || "text|content|body");
    if (proof && field(detail, "version|revision|etag") === token) {
      stamp =
        proof +
        "." +
        hash("historical-detail", object, token, when, thread, text.replace(secretUrl, "[签名链接已省略]"));
    }
  }
  if (row.taskState) {
    const { assignee, deadline, updated } = row.taskState;
    ensure(text.trim() || (title && title !== binding.label), "待办缺少正文和标题");
    const source = [
      assignee && "执行人 " + assignee,
      deadline && "截止 " + deadline,
      updated && "最后更新 " + updated,
    ]
      .filter(Boolean)
      .join("，");
    const current = source ? (text.trim() ? text : title) + "\n【待办字段】" + source : text.trim() || title;
    const proof = "task:" + hash(object, revision, detailVersion, thread, title, actor, current);
    const previous = hints.get(object);
    if (previous?.stamp === proof) return { object, unchanged: previous.id };
    stamp = proof;
    text = current;
  }
  ensure(
    text.trim() &&
      text.length <= 256000 &&
      !text.includes("\0") &&
      title.length <= 512 &&
      actor.length <= 256,
    "正文缺失、含二进制或超出读取限制"
  );
  const clean = [title, actor, text].map((value) => value.replace(secretUrl, "[签名链接已省略]"));
  const chatTarget = thread || cap.scope || "";
  const canAttachChatDispatch = Boolean(
    cap.chatDispatch && chatTarget && matchesSafePattern(cap.chatDispatch.chatIdPattern, chatTarget)
  );
  const originSnippet = clean[2].replace(/\s+/g, " ").trim().slice(0, 120);
  const dispatch: Original["dispatch"] = canAttachChatDispatch
    ? {
        pluginId: cap.chatDispatch!.pluginId,
        actionName: cap.chatDispatch!.actionName,
        targetLabel: cap.chatDispatch!.groupName || clean[0] || binding.label,
        ...(cap.chatDispatch!.groupName ? { groupName: cap.chatDispatch!.groupName } : {}),
        ...(cap.chatDispatch!.identityKind ? { identityKind: cap.chatDispatch!.identityKind } : {}),
        ...(originSnippet ? { originSnippet } : {}),
        params: {
          chatId: chatTarget,
          ...(cap.chatDispatch!.profile ? { profile: cap.chatDispatch!.profile } : {}),
        },
      }
    : cap.taskDispatch && row.taskState
      ? {
          pluginId: cap.taskDispatch.pluginId,
          actionName: cap.taskDispatch.actionName,
          targetLabel: clean[0] || binding.label,
          params: {
            ...(cap.taskDispatch.profile ? { profile: cap.taskDispatch.profile } : {}),
            ...(row.taskState.assignee ? { assignee: row.taskState.assignee } : {}),
            ...(row.taskState.deadline ? { dueAt: row.taskState.deadline } : {}),
          },
        }
      : undefined;
  return {
    ...(row.taskState ? { taskState: row.taskState } : {}),
    ...(row.audience ? { audience: row.audience } : {}),
    ...(dispatch ? { dispatch } : {}),
    object,
    origin: key(binding.source, id, thread),
    version: hash(
      object,
      versionTime,
      revision,
      detailVersion,
      thread,
      clean,
      stamp,
      ...(row.audience ? [row.audience] : [])
    ),
    stamp,
    title: clean[0],
    actor: clean[1],
    text: clean[2],
    when,
    locator: binding.label + " · " + id,
  } satisfies Original;
}

export async function* readRows(
  cap: Capability,
  binding: Binding,
  until: string,
  known: ReadIndex,
  session: Session,
  priority?: string[],
  capture?: ReadonlyMap<string, string>
): AsyncGenerator<ReadPage> {
  const from = windowStart(until);
  const recent = Date.parse(until) - 7 * dayMs;
  const events = new Set(priority);
  const hints = new Map(known.map((item) => [item.object, item]));
  const objects = new Set<string>(),
    cursors = new Set<string>(),
    gaps = new Set<string>();
  const count: Count = { received: 0 };
  let cursor = "",
    fresh = 0;
  const query: Query = { from, until, page: 1, cursor: "", metadataOnly: false };
  while (true) {
    const rows = pageResult(await cap.list(query), cap, query, count);
    const items: Original[] = [],
      unchanged: string[] = [],
      matched: string[] = [];
    const listed: Listed[] = [];
    for (const raw of rows.items) {
      session.check();
      try {
        // The queue cannot introduce an ID, thread or version. Only the current, authorized
        // listing supplies detail arguments. A stale signal simply loses priority.
        const row = lineage(raw, cap.paths, query, binding.account, cap.scope, Boolean(cap.detail));
        if (!row) continue;
        const object = key(binding.source, row.id);
        if (capture && capture.get(object) !== hash(object, row.revision, row.when)) continue;
        ensure(!objects.has(object), "插件分页中出现重复或冲突对象");
        objects.add(object);
        const fresh = Date.parse(row.when) > recent;
        const hit =
          fresh &&
          !!row.revision &&
          !!events.size &&
          events.has(eventDigest(binding.source, object, hash(object, row.revision, row.when)));
        const title = field(raw, cap.paths.titlePath || "title|subject|name") || binding.label;
        const actor = field(raw, cap.paths.actorPath || "actor|author|sender|from");
        const text = textOf(raw, cap.paths.textPath || "text|body|content|description");
        const actorId = field(raw, "sender.id|senderId|senderStaffId|actorId|author.id");
        const actorEmail = optionalValidEmail(raw);
        const direct =
          record(raw) && (raw.isDirect === true || raw.mentionedMe === true || raw.isAtMe === true);
        const sentBySelf = record(raw) && raw.sentBySelf === true;
        const audience: Original["audience"] =
          row.thread || actorId || actorEmail || direct || sentBySelf
            ? {
                thread: row.thread ? key(binding.source, row.thread) : undefined,
                actorId: actorId ? key(binding.source, actorId) : undefined,
                ...(actorEmail ? { email: actorEmail } : {}),
                direct,
                sentBySelf,
              }
            : undefined;
        const token = cap.detail && !row.taskState ? field(raw, "version|revision|etag") : "";
        const proof =
          token &&
          hash(
            "detail-v1",
            object,
            token,
            row.when,
            row.thread,
            title,
            actor,
            text,
            ...(audience ? [audience] : [])
          );
        const previous = hints.get(object);
        const pending =
          !previous || (!!previous.stamp && (!proof || !previous.stamp.startsWith(proof + ".")));
        const rank = hit ? 0 : (fresh ? 1 : 3) + Number(!pending);
        listed.push({ ...row, object, title, actor, text, token, proof, hit, rank, audience });
      } catch (error) {
        gaps.add(error instanceof ConnectorIssue ? error.message : "有原件未能核实");
      }
    }
    // Resume previously unseen rows first within each age tier. An unversioned known row
    // still requires its own detail check before we may sign it as unchanged.
    if (cap.detail) listed.sort((a, b) => a.rank - b.rank || Date.parse(b.when) - Date.parse(a.when));
    // Once every recent item has already been seen, leave one slot for an unread older
    // detail if otherwise the same unversioned rechecks would consume every run. The
    // displaced recheck still records an explicit gap. No fresh event or change is deferred.
    const tail =
      cap.detail && !listed.some((row) => row.rank < 2) ? listed.findIndex((row) => row.rank === 3) : -1;
    const cost = cap.cost ?? 1;
    for (let i = 0; i < listed.length; i++) {
      session.check();
      if (
        i < tail &&
        !hints.get(listed[i].object)?.stamp &&
        session.available(cost) &&
        !session.available(2 * cost)
      ) {
        [listed[i], listed[tail]] = [listed[tail], listed[i]];
      }
      const row = listed[i];
      try {
        const item = await original(row, cap, query, binding, hints, session);
        if ("deferred" in item) {
          gaps.add("已达详情请求上限，仍有原件未核实");
          continue;
        }
        if (row.hit)
          matched.push(
            "unchanged" in item
              ? item.unchanged
              : key(binding.source, binding.fingerprint, item.object, item.version)
          );
        if ("unchanged" in item) {
          unchanged.push(item.unchanged);
          continue;
        }
        const old = hints.get(item.object);
        if (old?.version === item.version) unchanged.push(old.id);
        else items.push(item);
      } catch (error) {
        session.check();
        gaps.add(error instanceof ConnectorIssue ? error.message : "有原件或详情未能核实");
      }
    }
    if (items.length) fresh++;
    const loop = !!rows.cursor && cursors.has(rows.cursor);
    if (rows.cursor) cursors.add(rows.cursor);
    const capped = rows.more && (fresh >= cap.maxPages || query.page >= 40 || !session.available(cap.cost));
    if (loop) gaps.add("插件分页游标重复，已停止读取");
    if (capped) gaps.add("已达本次插件分页上限，尚有未读内容");
    // A token may contain credential material. Only its opaque, source-specific proof crosses the host boundary.
    const next = rows.more && !loop ? key(binding.source, until, rows.page, rows.cursor) : "";
    await session.verify();
    yield {
      source: binding.source,
      fingerprint: binding.fingerprint,
      cursor,
      next,
      from,
      until,
      items,
      unchanged,
      ...(matched.length ? { priority: matched } : {}),
      gaps: [...gaps],
      complete: !next && !gaps.size,
    };
    if (!next || capped) return;
    cursor = next;
    query.cursor = rows.cursor;
    query.page = rows.page;
  }
}

function metadataFields(item: unknown, paths: string[], prefix = "") {
  ensure(record(item), "插件变化元数据格式无效");
  for (const [name, value] of Object.entries(item)) {
    const path = prefix + name;
    if (paths.includes(path) && (typeof value === "string" || Number.isSafeInteger(value))) continue;
    ensure(
      paths.some((p) => p.startsWith(path + ".")),
      "插件没有返回独立的变化元数据"
    );
    metadataFields(value, paths, path + ".");
  }
}

// Cursor material never crosses IPC or enters SQLite. A restart can safely
// replay the last unconfirmed window using the worker's opaque event marks.
interface Resume {
  query: Query;
  seen: Set<string>;
  count: Count;
  cursors: Set<string>;
  scope: string;
}
export type MetadataWindows = Map<string, Resume>;
export async function metadata(
  cap: Capability,
  binding: Binding,
  until: string,
  session: Session,
  windows?: MetadataWindows,
  lower?: string,
  projectedList = false
): Promise<ConnectorChangeSet> {
  ensure(cap.option.events || projectedList, "该来源未提供只读变化元数据");
  const now = Date.parse(until);
  const from = new Date(
    Math.max(now - 7 * dayMs, Math.min(now, lower ? Date.parse(lower) : now - dayMs))
  ).toISOString();
  const scope = hash(
    binding.source,
    binding.account,
    binding.fingerprint,
    binding.domain,
    cap.scope,
    cap.paths,
    projectedList
  );
  const prior = windows?.get(binding.source);
  // A failed or expired plugin token is discarded. Recovery starts from the
  // last completed scan, never from an unconfirmed local timestamp.
  windows?.delete(binding.source);
  const resume =
    prior &&
    prior.scope === scope &&
    prior.query.until <= until &&
    Date.parse(prior.query.until) > now - 7 * dayMs
      ? prior
      : undefined;
  const { query, seen, count, cursors }: Resume = resume ?? {
    scope,
    query: { from, until, cursor: "", page: 1, metadataOnly: !projectedList, probing: true },
    seen: new Set(),
    count: { received: 0 },
    cursors: new Set(),
  };
  const changes: ConnectorChangeSet["changes"] = [];
  const fields = [
    cap.paths.idPath || idPaths,
    cap.paths.timePath || timePaths,
    cap.paths.versionPath || revPaths,
    cap.paths.threadPath || "threadId|chatId|conversationId",
    "account|accountId|account_id|profile",
  ]
    .join("|")
    .split("|");
  const limit = Math.min(windows ? 8 : 2, cap.maxPages || 4);
  for (let i = 0; ; i++) {
    const result = pageResult(await cap.list(query), cap, query, count);
    for (const item of result.items) {
      if (!projectedList) metadataFields(item, fields);
      // Use the signal contract even for projected lists. Never derive status or relevance from content.
      const row = lineage(item, cap.paths, { ...query, metadataOnly: true }, binding.account, cap.scope);
      if (!row) continue;
      ensure(row.revision, "插件变化元数据缺少版本");
      const object = cap.objectForId?.(binding.source, row.id) ?? key(binding.source, row.id);
      ensure(!seen.has(object), "插件变化列表出现重复对象");
      seen.add(object);
      changes.push({ object, version: hash(object, row.revision, row.when), when: row.when });
    }
    if (!result.more) break;
    if (result.cursor) {
      ensure(!cursors.has(result.cursor), "插件变化游标重复");
      cursors.add(result.cursor);
    }
    query.page = result.page;
    query.cursor = result.cursor;
    if (i + 1 >= limit || !session.available(cap.cost)) {
      await session.verify();
      // The opaque replay set is bounded even if a plugin never closes a page.
      if (seen.size <= 5000 && query.page <= 256)
        windows?.set(binding.source, { query, seen, count, cursors, scope });
      return { status: "limited", changes: windows ? changes : [], reason: "变化列表未读完，稍后继续" };
    }
  }
  await session.verify();
  return { status: "complete", changes, ...(windows ? { through: query.until } : {}) };
}

/** Reuse only the explicitly versioned detail capability. No list fallback or alternate object. */
export async function historicalDetail(
  cap: Capability,
  binding: Binding,
  target: import("../../../packages/context-loom/src/core/Contracts.js").LookbackTarget
) {
  const { detailId, object, stamp, when, version } = target;
  ensure(
    cap.detail &&
      detailId &&
      key(binding.source, detailId) === object &&
      stamp &&
      /^[\da-f]{64}\.[\da-f]{64}$/.test(stamp),
    "没有可复核版本的只读详情"
  );
  const raw = await cap.detail(detailId, {
    from: when,
    until: when,
    page: 1,
    cursor: "",
    metadataOnly: false,
  });
  const row = payload(raw);
  for (const r of [raw, row]) {
    accountOf(r, binding.account);
    completeRecord(r);
  }
  const id = field(row, cap.paths.idPath || idPaths) || field(row, idPaths);
  const thread = field(row, cap.paths.threadPath || "threadId|chatId|conversationId");
  const timestamp = field(row, cap.paths.timePath || timePaths) || field(row, timePaths);
  const token = field(row, "version|revision|etag");
  const text = textOf(row, cap.paths.detailTextPath || "text|content|body").replace(
    secretUrl,
    "[签名链接已省略]"
  );
  ensure(
    id === detailId &&
      token &&
      text.length > 0 &&
      text.length <= 256000 &&
      !text.includes("\0") &&
      (!cap.scope || thread === cap.scope) &&
      (!timestamp || timeOf(timestamp) === when) &&
      stamp.split(".")[1] === hash("historical-detail", object, token, when, thread, text),
    "原件版本、范围或内容已改变"
  );
  return { text, when, version };
}

/** A declared detail call only. Never enumerate a group to discover an item. */
export async function temporaryDetail(cap: Capability, binding: Binding, id: string, until: string) {
  ensure(
    cap.detail && !cap.autonomous && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id),
    "缺少单对象只读能力"
  );
  const raw = await cap.detail(id, { from: until, until, page: 1, cursor: "", metadataOnly: false });
  const row = payload(raw);
  for (const part of [raw, row]) {
    accountOf(part, binding.account);
    completeRecord(part);
  }
  ensure(record(row) && !Array.isArray(row.items) && !Array.isArray(row.results), "详情返回多个对象");
  const returned = field(row, cap.paths.idPath || idPaths) || field(row, idPaths);
  const thread = field(row, cap.paths.threadPath || "threadId|chatId|conversationId");
  const text = textOf(row, cap.paths.detailTextPath || "text|content|body").replace(
    secretUrl,
    "[签名链接已省略]"
  );
  ensure(
    returned === id &&
      (!cap.scope || thread === cap.scope) &&
      text &&
      text.length <= 256000 &&
      !text.includes("\0"),
    "对象、读取范围或详情与授权不一致"
  );
  return { text, version: hash(binding.source, id, field(row, revPaths), text) };
}
