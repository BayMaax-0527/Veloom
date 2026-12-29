import { mailAddress } from "./ActionAddress.js";
import type { DatabaseSync } from "node:sqlite";
import { basename, isAbsolute } from "node:path";
import type { DeliverySelection } from "@veloom/shared/LoomDelivery.js";
import type { LiteCitation, LiteDomain, LiteFacets, LiteFilePlan } from "@veloom/shared/LoomLite.js";
import {
  check,
  hash,
  iso,
  key,
  requireItem,
  unique,
  type Authorization,
  type Binding,
  type Original,
} from "../core/Contracts.js";
import {
  calendarEventOutputHash,
  checkDeliveryAccess,
  formatTextHunksPreview,
  mailbox,
  mailOutput,
  normalizeAndValidateCc,
  safeLine,
  type DeliveryMaterial,
  type SourceCheck,
} from "../core/DeliveryPrimitives.js";
import { dayMs } from "../core/WindowAging.js";
import { allowsIsolatedNonTargetGaps } from "../core/SourceVerification.js";
import { bodyWarning, disclosure, ownerProhibitsMail } from "../core/Disclosure.js";
import { validLiteOriginalId } from "./LoomOriginalVersions.js";
import { assertWaitingSatisfiedForDelivery } from "./LoomWorkWaiting.js";
import { sentBindings, turnAuthority } from "./ActionScope.js";
export { standaloneRecipient, standaloneSender, standaloneSnapshot } from "./ActionScope.js";

export type ActionMaterial = DeliveryMaterial & { officePlan?: LiteFilePlan; attachments?: SourceCheck[] };
const changed = "工作、所用依据或产物已变化，请重新核对。";
const gap = "相关来源、目标或已发送记录尚未完整核实，请先更新。";
const hidden = /[\0-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\uFEFF]/u;

export function actionInputs(
  db: DatabaseSync,
  auth: Authorization,
  domain: string,
  ids: LiteCitation[],
  outgoing: boolean,
  now: number
) {
  const queue = [...ids];
  const seen = new Set<string>();
  const facts: string[] = [];
  const owners: string[] = [];
  const sources = new Map<string, Set<string>>();
  const refs = new Map<string, SourceCheck>();
  for (const citation of queue) {
    const { factId, originalId: id } = citation;
    if (factId && !seen.has(factId)) {
      seen.add(factId);
      const fact = requireItem(
        db
          .prepare(
            "SELECT citations_json,narrative FROM narrative_facts WHERE fact_id=? AND domain=? AND recorded_until IS NULL AND created_at<=? AND valid_from<=? AND (invalid_at IS NULL OR invalid_at>?)"
          )
          .get(factId, domain, now, now, now),
        changed
      );
      facts.push(hash(factId, fact));
      queue.push(...JSON.parse(String(fact.citations_json)));
    }
    check(seen.size <= 64 && queue.length <= 256 && (id || factId), changed);
    if (!id || refs.has(id)) continue;
    const o = requireItem(
      db
        .prepare(
          "SELECT o.*,s.category,s.access_tier FROM originals o JOIN sources_cursor s USING(source_id) WHERE original_id=? AND o.domain=? AND o.active=1 AND o.domain=s.domain AND s.collection_state='active'"
        )
        .get(id, domain),
      changed
    );
    const source = String(o.source_id),
      object = String(o.external_object),
      version = String(o.version_stamp),
      locator = String(o.locator);
    check(
      object && version && (!outgoing || o.access_tier === "full"),
      "依据仅限本机使用，请重新核实外发范围。"
    );
    if (o.category === "agent_decision") {
      check(o.origin_class === "owner" && source.startsWith("owner:" + domain + ":"), changed);
      owners.push(hash(id, source, version, o.raw_text));
      continue;
    }
    const b = requireItem(
      auth.bindings.find((b) => b.source === source),
      gap
    );
    check(
      b.domain === domain &&
        b.category === o.category &&
        validLiteOriginalId(b, o) &&
        !(outgoing && b.localOnly),
      changed
    );
    const { stamp } = JSON.parse(String(o.metadata_json)) as Pick<Original, "stamp">;
    refs.set(id, { source, object, version, locator, stamp, when: iso(Number(o.occurred_at)) });
    if (!sources.has(source)) sources.set(source, new Set());
    sources.get(source)!.add(object);
  }
  const coverage = (b: Binding) => {
    const row = requireItem(
      db
        .prepare("SELECT * FROM sources_cursor WHERE source_id=? AND domain=? AND collection_state='active'")
        .get(b.source, domain),
      gap
    );
    check(!outgoing || (row.access_tier === "full" && !b.localOnly), gap);
    const marker = JSON.parse(String(row.cursor_token || "{}"));
    const gaps = String(row.last_gap_note).split("\n").filter(Boolean);
    check(
      marker.fingerprint === b.fingerprint &&
        !marker.next &&
        Number.isSafeInteger(marker.at) &&
        marker.at <= now &&
        marker.at > now - 30 * dayMs &&
        (gaps.length
          ? allowsIsolatedNonTargetGaps(b, gaps, sources.get(b.source))
          : row.last_synced_at === marker.at),
      gap
    );
  };
  checkDeliveryAccess(auth, [...sources.keys()]);
  for (const source of sources.keys()) coverage(requireItem(auth.bindings.find((b) => b.source === source)));
  return { refs, owners, facts, coverage };
}

// A renderer chooses only three stored identifiers. The host reconstructs the
// destination, version, envelope and source bindings on each side of confirmation.
export function actionMaterial(
  db: DatabaseSync,
  auth: Authorization,
  item: DeliverySelection,
  now = Date.now()
): ActionMaterial {
  const work = db
    .prepare(
      "SELECT c.*,w.item_kind,w.counterparty_id,w.title work_title,w.next_steps_json FROM work_cards c JOIN work_items w USING(work_id) WHERE c.card_id=? AND c.domain=w.domain AND c.work_revision=w.revision AND c.card_state IN ('prepared','open') AND w.progress_state IN ('open','acknowledged','in_progress')"
    )
    .get(item.id);
  const card =
    work ??
    requireItem(
      db
        .prepare(
          "SELECT * FROM work_cards WHERE card_id=? AND work_id IS NULL AND work_revision IS NULL AND card_state IN ('open','prepared')"
        )
        .get(item.id),
      changed
    );
  const waitingFingerprint = work
    ? assertWaitingSatisfiedForDelivery(
        db,
        {
          work_id: String(work.work_id),
          domain: String(work.domain) as LiteDomain,
          next_steps_json: String(work.next_steps_json),
        },
        true
      )
    : undefined;
  const facets = JSON.parse(String(card.facets_json)) as LiteFacets;
  const matchedEvent = (facets.events ?? []).find(
    (ev) => ev.id === item.proposal && ev.targetCalendarId && (ev.revision ?? 1) === item.revision
  );
  if (matchedEvent && matchedEvent.targetCalendarId) {
    const calBinding = requireItem(
      auth.bindings.find(
        (b) =>
          b.category === "calendar" &&
          b.account === matchedEvent.targetCalendarId &&
          b.domain === String(card.domain)
      ),
      gap
    );
    check(!calBinding.localOnly, "当前日历仅授权本机忙闲核对，未授权写入。");
    checkDeliveryAccess(auth, [calBinding.source]);
    check(
      safeLine(matchedEvent.title) &&
        Number.isFinite(matchedEvent.startAt) &&
        Number.isFinite(matchedEvent.endAt) &&
        matchedEvent.endAt > matchedEvent.startAt,
      "日程标题或起止时间无效。"
    );
    const deps = JSON.parse(String(card.citations_json)) as LiteCitation[];
    const { refs, owners, facts } = actionInputs(db, auth, String(card.domain), deps, false, now);
    const startIso = iso(matchedEvent.startAt);
    const endIso = iso(matchedEvent.endAt);
    const duplicateRisk = matchedEvent.conflict
      ? `与「${matchedEvent.conflict.title}」时段重叠${matchedEvent.conflict.overlapMinutes ? ` ${matchedEvent.conflict.overlapMinutes} 分钟` : ""}`
      : undefined;
    const calendarWrite = {
      feedId: matchedEvent.targetCalendarId,
      calendarIdentifier: "",
      calendarTitle: calBinding.label,
      sourceTitle: matchedEvent.sourceLabel || "macOS 系统日历",
      title: matchedEvent.title.trim(),
      startIso,
      endIso,
      allDay: matchedEvent.allDay,
      timezone: matchedEvent.timezone,
      location: matchedEvent.location?.trim() || undefined,
      notes: matchedEvent.notes?.trim() || undefined,
      duplicateRisk,
    };
    const body = [
      `日程：${calendarWrite.title}`,
      `时间：${startIso} — ${endIso}${calendarWrite.timezone ? ` (${calendarWrite.timezone})` : ""}`,
      ...(calendarWrite.location ? [`地点：${calendarWrite.location}`] : []),
      ...(calendarWrite.notes ? [`备注：${calendarWrite.notes}`] : []),
    ].join("\n");
    const material: Omit<ActionMaterial, "seal"> = {
      item,
      kind: "draft",
      channel: "calendar_write",
      title: String(card.title),
      risk: duplicateRisk || "",
      source: calBinding.source,
      origin: String(card.turn_id ?? card.card_id),
      grant: auth.revision,
      destination: hash("calendar-dest", calBinding.source, matchedEvent.targetCalendarId),
      refs: [...refs.values()],
      from: calendarWrite.sourceTitle,
      target: calendarWrite.calendarTitle,
      subject: calendarWrite.title,
      body,
      action: hash("calendar-write", calBinding.source, matchedEvent.targetCalendarId, matchedEvent.id),
      output: calendarEventOutputHash(
        calBinding.source,
        calendarWrite.title,
        startIso,
        endIso,
        Boolean(calendarWrite.allDay),
        calendarWrite.timezone ?? "",
        calendarWrite.location ?? ""
      ),
      calendarWrite,
      calendarMeta: {
        account: calendarWrite.sourceTitle,
        calendarTitle: calendarWrite.calendarTitle,
        startIso,
        endIso,
        allDay: calendarWrite.allDay,
        timezone: calendarWrite.timezone,
        location: calendarWrite.location,
        duplicateRisk,
        syncNote: "仅创建本人日程，不发送参会邀请；若该日历已开启云端同步，变更将同步至云端。",
      },
    };
    check(
      [material.target, material.title, material.from, material.subject].every(safeLine) &&
        !hidden.test(material.risk + material.body),
      "审阅内容含不可显示的控制字符"
    );
    return {
      ...material,
      seal: hash(
        material,
        matchedEvent,
        owners,
        facts,
        card.work_id,
        card.work_revision,
        ...(waitingFingerprint ? [waitingFingerprint] : [])
      ),
    };
  }
  const products = [...(facets.filePlans ?? []), ...(facets.replyDrafts ?? [])].filter(
    (p) => p.id === item.proposal
  );
  check(products.length === 1 && products[0].revision === item.revision, changed);
  const product = products[0];
  check(
    !("deliveryAvailable" in product && product.deliveryAvailable === false),
    "请先核实最新内容和发件渠道。"
  );
  const turn = work ? undefined : turnAuthority(db, auth, card, product);
  const patch = "fileRef" in product;
  const origin = patch ? product.fileRef : product.sourceRef;
  const attachmentIds = patch ? [] : (product.attachmentRefs ?? []);
  const deps: LiteCitation[] = turn
    ? [...turn.citations, ...(product.dependencies ?? [])]
    : (product.dependencies ?? JSON.parse(String(card.citations_json)));
  const citations: LiteCitation[] = [
    ...(turn?.sender ? [] : [{ originalId: origin }]),
    ...attachmentIds.map((originalId) => ({ originalId })),
    ...deps,
  ];
  const { refs, owners, facts, coverage } = actionInputs(
    db,
    auth,
    String(card.domain),
    turn ? [...new Map(citations.map((c) => [hash(c.originalId, c.factId), c])).values()] : citations,
    !patch,
    now
  );
  const target = turn?.sender
    ? undefined
    : requireItem(
        db.prepare("SELECT * FROM originals WHERE original_id=? AND active=1").get(origin),
        changed
      );
  const binding =
    turn?.sender ??
    requireItem(
      auth.bindings.find((b) => b.source === refs.get(origin)?.source),
      changed
    );
  const {
    mail,
    dispatch,
    origin: sourceOrigin,
  } = JSON.parse(String(target?.metadata_json ?? "{}")) as Original;
  let workSensitive = "";
  if (work?.next_steps_json) {
    try {
      const parsedSteps = JSON.parse(String(work.next_steps_json)) as { sensitive?: unknown };
      if (typeof parsedSteps.sensitive === "string") workSensitive = parsedSteps.sensitive;
    } catch {
      // ignore malformed legacy next_steps_json
    }
  }
  const contentText = patch ? (product.preview ?? "") : `${product.subject}\n${product.bodyText}`;
  const risk = unique(
    [
      facets.sensitive ?? "",
      workSensitive,
      patch ? "" : bodyWarning(product.bodyText),
      disclosure(contentText, auth.selection.rules, !patch),
    ]
      .map((s) => s.trim().replace(/。+$/, ""))
      .filter(Boolean)
  ).join("。");
  const base = {
    item,
    title: String(card.title),
    risk,
    source: binding.source,
    origin: turn?.sender ? String(card.turn_id) : origin,
    grant: auth.revision,
    destination: turn?.sender
      ? hash("mailbox", binding.account, turn.to)
      : hash(binding.source, requireItem(refs.get(origin), changed).object),
    refs: [...refs.values()],
  };
  let material: Omit<ActionMaterial, "seal">;
  if (patch) {
    const ref = requireItem(refs.get(origin), changed);
    check(
      target &&
        binding.category === "workspace" &&
        ref.locator === ref.object &&
        !isAbsolute(ref.locator) &&
        safeLine(ref.locator) &&
        !ref.locator.split(/[\\/]/).some((p) => !p || p.startsWith(".")),
      changed
    );
    check(
      product.verified && product.preview && product.seal && /^[a-f0-9]{64}$/.test(product.seal),
      "文件修改尚未通过程序核验"
    );
    if (product.optionId || facets.advice?.options?.length)
      check(
        product.optionId &&
          facets.chosenOptionId === product.optionId &&
          facets.advice?.options?.some((o) => o.id === product.optionId),
        "请先确认对应方案，再应用文件修改。"
      );
    const office = /\.(?:xlsx|docx|pptx)$/i.test(ref.locator);
    check(
      office ||
        (/\.(?:md|mdx|txt|rst|csv|tsv|json|vmap)$/i.test(ref.locator) &&
          (product.intent.op === "replace_text" || product.intent.op === "replace_hunks")),
      changed
    );
    if (!office && product.intent.op === "replace_text")
      check(product.preview === "− " + product.intent.before + "\n+ " + product.intent.after, changed);
    if (!office && product.intent.op === "replace_hunks")
      check(product.preview === formatTextHunksPreview(product.intent.hunks), changed);
    material = {
      ...base,
      kind: "patch",
      target: ref.locator,
      from: binding.label,
      subject: String(target.title),
      action: hash("patch", ref.source, ref.locator, ref.version),
      output: product.seal,
      body: product.preview,
      ...(office
        ? { officePlan: product }
        : product.intent.op === "replace_text"
          ? { patch: product.intent }
          : product.intent.op === "replace_hunks"
            ? { hunksPatch: product.intent.hunks }
            : {}),
    };
  } else {
    const body = product.bodyText,
      subject = product.subject;
    check(
      (turn?.sender || (target && target.origin_class !== "owner" && target.origin_class !== "system")) &&
        body.trim() &&
        body.length <= 30000 &&
        !/\r(?!\n)/.test(body) &&
        !hidden.test(body) &&
        Buffer.from(body).toString() === body &&
        safeLine(subject) &&
        Buffer.byteLength(subject) <= 680,
      "请核对收件人、主题和正文。"
    );
    check(!auth.selection.blockOutbound, "Loomi 外发已在权限与安全中禁用，草稿已保留。");
    if (product.channel === "plugin") {
      const ref = requireItem(refs.get(origin), changed);
      check(
        (binding.category === "cli" || binding.category === "mcp") &&
          dispatch &&
          !attachmentIds.length &&
          !product.cc?.length &&
          safeLine(dispatch.pluginId) &&
          safeLine(dispatch.actionName),
        "未找到原件所属的可用插件动作。"
      );
      const baseParams = dispatch.params ?? {};
      const params: Record<string, string | number | boolean> = {
        ...baseParams,
        ...(product.taskMeta?.assignee?.trim() ? { assignee: product.taskMeta.assignee.trim() } : {}),
        ...(product.taskMeta?.dueAt?.trim() ? { dueAt: product.taskMeta.dueAt.trim() } : {}),
        ...(product.taskMeta?.tasklist?.trim() ? { tasklist: product.taskMeta.tasklist.trim() } : {}),
      };
      const label = dispatch.targetLabel || ref.locator;
      check(!product.recipient || product.recipient === label, "请核对插件接收对象");
      const isTaskAction = dispatch.actionName === "create_task" || dispatch.actionName === "create_todo";
      const pluginActionLabel =
        dispatch.actionName === "create_task"
          ? "创建飞书任务"
          : dispatch.actionName === "create_todo"
            ? "创建外部待办"
            : dispatch.actionName === "send_group_message"
              ? "发送群消息"
              : undefined;
      const pluginTaskMeta = isTaskAction
        ? {
            title: body.trim(),
            ...(typeof params.assignee === "string" && params.assignee.trim()
              ? { assignee: params.assignee.trim() }
              : typeof params.executors === "string" && params.executors.trim()
                ? { assignee: params.executors.trim() }
                : {}),
            ...(typeof params.dueAt === "string" && params.dueAt.trim()
              ? { dueAt: params.dueAt.trim() }
              : {}),
            ...(typeof params.tasklist === "string" && params.tasklist.trim()
              ? { listName: params.tasklist.trim() }
              : {}),
          }
        : undefined;
      const chatIdVal =
        typeof params.chatId === "string" && params.chatId.trim() ? params.chatId.trim() : undefined;
      const pluginTargetMeta =
        !isTaskAction && (chatIdVal || dispatch.groupName || dispatch.identityKind || dispatch.originSnippet)
          ? {
              ...(chatIdVal ? { chatId: chatIdVal } : {}),
              ...(dispatch.groupName ? { groupName: dispatch.groupName } : {}),
              ...(dispatch.identityKind ? { identityKind: dispatch.identityKind } : {}),
              ...(dispatch.originSnippet ? { originSnippet: dispatch.originSnippet } : {}),
            }
          : undefined;
      const action = hash(
        "plugin-dispatch",
        ref.source,
        dispatch.pluginId,
        dispatch.actionName,
        params,
        ref.object
      );
      material = {
        ...base,
        kind: "draft",
        subject,
        from: binding.label,
        target: label,
        action,
        body,
        ...(pluginActionLabel ? { pluginActionLabel } : {}),
        ...(pluginTaskMeta ? { pluginTaskMeta } : {}),
        ...(pluginTargetMeta ? { pluginTargetMeta } : {}),
        pluginDispatch: {
          kind: binding.category,
          pluginId: dispatch.pluginId,
          actionName: dispatch.actionName,
          params,
          ...(pluginActionLabel ? { actionLabel: pluginActionLabel } : {}),
          ...(pluginTaskMeta ? { taskMeta: pluginTaskMeta } : {}),
          ...(pluginTargetMeta ? { targetMeta: pluginTargetMeta } : {}),
        },
        output: hash("plugin-output", action, body),
      };
    } else {
      const from = binding.account,
        to = turn?.to ?? String(target?.actor_id);
      check(
        product.channel === "email" &&
          binding.category === "mail" &&
          (turn?.sender || (mail && !mail.sentBySelf)) &&
          mailbox(from) &&
          mailbox(to) &&
          to.toLowerCase() !== from.toLowerCase() &&
          (!product.recipient || mailAddress(product.recipient) === mailAddress(to)),
        changed
      );
      // Validate, deduplicate, and verify explicit user-added Cc recipients (Bcc strictly unsupported).
      const cc = normalizeAndValidateCc(product.cc ?? [], {
        from,
        to: [to],
        normalize: mailAddress,
      });
      const matches = sentBindings(auth, binding);
      check(matches.length === 1, "无法确定原邮箱的已发送范围");
      const sentSource = matches[0].source;
      checkDeliveryAccess(auth, [sentSource]);
      if (!turn?.sender) coverage(matches[0]);
      check(
        attachmentIds.length <= 4 && unique(attachmentIds).length === attachmentIds.length,
        "请核实附件清单。"
      );
      const attachments = attachmentIds.map((id) => {
        const source = requireItem(refs.get(id), changed);
        check(
          auth.bindings.some((b) => b.source === source.source && b.category === "workspace") &&
            source.object === source.locator &&
            safeLine(source.locator) &&
            safeLine(basename(source.locator)),
          changed
        );
        return source;
      });
      const fields = {
        ...base,
        subject,
        body,
        from,
        target: to,
        ...(cc.length ? { cc } : {}),
        ...(attachments.length ? { attachments } : {}),
      };
      if (mail?.direct) {
        check(
          mail.recipient.split(", ").includes(from) &&
            /^<[^<>@\s]+@[^<>@\s]+>$/.test(mail.message) &&
            mailbox(mail.message.slice(1, -1)) &&
            sourceOrigin === key(from, mail.message),
          changed
        );
        const sent = db
          .prepare(
            "SELECT external_object,version_stamp FROM originals WHERE active=1 AND source_id=? AND json_extract(metadata_json,'$.mail.replyTo')=? ORDER BY external_object LIMIT 33"
          )
          .all(sentSource, mail.message);
        check(sent.length <= 32, gap);
        const condition = work && JSON.parse(String(card.next_steps_json)).condition;
        const pending =
          card.item_kind === "awaiting_other" &&
          card.counterparty_id === to &&
          typeof condition === "string" &&
          safeLine(condition);
        material = {
          ...fields,
          kind: "draft",
          action: cc.length
            ? hash("reply", from, to, cc, mail.message)
            : hash("reply", from, to, mail.message),
          output: mailOutput(from, to, subject, mail.message, body, cc),
          thread: mail.message,
          ...(pending ? { pendingSubject: condition } : {}),
          mail: {
            sentSource,
            message: mail.message,
            knownReplies: sent.map((o) => hash(o.external_object, o.version_stamp)),
            ...(cc.length ? { cc } : {}),
          },
        };
      } else {
        material = {
          ...fields,
          kind: "draft",
          action: turn?.sender
            ? cc.length
              ? hash("turn-mail", card.turn_id, item.proposal, from, to, cc)
              : hash("turn-mail", card.turn_id, item.proposal, from, to)
            : cc.length
              ? hash(
                  "standalone-mail",
                  from,
                  to,
                  cc,
                  binding.source,
                  requireItem(refs.get(origin), changed).object
                )
              : hash(
                  "standalone-mail",
                  from,
                  to,
                  binding.source,
                  requireItem(refs.get(origin), changed).object
                ),
          output: hash("mail-standalone", from, [to], cc, subject, body),
          standaloneMail: { to: [to], ...(cc.length ? { cc } : {}), sentSource },
        };
      }
      for (const recipientAddr of [to, ...cc]) {
        check(
          !ownerProhibitsMail(auth.selection.rules, recipientAddr, subject, body),
          "与本人明确的外发限制冲突，请核对。"
        );
      }
    }
    if (product.channel === "plugin") {
      check(
        !ownerProhibitsMail(auth.selection.rules, material.target, subject, body),
        "与本人明确的外发限制冲突，请核对。"
      );
    }
  }
  check(
    [material.target, material.title, material.from, material.subject].every(safeLine) &&
      !hidden.test(risk + material.body),
    "审阅内容含不可显示的控制字符"
  );
  return {
    ...material,
    seal: hash(
      material,
      product,
      owners,
      facts,
      card.work_id,
      card.work_revision,
      facets.chosenOptionId,
      ...(waitingFingerprint ? [waitingFingerprint] : []),
      ...(turn ? [turn.proof] : [])
    ),
  };
}
