import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { extname, join, relative, resolve } from "node:path";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import mammoth from "mammoth";
import type {
  LoomChatWindowMessage,
  LoomDomainScope,
  LoomExternalSourceConfig,
  LoomExternalSourceType,
  LoomSenseDeltaItem,
} from "../../shared/src/LoomTypes.js";
import { isMindMapFileName } from "../../shared/src/AttachmentTypes.js";
import { parseMindMapJson, serializeMindMapToPlaybook } from "../../shared/src/Mindmap.js";
import { findChatRevisions } from "./ChatRevisions.js";
import { sha256Hex } from "./Guardrails.js";
import { parseJson } from "./KernelContext.js";
import type { LoomKernel } from "./Kernel.js";
import { runImmediateTx } from "./Schema.js";

// Phase 1 built-in supported extensions (strictly excludes images & videos per locked decision #9)
const PLAIN_TEXT_EXTS = new Set([".md", ".markdown", ".txt", ".json", ".yaml", ".yml", ".toml", ".csv", ".tsv", ".vtt", ".srt"]);
const SUBTITLE_EXTS = new Set([".vtt", ".srt"]);
const OFFICE_EXTS = new Set([".docx", ".xlsx", ".pptx", ".pdf"]);
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", ".next", ".turbo", ".cache"]);
const MAX_FILE_BYTES = 6 * 1024 * 1024;
const MAX_EXCERPT_CHARS = 20_000;

// ---------------------------------------------------------------------------
// 1. Read-Only Tool Filter for External Plugin Inspection
// ---------------------------------------------------------------------------

const WRITE_TOOL_TOKENS = new Set([
  "send", "post", "create", "write", "edit", "update", "patch", "delete", "del", "remove", "rm",
  "drop", "archive", "unarchive", "publish", "unpublish", "reply", "forward", "invite", "approve",
  "reject", "cancel", "exec", "execute", "run", "shell", "mutate", "modify", "set", "put", "upsert",
  "append", "insert", "add", "move", "rename", "copy", "clone", "upload", "submit", "close", "reopen",
  "merge", "assign", "unassign", "deploy", "revoke", "grant", "enable", "disable", "toggle", "clear",
  "flush", "purge", "reset", "import", "dispatch", "notify", "comment", "react", "like", "follow",
  "unfollow", "subscribe", "unsubscribe", "transfer", "pay", "charge", "refund", "book", "schedule",
  "reschedule", "kick", "ban", "unban", "trigger", "start", "stop", "restart", "kill", "terminate",
  "install", "uninstall", "link", "unlink", "lock", "unlock", "pin", "unpin", "mark", "flag", "tag",
  "untag", "label", "unlabel", "save", "store", "commit", "push", "sync_write",
]);

function tokenizeToolIdentifier(raw: string): string[] {
  const expanded = raw
    .trim()
    // Split camelCase / PascalCase boundaries: `sendMessage` -> `send_Message`, `executeSQL` -> `execute_SQL`
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
  return expanded.split(/[^a-z0-9]+/).filter(Boolean);
}

/**
 * Enforce strictly read-only capabilities when inspecting external plugins.
 * Splits camelCase/PascalCase/snake_case/kebab-case identifiers so mutating or
 * outbound tools (`sendMessage`, `add_comment`, `deleteFile`, etc.) are always stripped.
 */
export function filterReadOnlyToolNames(toolNames: string[]): string[] {
  return toolNames.filter((name) => {
    const trimmed = name.trim();
    if (!trimmed) return false;
    if (/sync_write/i.test(trimmed)) return false;
    const tokens = tokenizeToolIdentifier(trimmed);
    if (tokens.length === 0) return false;
    return !tokens.some((tok) => WRITE_TOOL_TOKENS.has(tok));
  });
}

// ---------------------------------------------------------------------------
// 2. Per-Space External Read-Only Plugin Source Configuration CRUD
// ---------------------------------------------------------------------------

function normalizeSourceType(raw: unknown): LoomExternalSourceType {
  if (raw === "cli" || raw === "workspace" || raw === "builtin") return raw;
  return "mcp";
}

export function listExternalSources(kernel: LoomKernel): LoomExternalSourceConfig[] {
  const rows = kernel.db
    .prepare(`SELECT * FROM loom_external_sources WHERE project_id = ? ORDER BY enabled DESC, display_name ASC`)
    .all(kernel.projectId) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    sourceId: String(r.source_id),
    projectId: String(r.project_id),
    pluginId: String(r.plugin_id),
    displayName: String(r.display_name),
    sourceType: normalizeSourceType(r.source_type),
    enabled: Number(r.enabled) === 1,
    domainScope: r.domain_scope === "personal" ? "personal" : "work",
    scopeInstruction: String(r.scope_instruction ?? ""),
    allowedReadTools: parseJsonArray(r.allowed_read_tools_json),
    enhancedCollectorId: r.enhanced_collector_id ? String(r.enhanced_collector_id) : null,
    lastSyncAt: r.last_sync_at ? String(r.last_sync_at) : null,
    lastError: r.last_error ? String(r.last_error) : null,
    updatedAt: String(r.updated_at),
  }));
}

export function upsertExternalSource(
  kernel: LoomKernel,
  input: Omit<LoomExternalSourceConfig, "projectId" | "updatedAt">
): LoomExternalSourceConfig {
  const now = new Date().toISOString();
  const safeReadTools = filterReadOnlyToolNames(input.allowedReadTools);
  const domainScope: LoomDomainScope = input.domainScope === "personal" ? "personal" : "work";
  runImmediateTx(kernel.db, () => {
    kernel.db
      .prepare(
        `INSERT INTO loom_external_sources (
          project_id, source_id, plugin_id, display_name, source_type, enabled, domain_scope,
          scope_instruction, allowed_read_tools_json, enhanced_collector_id, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, source_id) DO UPDATE SET
          plugin_id = excluded.plugin_id,
          display_name = excluded.display_name,
          source_type = excluded.source_type,
          enabled = excluded.enabled,
          domain_scope = excluded.domain_scope,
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
        domainScope,
        input.scopeInstruction.trim(),
        JSON.stringify(safeReadTools),
        input.enhancedCollectorId ?? null,
        now
      );
  });
  return {
    ...input,
    domainScope,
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
  input: ChatSessionCollectInput,
  batchSeen?: Set<string>
): ChatWindowDeltaResult {
  const sourceKey = `chat_session:${input.sessionId}`;
  const cursor = kernel.getIngestCursor(sourceKey);
  const { unseen, nextCursorValue } = findChatRevisions(kernel, input.sessionId, input.messages, cursor, batchSeen);
  if (!unseen.length) return { delta: null, nextCursorValue, derivativeFilePaths: [] };

  const meaningful = unseen.map((item) => item.message);
  const startIdx = unseen[0]!.index + 1;
  const endIdx = unseen[unseen.length - 1]!.index + 1;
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
    lines.push(`本窗口写入项目空间衍生文件：${derivativeFilePaths.join("、")}（原件保留在项目空间，需经脉络梳理规则单独总结引用）`);
  }

  const excerpt = lines.join("\n").slice(0, MAX_EXCERPT_CHARS);
  const eventAt = meaningful[meaningful.length - 1]!.createdAt || new Date().toISOString();
  const contentRevision = sha256Hex(JSON.stringify(unseen.map((item) => item.revision)));

  return {
    delta: {
      sourceKey,
      sourceKind: "chat_window",
      sourceLocator: `session/${input.sessionId}#m${startIdx}-m${endIdx}`,
      channelId: "veloom_chat",
      isolationKey: `chat:${input.sessionId}:m${startIdx}-${endIdx}:${contentRevision.slice(0, 12)}`,
      eventAt,
      actorPrincipal: input.ownerPrincipal ?? kernel.getSelfAnchor()?.ownerPrincipal ?? "owner",
      isOwnerAction: meaningful.some((m) => m.role === "user"),
      excerpt,
      metadata: {
        contentRevision,
        sessionId: input.sessionId,
        sessionTitle: input.sessionTitle,
        startMessageIndex: startIdx,
        endMessageIndex: endIdx,
        derivativeFilePaths,
      },
    },
    nextCursorValue,
    derivativeFilePaths,
  };
}

// ---------------------------------------------------------------------------
// 4. Built-in Workspace File Incremental Collector (MD/Text/Mindmap/Office/PDF)
// ---------------------------------------------------------------------------

function extractMindmapOutline(rawJson: string): string {
  try {
    const parsed = JSON.parse(rawJson);
    if (Array.isArray(parsed?.nodes)) {
      if (!parsed.nodes.some((node: { id?: string } | null) => typeof node?.id === "string")) return rawJson;
    } else if (!parsed?.nodes?.[parsed.rootId]) {
      return rawJson;
    }
    const doc = parseMindMapJson(rawJson);
    const outline = serializeMindMapToPlaybook(doc).trim();
    return doc.title === doc.nodes[doc.rootId]?.label ? outline : [doc.title, outline].join("\n");
  } catch {
    return rawJson;
  }
}

async function extractPptxText(buf: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(buf);
  const slideNames = Object.keys(zip.files)
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const slides: string[] = [];
  for (const name of slideNames) {
    const xml = await zip.files[name]!.async("string");
    const texts = [...xml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((m) => m[1]!.trim()).filter(Boolean);
    if (texts.length > 0) slides.push(texts.join(" "));
  }
  return slides.join("\n");
}

async function extractXlsxText(buf: Buffer): Promise<string> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer);
  const lines: string[] = [];
  wb.eachSheet((sheet) => {
    lines.push(`## 工作表：${sheet.name}`);
    sheet.eachRow((row) => {
      const vals = (row.values as unknown[]).slice(1).map((v) => String(v ?? "").trim()).filter(Boolean);
      if (vals.length > 0) lines.push(vals.join(" | "));
    });
  });
  return lines.join("\n");
}

async function extractPdfText(buf: Buffer): Promise<string> {
  try {
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = pdfjs.getDocument({ data: new Uint8Array(buf), useSystemFonts: true });
    try {
      const doc = await task.promise;
      const pages: string[] = [];
      for (let i = 1; i <= doc.numPages; i++) {
        const page = await doc.getPage(i);
        const tc = await page.getTextContent();
        const text = tc.items
          .map((it) => ("str" in it && typeof it.str === "string" ? it.str : ""))
          .join(" ").replace(/\s+/g, " ").trim();
        if (text) pages.push(text);
        page.cleanup();
      }
      return pages.join("\n");
    } finally {
      await task.destroy();
    }
  } catch {
    return "";
  }
}

export function normalizeSubtitleTranscript(raw: string): string {
  const blocks = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split(/\n{2,}/);
  const lines: string[] = [];
  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed || /^WEBVTT\b/i.test(trimmed) || /^(?:NOTE|STYLE|REGION)\b/i.test(trimmed)) continue;
    const rawLines = trimmed.split("\n");
    const contentLines: string[] = [];
    for (const line of rawLines) {
      const clean = line.trim();
      if (!clean) continue;
      if (/^\d+$/.test(clean) && contentLines.length === 0) continue;
      if (/^(?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{3}\s*-->\s*(?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{3}/.test(clean)) continue;
      const spoken = clean
        .replace(/<v(?:\.[^>\s]+)?\s+([^>]+)>/gi, "$1: ")
        .replace(/<\/?[^>]+>/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (spoken) contentLines.push(spoken);
    }
    const joined = contentLines.join(" ");
    if (joined && lines[lines.length - 1] !== joined) lines.push(joined);
  }
  return lines.join("\n").trim();
}

async function extractFileText(fullPath: string, buf: Buffer): Promise<string | null> {
  const lower = fullPath.toLowerCase();
  const ext = extname(lower);
  if (isMindMapFileName(fullPath)) return extractMindmapOutline(buf.toString("utf8"));
  if (PLAIN_TEXT_EXTS.has(ext)) {
    const text = buf.toString("utf8");
    if (text.includes("\0")) return null;
    return SUBTITLE_EXTS.has(ext) ? normalizeSubtitleTranscript(text) : text.trim();
  }
  if (ext === ".docx") return (await mammoth.extractRawText({ buffer: buf })).value.trim();
  if (ext === ".xlsx") return extractXlsxText(buf);
  if (ext === ".pptx") return extractPptxText(buf);
  if (ext === ".pdf") return extractPdfText(buf);
  return null;
}

function isSupportedWorkspaceFile(fileNameOrPath: string): boolean {
  const ext = extname(fileNameOrPath).toLowerCase();
  return isMindMapFileName(fileNameOrPath) || PLAIN_TEXT_EXTS.has(ext) || OFFICE_EXTS.has(ext);
}

export async function extractSupportedWorkspaceFileText(fullPath: string): Promise<string | null> {
  if (!isSupportedWorkspaceFile(fullPath)) return null;
  const info = await lstat(fullPath);
  if (!info.isFile() || !info.size || info.size > MAX_FILE_BYTES) return null;
  const text = await extractFileText(fullPath, await readFile(fullPath));
  return text?.slice(0, MAX_EXCERPT_CHARS) ?? null;
}

const TEXT_BLOCK_SIZE = 1024;

function workspaceExcerpt(text: string, previousCursor?: string) {
  const blocks: string[] = [];
  for (let i = 0; i < text.length; i += TEXT_BLOCK_SIZE) {
    blocks.push(sha256Hex(text.slice(i, i + TEXT_BLOCK_SIZE)).slice(0, 24));
  }
  let previousBlocks: string[] | undefined;
  let previousRevision: string | undefined;
  if (previousCursor?.startsWith("{")) {
    const value = parseJson<{ blocks?: string[]; revision?: string }>(previousCursor, {});
    previousRevision = value.revision;
    if (Array.isArray(value.blocks)) previousBlocks = value.blocks;
  }
  const sameText = previousBlocks?.length === blocks.length && blocks.every((hash, i) => hash === previousBlocks![i]);
  let excerpt = text.slice(0, MAX_EXCERPT_CHARS);
  if (previousCursor && text.length > 14_000) {
    if (previousBlocks) {
      const changed = blocks.flatMap((hash, i) => hash === previousBlocks[i] ? [] : [i]);
      // If only trailing blocks disappeared, include the new end of the document.
      if (!changed.length) changed.push(blocks.length - 1);
      const selected = changed.length <= 8 ? changed
        : [
            changed[0]!,
            changed[1]!,
            changed[Math.floor(changed.length * 0.35)]!,
            changed[Math.floor(changed.length * 0.65)]!,
            changed[changed.length - 2]!,
            changed.at(-1)!,
          ];
      excerpt = selected.map((i) => text.slice(Math.max(0, i * TEXT_BLOCK_SIZE - 48), (i + 1) * TEXT_BLOCK_SIZE + 48)).join("\n…\n");
    } else {
      // Legacy cursors have no block map. Keep both head and changed tail visible within the model's input budget.
      excerpt = text.slice(0, 7_200) + "\n…\n" + text.slice(-7_200);
    }
  } else if (!previousCursor && text.length > MAX_EXCERPT_CHARS) {
    // First-time large file intake: preserve both opening context/TOC and closing conclusions/next steps.
    excerpt = text.slice(0, 13_000) + "\n…\n" + text.slice(-6_800);
  }
  return { excerpt, blocks, sameText, previousRevision };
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
      if (isSupportedWorkspaceFile(entry.name)) {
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
  nextCursorValue: string;
}

/**
 * Incrementally scan workspace files (or a targeted subset such as chat derivatives)
 * using content-hash cursors (`loom_ingest_cursors`). Unchanged files emit zero items!
 * Never copies raw files into the Loom directory.
 */
export async function collectWorkspaceFileDeltas(
  kernel: LoomKernel,
  projectRoot: string,
  options?: {
    onlyRelativePaths?: string[];
    workspaceId?: string;
    workspaceName?: string;
    domainScope?: LoomDomainScope;
    scopeInstruction?: string;
  }
): Promise<WorkspaceFileDeltaItem[]> {
  const root = resolve(projectRoot);
  const candidatePaths = options?.onlyRelativePaths
    ? options.onlyRelativePaths.map((rel) => resolve(root, rel)).filter((p) => p.startsWith(root))
    : await walkSupportedFiles(root);

  const wsPrefix = options?.workspaceId ? `${options.workspaceId}:` : "";
  const domainPrefix = options?.domainScope ? `[归属域：${options.domainScope === "personal" ? "个人" : "工作"}]` : "";
  const wsHeader = options?.workspaceName
    ? `${domainPrefix}[工作区：${options.workspaceName}]${options.scopeInstruction ? ` [范围：${options.scopeInstruction}]` : ""}\n`
    : domainPrefix
      ? `${domainPrefix}\n`
      : "";

  const deltas: WorkspaceFileDeltaItem[] = [];
  for (const fullPath of candidatePaths) {
    try {
      const info = await lstat(fullPath);
      if (!info.isFile() || !info.size || info.size > MAX_FILE_BYTES) continue;
      const rel = relative(root, fullPath).replace(/\\/g, "/");
      if (!rel || rel.startsWith("..") || !isSupportedWorkspaceFile(fullPath)) continue;
      const sourceKey = `workspace_file:${wsPrefix}${rel}`;
      const previous = kernel.getIngestCursor(sourceKey);
      const bytes = await readFile(fullPath);
      const contentHash = createHash("sha256").update(bytes).digest("hex");
      if (previous?.contentHash === contentHash) continue;

      const text = await extractFileText(fullPath, bytes);
      if (!text?.trim()) continue;
      const mtimeIso = info.mtime.toISOString();
      const { excerpt, blocks, sameText, previousRevision } = workspaceExcerpt(text, previous?.cursorValue);
      const revision = sha256Hex(JSON.stringify([previousRevision ?? previous?.contentHash ?? null, contentHash]));
      const nextCursorValue = JSON.stringify({ mtime: mtimeIso, blocks, revision });
      // A format-only rewrite or an unchanged legacy excerpt already has a receipt.
      const unchangedLegacy = previous?.cursorValue === mtimeIso &&
        previous.contentHash === sha256Hex(text.slice(0, MAX_EXCERPT_CHARS));
      if (sameText || unchangedLegacy) {
        kernel.db.prepare(
          "UPDATE loom_ingest_cursors SET cursor_value = ?, content_hash = ? WHERE project_id = ? AND source_key = ? AND content_hash = ?"
        ).run(nextCursorValue, contentHash, kernel.projectId, sourceKey, previous!.contentHash);
        continue;
      }
      deltas.push({
        sourceKey, contentHash, mtimeIso, nextCursorValue,
        delta: {
          sourceKey,
          sourceKind: "workspace_file",
          sourceLocator: options?.workspaceName ? `workspace:${options.workspaceName}/${rel}` : `workspace:${rel}`,
          channelId: options?.workspaceId ? `workspace:${options.workspaceId}` : "veloom_workspace",
          isolationKey: `file:${wsPrefix}${rel}:${contentHash.slice(0, 10)}`,
          eventAt: mtimeIso,
          actorPrincipal: kernel.getSelfAnchor()?.ownerPrincipal ?? "owner",
          isOwnerAction: true,
          excerpt: wsHeader ? `${wsHeader}${excerpt}`.slice(0, MAX_EXCERPT_CHARS) : excerpt,
          metadata: {
            relativePath: rel,
            ...(options?.workspaceId ? { workspaceProjectId: options.workspaceId } : {}),
            ...(options?.workspaceName ? { workspaceName: options.workspaceName } : {}),
            ...(options?.domainScope ? { domainScope: options.domainScope } : {}),
            contentHash,
            contentRevision: revision,
            bytes: info.size,
          },
        },
      });
    } catch {
      // skip unreadable file safely
    }
  }
  return deltas;
}
