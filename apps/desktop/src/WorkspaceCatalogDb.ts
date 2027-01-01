import { existsSync, mkdirSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isSpreadsheetExt } from "@veloom/shared/AttachmentTypes.js";
import { PDFDocument } from "pdf-lib";
import { detectCloudPlaceholder } from "./CloudPlaceholderGuard.js";
import { quarantineCorruptedDatabase, runTransaction, verifyDatabaseIntegrity } from "./DatabaseSchema.js";
import { listSearchFiles } from "./DocumentSearch.js";
import { readPdfPages, readPptxSlides, readWordBlocks } from "./OfficePreview.js";
import { readSpreadsheetPreview } from "./Spreadsheet.js";

export type StructuredFileMetadata =
  | {
      kind: "spreadsheet";
      sheets: Array<{ name: string; headers: string[]; rowCount: number; colCount: number }>;
    }
  | { kind: "table"; headers: string[]; rowCount: number }
  | { kind: "pdf"; pageCount: number; outline: string[] }
  | { kind: "document"; headings: string[] }
  | { kind: "presentation"; slideCount: number; titles: string[] }
  | { kind: "other" };

export interface CatalogFileRow {
  filePath: string;
  projectRoot: string;
  relPath: string;
  ext: string;
  size: number;
  mtimeMs: number;
  isPlaceholder: boolean;
  metadata: StructuredFileMetadata;
  indexedAt: number;
}

export interface CatalogFtsHit {
  filePath: string;
  relPath: string;
  locator: string;
  body: string;
}

const CATALOG_SCHEMA_VERSION = 1;
const MAX_CATALOG_FILE_BYTES = 20 * 1024 * 1024;
const MAX_CATALOG_INDEX_FILES = 1_000;

function extractCsvHeaders(rawText: string, sep: string): { headers: string[]; rowCount: number } {
  const lines = rawText.split(/\r?\n/).filter((l) => l.length > 0);
  if (lines.length === 0) return { headers: [], rowCount: 0 };
  const headers = lines[0]!
    .split(sep)
    .map((c) => c.replace(/^"|"$/g, "").trim())
    .slice(0, 64);
  return { headers, rowCount: Math.max(0, lines.length - 1) };
}

/**
 * Extracts lightweight, zero-vector structured metadata for cross-document lookup
 * (sheet headers, table columns, PDF page count, Word/MD headings, PPT slide titles).
 */
export async function extractStructuredFileMetadata(
  filePath: string,
  ext: string
): Promise<{ metadata: StructuredFileMetadata; indexText: string }> {
  const lower = ext.toLowerCase();
  try {
    if (lower === ".csv" || lower === ".tsv") {
      const text = (await readFile(filePath, "utf8")).slice(0, 128 * 1024);
      const parsed = extractCsvHeaders(text, lower === ".tsv" ? "\t" : ",");
      return {
        metadata: { kind: "table", headers: parsed.headers, rowCount: parsed.rowCount },
        indexText: `${parsed.headers.join(" ")}\n${text.slice(0, 16_000)}`,
      };
    }
    if (isSpreadsheetExt(lower)) {
      const preview = await readSpreadsheetPreview(filePath);
      const sheets = preview.sheets.slice(0, 20).map((sheet) => {
        const headers = (sheet.rows[0] ?? [])
          .map((cell) => String(cell ?? "").trim())
          .filter(Boolean)
          .slice(0, 64);
        return {
          name: sheet.name,
          headers,
          rowCount: sheet.totalRows,
          colCount: sheet.totalCols,
        };
      });
      const sampleText = preview.sheets
        .slice(0, 5)
        .flatMap((sheet) => sheet.rows.slice(0, 40).map((r) => r.join(" ")))
        .join("\n")
        .slice(0, 16_000);
      return {
        metadata: { kind: "spreadsheet", sheets },
        indexText: `${sheets.map((s) => `${s.name} ${s.headers.join(" ")}`).join(" ")}\n${sampleText}`,
      };
    }
    if (lower === ".pdf") {
      const buf = await readFile(filePath);
      const doc = await PDFDocument.load(buf, { ignoreEncryption: true });
      const pageCount = doc.getPageCount();
      const outline: string[] = [];
      const textChunks: string[] = [];
      const metaText = [doc.getTitle(), doc.getAuthor(), doc.getSubject()].filter(Boolean).join(" ");
      if (metaText) textChunks.push(metaText);
      try {
        let chars = metaText.length;
        for await (const page of readPdfPages(filePath, 8)) {
          const snippet = page.text.trim();
          if (snippet) {
            textChunks.push(snippet);
            chars += snippet.length;
            if (outline.length < 24) {
              const firstLine = snippet.split(/\r?\n/)[0]?.trim().slice(0, 80);
              if (firstLine) outline.push(`P${page.number}: ${firstLine}`);
            }
          }
          if (chars >= 12_000) break;
        }
      } catch {
        // Fallback to metadata-only indexing when pdfjs extraction fails
      }
      return {
        metadata: { kind: "pdf", pageCount, outline },
        indexText: textChunks.join("\n").slice(0, 16_000),
      };
    }
    if (lower === ".docx" || lower === ".doc") {
      const doc = await readWordBlocks(filePath);
      const headings = doc.blocks
        .filter((b) => b.type === "heading")
        .map((b) => b.text.trim())
        .filter(Boolean)
        .slice(0, 60);
      const body = doc.blocks
        .slice(0, 120)
        .map((b) => b.text)
        .join("\n")
        .slice(0, 16_000);
      return { metadata: { kind: "document", headings }, indexText: body };
    }
    if (lower === ".pptx") {
      const ppt = await readPptxSlides(filePath);
      const titles = ppt.slides
        .map((s) => s.title?.trim() ?? "")
        .filter(Boolean)
        .slice(0, 60);
      const body = ppt.slides
        .slice(0, 40)
        .map((s) => [s.title, ...s.blocks.map((b) => b.text)].join(" "))
        .join("\n")
        .slice(0, 16_000);
      return { metadata: { kind: "presentation", slideCount: ppt.slides.length, titles }, indexText: body };
    }
    if (lower === ".md" || lower === ".markdown") {
      const raw = (await readFile(filePath, "utf8")).slice(0, 128 * 1024);
      const headings = raw
        .split(/\r?\n/)
        .filter((l) => /^#{1,4}\s+/.test(l))
        .map((l) => l.replace(/^#{1,4}\s+/, "").trim())
        .slice(0, 60);
      return { metadata: { kind: "document", headings }, indexText: raw.slice(0, 16_000) };
    }
    if (lower === ".txt" || lower === ".json" || lower === ".ts" || lower === ".js" || lower === ".py") {
      const raw = (await readFile(filePath, "utf8")).slice(0, 32 * 1024);
      return { metadata: { kind: "other" }, indexText: raw.slice(0, 16_000) };
    }
  } catch {
    // Best-effort metadata extraction
  }
  return { metadata: { kind: "other" }, indexText: "" };
}

export class WorkspaceCatalogDb {
  readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec(
        "PRAGMA busy_timeout=4000; PRAGMA journal_mode=WAL; PRAGMA journal_size_limit=33554432; PRAGMA synchronous=NORMAL;"
      );
      if (dbPath !== ":memory:") {
        const integrity = verifyDatabaseIntegrity(this.db);
        if (!integrity.ok) {
          throw new Error(`工作区目录索引完整性校验失败（${integrity.detail}）`);
        }
      }
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS catalog_files (
          file_path TEXT PRIMARY KEY,
          project_root TEXT NOT NULL,
          rel_path TEXT NOT NULL,
          ext TEXT NOT NULL,
          size INTEGER NOT NULL,
          mtime_ms REAL NOT NULL,
          is_placeholder INTEGER NOT NULL DEFAULT 0,
          meta_json TEXT NOT NULL,
          indexed_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_catalog_files_project ON catalog_files(project_root, ext);
        CREATE VIRTUAL TABLE IF NOT EXISTS catalog_chunks_fts USING fts5(
          file_path UNINDEXED,
          project_root UNINDEXED,
          rel_path UNINDEXED,
          locator UNINDEXED,
          location_json UNINDEXED,
          body,
          tokenize='unicode61'
        );
        PRAGMA user_version = ${CATALOG_SCHEMA_VERSION};
      `);
    } catch (err) {
      try {
        this.db.close();
      } catch {
        // ignore secondary close error
      }
      throw err;
    }
  }

  async indexProjectFiles(
    projectRoot: string,
    options?: { maxFiles?: number; readOnlyMountDirs?: readonly string[]; signal?: AbortSignal }
  ): Promise<{ indexed: number; skippedUnchanged: number; placeholders: number; pruned: number }> {
    const maxFiles = Math.max(1, options?.maxFiles ?? MAX_CATALOG_INDEX_FILES);
    const signal = options?.signal;
    if (signal?.aborted || !this.db.isOpen) {
      return { indexed: 0, skippedUnchanged: 0, placeholders: 0, pruned: 0 };
    }
    const allScanned = await listSearchFiles(projectRoot, {
      includePlaceholders: true,
      readOnlyMountDirs: options?.readOnlyMountDirs,
    });
    if (signal?.aborted || !this.db.isOpen) {
      return { indexed: 0, skippedUnchanged: 0, placeholders: 0, pruned: 0 };
    }
    const truncated = allScanned.length > maxFiles;
    const files = allScanned.slice(0, maxFiles);
    const selectExisting = this.db.prepare(
      "SELECT size, mtime_ms, is_placeholder FROM catalog_files WHERE file_path = ?"
    );
    const upsertFile = this.db.prepare(
      `INSERT INTO catalog_files (
         file_path, project_root, rel_path, ext, size, mtime_ms, is_placeholder, meta_json, indexed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(file_path) DO UPDATE SET
         project_root=excluded.project_root, rel_path=excluded.rel_path, ext=excluded.ext,
         size=excluded.size, mtime_ms=excluded.mtime_ms, is_placeholder=excluded.is_placeholder,
         meta_json=excluded.meta_json, indexed_at=excluded.indexed_at`
    );
    const deleteFts = this.db.prepare("DELETE FROM catalog_chunks_fts WHERE file_path = ?");
    const deleteFileRow = this.db.prepare("DELETE FROM catalog_files WHERE file_path = ?");
    const insertFts = this.db.prepare(
      "INSERT INTO catalog_chunks_fts (file_path, project_root, rel_path, locator, location_json, body) VALUES (?, ?, ?, ?, ?, ?)"
    );

    let indexed = 0;
    let skippedUnchanged = 0;
    let placeholders = 0;
    let pruned = 0;
    const now = Date.now();
    const seenPaths = new Set<string>();

    for (const file of files) {
      if (signal?.aborted || !this.db.isOpen) {
        return { indexed, skippedUnchanged, placeholders, pruned };
      }
      if (!existsSync(file.path)) continue;
      seenPaths.add(file.path);
      const placeholder = await detectCloudPlaceholder(file.path, file.name);
      if (signal?.aborted || !this.db.isOpen) {
        return { indexed, skippedUnchanged, placeholders, pruned };
      }
      if (placeholder.isPlaceholder) {
        placeholders += 1;
        runTransaction(this.db, () => {
          upsertFile.run(
            file.path,
            projectRoot,
            file.relativePath,
            file.ext,
            0,
            0,
            1,
            JSON.stringify({ kind: "other" }),
            now
          );
          deleteFts.run(file.path);
        });
        continue;
      }
      const info = await stat(file.path).catch(() => null);
      if (!info?.isFile() || info.size > MAX_CATALOG_FILE_BYTES) continue;
      if (!this.db.isOpen) break;
      const prev = selectExisting.get(file.path) as
        | { size?: number; mtime_ms?: number; is_placeholder?: number }
        | undefined;
      if (
        prev &&
        Number(prev.is_placeholder) === 0 &&
        Number(prev.size) === info.size &&
        Number(prev.mtime_ms) === info.mtimeMs
      ) {
        skippedUnchanged += 1;
        continue;
      }
      const ext = file.ext || extname(file.name).toLowerCase();
      const { metadata, indexText } = await extractStructuredFileMetadata(file.path, ext);
      if (signal?.aborted || !this.db.isOpen) {
        return { indexed, skippedUnchanged, placeholders, pruned };
      }
      runTransaction(this.db, () => {
        upsertFile.run(
          file.path,
          projectRoot,
          file.relativePath,
          ext,
          info.size,
          info.mtimeMs,
          0,
          JSON.stringify(metadata),
          now
        );
        deleteFts.run(file.path);
        if (indexText.trim()) {
          insertFts.run(file.path, projectRoot, file.relativePath, "catalog", "{}", indexText);
        }
      });
      indexed += 1;
    }

    if (!truncated && !signal?.aborted && this.db.isOpen) {
      const existingRows = this.db
        .prepare("SELECT file_path FROM catalog_files WHERE project_root = ?")
        .all(projectRoot) as Array<{ file_path: string }>;
      runTransaction(this.db, () => {
        for (const row of existingRows) {
          if (!seenPaths.has(row.file_path)) {
            deleteFileRow.run(row.file_path);
            deleteFts.run(row.file_path);
            pruned += 1;
          }
        }
      });
    }

    return { indexed, skippedUnchanged, placeholders, pruned };
  }

  searchFts(projectRoot: string, query: string, limit = 30): CatalogFtsHit[] {
    const clean = query
      .trim()
      .replace(/["'*:^()]/g, " ")
      .split(/\s+/)
      .filter(Boolean)
      .map((tok) => `"${tok}"`)
      .join(" AND ");
    if (!clean) return [];
    const max = Math.max(1, Math.min(200, Math.floor(limit)));
    try {
      const rows = this.db
        .prepare(
          `SELECT file_path, rel_path, locator, body
           FROM catalog_chunks_fts
           WHERE project_root = ? AND catalog_chunks_fts MATCH ?
           LIMIT ?`
        )
        .all(projectRoot, clean, max) as Array<Record<string, unknown>>;
      return rows.map((r) => ({
        filePath: String(r.file_path),
        relPath: String(r.rel_path),
        locator: String(r.locator),
        body: String(r.body),
      }));
    } catch {
      return [];
    }
  }

  queryCatalog(
    projectRoot: string,
    options?: { ext?: string; query?: string; limit?: number }
  ): CatalogFileRow[] {
    const max = Math.max(1, Math.min(500, Math.floor(options?.limit ?? 100)));
    const rows = options?.ext
      ? (this.db
          .prepare(
            "SELECT * FROM catalog_files WHERE project_root = ? AND ext = ? ORDER BY mtime_ms DESC LIMIT ?"
          )
          .all(projectRoot, options.ext.toLowerCase(), max) as Array<Record<string, unknown>>)
      : (this.db
          .prepare("SELECT * FROM catalog_files WHERE project_root = ? ORDER BY mtime_ms DESC LIMIT ?")
          .all(projectRoot, max) as Array<Record<string, unknown>>);
    const q = options?.query?.trim().toLowerCase() ?? "";
    const out: CatalogFileRow[] = [];
    for (const r of rows) {
      const relPath = String(r.rel_path);
      const metaJson = String(r.meta_json || "{}");
      if (q && !relPath.toLowerCase().includes(q) && !metaJson.toLowerCase().includes(q)) continue;
      let metadata: StructuredFileMetadata = { kind: "other" };
      try {
        metadata = JSON.parse(metaJson) as StructuredFileMetadata;
      } catch {
        metadata = { kind: "other" };
      }
      out.push({
        filePath: String(r.file_path),
        projectRoot: String(r.project_root),
        relPath,
        ext: String(r.ext),
        size: Number(r.size ?? 0),
        mtimeMs: Number(r.mtime_ms ?? 0),
        isPlaceholder: Number(r.is_placeholder ?? 0) === 1,
        metadata,
        indexedAt: Number(r.indexed_at ?? 0),
      });
    }
    return out;
  }

  close(): void {
    if (this.db.isOpen) {
      try {
        this.db.exec("PRAGMA wal_checkpoint(PASSIVE);");
      } catch {
        // ignore
      }
      this.db.close();
    }
  }
}

const sharedCatalogDbs = new Map<string, WorkspaceCatalogDb>();
const refreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
const refreshControllers = new Set<AbortController>();
const inflightRefreshes = new Set<Promise<unknown>>();

export function getSharedWorkspaceCatalogDb(dataDir: string): WorkspaceCatalogDb {
  const dbPath = join(dataDir, "cache", "workspace-catalog.sqlite");
  let inst = sharedCatalogDbs.get(dbPath);
  if (!inst || !inst.db.isOpen) {
    try {
      inst = new WorkspaceCatalogDb(dbPath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/integrity|完整性|malformed|corrupt|not a database/i.test(msg)) {
        quarantineCorruptedDatabase(dbPath);
        inst = new WorkspaceCatalogDb(dbPath);
      } else {
        throw err;
      }
    }
    sharedCatalogDbs.set(dbPath, inst);
  }
  return inst;
}

export function scheduleBackgroundCatalogRefresh(
  dataDir: string | null | undefined,
  projectRoot: string,
  readOnlyMountDirs?: readonly string[]
): void {
  if (!dataDir?.trim() || !projectRoot?.trim()) return;
  const key = `${dataDir}::${projectRoot}`;
  if (refreshTimers.has(key)) return;
  const timer = setTimeout(() => {
    refreshTimers.delete(key);
    const controller = new AbortController();
    refreshControllers.add(controller);
    try {
      const db = getSharedWorkspaceCatalogDb(dataDir);
      const task = db
        .indexProjectFiles(projectRoot, { readOnlyMountDirs, signal: controller.signal })
        .catch(() => {})
        .finally(() => {
          refreshControllers.delete(controller);
          inflightRefreshes.delete(task);
        });
      inflightRefreshes.add(task);
    } catch {
      refreshControllers.delete(controller);
      // non-fatal background refresh
    }
  }, 1_500);
  timer.unref?.();
  refreshTimers.set(key, timer);
}

export async function closeAllWorkspaceCatalogDbs(): Promise<void> {
  for (const timer of refreshTimers.values()) clearTimeout(timer);
  refreshTimers.clear();
  for (const controller of refreshControllers) {
    controller.abort();
  }
  refreshControllers.clear();
  if (inflightRefreshes.size > 0) {
    await Promise.allSettled([...inflightRefreshes]);
    inflightRefreshes.clear();
  }
  for (const db of sharedCatalogDbs.values()) {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
  sharedCatalogDbs.clear();
}
