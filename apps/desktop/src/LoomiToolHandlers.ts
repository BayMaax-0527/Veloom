import type { ApiToolDefinition } from "@veloom/acp-gateway";
import { check } from "@veloom/context-loom/core/Contracts";
import { type Presentation, presentation } from "@veloom/context-loom/lite/ConversationProducts";
import {
  collectRefs,
  type Context,
  shownFactByRef,
  shownOriginalByRef,
  shownWorkByRef,
} from "@veloom/context-loom/lite/LoomDecisions";
import type { LoomEvidenceScope } from "@veloom/context-loom/lite/LoomEvidenceScope";
import type { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { buildPreMeetingBrief, listUpcomingMeetings } from "@veloom/context-loom/lite/LoomPreMeetingBrief";
import {
  buildPreMeetingSurfaceSpec,
  synthesizePreMeetingBriefFallback,
} from "@veloom/context-loom/lite/LoomPreMeetingPush";
import type { LiteSearchDetailedResult } from "@veloom/context-loom/lite/LoomSearch";
import {
  type Card,
  type Fact,
  inputWork,
  type LiteIO,
  original,
  parse,
  permitted,
  refsOf,
} from "@veloom/context-loom/lite/LoomWork";
import type { LiteCitation, LiteFacets } from "@veloom/shared/LoomLite.js";
import {
  LOOM_SEARCH_TOOL_NAME,
  LOOM_WATCH_TOOL_NAME,
  LOOM_WORK_TOOL_NAME,
  LOOMI_PRESENT_TOOL_NAME,
  LOOMI_SETTINGS_TOOL_NAME,
  type LoomiSettingsAction,
  type LoomToolCall,
  loomSearchInputSchema,
  loomSearchToolDescriptor,
  loomiSettingsToolDescriptor,
  normalizePresentPayload,
  parseLoomiSettingsToolInput,
  presentToolDescriptor,
  serializeLoomSearchInputToCanonicalQuery,
} from "@veloom/shared/LoomTools.js";
import type { BuiltinToolSuiteId } from "./BuiltinToolCatalog.js";
import type { ChatInput } from "./LoomiRuns.js";
import type { LiveSessionEntry, MainRuntime } from "./MainRuntime.js";
import { isExternalLoomOriginal } from "./TurnTaintGuard.js";

export type LoomiAcpForegroundHooks = NonNullable<LiveSessionEntry["foregroundHooks"]> & {
  present?: (args: unknown) => Promise<{ ok: boolean; outputText: string; isError?: boolean }>;
  settings?: (args: unknown) => Promise<{ ok: boolean; outputText: string; isError?: boolean }>;
};

export const LOOMI_TOOL_STATUS: Record<string, string> = {
  veloom_read_document: "正在读取材料",
  read_project_file: "正在读取文件",
  search_project_files: "正在检索项目",
  web_search: "正在搜索公开网页",
  web_fetch: "正在查阅网页",
  veloom_run_command: "正在执行命令",
  veloom_loom_search: "正在查阅记忆",
  veloom_loom_work: "正在核对进展",
  veloom_present: "正在整理成果",
  veloom_loomi_settings: "正在核对设置变更",
  veloom_generate_docx: "正在撰写文档",
  veloom_generate_xlsx: "正在生成表格",
  veloom_generate_pptx: "正在制作演示文稿",
  veloom_edit_xlsx: "正在修订表格",
  veloom_edit_docx: "正在修订文档",
  edit_project_file: "正在修改文件",
  write_project_file: "正在写入文件",
  veloom_read_skill: "正在查阅技能",
  veloom_read_pdf: "正在读取 PDF",
};

const fallbackLoomiSuites = new WeakMap<MainRuntime, Map<string, Set<BuiltinToolSuiteId>>>();

export function getLoomiPersistedSuites(rt: MainRuntime, poolSessionKey: string): Set<BuiltinToolSuiteId> {
  const suiteStore: Pick<
    Map<string, Set<BuiltinToolSuiteId>>,
    "get" | "set"
  > = rt.activatedBuiltinToolSuites ??
  fallbackLoomiSuites.get(rt) ??
  (() => {
    const m = new Map<string, Set<BuiltinToolSuiteId>>();
    fallbackLoomiSuites.set(rt, m);
    return m;
  })();
  let suites = suiteStore.get(poolSessionKey);
  if (!suites) {
    suites = new Set<BuiltinToolSuiteId>(["office"]);
    suiteStore.set(poolSessionKey, suites);
  }
  return suites;
}

export function createLoomiAcpForegroundHooks(params: {
  base: NonNullable<LiveSessionEntry["foregroundHooks"]>;
  verify: () => Promise<void>;
  onStatus: (label: string) => void;
  present: (args: unknown) => LoomiPresentOutcome;
  stageSettings: (args: unknown) => LoomiSettingsOutcome;
  onPresent: (p: Presentation) => void;
  onSetting: (s: LoomiSettingsAction) => void;
  attachUpdate: (output: string) => string;
}): LoomiAcpForegroundHooks {
  return {
    ...params.base,
    present: async (args: unknown) => {
      await params.verify();
      params.onStatus(LOOMI_TOOL_STATUS[LOOMI_PRESENT_TOOL_NAME] ?? "正在整理成果");
      const res = params.present(args);
      if (!res.ok) return { ok: false, isError: true, outputText: res.outputText };
      params.onPresent(res.presentation);
      return { ok: true, outputText: params.attachUpdate(res.outputText) };
    },
    settings: async (args: unknown) => {
      await params.verify();
      params.onStatus(LOOMI_TOOL_STATUS[LOOMI_SETTINGS_TOOL_NAME] ?? "正在核对设置变更");
      const res = params.stageSettings(args);
      if (!res.ok) return { ok: false, isError: true, outputText: res.outputText };
      params.onSetting(res.setting);
      return { ok: true, outputText: params.attachUpdate(res.outputText) };
    },
  };
}

export function productContext(f: LiteFacets): Record<string, unknown> {
  return {
    tables: f.tables,
    artifacts: f.artifacts,
    events: f.events,
    advice: f.advice,
    sensitive: f.sensitive,
    replyDrafts: f.replyDrafts?.map(({ id, recipient, subject, bodyText, revision, edited }) => ({
      id,
      recipient,
      subject,
      bodyText,
      revision,
      edited,
    })),
    filePlans: f.filePlans?.map(({ id, title, revision, preview, edited }) => ({
      id,
      title,
      revision,
      preview,
      edited,
    })),
  };
}

export const loomSearchTool: ApiToolDefinition = {
  name: loomSearchToolDescriptor.name,
  description: loomSearchToolDescriptor.description,
  kind: "search",
  concurrencySafe: true,
  inputSchema: loomSearchToolDescriptor.inputSchema,
};

export const loomWorkTool: ApiToolDefinition = {
  name: LOOM_WORK_TOOL_NAME,
  description: "查看本项目或当前域获准的最新工作进展与未完成工作，可用 query 筛选。",
  kind: "search",
  concurrencySafe: true,
  inputSchema: {
    type: "object",
    properties: { query: { type: "string", maxLength: 500 } },
    additionalProperties: false,
  },
};

export const loomWatchTool: ApiToolDefinition = {
  name: LOOM_WATCH_TOOL_NAME,
  description: "仅在用户明确要求持续关注时登记关注，query 为关注条件。需本人确认，不能发送或写文件。",
  kind: "search",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string", maxLength: 500 } },
    required: ["query"],
    additionalProperties: false,
  },
};

export const loomiSettingsTool: ApiToolDefinition = {
  name: loomiSettingsToolDescriptor.name,
  description: loomiSettingsToolDescriptor.description,
  kind: "other",
  inputSchema: loomiSettingsToolDescriptor.inputSchema,
};

export const presentTool: ApiToolDefinition = {
  name: presentToolDescriptor.name,
  description: presentToolDescriptor.description,
  kind: "other",
  inputSchema: presentToolDescriptor.inputSchema,
};

export function buildLoomiDirectTools(options: {
  standalone: boolean;
  readOnly?: boolean;
}): ApiToolDefinition[] {
  const tools: ApiToolDefinition[] = [loomSearchTool, loomWorkTool];
  if (!options.readOnly) tools.push(loomWatchTool);
  if (options.standalone) tools.push(loomiSettingsTool);
  tools.push(presentTool);
  return tools;
}

export function isLoomiControlOnlyToolName(raw?: string | null): boolean {
  if (!raw) return false;
  const lower = raw.trim().toLowerCase();
  if (!lower) return false;
  for (const target of [LOOMI_PRESENT_TOOL_NAME, LOOMI_SETTINGS_TOOL_NAME]) {
    if (
      lower === target ||
      lower.endsWith(`__${target}`) ||
      lower.endsWith(`/${target}`) ||
      lower.endsWith(`:${target}`) ||
      lower.endsWith(`.${target}`)
    ) {
      return true;
    }
  }
  return false;
}

export function isLoomiControlOnlyToolCall(toolCall: { name?: string; title?: string }): boolean {
  return isLoomiControlOnlyToolName(toolCall.name) || isLoomiControlOnlyToolName(toolCall.title);
}

export interface LoomiToolExecOutcome {
  outputText: string;
  hasExternalOriginals: boolean;
  isError?: boolean;
}

export type LoomiPresentOutcome =
  | { ok: true; presentation: Presentation; outputText: string; isError?: false }
  | { ok: false; isError: true; outputText: string };

export type LoomiSettingsOutcome =
  | { ok: true; setting: LoomiSettingsAction; outputText: string; isError?: false }
  | { ok: false; isError: true; outputText: string };

export interface LoomiToolHandlerDeps {
  db: LoomLiteDb["db"];
  domain: Context["domain"];
  ctx: Context;
  io: LiteIO;
  r: ChatInput;
  evidenceScope: LoomEvidenceScope;
  cachedSearch: (query: string, limit: number) => LiteSearchDetailedResult;
  products: (term: string) => Array<{ card: string; title: string; at: string }>;
  cards: Map<string, Card>;
  focus: LiteFacets | undefined;
  previous: Card | undefined;
  managedWorkspace?: string;
  isCloudModel: boolean;
  standalone: boolean;
  sources: LiteCitation[];
  onLocalOnlyTainted: () => void;
  onSelectCard: (card: Card) => void;
}

export function createLoomiToolHandlers(deps: LoomiToolHandlerDeps) {
  const {
    db,
    domain,
    ctx,
    io,
    r,
    evidenceScope,
    cachedSearch,
    products,
    cards,
    focus,
    previous,
    managedWorkspace,
    isCloudModel,
    standalone,
    sources,
    onLocalOnlyTainted,
    onSelectCard,
  } = deps;

  async function executeLoomSearch(input: unknown): Promise<LoomiToolExecOutcome> {
    io.signal?.throwIfAborted();
    let canonicalQuery: string;
    if (typeof input === "string") {
      canonicalQuery = serializeLoomSearchInputToCanonicalQuery(input);
    } else {
      const parsed = loomSearchInputSchema.safeParse(input);
      if (!parsed.success) {
        const detail = parsed.error.issues
          .slice(0, 3)
          .map((i) => `${i.path.join(".") || "query"}: ${i.message}`)
          .join("；");
        return { isError: true, outputText: `检索参数无效：${detail}`, hasExternalOriginals: false };
      }
      canonicalQuery = serializeLoomSearchInputToCanonicalQuery(parsed.data);
    }
    let hasExternalOriginals = false;
    let lookup: {
      mode?: string;
      meetingBriefQuery?: string;
      text?: string;
      calendarFrom?: string;
      calendarUntil?: string;
      productSearch?: string;
      card?: string;
      original?: string;
    } = {};
    try {
      const data = JSON.parse(canonicalQuery);
      if (data && typeof data === "object" && !Array.isArray(data)) lookup = data;
    } catch {
      /* Free text query. */
    }

    if (lookup.mode === "meeting_brief" || typeof lookup.meetingBriefQuery === "string") {
      const queryText = (lookup.meetingBriefQuery || lookup.text || "").trim();
      const nextMeeting = queryText
        ? undefined
        : listUpcomingMeetings(db, domain, io.now, {
            leadMs: 24 * 60 * 60_000,
            graceMs: 15 * 60_000,
            external: isCloudModel,
          })[0];
      const brief = buildPreMeetingBrief(
        { db },
        {
          domain,
          meetingOriginalId: nextMeeting?.originalId,
          personQuery: queryText || undefined,
          external: isCloudModel,
          now: io.now,
        }
      );

      const registerOriginalRef = (origId: string): string | undefined => {
        const item = original(db, origId, domain, isCloudModel);
        if (!item?.active) return undefined;
        if (!isCloudModel && !original(db, item.original_id, domain, true)) onLocalOnlyTainted();
        let index = ctx.os.findIndex((o) => o.original_id === item.original_id);
        if (index < 0) index = ctx.os.push(item) - 1;
        const refId = `O${index + 1}`;
        const preview = item.raw_text.slice(0, 1200);
        evidenceScope.markOriginalShown(refId, index, item, preview);
        if (!sources.some((s) => s.originalId === item.original_id)) {
          sources.push({ originalId: item.original_id });
        }
        if (isExternalLoomOriginal(item)) hasExternalOriginals = true;
        return refId;
      };

      const meetingRefId = brief.meeting ? registerOriginalRef(brief.meeting.originalId) : undefined;
      const origRefMap = new Map<string, string>();
      for (const o of brief.recentOriginals) {
        const refId = registerOriginalRef(o.originalId);
        if (refId) origRefMap.set(o.originalId, refId);
      }

      if (!isCloudModel) {
        const checkFactRow = db.prepare("SELECT domain, citations_json FROM narrative_facts WHERE fact_id=?");
        for (const f of [...brief.ownCommitments, ...brief.applicableConstraints]) {
          const row = checkFactRow.get(f.id) as
            | { domain: Context["domain"]; citations_json: string }
            | undefined;
          if (row && !permitted(db, row, true)) onLocalOnlyTainted();
        }
        const checkWorkRow = db.prepare("SELECT domain, citations_json FROM work_items WHERE work_id=?");
        for (const w of [...brief.openTodos, ...brief.awaitingOthers]) {
          const row = checkWorkRow.get(w.id) as
            | { domain: Context["domain"]; citations_json: string }
            | undefined;
          if (row && !permitted(db, row, true)) onLocalOnlyTainted();
        }
      }

      const fallbackSynthesis = synthesizePreMeetingBriefFallback(brief, io.now);
      const suggestedSurface = buildPreMeetingSurfaceSpec(brief, fallbackSynthesis, io.now);
      return {
        outputText: JSON.stringify({
          mode: "meeting_brief",
          domain: brief.domain,
          query: brief.query,
          ...(brief.meeting
            ? {
                meeting: {
                  title: brief.meeting.title,
                  startAt: new Date(brief.meeting.startAt).toISOString(),
                  endAt: new Date(brief.meeting.endAt).toISOString(),
                  ...(brief.meeting.location ? { location: brief.meeting.location } : {}),
                  ...(brief.meeting.organizer ? { organizer: brief.meeting.organizer } : {}),
                  attendees: brief.meeting.attendees,
                  ...(meetingRefId ? { refId: meetingRefId } : {}),
                },
              }
            : {}),
          openTodos: brief.openTodos.map((w) => ({
            title: w.title,
            progress: w.progress,
            ...(w.dueLabel ? { dueLabel: w.dueLabel } : {}),
            ...(w.note ? { note: w.note } : {}),
            ...(w.waitingLabel ? { waitingLabel: w.waitingLabel } : {}),
          })),
          awaitingOthers: brief.awaitingOthers.map((w) => ({
            title: w.title,
            progress: w.progress,
            ...(w.dueLabel ? { dueLabel: w.dueLabel } : {}),
            ...(w.note ? { note: w.note } : {}),
            ...(w.waitingLabel ? { waitingLabel: w.waitingLabel } : {}),
          })),
          ownCommitments: brief.ownCommitments.map((f) => ({
            text: f.text,
            ownerCorrection: Boolean(f.ownerCorrection),
          })),
          applicableConstraints: brief.applicableConstraints.map((f) => ({
            factKind: f.factKind,
            text: f.text,
            ...(f.scopeTarget ? { scopeTarget: f.scopeTarget } : {}),
          })),
          recentOriginals: brief.recentOriginals.map((o) => ({
            ...(origRefMap.has(o.originalId) ? { refId: origRefMap.get(o.originalId) } : {}),
            title: o.title,
            locator: o.locator,
            ...(o.at ? { at: new Date(o.at).toISOString() } : {}),
            text: o.text,
          })),
          ...(brief.ambiguousAliases.length ? { ambiguousAliases: brief.ambiguousAliases } : {}),
          ...(brief.coverageNote ? { coverageNote: brief.coverageNote } : {}),
          suggestedSurface,
        }),
        hasExternalOriginals,
      };
    }

    if (typeof lookup.calendarFrom === "string" && typeof lookup.calendarUntil === "string") {
      const hasOffset = (value: string) => /(?:Z|[+-]\d{2}:\d{2})$/i.test(value.trim());
      const start = Date.parse(lookup.calendarFrom);
      const end = Date.parse(lookup.calendarUntil);
      if (!hasOffset(lookup.calendarFrom) || !hasOffset(lookup.calendarUntil) || !(start < end)) {
        return { outputText: "请提供有效的日程查询起止时间和时区", hasExternalOriginals: false };
      }
      const entries = db
        .prepare(`SELECT o.original_id,json_extract(o.metadata_json,'$.calendar') AS event
        FROM originals o JOIN sources_cursor s USING(source_id)
        WHERE o.domain=? AND s.domain=o.domain AND o.active=1 AND s.collection_state='active'
        AND s.category='calendar' AND (?=0 OR s.access_tier='full') AND json_type(o.metadata_json,'$.calendar')='object'
        ORDER BY json_extract(o.metadata_json,'$.calendar.start')`)
        .all(domain, Number(isCloudModel));
      const MAX_CALENDAR_EVENTS = 40;
      const MAX_CALENDAR_ITEM_CHARS = 1200;
      let truncated = false;
      const events: Array<{
        id: string;
        text: string;
        start: unknown;
        endExclusive: unknown;
        allDay: unknown;
      }> = [];
      for (const row of entries) {
        const c = JSON.parse(String(row.event));
        const at = Date.parse(c.start);
        const until = Date.parse(c.end);
        if (c.cancelled || !(at < end && (until > start || at >= start))) continue;
        const item = original(db, String(row.original_id), domain, isCloudModel);
        if (!item?.active) continue;
        if (!original(db, item.original_id, domain, true)) onLocalOnlyTainted();
        if (events.length >= MAX_CALENDAR_EVENTS) {
          truncated = true;
          break;
        }
        let index = ctx.os.findIndex((o) => o.original_id === item.original_id);
        if (index < 0) index = ctx.os.push(item) - 1;
        const rawText = item.raw_text ?? "";
        const text =
          rawText.length > MAX_CALENDAR_ITEM_CHARS
            ? `${rawText.slice(0, MAX_CALENDAR_ITEM_CHARS)}…`
            : rawText;
        const refId = `O${index + 1}`;
        evidenceScope.markOriginalShown(refId, index, item, text);
        if (isExternalLoomOriginal(item)) hasExternalOriginals = true;
        events.push({
          id: refId,
          text,
          start: c.start,
          endExclusive: c.end,
          allDay: c.allDay,
        });
      }
      return {
        outputText: JSON.stringify({
          scope: "当前范围已导入且获授权的日历",
          from: lookup.calendarFrom,
          until: lookup.calendarUntil,
          ...(truncated ? { truncated: true } : {}),
          events,
        }),
        hasExternalOriginals,
      };
    }

    if (typeof lookup.productSearch === "string") {
      return { outputText: JSON.stringify(products(lookup.productSearch)), hasExternalOriginals: false };
    }

    if (lookup.card) {
      const card = cards.get(lookup.card);
      check(card && permitted(db, card, isCloudModel), "该成果不可用");
      if (!permitted(db, card, true)) onLocalOnlyTainted();
      const other = parse<LiteFacets>(card.facets_json);
      check(
        !other.execution?.projectId ||
          other.execution.projectId === (focus?.execution?.projectId ?? r.projectId),
        "请从原项目成果继续"
      );
      if (!previous && (!other.execution?.workspace || other.execution.workspace === managedWorkspace)) {
        onSelectCard(card);
      }
      sources.push(...refsOf(card));
      return { outputText: JSON.stringify(productContext(other)), hasExternalOriginals: false };
    }

    if (lookup.original) {
      const o = shownOriginalByRef(ctx, lookup.original);
      check(original(db, o.original_id, domain, isCloudModel)?.active, "当前原件不可用");
      if (!original(db, o.original_id, domain, true)) onLocalOnlyTainted();
      sources.push({ originalId: o.original_id });
      const [fresh] = (await io.lookup?.([o.original_id])) ?? [];
      const fullText = fresh?.text ?? o.raw_text;
      const idx = ctx.os.findIndex((row) => row.original_id === o.original_id);
      if (idx >= 0) evidenceScope.markOriginalShown(lookup.original, idx, o, fullText);
      if (isExternalLoomOriginal(o)) hasExternalOriginals = true;
      return {
        outputText: JSON.stringify({ id: lookup.original, text: fullText, gap: fresh?.gap }),
        hasExternalOriginals,
      };
    }

    const result = cachedSearch(canonicalQuery, 12);
    if (result.error)
      return { outputText: JSON.stringify({ error: result.error }), hasExternalOriginals: false };
    if (result.overview) {
      return { outputText: JSON.stringify(result.overview), hasExternalOriginals: false };
    }
    const items = result.hits.map((hit) => {
      const fact = hit.kind === "fact";
      if (fact && !ctx.facts.some((f) => f.fact_id === hit.id)) {
        const f = db.prepare("SELECT * FROM narrative_facts WHERE fact_id=?").get(hit.id) as unknown as
          | Fact
          | undefined;
        if (f && permitted(db, f, isCloudModel)) {
          if (!permitted(db, f, true)) onLocalOnlyTainted();
          ctx.facts.push(f);
        }
      }
      if (!fact && !ctx.os.some((o) => o.original_id === hit.id)) {
        const o = original(db, hit.id, domain, isCloudModel);
        if (o && (o.active || result.structured)) {
          if (!original(db, hit.id, domain, true)) onLocalOnlyTainted();
          ctx.os.push(o);
        }
      }
      const index = fact
        ? ctx.facts.findIndex((f) => f.fact_id === hit.id)
        : ctx.os.findIndex((o) => o.original_id === hit.id);
      const refId = index < 0 ? undefined : (fact ? "F" : "O") + (index + 1);
      if (refId && index >= 0) {
        if (fact) {
          evidenceScope.markFactShown(refId, index, ctx.facts[index]!);
        } else {
          const origRow = ctx.os[index]!;
          evidenceScope.markOriginalShown(refId, index, origRow, hit.text);
          if (isExternalLoomOriginal(origRow)) hasExternalOriginals = true;
        }
      }
      return {
        id: refId,
        kind: hit.kind,
        title: hit.title,
        at: hit.at,
        text: hit.text,
        ...(hit.associationReason ? { association: hit.associationReason } : {}),
        ...(hit.matchedExpansionOnly ? { matchedByExpansion: true } : {}),
      };
    });
    const outputText = result.structured
      ? JSON.stringify({ items, coverage: result.coverage, truncated: result.truncated })
      : JSON.stringify(items);
    return { outputText, hasExternalOriginals };
  }

  async function executeLoomTool(name: string, args: Record<string, unknown>): Promise<LoomiToolExecOutcome> {
    io.signal?.throwIfAborted();
    if (name === LOOM_WORK_TOOL_NAME) {
      const allWorkRefMap = new Map(ctx.works.map((w, i) => [w.work_id, `W${i + 1}`]));
      const outputText = JSON.stringify(
        ctx.works.map((w, i) => {
          const refId = `W${i + 1}`;
          evidenceScope.markWorkShown(refId, i, w);
          return inputWork(w, refId, allWorkRefMap);
        })
      );
      return { outputText, hasExternalOriginals: false };
    }
    if (name === LOOM_WATCH_TOOL_NAME) {
      return {
        outputText: "请在本轮结果中提交本人明确要求的 standing_watch 及 O1 依据。",
        hasExternalOriginals: false,
      };
    }
    check(name === LOOM_SEARCH_TOOL_NAME, "未知工具");
    return executeLoomSearch(args);
  }

  const loom: LoomToolCall = async (name: string, query: string) => {
    const res = await executeLoomTool(name, { query });
    return res.outputText;
  };

  function validate(data: unknown): Presentation {
    const normalized = normalizePresentPayload(data);
    const output = presentation.parse(normalized);
    collectRefs(ctx, output.citations, output.factRefs);
    for (const op of output.workOps) {
      check(
        op.citations.some((c) => c.originalId === "O1"),
        "请提供本人当前明确指令的 O1 依据"
      );
      collectRefs(ctx, op.citations, op.factRefs ?? []);
      if (op.existingWorkId) shownWorkByRef(ctx, op.existingWorkId);
      if (op.waitingOnWorkId) shownWorkByRef(ctx, op.waitingOnWorkId);
      if (op.counterpartyRef) shownOriginalByRef(ctx, op.counterpartyRef);
      if (op.fileRef) shownOriginalByRef(ctx, op.fileRef);
      if (op.watch?.originalId) shownOriginalByRef(ctx, op.watch.originalId);
    }
    for (const op of output.memoryOps) {
      check(
        op.citations.some((c) => c.originalId === "O1"),
        "请提供本人当前明确指令的 O1 依据"
      );
      collectRefs(ctx, op.citations);
      if (op.previousFactId) shownFactByRef(ctx, op.previousFactId);
    }
    return output;
  }

  function executePresent(args: unknown): LoomiPresentOutcome {
    try {
      const parsed = validate(args);
      return {
        ok: true,
        presentation: parsed,
        outputText: "已暂存。请简短总结，不要重复列出成果。尚未执行任何交付或外发。",
      };
    } catch (error) {
      return {
        ok: false,
        isError: true,
        outputText: error instanceof Error ? error.message : "成果格式无效",
      };
    }
  }

  function executeSettings(args: unknown): LoomiSettingsOutcome {
    if (!standalone) {
      return {
        ok: false,
        isError: true,
        outputText: "请单独告诉我需要调整的设置。本次没有改动设置。",
      };
    }
    const parsed = parseLoomiSettingsToolInput(args);
    if (!parsed.success) {
      return { ok: false, isError: true, outputText: parsed.error };
    }
    return {
      ok: true,
      setting: parsed.data,
      outputText: "设置变更提案已暂存，将交由本机独立核验并直接回复用户。请勿重复修改或声称已生效。",
    };
  }

  return {
    executeLoomSearch,
    executeLoomTool,
    loom,
    validate,
    executePresent,
    executeSettings,
  };
}
