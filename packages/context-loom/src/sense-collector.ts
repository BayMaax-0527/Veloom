import { lstat, readdir, readFile } from "node:fs/promises";
import { extname, join, relative, resolve } from "node:path";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import mammoth from "mammoth";
import type {
  LoomChatWindowMessage,
  LoomExternalSourceConfig,
  LoomSenseDeltaItem,
} from "../../shared/src/loom-types.js";
import { sha256Hex } from "./guardrails.js";
import type { LoomKernel } from "./kernel.js";
import { runImmediateTx } from "./schema.js";

// Phase 1 built-in supported extensions (strictly excludes images & videos per locked decision #9)
const PLAIN_TEXT_EXTS = new Set([".md", ".markdown", ".txt", ".json", ".yaml", ".yml", ".toml", ".csv", ".tsv"]);
const OFFICE_EXTS = new Set([".docx", ".xlsx", ".pptx", ".pdf"]);
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", ".next", ".turbo", ".cache"]);
const MAX_FILE_BYTES = 6 * 1024 * 1024;
const MAX_EXCERPT_CHARS = 6_000;

// ---------------------------------------------------------------------------
// 1. Read-Only Tool Filter for External Plugin Inspection
// ---------------------------------------------------------------------------

const WRITE_TOOL_RE =
  /(^|[_.-])(send|post|create|write|edit|update|patch|delete|remove|drop|archive|publish|reply|forward|invite|approve|reject|cancel|exec|run|shell|mutate|set|put|upsert|append|move|rename|upload|sync_write)($|[_.-])/i;

/**
 * Enforce strictly read-only capabilities when inspecting external plugins.
 * Any tool/action resembling mutation or outbound side-effects is stripped.
 */
export function filterReadOnlyToolNames(toolNames: string[]): string[] {
  return toolNames.filter((name) => !WRITE_TOOL_RE.test(name.trim()));
}

// ---------------------------------------------------------------------------
// 2. Per-Space External Read-Only Plugin Source Configuration CRUD
// ---------------------------------------------------------------------------

export function listExternalSources(kernel: LoomKernel): LoomExternalSourceConfig[] {
  const rows = kernel.db
    .prepare(`SELECT * FROM loom_external_sources WHERE project_id = ? ORDER BY enabled DESC, display_name ASC`)
    .all(kernel.projectId) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    sourceId: String(r.source_id),
    projectId: String(r.project_id),
    pluginId: String(r.plugin_id),
    displayName: String(r.display_name),
    sourceType: (r.source_type === "cli" ? "cli" : "mcp") as "mcp" | "cli",
    enabled: Number(r.enabled) === 1,
    scopeInstruction: String(r.scope_instruction ?? ""),
    allowedReadTools: parseJsonArray(r.allowed_read_tools_json),
    enhancedCollectorId: r.enhanced_collector_id ? String(r.enhanced_collector_id) : null,
    updatedAt: String(r.updated_at),
  }));
}

export function upsertExternalSource(
  kernel: LoomKernel,
  input: Omit<LoomExternalSourceConfig, "projectId" | "updatedAt">
): LoomExternalSourceConfig {
  const now = new Date().toISOString();
  const safeReadTools = filterReadOnlyToolNames(input.allowedReadTools);
  runImmediateTx(kernel.db, () => {
    kernel.db
      .prepare(
        `INSERT INTO loom_external_sources (
          project_id, source_id, plugin_id, display_name, source_type, enabled,
          scope_instruction, allowed_read_tools_json, enhanced_collector_id, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, source_id) DO UPDATE SET
          plugin_id = excluded.plugin_id,
          display_name = excluded.display_name,
          source_type = excluded.source_type,
          enabled = excluded.enabled,
          scope_instruction = excluded.scope_instruction,
          allowed_read_tools_json = excluded.allowed_read_tools_json,
          enhanced_collector_id = excluded.enhanced_collector_id,
          updated_at = excluded.updated_at`
      )
      .run(
        kernel.projectId,
        input.sourceId,
        input.pluginId,
        input.displayName.trim(),
        input.sourceType,
        input.enabled ? 1 : 0,
        input.scopeInstruction.trim(),
        JSON.stringify(safeReadTools),
        input.enhancedCollectorId ?? null,
        now
      );
  });
  return {
    ...input,
    projectId: kernel.projectId,
    allowedReadTools: safeReadTools,
    updatedAt: now,
  };
}

function parseJsonArray(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// 3. Built-in Chat Session-Window Aggregator (Shared Cursor: Scheduled + Post-Chat!)
// ---------------------------------------------------------------------------

export interface ChatSessionCollectInput {
  sessionId: string;
  sessionTitle: string;
  messages: LoomChatWindowMessage[];
  ownerPrincipal?: string;
}

export interface ChatWindowDeltaResult {
  delta: LoomSenseDeltaItem | null;
  nextCursorValue: string | null;
  derivativeFilePaths: string[];
}

/**
 * Aggregate ONLY new turns of a conversation into a single denoised session window
 * (`session/<id>#mStart-mEnd`). Never ingests individual chat messages one-by-one.
 * Uses the shared `loom_ingest_cursors` table so Post-Chat Auto-Distillation and
 * Scheduled Fast Cycle NEVER double-ingest the same turns!
 */
export function collectChatSessionWindowDelta(
  kernel: LoomKernel,
  input: ChatSessionCollectInput
): ChatWindowDeltaResult {
  const sourceKey = `chat_session:${input.sessionId}`;
  const cursor = kernel.getIngestCursor(sourceKey);
  const lastCount = cursor ? Number.parseInt(cursor.cursorValue, 10) || 0 : 0;

  // Filter out empty or pure system compaction messages while preserving index positions
  const totalCount = input.messages.length;
  if (totalCount <= lastCount) {
    return { delta: null, nextCursorValue: null, derivativeFilePaths: [] };
  }

  const slice = input.messages.slice(lastCount);
  const meaningful = slice.filter((m) => m.role !== "system" && m.content.trim().length > 0);
  if (meaningful.length === 0) {
    return { delta: null, nextCursorValue: String(totalCount), derivativeFilePaths: [] };
  }

  const startIdx = lastCount + 1;
  const endIdx = totalCount;
  const derivativeSet = new Set<string>();
  const lines: string[] = [`会话《${input.sessionTitle || input.sessionId}》轮次窗口 m${startIdx}-m${endIdx}：`];

  for (const msg of meaningful) {
    const speaker = msg.role === "user" ? "用户" : "助手";
    const clipped = msg.content.replace(/\s+/g, " ").trim().slice(0, 800);
    lines.push(`[${speaker}] ${clipped}`);
    for (const filePath of msg.writtenWorkspaceFiles ?? []) {
      if (filePath.trim()) derivativeSet.add(filePath.trim());
    }
  }

  const derivativeFilePaths = [...derivativeSet];
  if (derivativeFilePaths.length > 0) {
    lines.push(`本窗口写入项目空间衍生文件：${derivativeFilePaths.join("、")}（原件保留在项目空间，需经脉络蒸馏规则单独总结引用）`);
  }

  const excerpt = lines.join("\n").slice(0, MAX_EXCERPT_CHARS);
  const eventAt = meaningful[meaningful.length - 1]!.createdAt || new Date().toISOString();

  return {
    delta: {
      sourceKey,
      sourceKind: "chat_window",
      sourceLocator: `session/${input.sessionId}#m${startIdx}-m${endIdx}`,
      channelId: "veloom_chat",
      isolationKey: `chat:${input.sessionId}:m${startIdx}-${endIdx}`,
      eventAt,
      actorPrincipal: input.ownerPrincipal ?? kernel.getSelfAnchor()?.ownerPrincipal ?? "owner",
      isOwnerAction: meaningful.some((m) => m.role === "user"),
      excerpt,
      metadata: {
        sessionId: input.sessionId,
        sessionTitle: input.sessionTitle,
        startMessageIndex: startIdx,
        endMessageIndex: endIdx,
        derivativeFilePaths,
      },
    },
    nextCursorValue: String(totalCount),
    derivativeFilePaths,
  };
}

// ---------------------------------------------------------------------------
// 4. Built-in Workspace File Incremental Collector (MD/Text/Mindmap/Office/PDF)
// ---------------------------------------------------------------------------

function extractMindmapOutline(rawJson: string): string {
  try {
    const parsed = JSON.parse(rawJson) as {
      title?: string;
      nodes?: Array<{ id?: string; data?: { label?: string; note?: string }; label?: string }>;
    };
    const parts: string[] = [];
    if (parsed.title) parts.push(`导图标题：${parsed.title}`);
    for (const node of parsed.nodes ?? []) {
      const label = node.data?.label ?? node.label ?? "";
      const note = node.data?.note ?? "";
      if (label.trim()) parts.push(note.trim() ? `- ${label.trim()}：${note.trim()}` : `- ${label.trim()}`);
    }
    return parts.join("\n").slice(0, MAX_EXCERPT_CHARS);
  } catch {
    return rawJson.slice(0, MAX_EXCERPT_CHARS);
  }
}

async function extractPptxText(buf: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(buf);
  const slideNames = Object.keys(zip.files)
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const slides: string[] = [];
  for (const name of slideNames.slice(0, 40)) {
    const xml = await zip.files[name]!.async("string");
    const texts = [...xml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((m) => m[1]!.trim()).filter(Boolean);
    if (texts.length > 0) slides.push(texts.join(" "));
  }
  return slides.join("\n").slice(0, MAX_EXCERPT_CHARS);
}

async function extractXlsxText(buf: Buffer): Promise<string> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer);
  const lines: string[] = [];
  wb.eachSheet((sheet) => {
    lines.push(`## 工作表：${sheet.name}`);
    let rowCount = 0;
    sheet.eachRow((row) => {
      if (rowCount++ >= 80) return;
      const vals = (row.values as unknown[]).slice(1).map((v) => String(v ?? "").trim()).filter(Boolean);
      if (vals.length > 0) lines.push(vals.join(" | "));
    });
  });
  return lines.join("\n").slice(0, MAX_EXCERPT_CHARS);
}

async function extractPdfText(buf: Buffer): Promise<string> {
  try {
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), useSystemFonts: true }).promise;
    const pages: string[] = [];
    const maxPages = Math.min(doc.numPages, 25);
    for (let i = 1; i <= maxPages; i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      const text = tc.items
        .map((it) => ("str" in it && typeof it.str === "string" ? it.str : ""))
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      if (text) pages.push(text);
    }
    return pages.join("\n").slice(0, MAX_EXCERPT_CHARS);
  } catch {
    return "";
  }
}

export async function extractSupportedWorkspaceFileText(fullPath: string): Promise<string | null> {
  const lower = fullPath.toLowerCase();
  const ext = extname(lower);
  if (!PLAIN_TEXT_EXTS.has(ext) && !OFFICE_EXTS.has(ext)) return null;

  const info = await lstat(fullPath);
  if (info.isSymbolicLink() || !info.isFile() || info.size === 0 || info.size > MAX_FILE_BYTES) {
    return null;
  }

  if (lower.endsWith(".mindmap.json")) {
    return extractMindmapOutline(await readFile(fullPath, "utf8"));
  }
  if (PLAIN_TEXT_EXTS.has(ext)) {
    const raw = await readFile(fullPath, "utf8");
    if (raw.includes("\0")) return null;
    return raw.trim().slice(0, MAX_EXCERPT_CHARS);
  }

  const buf = await readFile(fullPath);
  if (ext === ".docx") {
    const res = await mammoth.extractRawText({ buffer: buf });
    return res.value.trim().slice(0, MAX_EXCERPT_CHARS);
  }
  if (ext === ".xlsx") return extractXlsxText(buf);
  if (ext === ".pptx") return extractPptxText(buf);
  if (ext === ".pdf") return extractPdfText(buf);
  return null;
}

async function walkSupportedFiles(rootDir: string, currentDir = rootDir, depth = 0, out: string[] = []): Promise<string[]> {
  if (depth > 5 || out.length >= 300) return out;
  let entries;
  try {
    entries = await readdir(currentDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (out.length >= 300) break;
    if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
    const fullPath = join(currentDir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      await walkSupportedFiles(rootDir, fullPath, depth + 1, out);
    } else if (entry.isFile()) {
      const ext = extname(entry.name).toLowerCase();
      if (PLAIN_TEXT_EXTS.has(ext) || OFFICE_EXTS.has(ext)) {
        out.push(fullPath);
      }
    }
  }
  return out;
}

export interface WorkspaceFileDeltaItem {
  delta: LoomSenseDeltaItem;
  sourceKey: string;
  contentHash: string;
  mtimeIso: string;
}

/**
 * Incrementally scan workspace files (or a targeted subset such as chat derivatives)
 * using content-hash cursors (`loom_ingest_cursors`). Unchanged files emit zero items!
 * Never copies raw files into the Loom directory.
 */
export async function collectWorkspaceFileDeltas(
  kernel: LoomKernel,
  projectRoot: string,
  options?: { onlyRelativePaths?: string[] }
): Promise<WorkspaceFileDeltaItem[]> {
  const root = resolve(projectRoot);
  const candidatePaths = options?.onlyRelativePaths
    ? options.onlyRelativePaths.map((rel) => resolve(root, rel)).filter((p) => p.startsWith(root))
    : await walkSupportedFiles(root);

  const deltas: WorkspaceFileDeltaItem[] = [];
  for (const fullPath of candidatePaths) {
    try {
      const info = await lstat(fullPath);
      if (info.isSymbolicLink() || !info.isFile()) continue;
      const rel = relative(root, fullPath).replace(/\\/g, "/");
      if (!rel || rel.startsWith("..")) continue;

      const text = await extractSupportedWorkspaceFileText(fullPath);
      if (!text || !text.trim()) continue;

      const contentHash = sha256Hex(text);
      const sourceKey = `workspace_file:${rel}`;
      const prevCursor = kernel.getIngestCursor(sourceKey);
      if (prevCursor && prevCursor.contentHash === contentHash) continue;

      const mtimeIso = info.mtime.toISOString();
      deltas.push({
        sourceKey,
        contentHash,
        mtimeIso,
        delta: {
          sourceKey,
          sourceKind: "workspace_file",
          sourceLocator: `workspace:${rel}`,
          channelId: "veloom_workspace",
          isolationKey: `file:${rel}:${contentHash.slice(0, 10)}`,
          eventAt: mtimeIso,
          actorPrincipal: kernel.getSelfAnchor()?.ownerPrincipal ?? "owner",
          isOwnerAction: true,
          excerpt: text,
          metadata: { relativePath: rel, contentHash, bytes: info.size },
        },
      });
    } catch {
      // skip unreadable file safely
    }
  }
  return deltas;
}
