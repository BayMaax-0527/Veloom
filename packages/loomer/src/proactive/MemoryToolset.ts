import { randomUUID } from "node:crypto";
import { z } from "zod";
import { DEFAULT_LOCALE, type LocaleCode, toStandardToolJsonSchema } from "../ldce/Index.js";
import { calendarIntersectsWindow, isVisible, searchMemoryDetailed } from "../memory/Index.js";
import { type Namespace, normalizeNamespace, type OriginalRow } from "../storage/MemoryPrimitives.js";
import type { SyncSqliteDriver } from "../storage/SyncSqliteDriver.js";
import {
  computeNextCheckAt,
  type WorkCardRow,
  type WorkItemRow,
  type WorkSteps,
} from "./WorkSchemaExtension.js";

const isoDateTimeOffset = z.iso.datetime({ offset: true });

export const proactiveSearchTimeSchema = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("events"),
    from: isoDateTimeOffset,
    until: isoDateTimeOffset,
  }),
  z.strictObject({
    mode: z.literal("effective"),
    at: isoDateTimeOffset,
  }),
  z.strictObject({
    mode: z.literal("asKnown"),
    at: isoDateTimeOffset,
    knownAt: isoDateTimeOffset,
  }),
]);

export const proactiveSearchInputSchema = z.object({
  mode: z.enum(["search", "overview", "calendar", "products", "card", "original"]).optional(),
  query: z.string().trim().max(500).optional(),
  text: z.string().trim().max(256).optional(),
  terms: z.array(z.string().trim().min(1).max(32)).max(5).optional(),
  time: proactiveSearchTimeSchema.optional(),
  calendarFrom: isoDateTimeOffset.optional(),
  calendarUntil: isoDateTimeOffset.optional(),
  topic: z.string().trim().max(128).optional(),
  productSearch: z.string().trim().max(200).optional(),
  card: z.string().trim().min(1).max(128).optional(),
  original: z.string().trim().min(1).max(128).optional(),
  detail: z.enum(["brief", "overview"]).optional(),
  related: z.boolean().optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

export type ProactiveSearchInput = z.infer<typeof proactiveSearchInputSchema>;

/**
 * Pure serializer converting strongly-typed structured search arguments into
 * the canonical query string consumed by `@loomer/core/memory`'s `parseMemorySearchQuery`.
 */
export function serializeSearchInputToCanonicalQuery(input: ProactiveSearchInput | string): string {
  if (typeof input === "string") return input.trim();

  if (
    input.mode === "calendar" ||
    typeof input.calendarFrom === "string" ||
    typeof input.calendarUntil === "string"
  ) {
    return JSON.stringify({
      calendarFrom: input.calendarFrom ?? "",
      calendarUntil: input.calendarUntil ?? "",
    });
  }

  if (input.mode === "card" || (typeof input.card === "string" && input.card.trim())) {
    return JSON.stringify({ card: (input.card ?? "").trim() });
  }

  if (input.mode === "original" || (typeof input.original === "string" && input.original.trim())) {
    return JSON.stringify({ original: (input.original ?? "").trim() });
  }

  if (input.mode === "products" || typeof input.productSearch === "string") {
    return JSON.stringify({ productSearch: input.productSearch ?? "" });
  }

  const trimmedText = input.text?.trim() || undefined;
  const trimmedTerms = input.terms?.map((s) => s.trim()).filter(Boolean);
  const trimmedTopic = input.topic?.trim() || undefined;
  const hasStructuredV1Fields =
    input.mode === "overview" ||
    Boolean(trimmedTerms?.length) ||
    Boolean(input.time) ||
    Boolean(trimmedTopic) ||
    input.detail !== undefined ||
    input.related !== undefined;

  if (hasStructuredV1Fields) {
    const fallbackText =
      !trimmedText && input.query && !input.query.trim().startsWith("{") ? input.query.trim() : undefined;
    const resolvedText = trimmedText ?? fallbackText;
    const needsOverviewFlag =
      input.mode === "overview" ||
      (!resolvedText && !(trimmedTerms && trimmedTerms.length > 0) && !input.time);
    const payload: Record<string, unknown> = { v: 1 };
    if (resolvedText) payload.text = resolvedText;
    if (trimmedTerms?.length) payload.terms = trimmedTerms;
    if (input.time) payload.time = input.time;
    if (trimmedTopic) payload.topic = trimmedTopic;
    if (input.detail) payload.detail = input.detail;
    if (needsOverviewFlag) payload.overview = true;
    if (input.related !== undefined) payload.related = input.related;
    return JSON.stringify(payload);
  }

  if (trimmedText) return trimmedText;
  if (typeof input.query === "string") return input.query.trim();
  return "";
}

export const stagedTableCellSchema = z.union([z.string(), z.number().finite()]);
export const stagedTableColumnSchema = z.object({
  key: z.string().trim().min(1),
  label: z.string().trim().min(1),
  align: z.enum(["left", "right"]).optional(),
});

export const stagedTableWireSchema = z
  .object({
    id: z.string().trim().min(1).optional(),
    title: z.string().trim().min(1),
    columns: z.array(stagedTableColumnSchema).min(1),
    cells: z.array(z.array(stagedTableCellSchema)).optional(),
    rows: z.array(z.record(z.string(), stagedTableCellSchema)).optional(),
    summary: z.string().optional(),
  })
  .refine((t) => Array.isArray(t.cells) || Array.isArray(t.rows), {
    message: "Table must provide either cells or rows",
  });

export const proactiveStageInputSchema = z.object({
  title: z.string().trim().min(1).max(300).optional(),
  answer: z.string().max(16000).optional(),
  facets: z
    .object({
      tables: z.array(stagedTableWireSchema).optional(),
      artifacts: z
        .array(
          z.object({
            id: z.string().trim().min(1).optional(),
            title: z.string().trim().min(1),
            kind: z.string().trim().min(1).max(64).optional(),
            summary: z.string().optional(),
            content: z.string().trim().min(1),
          })
        )
        .optional(),
      advice: z
        .object({
          summary: z.string().trim().min(1).optional(),
          steps: z.array(z.string().trim().min(1)).optional(),
          unknowns: z.array(z.string().trim().min(1)).max(12).optional(),
        })
        .optional(),
      sensitive: z.string().trim().min(1).optional(),
    })
    .optional(),
  citations: z
    .array(
      z.object({ originalId: z.string().trim().min(1).max(128), quote: z.string().max(1000).optional() })
    )
    .max(24)
    .optional(),
});

export type ProactiveStageInput = z.infer<typeof proactiveStageInputSchema>;

export const proactiveWorkQuerySchema = z.object({
  query: z.string().trim().max(300).optional(),
  state: z.enum(["active", "all", "open", "acknowledged", "in_progress", "done", "cancelled"]).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

export const proactiveWatchInputSchema = z.object({
  title: z.string().trim().min(1).max(300),
  condition: z.string().trim().min(1).max(500),
  topicKey: z.string().trim().max(200).optional(),
  sourceId: z.string().trim().min(1).max(200).optional(),
  threadKey: z.string().trim().max(200).optional(),
  until: isoDateTimeOffset.optional(),
  keywords: z.array(z.string().trim().min(1).max(64)).max(12).optional(),
});

export type ProactiveWatchInput = z.infer<typeof proactiveWatchInputSchema>;

export interface WatchProposal {
  readonly namespace: Namespace;
  readonly title: string;
  readonly condition: string;
  readonly topicKey?: string;
  readonly sourceId?: string;
  readonly threadKey?: string;
  readonly untilMs?: number;
  readonly keywords: readonly string[];
}

export interface StagedDeliverableRecord {
  readonly stageId: string;
  readonly namespace: Namespace;
  readonly title: string;
  readonly payload: Record<string, unknown>;
  readonly stagedAt: number;
}

export interface ProactiveToolSpec {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly execute: (args: Record<string, unknown>) => Promise<unknown> | unknown;
}

export interface ProactiveToolsetOptions {
  readonly driver: SyncSqliteDriver;
  readonly namespace?: Namespace;
  /** Tool prefix (defaults to `"loomer"` -> `loomer_search`, `loomer_work`, `loomer_stage`, `loomer_watch`). */
  readonly toolPrefix?: string;
  readonly externalModel?: boolean;
  readonly locale?: LocaleCode;
  /**
   * Optional confirmation callback required before registering any standing watch.
   * Zero UI/Electron dialogs inside `@loomer/core`: if omitted or returning `false`,
   * watch creation fails closed and returns `{ ok: false, confirmed: false }`.
   */
  readonly confirmWatch?: (proposal: WatchProposal) => Promise<boolean> | boolean;
  readonly onStaged?: (record: StagedDeliverableRecord) => void;
  readonly now?: () => number;
}

/**
 * Convert strict-safe `tables[].{ columns, cells }` back into
 * `rows: Record<string, string | number>[]` while preserving legacy `tables[].rows` inputs.
 */
export function normalizeStagedTables(rawTables: unknown, options: { locale?: LocaleCode } = {}): unknown {
  if (!Array.isArray(rawTables)) return rawTables;
  const zh = options.locale === "zh-CN";
  return rawTables.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
    const table = entry as Record<string, unknown>;
    if (Array.isArray(table.rows)) {
      if ("cells" in table) {
        const { cells: _unusedCells, ...rest } = table;
        return rest;
      }
      return table;
    }
    if (!Array.isArray(table.cells) || !Array.isArray(table.columns)) {
      return table;
    }
    const cols = table.columns.filter(
      (c): c is { key: string } =>
        Boolean(c) && typeof c === "object" && typeof (c as { key?: unknown }).key === "string"
    );
    if (cols.length !== table.columns.length) return table;
    const rows: Array<Record<string, string | number>> = [];
    for (const rawRow of table.cells) {
      if (!Array.isArray(rawRow)) {
        throw new Error(zh ? "表格 cells 每行必须是单元格数组" : "Each table row in cells must be an array");
      }
      if (rawRow.length !== cols.length) {
        throw new Error(
          zh
            ? `表格行单元格数（${rawRow.length}）与列数（${cols.length}）不一致`
            : `Table row cell count (${rawRow.length}) does not match column count (${cols.length})`
        );
      }
      const record: Record<string, string | number> = {};
      for (let i = 0; i < cols.length; i += 1) {
        const cell = rawRow[i];
        if (typeof cell !== "string" && (typeof cell !== "number" || !Number.isFinite(cell))) {
          throw new Error(
            zh
              ? `表格第 ${i + 1} 列单元格必须为字符串或有限数字`
              : `Table cell at column ${i + 1} must be a string or finite number`
          );
        }
        record[cols[i]!.key] = cell;
      }
      rows.push(record);
    }
    const { cells: _convertedCells, ...rest } = table;
    return { ...rest, rows };
  });
}

/**
 * Normalize a staged presentation payload (`facets.tables[].cells` -> `rows`) without mutating input.
 */
export function normalizeStagedPayload(raw: unknown, options: { locale?: LocaleCode } = {}): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const obj = raw as Record<string, unknown>;
  if (!obj.facets || typeof obj.facets !== "object" || Array.isArray(obj.facets)) {
    return obj;
  }
  const facets = obj.facets as Record<string, unknown>;
  if (!Array.isArray(facets.tables)) return obj;
  return {
    ...obj,
    facets: {
      ...facets,
      tables: normalizeStagedTables(facets.tables, options),
    },
  };
}

/**
 * Create the configurable proactive + memory toolset (`${prefix}_search`, `${prefix}_work`,
 * `${prefix}_stage`, `${prefix}_watch`) with JSON Schema specs and pure executors.
 */
export function createProactiveToolset(options: ProactiveToolsetOptions): ProactiveToolSpec[] {
  const ns = normalizeNamespace(options.namespace ?? "work");
  const prefix = (options.toolPrefix ?? "loomer").replace(/[^A-Za-z0-9_]/g, "_") || "loomer";
  const externalModel = options.externalModel ?? true;
  const locale = options.locale ?? DEFAULT_LOCALE;
  const nowFn = options.now ?? (() => Date.now());
  const stagedRecords: StagedDeliverableRecord[] = [];

  const searchTool: ProactiveToolSpec = {
    name: `${prefix}_search`,
    description:
      "Search authorized bi-temporal memory facts, originals, calendar windows, or overviews within the current namespace.",
    parameters: toStandardToolJsonSchema(proactiveSearchInputSchema),
    execute: (rawArgs) => {
      const parsed = proactiveSearchInputSchema.parse(rawArgs);
      if (parsed.mode === "original" || parsed.original) {
        const oid = (parsed.original ?? "").trim();
        const orig = options.driver
          .prepare("SELECT * FROM originals WHERE original_id=? AND domain=?")
          .get<OriginalRow>(oid, ns);
        if (
          !orig ||
          !isVisible(options.driver, JSON.stringify([{ originalId: orig.original_id }]), {
            domain: ns,
            external: externalModel,
          })
        ) {
          return { found: false, error: "Original not found or blocked by privacy scope" };
        }
        return {
          found: true,
          originalId: orig.original_id,
          title: orig.title,
          actor: orig.actor_name || orig.actor_id,
          occurredAt: new Date(orig.occurred_at).toISOString(),
          text: orig.raw_text,
        };
      }

      if (parsed.mode === "calendar" || parsed.calendarFrom || parsed.calendarUntil) {
        const fromMs = parsed.calendarFrom ? Date.parse(parsed.calendarFrom) : nowFn();
        const untilMs = parsed.calendarUntil ? Date.parse(parsed.calendarUntil) : fromMs + 7 * 86_400_000;
        if (!Number.isFinite(fromMs) || !Number.isFinite(untilMs) || untilMs < fromMs) {
          return { ok: false, error: "Invalid calendar window timestamps", events: [] };
        }
        const rows = options.driver
          .prepare(
            `SELECT o.* FROM originals o JOIN sources_cursor s USING(source_id)
             WHERE o.domain=? AND o.domain=s.domain AND s.category='calendar'
               AND s.collection_state!='removed' AND o.active=1 AND o.external_object<>''
               AND (?=0 OR (s.access_tier='full' AND s.collection_state!='restored'))
             ORDER BY o.occurred_at DESC LIMIT 200`
          )
          .all<OriginalRow>(ns, Number(externalModel));
        const events = rows
          .filter((row) => calendarIntersectsWindow(row.metadata_json, fromMs, untilMs))
          .slice(0, parsed.limit ?? 20)
          .map((row) => {
            let cal: Record<string, unknown> = {};
            try {
              const meta = JSON.parse(row.metadata_json || "{}") as { calendar?: Record<string, unknown> };
              cal = meta.calendar ?? {};
            } catch {
              cal = {};
            }
            return {
              originalId: row.original_id,
              title: row.title,
              start: cal.start ?? new Date(row.occurred_at).toISOString(),
              end: cal.end ?? null,
              allDay: Boolean(cal.allDay),
              cancelled: Boolean(cal.cancelled),
              text: row.raw_text,
            };
          });
        return { ok: true, mode: "calendar", namespace: ns, count: events.length, events };
      }

      if (parsed.mode === "card" || parsed.card) {
        const cardId = (parsed.card ?? "").trim();
        const card = options.driver
          .prepare("SELECT * FROM work_cards WHERE card_id=? AND domain=?")
          .get<WorkCardRow>(cardId, ns);
        if (!card) return { found: false, error: "Card not found" };
        const visibleCard =
          card.citations_json === "[]"
            ? !externalModel &&
              Boolean(
                card.work_id &&
                  options.driver
                    .prepare("SELECT 1 FROM work_items WHERE work_id=? AND origin='manual' LIMIT 1")
                    .get(card.work_id)
              )
            : isVisible(options.driver, card.citations_json, { domain: ns, external: externalModel });
        if (!visibleCard) {
          return { found: false, error: "Card not found or blocked by privacy scope" };
        }
        return {
          found: true,
          cardId: card.card_id,
          workId: card.work_id,
          title: card.title,
          state: card.card_state,
          summary: card.prepared_summary,
          facets: JSON.parse(card.facets_json || "{}"),
          updatedAt: new Date(card.updated_at).toISOString(),
        };
      }

      if (parsed.mode === "products" || parsed.productSearch !== undefined) {
        const q = (parsed.productSearch ?? "").trim().toLowerCase();
        const cards = options.driver
          .prepare(
            "SELECT * FROM work_cards WHERE domain=? AND card_state NOT IN ('superseded') ORDER BY updated_at DESC LIMIT 100"
          )
          .all<WorkCardRow>(ns);
        const products = cards
          .filter((card) => {
            if (
              card.citations_json !== "[]" &&
              !isVisible(options.driver, card.citations_json, { domain: ns, external: externalModel })
            ) {
              return false;
            }
            if (card.citations_json === "[]" && externalModel) return false;
            if (!q) return true;
            return `${card.title}\n${card.prepared_summary}\n${card.facets_json}`.toLowerCase().includes(q);
          })
          .slice(0, parsed.limit ?? 20)
          .map((card) => ({
            cardId: card.card_id,
            workId: card.work_id,
            title: card.title,
            state: card.card_state,
            summary: card.prepared_summary,
            facets: JSON.parse(card.facets_json || "{}"),
            updatedAt: new Date(card.updated_at).toISOString(),
          }));
        return { ok: true, mode: "products", namespace: ns, count: products.length, products };
      }

      const canonicalQuery = serializeSearchInputToCanonicalQuery(parsed);
      const now = nowFn();
      return searchMemoryDetailed(
        options.driver,
        canonicalQuery,
        {
          domain: ns,
          namespace: ns,
          external: externalModel,
          externalModel,
          at: now,
          knownAt: now,
          limit: parsed.limit ?? 12,
          includeRelated: parsed.related ?? true,
        },
        { locale }
      );
    },
  };

  const workTool: ProactiveToolSpec = {
    name: `${prefix}_work`,
    description:
      "List or filter authorized proactive work items (todos, awaiting replies, standing watches) in the current namespace.",
    parameters: toStandardToolJsonSchema(proactiveWorkQuerySchema),
    execute: (rawArgs) => {
      const parsed = proactiveWorkQuerySchema.parse(rawArgs);
      const state = parsed.state ?? "active";
      const limit = parsed.limit ?? 20;
      const whereState =
        state === "all"
          ? "1=1"
          : state === "active"
            ? "progress_state IN ('open','acknowledged','in_progress')"
            : "progress_state=?";
      const sql = `SELECT * FROM work_items WHERE domain=? AND ${whereState} ORDER BY updated_at DESC LIMIT ?`;
      const rows =
        state === "all" || state === "active"
          ? options.driver.prepare(sql).all<WorkItemRow>(ns, limit * 2)
          : options.driver.prepare(sql).all<WorkItemRow>(ns, state, limit * 2);

      const q = (parsed.query ?? "").trim().toLowerCase();
      const visible = rows
        .filter((w) => {
          if (
            w.citations_json !== "[]" &&
            !isVisible(options.driver, w.citations_json, { domain: ns, external: externalModel })
          ) {
            return false;
          }
          if (!q) return true;
          return `${w.title}\n${w.topic_key}\n${w.progress_note}`.toLowerCase().includes(q);
        })
        .slice(0, limit);

      return {
        namespace: ns,
        count: visible.length,
        works: visible.map((w) => ({
          workId: w.work_id,
          kind: w.item_kind,
          state: w.progress_state,
          revision: w.revision,
          title: w.title,
          topic: w.topic_key,
          dueAt: w.due_at ? new Date(w.due_at).toISOString() : null,
          dueText: w.due_text,
          note: w.progress_note,
          muted: Boolean(w.muted),
          updatedAt: new Date(w.updated_at).toISOString(),
        })),
      };
    },
  };

  const stageTool: ProactiveToolSpec = {
    name: `${prefix}_stage`,
    description:
      "Stage a previewable deliverable (tables, artifacts, advice, citations) without executing any external send or file write.",
    parameters: toStandardToolJsonSchema(proactiveStageInputSchema),
    execute: (rawArgs) => {
      const validated = proactiveStageInputSchema.parse(rawArgs);
      const normalized = normalizeStagedPayload(validated, { locale }) as Record<string, unknown>;
      const parsedCitations = validated.citations ?? [];
      if (
        parsedCitations.length > 0 &&
        !isVisible(options.driver, JSON.stringify(parsedCitations), { domain: ns, external: externalModel })
      ) {
        return { ok: false, error: "Staged deliverable cites originals outside authorized privacy scope" };
      }
      const record: StagedDeliverableRecord = {
        stageId: randomUUID(),
        namespace: ns,
        title: validated.title?.trim() || "Staged Deliverable",
        payload: normalized,
        stagedAt: nowFn(),
      };
      stagedRecords.push(record);
      if (stagedRecords.length > 100) stagedRecords.shift();
      options.onStaged?.(record);
      return {
        ok: true,
        stageId: record.stageId,
        namespace: record.namespace,
        title: record.title,
        stagedCount: stagedRecords.length,
        payload: record.payload,
      };
    },
  };

  const watchTool: ProactiveToolSpec = {
    name: `${prefix}_watch`,
    description:
      "Register a bounded standing watch when explicitly requested by the principal. Requires host confirmation callback; never sends or mutates external state.",
    parameters: toStandardToolJsonSchema(proactiveWatchInputSchema),
    execute: async (rawArgs) => {
      const parsed = proactiveWatchInputSchema.parse(rawArgs);
      const now = nowFn();
      const untilMs = parsed.until ? Date.parse(parsed.until) : undefined;
      if (untilMs !== undefined && (!Number.isFinite(untilMs) || untilMs <= now)) {
        return { ok: false, confirmed: false, error: "Watch expiration must be in the future" };
      }
      if (parsed.sourceId) {
        const src = options.driver
          .prepare(
            "SELECT domain, collection_state, access_tier FROM sources_cursor WHERE source_id=? LIMIT 1"
          )
          .get<{ domain: string; collection_state: string; access_tier: string }>(parsed.sourceId);
        if (
          !src ||
          src.domain !== ns ||
          src.collection_state !== "active" ||
          (externalModel && src.access_tier !== "full")
        ) {
          return {
            ok: false,
            confirmed: false,
            error: "Watch sourceId is unavailable or outside authorized namespace/privacy scope",
          };
        }
      }

      const proposal: WatchProposal = {
        namespace: ns,
        title: parsed.title,
        condition: parsed.condition,
        ...(parsed.topicKey ? { topicKey: parsed.topicKey } : {}),
        ...(parsed.sourceId ? { sourceId: parsed.sourceId } : {}),
        ...(parsed.threadKey ? { threadKey: parsed.threadKey } : {}),
        ...(untilMs !== undefined ? { untilMs } : {}),
        keywords: parsed.keywords ?? [],
      };

      if (!options.confirmWatch) {
        return {
          ok: false,
          confirmed: false,
          error: "Watch registration requires an explicit host confirmWatch callback",
        };
      }

      const approved = await options.confirmWatch(proposal);
      if (!approved) {
        return { ok: false, confirmed: false, error: "Watch registration declined by host confirmation" };
      }

      const workId = randomUUID();
      const steps: WorkSteps = {
        condition: parsed.condition,
        userSchedule: true,
        ...(untilMs !== undefined ? { endAt: untilMs, checkAt: untilMs } : {}),
        ...(parsed.sourceId && untilMs !== undefined
          ? {
              watch: {
                source: parsed.sourceId,
                ...(parsed.threadKey ? { thread: parsed.threadKey } : {}),
                until: untilMs,
              },
            }
          : {}),
      };

      options.driver
        .prepare(
          `INSERT INTO work_items(
             work_id, domain, item_kind, origin, revision, progress_state, muted, title, topic_key,
             thread_key, watch_keywords, next_check_at, next_steps_json, progress_note,
             citations_json, created_at, updated_at
           ) VALUES (?, ?, 'standing_watch', 'manual', 1, 'open', 0, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?)`
        )
        .run(
          workId,
          ns,
          parsed.title,
          parsed.topicKey ?? "",
          parsed.threadKey ?? "",
          JSON.stringify(parsed.keywords ?? []),
          computeNextCheckAt(steps),
          JSON.stringify(steps),
          parsed.condition,
          now,
          now
        );

      return {
        ok: true,
        confirmed: true,
        workId,
        namespace: ns,
        title: parsed.title,
      };
    },
  };

  return [searchTool, workTool, stageTool, watchTool];
}
