import { basename, isAbsolute } from "node:path";
import { DEFAULT_LOCALE, type LocaleCode } from "../ldce/LocalePolicies.js";
import { check, hash, iso, key, requireItem, unique } from "../ldce/Primitives.js";
import type { Namespace } from "../storage/MemoryPrimitives.js";
import type { SyncSqliteDriver } from "../storage/SyncSqliteDriver.js";
import { mailAddress } from "./ActionAddress.js";
import { sentBindings, standaloneSender, turnAuthority } from "./ActionScope.js";
import {
  calendarEventOutputHash,
  checkDeliveryAccess,
  DELIVERY_DAY_MS,
  type DeliveryAuthorization,
  type DeliveryBinding,
  type DeliveryCitation,
  type DeliveryFacets,
  type DeliveryFilePlan,
  type DeliveryMaterial,
  type DeliveryOriginalMetadata,
  type DeliverySelection,
  type DeliverySqliteInput,
  ensureDeliverySqliteDriver,
  formatTextHunksPreview,
  hiddenDeliveryChars,
  mailbox,
  mailOutput,
  normalizeAndValidateCc,
  safeLine,
  type SourceCheck,
  validDeliveryOriginalId,
} from "./DeliveryPrimitives.js";
import { bodyWarning, disclosure, principalProhibitsChannel } from "./Disclosure.js";

export { standaloneRecipient, standaloneSender, standaloneSnapshot } from "./ActionScope.js";

export type ActionMaterial = DeliveryMaterial & {
  officePlan?: DeliveryFilePlan;
  attachments?: SourceCheck[];
};

export interface ActionInputsOptions {
  locale?: LocaleCode;
  allowsIsolatedNonTargetGaps?: (
    binding: DeliveryBinding,
    gaps: readonly string[],
    citedObjects?: ReadonlySet<string>
  ) => boolean;
  validOriginalId?: (binding: DeliveryBinding, row: Record<string, unknown>) => boolean;
  extraSupportedCategories?: ReadonlySet<string> | readonly string[];
}

export interface ActionMaterialOptions extends ActionInputsOptions {
  productAliases?: readonly string[];
  assertWaitingSatisfied?: (
    db: SyncSqliteDriver,
    work: { work_id: string; domain: Namespace; next_steps_json: string },
    external: boolean
  ) => string | undefined;
}

const MATERIAL_TEXT = {
  en: {
    changed: "Work item, evidence, or artifact has changed; please review again.",
    gap: "Referenced sources, targets, or sent records are not fully verified; sync first.",
    localOnlyEvidence: "Referenced evidence is local-only; verify outbound scope before sending.",
    calendarReadOnly: "Selected calendar is authorized for local busy checks only, not writes.",
    calendarInvalid: "Calendar event title or start/end timestamps are invalid.",
    calendarDefaultSource: "System Calendar",
    calendarSyncNote:
      "Creates a personal calendar entry without sending invitations; cloud-synced calendars will sync automatically.",
    calendarOverlap: (title: string, mins?: number) =>
      `Overlaps with "${title}"${mins ? ` by ${mins} min` : ""}`,
    calendarLabels: { title: "Event: ", time: "Time: ", location: "Location: ", notes: "Notes: " },
    controlChars: "Review content contains non-displayable control characters.",
    verifyLatest: "Verify the latest content and outbound channel before proceeding.",
    fileNotVerified: "File modification has not passed programmatic verification.",
    chooseOptionFirst: "Confirm the corresponding option before applying this file modification.",
    checkEnvelope: "Verify recipient, subject, and body content.",
    outboundBlocked: "Outbound delivery is disabled in security settings; draft preserved.",
    pluginMissing: "No authorized plugin action found for the referenced original.",
    pluginRecipientMismatch: "Verify plugin delivery target.",
    pluginLabels: {
      create_task: "Create external task",
      create_todo: "Create external to-do",
      send_group_message: "Send group message",
    },
    sentScopeUnknown: "Cannot determine the unique sent mailbox for the sender account.",
    checkAttachments: "Verify attachment list.",
    prohibitedOutbound: "Conflicts with explicit outbound restriction set by the principal.",
    riskJoin: "; ",
  },
  "zh-CN": {
    changed: "工作、所用依据或产物已变化，请重新核对。",
    gap: "相关来源、目标或已发送记录尚未完整核实，请先更新。",
    localOnlyEvidence: "依据仅限本机使用，请重新核实外发范围。",
    calendarReadOnly: "当前日历仅授权本机忙闲核对，未授权写入。",
    calendarInvalid: "日程标题或起止时间无效。",
    calendarDefaultSource: "macOS 系统日历",
    calendarSyncNote: "仅创建本人日程，不发送参会邀请；若该日历已开启云端同步，变更将同步至云端。",
    calendarOverlap: (title: string, mins?: number) => `与「${title}」时段重叠${mins ? ` ${mins} 分钟` : ""}`,
    calendarLabels: { title: "日程：", time: "时间：", location: "地点：", notes: "备注：" },
    controlChars: "审阅内容含不可显示的控制字符",
    verifyLatest: "请先核实最新内容和发件渠道。",
    fileNotVerified: "文件修改尚未通过程序核验",
    chooseOptionFirst: "请先确认对应方案，再应用文件修改。",
    checkEnvelope: "请核对收件人、主题和正文。",
    outboundBlocked: "外发已在权限与安全中禁用，草稿已保留。",
    pluginMissing: "未找到原件所属的可用插件动作。",
    pluginRecipientMismatch: "请核对插件接收对象",
    pluginLabels: {
      create_task: "创建飞书任务",
      create_todo: "创建外部待办",
      send_group_message: "发送群消息",
    },
    sentScopeUnknown: "无法确定原邮箱的已发送范围",
    checkAttachments: "请核实附件清单。",
    prohibitedOutbound: "与本人明确的外发限制冲突，请核对。",
    riskJoin: "。",
  },
};

export function actionInputs(
  db: DeliverySqliteInput,
  auth: DeliveryAuthorization,
  namespace: Namespace,
  ids: readonly DeliveryCitation[],
  outgoing: boolean,
  now: number,
  options?: ActionInputsOptions
) {
  const locale = options?.locale ?? DEFAULT_LOCALE;
  const text = MATERIAL_TEXT[locale];
  const driver = ensureDeliverySqliteDriver(db);
  const validateOriginalId = options?.validOriginalId ?? validDeliveryOriginalId;

  const queue: DeliveryCitation[] = [...ids];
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
        driver
          .prepare(
            "SELECT citations_json,narrative FROM narrative_facts WHERE fact_id=? AND domain=? AND recorded_until IS NULL AND created_at<=? AND valid_from<=? AND (invalid_at IS NULL OR invalid_at>?)"
          )
          .get<{ citations_json: unknown; narrative: unknown }>(factId, namespace, now, now, now),
        text.changed
      );
      facts.push(hash(factId, fact));
      queue.push(...(JSON.parse(String(fact.citations_json)) as DeliveryCitation[]));
    }
    check(seen.size <= 64 && queue.length <= 256 && (id || factId), text.changed);
    if (!id || refs.has(id)) continue;
    const o = requireItem(
      driver
        .prepare(
          "SELECT o.*,s.category,s.access_tier FROM originals o JOIN sources_cursor s USING(source_id) WHERE original_id=? AND o.domain=? AND o.active=1 AND o.domain=s.domain AND s.collection_state='active'"
        )
        .get<Record<string, unknown>>(id, namespace),
      text.changed
    );
    const source = String(o.source_id);
    const object = String(o.external_object);
    const version = String(o.version_stamp);
    const locator = String(o.locator);
    check(object && version && (!outgoing || o.access_tier === "full"), text.localOnlyEvidence);
    if (o.category === "agent_decision") {
      check(o.origin_class === "owner" && source.startsWith("owner:" + namespace + ":"), text.changed);
      owners.push(hash(id, source, version, o.raw_text));
      continue;
    }
    const b = requireItem(
      auth.bindings.find((binding) => binding.source === source),
      text.gap
    );
    check(
      b.domain === namespace &&
        b.category === o.category &&
        validateOriginalId(b, o) &&
        !(outgoing && b.localOnly),
      text.changed
    );
    const { stamp } = JSON.parse(String(o.metadata_json)) as Pick<DeliveryOriginalMetadata, "stamp">;
    refs.set(id, { source, object, version, locator, stamp, when: iso(Number(o.occurred_at)) });
    if (!sources.has(source)) sources.set(source, new Set());
    sources.get(source)!.add(object);
  }
  const coverage = (b: DeliveryBinding) => {
    const row = requireItem(
      driver
        .prepare("SELECT * FROM sources_cursor WHERE source_id=? AND domain=? AND collection_state='active'")
        .get<Record<string, unknown>>(b.source, namespace),
      text.gap
    );
    check(!outgoing || (row.access_tier === "full" && !b.localOnly), text.gap);
    const marker = JSON.parse(String(row.cursor_token || "{}")) as {
      fingerprint?: unknown;
      next?: unknown;
      at?: unknown;
    };
    const gaps = String(row.last_gap_note).split("\n").filter(Boolean);
    check(
      marker.fingerprint === b.fingerprint &&
        !marker.next &&
        typeof marker.at === "number" &&
        Number.isSafeInteger(marker.at) &&
        marker.at <= now &&
        marker.at > now - 30 * DELIVERY_DAY_MS &&
        (gaps.length
          ? Boolean(options?.allowsIsolatedNonTargetGaps?.(b, gaps, sources.get(b.source)))
          : row.last_synced_at === marker.at),
      text.gap
    );
  };
  checkDeliveryAccess(auth, [...sources.keys()], {
    locale,
    extraSupportedCategories: options?.extraSupportedCategories,
  });
  for (const source of sources.keys()) {
    coverage(requireItem(auth.bindings.find((b) => b.source === source)));
  }
  return { refs, owners, facts, coverage };
}

/**
 * Reconstruct and cryptographically seal an `ActionMaterial` solely from three stored
 * identifiers (`id`, `revision`, `proposal`) plus host SQLite state and authorization bindings.
 * Enforces CAS original/target version sealing, standalone recipient grounding, and Cc injection guards.
 */
export function actionMaterial(
  db: DeliverySqliteInput,
  auth: DeliveryAuthorization,
  item: DeliverySelection,
  now = Date.now(),
  options?: ActionMaterialOptions
): ActionMaterial {
  const locale = options?.locale ?? DEFAULT_LOCALE;
  const text = MATERIAL_TEXT[locale];
  const driver = ensureDeliverySqliteDriver(db);

  const work = driver
    .prepare(
      "SELECT c.*,w.item_kind,w.counterparty_id,w.title work_title,w.next_steps_json FROM work_cards c JOIN work_items w USING(work_id) WHERE c.card_id=? AND c.domain=w.domain AND c.work_revision=w.revision AND c.card_state IN ('prepared','open') AND w.progress_state IN ('open','acknowledged','in_progress')"
    )
    .get<Record<string, unknown>>(item.id);
  const card =
    work ??
    requireItem(
      driver
        .prepare(
          "SELECT * FROM work_cards WHERE card_id=? AND work_id IS NULL AND work_revision IS NULL AND card_state IN ('open','prepared')"
        )
        .get<Record<string, unknown>>(item.id),
      text.changed
    );
  const waitingFingerprint =
    work && options?.assertWaitingSatisfied
      ? options.assertWaitingSatisfied(
          driver,
          {
            work_id: String(work.work_id),
            domain: String(work.domain),
            next_steps_json: String(work.next_steps_json),
          },
          true
        )
      : undefined;
  const facets = JSON.parse(String(card.facets_json)) as DeliveryFacets;
  const matchedEvent = (facets.events ?? []).find(
    (ev) => ev.id === item.proposal && ev.targetCalendarId && (ev.revision ?? 1) === item.revision
  );
  if (matchedEvent?.targetCalendarId) {
    const calBinding = requireItem(
      auth.bindings.find(
        (b) =>
          b.category === "calendar" &&
          b.account === matchedEvent.targetCalendarId &&
          b.domain === String(card.domain)
      ),
      text.gap
    );
    check(!calBinding.localOnly, text.calendarReadOnly);
    checkDeliveryAccess(auth, [calBinding.source], {
      locale,
      extraSupportedCategories: options?.extraSupportedCategories,
    });
    check(
      safeLine(matchedEvent.title) &&
        Number.isFinite(matchedEvent.startAt) &&
        Number.isFinite(matchedEvent.endAt) &&
        matchedEvent.endAt > matchedEvent.startAt,
      text.calendarInvalid
    );
    const deps = JSON.parse(String(card.citations_json)) as DeliveryCitation[];
    const { refs, owners, facts } = actionInputs(
      driver,
      auth,
      String(card.domain),
      deps,
      false,
      now,
      options
    );
    const startIso = iso(matchedEvent.startAt);
    const endIso = iso(matchedEvent.endAt);
    const duplicateRisk = matchedEvent.conflict
      ? text.calendarOverlap(matchedEvent.conflict.title, matchedEvent.conflict.overlapMinutes)
      : undefined;
    const calendarWrite = {
      feedId: matchedEvent.targetCalendarId,
      calendarIdentifier: "",
      calendarTitle: calBinding.label,
      sourceTitle: matchedEvent.sourceLabel || text.calendarDefaultSource,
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
      `${text.calendarLabels.title}${calendarWrite.title}`,
      `${text.calendarLabels.time}${startIso} — ${endIso}${calendarWrite.timezone ? ` (${calendarWrite.timezone})` : ""}`,
      ...(calendarWrite.location ? [`${text.calendarLabels.location}${calendarWrite.location}`] : []),
      ...(calendarWrite.notes ? [`${text.calendarLabels.notes}${calendarWrite.notes}`] : []),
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
        syncNote: text.calendarSyncNote,
      },
    };
    check(
      [material.target, material.title, material.from, material.subject].every(safeLine) &&
        !hiddenDeliveryChars.test(material.risk + material.body),
      text.controlChars
    );
    check(
      !principalProhibitsChannel(auth.selection.rules, calBinding.account, calendarWrite.title, body, {
        channel: "calendar",
        principal: auth.selection.principal,
        productAliases: options?.productAliases,
      }),
      text.prohibitedOutbound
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
  check(products.length === 1 && products[0]!.revision === item.revision, text.changed);
  const product = products[0]!;
  check(!("deliveryAvailable" in product && product.deliveryAvailable === false), text.verifyLatest);
  const patch = "fileRef" in product;
  const resolveWorkStandaloneFollowUpTurn = () => {
    if (!work || patch || product.sourceRef !== "" || product.channel !== "email" || !product.recipient) {
      return undefined;
    }
    type WorkFollowUpMeta = {
      cardId?: string;
      productId?: string;
      revision?: number;
      channel?: string;
      recipient?: string;
      sourceRef?: string;
    };
    let fu: WorkFollowUpMeta | null = null;
    try {
      const parsedSteps = JSON.parse(String(work.next_steps_json || "{}")) as {
        outboundFollowUp?: WorkFollowUpMeta;
      };
      fu = parsedSteps.outboundFollowUp ?? null;
    } catch {
      fu = null;
    }
    if (
      !fu ||
      fu.channel !== "email" ||
      fu.sourceRef ||
      !fu.recipient ||
      mailAddress(fu.recipient).toLowerCase() !== mailAddress(product.recipient).toLowerCase()
    ) {
      return undefined;
    }
    const namespace = String(card.domain);
    const sender = requireItem(standaloneSender(auth, namespace), text.changed);
    const sent = requireItem(sentBindings(auth, sender)[0], text.sentScopeUnknown);
    checkDeliveryAccess(auth, [sender.source, sent.source], {
      locale,
      extraSupportedCategories: options?.extraSupportedCategories,
    });
    for (const b of [sender, sent]) {
      const row = requireItem(
        driver
          .prepare(
            `SELECT cursor_token FROM sources_cursor
             WHERE source_id=? AND category=? AND domain=? AND collection_state='active' AND access_tier='full'`
          )
          .get<{ cursor_token: unknown }>(b.source, b.category, namespace),
        text.changed
      );
      let tokenFingerprint: unknown;
      try {
        tokenFingerprint = (JSON.parse(String(row.cursor_token || "{}")) as { fingerprint?: unknown })
          .fingerprint;
      } catch {
        throw new Error(text.changed);
      }
      check(tokenFingerprint === b.fingerprint, text.changed);
    }
    return {
      proof: hash("outbound-followup", work.work_id, fu.cardId, fu.productId, fu.revision, fu.recipient),
      citations: JSON.parse(String(card.citations_json || "[]")) as DeliveryCitation[],
      sender,
      to: mailAddress(product.recipient),
    };
  };
  const turn = work
    ? resolveWorkStandaloneFollowUpTurn()
    : turnAuthority(driver, auth, card, product, { locale });
  const origin = patch ? product.fileRef : product.sourceRef;
  const attachmentIds = patch ? [] : (product.attachmentRefs ?? []);
  const deps: DeliveryCitation[] = turn
    ? [...turn.citations, ...(product.dependencies ?? [])]
    : (product.dependencies ?? (JSON.parse(String(card.citations_json)) as DeliveryCitation[]));
  const citations: DeliveryCitation[] = [
    ...(turn?.sender ? [] : [{ originalId: origin }]),
    ...attachmentIds.map((originalId) => ({ originalId })),
    ...deps,
  ];
  const { refs, owners, facts, coverage } = actionInputs(
    driver,
    auth,
    String(card.domain),
    turn ? [...new Map(citations.map((c) => [hash(c.originalId, c.factId), c])).values()] : citations,
    !patch,
    now,
    options
  );
  const target = turn?.sender
    ? undefined
    : requireItem(
        driver
          .prepare("SELECT * FROM originals WHERE original_id=? AND active=1")
          .get<Record<string, unknown>>(origin),
        text.changed
      );
  const binding =
    turn?.sender ??
    requireItem(
      auth.bindings.find((b) => b.source === refs.get(origin)?.source),
      text.changed
    );
  const {
    mail,
    dispatch,
    origin: sourceOrigin,
  } = JSON.parse(String(target?.metadata_json ?? "{}")) as DeliveryOriginalMetadata;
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
      patch ? "" : bodyWarning(product.bodyText, { locale }),
      disclosure(contentText, auth.selection.rules, !patch, { locale }),
    ]
      .map((s) => s.trim().replace(/\u3002+$/, ""))
      .filter(Boolean)
  ).join(text.riskJoin);
  const base = {
    item,
    title: String(card.title),
    risk,
    source: binding.source,
    origin: turn?.sender ? String(card.turn_id) : origin,
    grant: auth.revision,
    destination: turn?.sender
      ? hash("mailbox", binding.account, turn.to)
      : hash(binding.source, requireItem(refs.get(origin), text.changed).object),
    refs: [...refs.values()],
  };
  let material: Omit<ActionMaterial, "seal">;
  if (patch) {
    const ref = requireItem(refs.get(origin), text.changed);
    check(
      target &&
        binding.category === "workspace" &&
        ref.locator === ref.object &&
        !isAbsolute(ref.locator) &&
        safeLine(ref.locator) &&
        !ref.locator.split(/[\\/]/).some((p) => !p || p.startsWith(".")),
      text.changed
    );
    check(
      product.verified && product.preview && product.seal && /^[a-f0-9]{64}$/.test(product.seal),
      text.fileNotVerified
    );
    if (product.optionId || facets.advice?.options?.length) {
      check(
        product.optionId &&
          facets.chosenOptionId === product.optionId &&
          facets.advice?.options?.some((o) => o.id === product.optionId),
        text.chooseOptionFirst
      );
    }
    const office = /\.(?:xlsx|docx|pptx)$/i.test(ref.locator);
    check(
      office ||
        (/\.(?:md|mdx|txt|rst|csv|tsv|json|vmap)$/i.test(ref.locator) &&
          (product.intent.op === "replace_text" || product.intent.op === "replace_hunks")),
      text.changed
    );
    if (!office && product.intent.op === "replace_text") {
      check(product.preview === "− " + product.intent.before + "\n+ " + product.intent.after, text.changed);
    }
    if (!office && product.intent.op === "replace_hunks") {
      check(product.preview === formatTextHunksPreview(product.intent.hunks), text.changed);
    }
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
    const body = product.bodyText;
    const subject = product.subject;
    check(
      (turn?.sender || (target && target.origin_class !== "owner" && target.origin_class !== "system")) &&
        body.trim() &&
        body.length <= 30000 &&
        !/\r(?!\n)/.test(body) &&
        !hiddenDeliveryChars.test(body) &&
        Buffer.from(body).toString() === body &&
        safeLine(subject) &&
        Buffer.byteLength(subject) <= 680,
      text.checkEnvelope
    );
    check(!auth.selection.blockOutbound, text.outboundBlocked);
    if (product.channel === "plugin") {
      const ref = requireItem(refs.get(origin), text.changed);
      check(
        (binding.category === "cli" || binding.category === "mcp") &&
          dispatch &&
          !attachmentIds.length &&
          !product.cc?.length &&
          safeLine(dispatch.pluginId) &&
          safeLine(dispatch.actionName),
        text.pluginMissing
      );
      const baseParams = dispatch.params ?? {};
      const params: Record<string, string | number | boolean> = {
        ...baseParams,
        ...(product.taskMeta?.assignee?.trim() ? { assignee: product.taskMeta.assignee.trim() } : {}),
        ...(product.taskMeta?.dueAt?.trim() ? { dueAt: product.taskMeta.dueAt.trim() } : {}),
        ...(product.taskMeta?.tasklist?.trim() ? { tasklist: product.taskMeta.tasklist.trim() } : {}),
      };
      const label = dispatch.targetLabel || ref.locator;
      check(!product.recipient || product.recipient === label, text.pluginRecipientMismatch);
      const isTaskAction = dispatch.actionName === "create_task" || dispatch.actionName === "create_todo";
      const pluginActionLabel =
        dispatch.actionName === "create_task"
          ? text.pluginLabels.create_task
          : dispatch.actionName === "create_todo"
            ? text.pluginLabels.create_todo
            : dispatch.actionName === "send_group_message"
              ? text.pluginLabels.send_group_message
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
      const from = binding.account;
      const to = turn?.to ?? String(target?.actor_id);
      check(
        product.channel === "email" &&
          binding.category === "mail" &&
          (turn?.sender || (mail && !mail.sentBySelf)) &&
          mailbox(from) &&
          mailbox(to) &&
          to.toLowerCase() !== from.toLowerCase() &&
          (!product.recipient ||
            mailAddress(product.recipient).toLowerCase() === mailAddress(to).toLowerCase()),
        text.changed
      );
      const cc = normalizeAndValidateCc(product.cc ?? [], {
        from,
        to: [to],
        normalize: mailAddress,
        locale,
      });
      const matches = sentBindings(auth, binding);
      check(matches.length === 1, text.sentScopeUnknown);
      const sentSource = matches[0]!.source;
      checkDeliveryAccess(auth, [sentSource], {
        locale,
        extraSupportedCategories: options?.extraSupportedCategories,
      });
      if (!turn?.sender) coverage(matches[0]!);
      check(
        attachmentIds.length <= 4 && unique(attachmentIds).length === attachmentIds.length,
        text.checkAttachments
      );
      const attachments = attachmentIds.map((id) => {
        const source = requireItem(refs.get(id), text.changed);
        check(
          auth.bindings.some((b) => b.source === source.source && b.category === "workspace") &&
            source.object === source.locator &&
            safeLine(source.locator) &&
            safeLine(basename(source.locator)),
          text.changed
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
          text.changed
        );
        const sent = driver
          .prepare(
            "SELECT external_object,version_stamp FROM originals WHERE active=1 AND source_id=? AND json_extract(metadata_json,'$.mail.replyTo')=? ORDER BY external_object LIMIT 33"
          )
          .all<{ external_object: unknown; version_stamp: unknown }>(sentSource, mail.message);
        check(sent.length <= 32, text.gap);
        const condition =
          work && (JSON.parse(String(card.next_steps_json)) as { condition?: unknown }).condition;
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
                  requireItem(refs.get(origin), text.changed).object
                )
              : hash(
                  "standalone-mail",
                  from,
                  to,
                  binding.source,
                  requireItem(refs.get(origin), text.changed).object
                ),
          output: hash("mail-standalone", from, [to], cc, subject, body),
          standaloneMail: { to: [to], ...(cc.length ? { cc } : {}), sentSource },
        };
      }
      for (const recipientAddr of [to, ...cc]) {
        check(
          !principalProhibitsChannel(auth.selection.rules, recipientAddr, subject, body, {
            channel: "email",
            principal: auth.selection.principal,
            productAliases: options?.productAliases,
          }),
          text.prohibitedOutbound
        );
      }
    }
    if (product.channel === "plugin") {
      check(
        !principalProhibitsChannel(auth.selection.rules, material.target, subject, body, {
          channel: "plugin",
          principal: auth.selection.principal,
          productAliases: options?.productAliases,
        }),
        text.prohibitedOutbound
      );
    }
  }
  check(
    [material.target, material.title, material.from, material.subject].every(safeLine) &&
      !hiddenDeliveryChars.test(risk + material.body),
    text.controlChars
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
