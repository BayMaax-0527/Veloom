import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { type Card, parse, permitted, refsOf } from "@veloom/context-loom/lite/LoomWork";
import type {
  LoomBriefExportFailureRecord,
  LoomBriefExportFileRecord,
  LoomBriefExportPreview,
  LoomBriefExportPreviewItem,
  LoomBriefExportPreviewRequest,
  LoomBriefExportRequest,
  LoomBriefExportResult,
  LoomBriefExportScope,
} from "@veloom/shared/LoomBriefExportTypes.js";
import type { LiteDomain, LiteFacets } from "@veloom/shared/LoomLite.js";
import type { BrowserWindow } from "electron";
import { exportFolder, exportSubdir, sanitizeExportStem, writeExportBinary } from "./CoreExportFiles.js";
import type { RecordExport } from "./CoreExportOrigins.js";
import { extractBriefContent } from "./LoomiBriefContent.js";
import {
  type ExportableArtifact,
  type ExportableBodyBlock,
  type ExportableChart,
  type ExportableEvent,
  type ExportableReplyDraft,
  type ExportableSource,
  type ExportableTable,
  filterExportBundle,
  type ResolvedBriefBundle,
  rasterizeExportCharts,
  renderBriefDocxBuffer,
  renderBriefMarkdown,
  renderBriefPdfHtml,
  sanitizeExportText,
} from "./LoomiBriefExportRender.js";

interface TurnRow {
  turn_id: string;
  domain: LiteDomain;
  role: string;
  content_md: string;
  citations_json: string;
  created_at: number;
}

interface OriginalRow {
  original_id: string;
  title: string;
  locator: string;
  origin_class: string;
  occurred_at: number;
  domain: LiteDomain;
}

export interface BriefExportHostRuntime {
  mainWindow: BrowserWindow | null;
  isQuitting: boolean;
}

export interface BriefExportExecutionDeps {
  db: DatabaseSync;
  record: RecordExport;
  isAuthorized?: () => boolean;
  /** Injectable offline PDF renderer (defaults to IsolatedPdfPrint.printHtmlToPdfBuffer). */
  renderPdf?: (html: string) => Promise<Buffer>;
}

function formatLocalDateYmd(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function localDayBounds(dateStr: string): { start: number; end: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const start = new Date(year, month - 1, day, 0, 0, 0, 0).getTime();
  const end = new Date(year, month - 1, day + 1, 0, 0, 0, 0).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return { start, end };
}

function roleDisplayLabel(role: string, turnId?: string): string {
  if (role === "user") return "我的消息";
  if (role === "assistant_proactive") {
    return turnId?.startsWith("digest:") || turnId?.startsWith("brief:") ? "每日简报" : "Loomi 简报";
  }
  return "Loomi 回复";
}

function formatEventTime(isoOrMs: string | number): string {
  const ms = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ms)) return String(isoOrMs);
  return new Date(ms).toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function firstHeadingOrLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const clean = line.replace(/^#+\s*/, "").trim();
    if (clean) return clean.slice(0, 48);
  }
  return "";
}

/**
 * Resolves only host-verified, currently permitted turns and cards from LoomLiteDb.
 * Never invokes any LLM, never reads hidden fields (initial_snap_json, dedupe_key, facets.execution),
 * keeps sensitive notices separate from deliverable body, and filters credentials & internal paths.
 */
export function resolveBriefExportBundle(
  db: DatabaseSync,
  scope: LoomBriefExportScope
):
  | { ok: true; bundle: ResolvedBriefBundle }
  | { ok: false; error: string; reason: "revoked" | "empty" | "unavailable" } {
  let turnRows: TurnRow[] = [];
  let isCompiledDaily = false;
  let dateLabel: string | undefined;

  if (scope.mode === "turn" || scope.mode === "brief") {
    const row = db
      .prepare(
        "SELECT turn_id, domain, role, content_md, citations_json, created_at FROM agent_turns WHERE turn_id=?"
      )
      .get(scope.turnId) as TurnRow | undefined;
    if (!row || !permitted(db, row, false)) {
      return {
        ok: false,
        reason: "revoked",
        error: "该轮次的来源权限已撤回或内容已清除，无法导出。",
      };
    }
    turnRows = [row];
  } else {
    const bounds = localDayBounds(scope.date);
    if (!bounds) {
      return { ok: false, reason: "unavailable", error: "日期格式无效，无法汇编导出。" };
    }
    isCompiledDaily = true;
    dateLabel = scope.date;
    const allDay = (scope.domain && scope.domain !== "all"
      ? db
          .prepare(
            "SELECT turn_id, domain, role, content_md, citations_json, created_at FROM agent_turns WHERE domain=? AND created_at>=? AND created_at<? ORDER BY created_at ASC, rowid ASC"
          )
          .all(scope.domain, bounds.start, bounds.end)
      : db
          .prepare(
            "SELECT turn_id, domain, role, content_md, citations_json, created_at FROM agent_turns WHERE created_at>=? AND created_at<? ORDER BY created_at ASC, rowid ASC"
          )
          .all(bounds.start, bounds.end)) as unknown as TurnRow[];
    const wanted = scope.turnIds?.length ? new Set(scope.turnIds) : null;
    turnRows = allDay.filter((row) => (!wanted || wanted.has(row.turn_id)) && permitted(db, row, false));
    if (turnRows.length === 0) {
      return {
        ok: false,
        reason: "empty",
        error: `${scope.date} 当日没有可导出的可见记录。`,
      };
    }
  }

  const bodies: ExportableBodyBlock[] = [];
  const tables: ExportableTable[] = [];
  const artifacts: ExportableArtifact[] = [];
  const charts: ExportableChart[] = [];
  const events: ExportableEvent[] = [];
  const replyDrafts: ExportableReplyDraft[] = [];
  const sourceIds = new Set<string>();
  const sensitiveNotices: string[] = [];
  const versionTokens: string[] = [];
  let redactedCredentialsCount = 0;

  const content = {
    charts,
    tables,
    artifacts,
    events,
    replyDrafts,
    versionTokens,
    chartKeys: isCompiledDaily ? new Set<string>() : undefined,
  };
  const domains = new Set<LiteDomain>();
  const cardsStmt = db.prepare(
    "SELECT * FROM work_cards WHERE turn_id=? AND (card_state NOT IN ('dismissed','prepared') OR turn_id LIKE 'pre_meeting:%' OR status_badge='会前简报' OR dedupe_key LIKE 'pre_meeting_brief:%') ORDER BY created_at ASC, rowid ASC"
  );

  for (const turn of turnRows) {
    domains.add(turn.domain);
    const rawBody = String(turn.content_md ?? "");
    versionTokens.push(
      JSON.stringify([
        turn.turn_id,
        turn.domain,
        turn.role,
        turn.created_at,
        createHash("sha256").update(rawBody).digest("hex"),
        turn.citations_json,
      ])
    );
    for (const ref of refsOf(turn)) {
      if (ref.originalId) sourceIds.add(ref.originalId);
    }

    if (rawBody) {
      const owner =
        turn.role === "assistant_reply" || turn.role === "assistant_proactive"
          ? { kind: "loomi" as const, turnId: turn.turn_id, domain: turn.domain }
          : undefined;
      const extracted = extractBriefContent(db, rawBody, `turn:${turn.turn_id}`, content, owner);
      redactedCredentialsCount += extracted.redactedCount;
      if (extracted.text.trim()) {
        bodies.push({
          id: `body:${turn.turn_id}`,
          turnId: turn.turn_id,
          createdAt: turn.created_at,
          roleLabel: roleDisplayLabel(turn.role, turn.turn_id),
          title: firstHeadingOrLine(extracted.text) || roleDisplayLabel(turn.role, turn.turn_id),
          markdown: extracted.text.trim(),
        });
      }
    }

    const cardRows = (cardsStmt.all(turn.turn_id) as unknown as Card[]).filter((c) =>
      permitted(db, c, false)
    );
    for (const card of cardRows) {
      versionTokens.push(`card:${card.card_id}:${card.updated_at}:${card.card_state}:${card.facets_json}`);
      for (const ref of refsOf(card)) {
        if (ref.originalId) sourceIds.add(ref.originalId);
      }
      const facets = parse<LiteFacets>(card.facets_json);
      if (facets.sensitive?.trim()) {
        sensitiveNotices.push(`${card.title}：${facets.sensitive.trim()}`);
      }

      if (facets.tables?.length) {
        for (const tbl of facets.tables) {
          const safeTitle = sanitizeExportText(tbl.title || card.title);
          redactedCredentialsCount += safeTitle.redactedCount;
          const headers = tbl.columns.map((col) => {
            const s = sanitizeExportText(col.label || col.key);
            redactedCredentialsCount += s.redactedCount;
            return s.text;
          });
          const rows = tbl.rows.map((row) =>
            tbl.columns.map((col) => {
              const rawCell = row[col.key];
              const s = sanitizeExportText(rawCell === null || rawCell === undefined ? "" : String(rawCell));
              redactedCredentialsCount += s.redactedCount;
              return s.text;
            })
          );
          tables.push({
            id: `table:${card.card_id}:${tbl.id}`,
            title: safeTitle.text || "表格",
            headers,
            rows,
          });
        }
      }

      if (facets.artifacts?.length) {
        for (const art of facets.artifacts) {
          const inlineText = art.content?.trim();
          if (!inlineText) continue;
          const safeTitle = sanitizeExportText(art.title || card.title);
          const extracted = extractBriefContent(db, inlineText, `art:${card.card_id}:${art.id}`, content);
          redactedCredentialsCount += safeTitle.redactedCount + extracted.redactedCount;
          if (extracted.text) {
            artifacts.push({
              id: `artifact:${card.card_id}:${art.id}`,
              title: safeTitle.text || "文稿成果",
              kind: art.kind || "document",
              content: extracted.text,
            });
          }
        }
      }

      if (facets.events?.length) {
        for (const ev of facets.events) {
          const safeTitle = sanitizeExportText(ev.title || card.title);
          const safeLoc = ev.location ? sanitizeExportText(ev.location) : { text: "", redactedCount: 0 };
          redactedCredentialsCount += safeTitle.redactedCount + safeLoc.redactedCount;
          events.push({
            id: `event:${card.card_id}:${ev.id}`,
            title: safeTitle.text || "日程",
            startAt: formatEventTime(ev.startAt),
            endAt: formatEventTime(ev.endAt),
            ...(safeLoc.text ? { location: safeLoc.text } : {}),
            ...(ev.attendees?.length ? { attendees: ev.attendees } : {}),
          });
        }
      }

      if (facets.replyDrafts?.length) {
        for (const draft of facets.replyDrafts) {
          const safeSubject = draft.subject
            ? sanitizeExportText(draft.subject)
            : { text: "", redactedCount: 0 };
          const safeBody = sanitizeExportText(draft.bodyText || "");
          redactedCredentialsCount += safeSubject.redactedCount + safeBody.redactedCount;
          if (!safeBody.text.trim()) continue;
          replyDrafts.push({
            id: `draft:${card.card_id}:${draft.id}`,
            title: safeSubject.text || card.title || "回信草稿",
            ...(draft.recipient ? { recipient: draft.recipient } : {}),
            ...(safeSubject.text ? { subject: safeSubject.text } : {}),
            bodyText: safeBody.text,
          });
        }
      }
    }
  }

  const sources: ExportableSource[] = [];
  if (sourceIds.size > 0) {
    const origStmt = db.prepare(
      `SELECT o.original_id, o.title, o.locator, o.origin_class, o.occurred_at, o.domain
       FROM originals o
       JOIN sources_cursor s USING(source_id)
       WHERE o.original_id=? AND o.active=1 AND s.collection_state!='removed'`
    );
    for (const originalId of sourceIds) {
      const orig = origStmt.get(originalId) as OriginalRow | undefined;
      if (!orig) continue;
      const safeTitle = sanitizeExportText(orig.title || "原始依据");
      const locator = orig.locator || "";
      const safeLocator = sanitizeExportText(
        orig.origin_class === "owner" || locator.startsWith("request:") ? "" : locator
      );
      redactedCredentialsCount += safeTitle.redactedCount + safeLocator.redactedCount;
      sources.push({
        id: `source:${orig.original_id}`,
        title: safeTitle.text || "原始依据",
        locator: safeLocator.text,
        when: orig.occurred_at ? formatEventTime(orig.occurred_at) : undefined,
      });
    }
  }

  const hasAnyContent =
    bodies.length > 0 ||
    tables.length > 0 ||
    artifacts.length > 0 ||
    charts.length > 0 ||
    events.length > 0 ||
    replyDrafts.length > 0;
  if (!hasAnyContent) {
    return { ok: false, reason: "empty", error: "当前范围没有可导出的正文或成果。" };
  }

  const title = isCompiledDaily
    ? `${dateLabel} 汇编日报`
    : scope.mode === "brief"
      ? `${formatLocalDateYmd(turnRows[0]!.created_at)} 每日简报`
      : bodies[0]?.title || tables[0]?.title || artifacts[0]?.title || "Loomi 成果导出";

  const versionDigest = createHash("sha256")
    .update(JSON.stringify({ scope, versionTokens, sources }))
    .digest("hex");

  const domain: "work" | "personal" | "mixed" = domains.size === 1 ? [...domains][0]! : "mixed";

  return {
    ok: true,
    bundle: {
      mode: scope.mode,
      isCompiledDaily,
      title,
      dateLabel,
      domain,
      versionDigest,
      sensitiveNotices: [...new Set(sensitiveNotices)],
      redactedCredentialsCount,
      turnCount: turnRows.length,
      bodies,
      tables,
      artifacts,
      charts,
      events,
      sources,
      replyDrafts,
    },
  };
}

export function previewLoomiBriefExport(
  db: DatabaseSync,
  input: LoomBriefExportPreviewRequest
): LoomBriefExportPreview {
  const resolved = resolveBriefExportBundle(db, input.scope);
  if (!resolved.ok) return resolved;
  const { bundle } = resolved;
  const items: LoomBriefExportPreviewItem[] = [
    ...bundle.bodies.map((b) => ({
      id: b.id,
      kind: "body" as const,
      title: b.title,
      defaultSelected: true,
    })),
    ...bundle.tables.map((t) => ({
      id: t.id,
      kind: "table" as const,
      title: t.title,
      defaultSelected: true,
    })),
    ...bundle.artifacts.map((a) => ({
      id: a.id,
      kind: "artifact" as const,
      title: a.title,
      defaultSelected: true,
    })),
    ...bundle.charts.map((c) => ({
      id: c.id,
      kind: "chart" as const,
      title: c.title,
      defaultSelected: true,
    })),
    ...bundle.events.map((e) => ({
      id: e.id,
      kind: "event" as const,
      title: e.title,
      defaultSelected: true,
    })),
    ...bundle.sources.map((s) => ({
      id: s.id,
      kind: "source" as const,
      title: s.title,
      defaultSelected: true,
    })),
    ...bundle.replyDrafts.map((d) => ({
      id: d.id,
      kind: "reply_draft" as const,
      title: d.title,
      defaultSelected: false,
      unsentDraft: true,
    })),
  ];

  return {
    ok: true,
    mode: bundle.mode,
    isCompiledDaily: bundle.isCompiledDaily,
    title: bundle.title,
    versionDigest: bundle.versionDigest,
    domain: bundle.domain,
    sensitiveNotices: bundle.sensitiveNotices,
    redactedCredentialsCount: bundle.redactedCredentialsCount,
    counts: {
      turns: bundle.turnCount,
      body: bundle.bodies.length,
      tables: bundle.tables.length,
      artifacts: bundle.artifacts.length,
      charts: bundle.charts.length,
      events: bundle.events.length,
      sources: bundle.sources.length,
      replyDrafts: bundle.replyDrafts.length,
    },
    items,
  };
}

/**
 * Pure directory-level exporter shared by IPC handler and automated tests.
 * Re-verifies live DB permissions and versionDigest before writing ANY byte,
 * creates every output file (including Markdown sibling PNG images) exclusively
 * via CoreExportFiles, registers every file's exportOrigin before write, and
 * reports partial failures truthfully.
 */
export async function exportLoomiBriefToDirectory(
  deps: BriefExportExecutionDeps,
  input: LoomBriefExportRequest,
  targetFolder: string
): Promise<LoomBriefExportResult> {
  const { db, record, isAuthorized } = deps;
  const checkLive = () => {
    if (isAuthorized && !isAuthorized()) return false;
    const latest = resolveBriefExportBundle(db, input.scope);
    return latest.ok && latest.bundle.versionDigest === input.versionDigest;
  };

  const resolved = resolveBriefExportBundle(db, input.scope);
  if (!resolved.ok) {
    return {
      status: "failed",
      format: input.format,
      isCompiledDaily: input.scope.mode === "compiled_daily",
      writtenFiles: [],
      failedItems: [{ label: "导出范围", issue: resolved.reason === "revoked" ? "changed" : "unavailable" }],
      unverifiedItems: [],
      error: resolved.error,
    };
  }
  if (resolved.bundle.versionDigest !== input.versionDigest || (isAuthorized && !isAuthorized())) {
    return {
      status: "failed",
      format: input.format,
      isCompiledDaily: resolved.bundle.isCompiledDaily,
      writtenFiles: [],
      failedItems: [{ label: resolved.bundle.title, issue: "changed" }],
      unverifiedItems: [],
      error: "内容或权限已发生变化，请刷新预览后重新导出。",
    };
  }

  const filtered = filterExportBundle(resolved.bundle, input.include, input.selectedItemIds);
  const selectedTotal =
    filtered.bodies.length +
    filtered.tables.length +
    filtered.artifacts.length +
    filtered.charts.length +
    filtered.events.length +
    filtered.sources.length +
    filtered.replyDrafts.length;
  if (selectedTotal === 0) {
    return {
      status: "failed",
      format: input.format,
      isCompiledDaily: filtered.isCompiledDaily,
      writtenFiles: [],
      failedItems: [{ label: filtered.title, issue: "unavailable" }],
      unverifiedItems: [],
      error: "请至少勾选一项要导出的内容。",
    };
  }

  const dir = await exportFolder(targetFolder);
  const rasterizedCharts = filtered.charts.length > 0 ? await rasterizeExportCharts(filtered.charts) : [];
  const writtenFiles: LoomBriefExportFileRecord[] = [];
  const failedItems: LoomBriefExportFailureRecord[] = [];
  const unverifiedItems: LoomBriefExportFailureRecord[] = [];

  const recordFailure = (label: string, issue: LoomBriefExportFailureRecord["issue"], file?: string) => {
    const entry: LoomBriefExportFailureRecord = { label, issue, ...(file ? { file } : {}) };
    if (issue === "unverified") unverifiedItems.push(entry);
    else failedItems.push(entry);
  };

  if (input.format === "markdown") {
    const chartAssets: Array<{
      item: (typeof rasterizedCharts)[number];
      relativeImagePath: string;
    }> = [];
    if (rasterizedCharts.length > 0) {
      let assetSubdir: Awaited<ReturnType<typeof exportSubdir>> | null = null;
      try {
        assetSubdir = await exportSubdir(dir, `${sanitizeExportStem(filtered.title, true)}_assets`);
      } catch {
        for (const item of rasterizedCharts) {
          recordFailure(item.chart.title, "destination");
        }
      }
      if (assetSubdir) {
        for (let idx = 0; idx < rasterizedCharts.length; idx += 1) {
          const item = rasterizedCharts[idx]!;
          const writeRes = await writeExportBinary(
            assetSubdir.dir,
            {
              title: `chart-${idx + 1}`,
              ext: ".png",
              bytes: Buffer.from(item.png.pngBytes),
              includePrefix: false,
            },
            checkLive,
            record
          );
          if (writeRes.status === "written") {
            const rel = `${assetSubdir.subdirName}/${writeRes.file}`;
            writtenFiles.push({
              relativePath: rel,
              kind: "image",
              sha256: writeRes.sha256,
              bytes: writeRes.bytes,
            });
            chartAssets.push({ item, relativeImagePath: `./${rel}` });
          } else {
            recordFailure(
              item.chart.title,
              writeRes.issue,
              writeRes.file ? `${assetSubdir.subdirName}/${writeRes.file}` : undefined
            );
          }
        }
      }
    }

    const md = renderBriefMarkdown(filtered, chartAssets);
    const docRes = await writeExportBinary(
      dir,
      {
        title: filtered.title,
        ext: ".md",
        bytes: Buffer.from(md, "utf8"),
        includePrefix: true,
      },
      checkLive,
      record
    );
    if (docRes.status === "written") {
      writtenFiles.unshift({
        relativePath: docRes.file,
        kind: "document",
        sha256: docRes.sha256,
        bytes: docRes.bytes,
      });
    } else {
      recordFailure(filtered.title, docRes.issue, docRes.file);
    }
  } else if (input.format === "docx") {
    const bytes = await renderBriefDocxBuffer(filtered, rasterizedCharts);
    const docRes = await writeExportBinary(
      dir,
      {
        title: filtered.title,
        ext: ".docx",
        bytes,
        includePrefix: true,
      },
      checkLive,
      record
    );
    if (docRes.status === "written") {
      writtenFiles.push({
        relativePath: docRes.file,
        kind: "document",
        sha256: docRes.sha256,
        bytes: docRes.bytes,
      });
    } else {
      recordFailure(filtered.title, docRes.issue, docRes.file);
    }
  } else {
    const html = renderBriefPdfHtml(filtered, rasterizedCharts);
    const pdfPrinter =
      deps.renderPdf ??
      (async (src: string) => {
        const { printHtmlToPdfBuffer } = await import("./IsolatedPdfPrint.js");
        return printHtmlToPdfBuffer(src);
      });
    const bytes = await pdfPrinter(html);
    const docRes = await writeExportBinary(
      dir,
      {
        title: filtered.title,
        ext: ".pdf",
        bytes,
        includePrefix: true,
      },
      checkLive,
      record
    );
    if (docRes.status === "written") {
      writtenFiles.push({
        relativePath: docRes.file,
        kind: "document",
        sha256: docRes.sha256,
        bytes: docRes.bytes,
      });
    } else {
      recordFailure(filtered.title, docRes.issue, docRes.file);
    }
  }

  const hasFailures = failedItems.length > 0 || unverifiedItems.length > 0;
  const status: LoomBriefExportResult["status"] =
    writtenFiles.length > 0 && !hasFailures
      ? "written"
      : writtenFiles.length > 0 && hasFailures
        ? "partial"
        : "failed";

  return {
    status,
    format: input.format,
    isCompiledDaily: filtered.isCompiledDaily,
    folder: dir.folder,
    writtenFiles,
    failedItems,
    unverifiedItems,
    ...(status === "partial"
      ? { error: "部分文件已写入，但另有失败或待核对项，请逐项检查后再分享。" }
      : status === "failed"
        ? { error: "导出未能完成，未生成完整文件。" }
        : {}),
  };
}

/**
 * Interactive desktop entrypoint invoked by guarded main-only IPC.
 * Opens native directory picker in main process (never accepts renderer paths) and
 * asks explicit confirmation when sensitive notices exist before writing.
 */
export async function exportLoomiBriefInteractive(
  rt: BriefExportHostRuntime,
  deps: BriefExportExecutionDeps,
  input: LoomBriefExportRequest
): Promise<LoomBriefExportResult> {
  const owner = rt.mainWindow;
  if (!owner || owner.isDestroyed() || rt.isQuitting) {
    return {
      status: "canceled",
      format: input.format,
      isCompiledDaily: input.scope.mode === "compiled_daily",
      writtenFiles: [],
      failedItems: [],
      unverifiedItems: [],
    };
  }
  const resolved = resolveBriefExportBundle(deps.db, input.scope);
  if (!resolved.ok) {
    return {
      status: "failed",
      format: input.format,
      isCompiledDaily: input.scope.mode === "compiled_daily",
      writtenFiles: [],
      failedItems: [{ label: "导出范围", issue: resolved.reason === "revoked" ? "changed" : "unavailable" }],
      unverifiedItems: [],
      error: resolved.error,
    };
  }
  if (resolved.bundle.versionDigest !== input.versionDigest) {
    return {
      status: "failed",
      format: input.format,
      isCompiledDaily: resolved.bundle.isCompiledDaily,
      writtenFiles: [],
      failedItems: [{ label: resolved.bundle.title, issue: "changed" }],
      unverifiedItems: [],
      error: "内容或权限已发生变化，请刷新预览后重新导出。",
    };
  }
  const { dialog } = await import("electron");
  if (resolved.bundle.sensitiveNotices.length > 0) {
    if (typeof dialog?.showMessageBox !== "function") {
      return {
        status: "canceled",
        format: input.format,
        isCompiledDaily: resolved.bundle.isCompiledDaily,
        writtenFiles: [],
        failedItems: [],
        unverifiedItems: [],
        error: "无法弹出敏感内容导出确认对话框，已取消导出。",
      };
    }
    const confirmed = await dialog.showMessageBox(owner, {
      type: "warning",
      message: "确认导出包含敏感提示的内容？",
      detail: [
        "以下内容包含敏感或限制传播提示，请确认导出目标安全且符合授权要求：",
        "",
        ...resolved.bundle.sensitiveNotices.slice(0, 12).map((n) => `• ${n}`),
        ...(resolved.bundle.sensitiveNotices.length > 12
          ? [`• ……共 ${resolved.bundle.sensitiveNotices.length} 条提示`]
          : []),
      ].join("\n"),
      buttons: ["取消", "确认继续导出"],
      cancelId: 0,
      defaultId: 0,
      noLink: true,
      normalizeAccessKeys: false,
    });
    if (confirmed.response !== 1 || owner.isDestroyed() || rt.isQuitting) {
      return {
        status: "canceled",
        format: input.format,
        isCompiledDaily: resolved.bundle.isCompiledDaily,
        writtenFiles: [],
        failedItems: [],
        unverifiedItems: [],
      };
    }
  }

  const picked = await dialog.showOpenDialog(owner, {
    title: "选择导出文件夹",
    properties: ["openDirectory", "createDirectory"],
  });
  if (picked.canceled || !picked.filePaths[0]) {
    return {
      status: "canceled",
      format: input.format,
      isCompiledDaily: resolved.bundle.isCompiledDaily,
      writtenFiles: [],
      failedItems: [],
      unverifiedItems: [],
    };
  }

  return exportLoomiBriefToDirectory(
    {
      ...deps,
      isAuthorized: () =>
        !rt.isQuitting && !owner.isDestroyed() && (deps.isAuthorized ? deps.isAuthorized() : true),
    },
    input,
    picked.filePaths[0]
  );
}
