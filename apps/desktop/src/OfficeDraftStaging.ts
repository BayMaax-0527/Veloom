import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, stat } from "node:fs/promises";
import { extname, join, relative, resolve } from "node:path";
import type { ApiToolExecResult } from "@veloom/acp-gateway";
import type {
  CanvasDraftRecord,
  DocumentCompareWordSpan,
  OfficeDraftDiffRow,
  OfficeDraftFormat,
  OfficeDraftMeta,
  PermissionPolicy,
} from "@veloom/shared";
import { writeCanvasDraft } from "@veloom/shared/CanvasState.js";
import {
  type DocumentScope,
  guardDocumentEdit,
  readStructuredDocument,
} from "@veloom/shared/DocumentReader.js";
import { emptyAppendResult, officeEditPreview } from "@veloom/shared/OfficeEditPreview.js";
import {
  type DocxEditOp,
  editDocxInPlace,
  editPptxInPlace,
  editXlsxInPlace,
  type PptxEditOp,
  type XlsxEditOp,
} from "@veloom/shared/OfficeInPlaceEditor.js";
import { writeBufferAtomically } from "@veloom/shared/OfficeXmlHelpers.js";
import { resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { isContainedPath } from "@veloom/shared/SensitivePathRules.js";
import { diffArrays, diffWordsWithSpace } from "diff";
import { compareWorkspaceDocuments } from "./DocumentCompareEngine.js";
import { isProtectedSensitiveFile } from "./SecurityRules.js";

const MAX_OFFICE_DIFF_ROWS = 400;
const MAX_WORD_DIFF_CHARS = 6_000;
const MAX_SUMMARY_CHARS = 1_600;

export type OfficeDraftToolName = "veloom_edit_xlsx" | "veloom_edit_docx" | "veloom_edit_pptx";

export interface StageOfficeEditDraftInput {
  tool: OfficeDraftToolName;
  rawPath: string;
  ops: unknown[];
  rationale?: string;
  projectRoot: string;
  draftsDir: string;
  dataDir?: string | null;
  documentScopes?: ReadonlyMap<string, DocumentScope>;
  permissionPolicy?: PermissionPolicy;
  signal?: AbortSignal;
  onDraftProposed?: (draft: CanvasDraftRecord) => Promise<void> | void;
}

export async function computeFileSha256(filePath: string): Promise<string> {
  const bytes = await readFile(filePath);
  return createHash("sha256").update(bytes).digest("hex");
}

function officeFormatForTool(tool: OfficeDraftToolName): OfficeDraftFormat {
  if (tool === "veloom_edit_xlsx") return "xlsx";
  if (tool === "veloom_edit_docx") return "docx";
  return "pptx";
}

function buildWordSpans(before: string, after: string): DocumentCompareWordSpan[] | undefined {
  if (before.length > MAX_WORD_DIFF_CHARS || after.length > MAX_WORD_DIFF_CHARS) return undefined;
  const merged: DocumentCompareWordSpan[] = [];
  for (const part of diffWordsWithSpace(before, after)) {
    if (!part.value) continue;
    const kind: DocumentCompareWordSpan["kind"] = part.added ? "added" : part.removed ? "removed" : "equal";
    const prev = merged[merged.length - 1];
    if (prev && prev.kind === kind) prev.value += part.value;
    else merged.push({ kind, value: part.value });
  }
  return merged;
}

function formatCellValue(value: string, formula?: string): string {
  const cleanVal = value ?? "";
  if (formula) {
    return cleanVal ? `${cleanVal} (${formula})` : formula;
  }
  return cleanVal;
}

interface SlideAnchorBlock {
  anchor: string;
  text: string;
}

function parseSlideHeader(line: string): { slideNum: string; tail: string } | null {
  if (!line.startsWith("[")) return null;
  const closeIdx = line.indexOf("]");
  if (closeIdx < 2) return null;
  const inside = line.slice(1, closeIdx).trim();
  const numMatch = /\b(\d+)\b/.exec(inside);
  if (!numMatch) return null;
  const lower = inside.toLowerCase();
  if (!lower.startsWith("slide") && !inside.startsWith("幻灯片")) return null;
  return { slideNum: numMatch[1]!, tail: line.slice(closeIdx + 1).trim() };
}

async function extractPptxSlideBlocks(filePath: string, signal?: AbortSignal): Promise<SlideAnchorBlock[]> {
  const doc = await readStructuredDocument({ filePath, mode: "read", layer: "text", signal });
  const blocks: SlideAnchorBlock[] = [];
  let slideLabel = "Slide 1";
  let itemIdx = 0;
  for (const rawLine of doc.text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parsed = parseSlideHeader(line);
    if (parsed) {
      slideLabel = `Slide ${parsed.slideNum}`;
      itemIdx = 0;
      if (parsed.tail) {
        itemIdx += 1;
        blocks.push({ anchor: `${slideLabel} · #${itemIdx}`, text: parsed.tail });
      }
      continue;
    }
    itemIdx += 1;
    blocks.push({ anchor: `${slideLabel} · #${itemIdx}`, text: line });
  }
  return blocks;
}

function diffPptxBlocks(
  baseBlocks: SlideAnchorBlock[],
  stagedBlocks: SlideAnchorBlock[]
): {
  rows: OfficeDraftDiffRow[];
  addedCount: number;
  removedCount: number;
  modifiedCount: number;
  truncated: boolean;
} {
  const parts = diffArrays(baseBlocks, stagedBlocks, {
    comparator: (a, b) => a.text === b.text,
    maxEditLength: 3_000,
    timeout: 4_000,
  });
  const rows: OfficeDraftDiffRow[] = [];
  let addedCount = 0;
  let removedCount = 0;
  let modifiedCount = 0;
  let truncated = false;

  const pushRow = (row: Omit<OfficeDraftDiffRow, "id">) => {
    if (rows.length >= MAX_OFFICE_DIFF_ROWS) {
      truncated = true;
      return;
    }
    rows.push({ id: `row-${rows.length + 1}`, ...row });
  };

  if (!parts) {
    const maxLen = Math.max(baseBlocks.length, stagedBlocks.length);
    for (let i = 0; i < maxLen; i += 1) {
      const b = baseBlocks[i];
      const s = stagedBlocks[i];
      if (b && s && b.text === s.text) continue;
      if (b && s) {
        modifiedCount += 1;
        pushRow({
          anchor: b.anchor === s.anchor ? b.anchor : `${b.anchor} → ${s.anchor}`,
          kind: "modified",
          before: b.text,
          after: s.text,
          wordDiff: buildWordSpans(b.text, s.text),
        });
      } else if (b) {
        removedCount += 1;
        pushRow({ anchor: b.anchor, kind: "removed", before: b.text, after: "" });
      } else if (s) {
        addedCount += 1;
        pushRow({ anchor: s.anchor, kind: "added", before: "", after: s.text });
      }
    }
    return { rows, addedCount, removedCount, modifiedCount, truncated };
  }

  for (let i = 0; i < parts.length; i += 1) {
    const cur = parts[i]!;
    if (!cur.added && !cur.removed) continue;
    if (cur.removed && parts[i + 1]?.added) {
      const addedPart = parts[i + 1]!;
      const pairCount = Math.min(cur.value.length, addedPart.value.length);
      for (let k = 0; k < pairCount; k += 1) {
        const b = cur.value[k]!;
        const s = addedPart.value[k]!;
        modifiedCount += 1;
        pushRow({
          anchor: b.anchor === s.anchor ? b.anchor : `${b.anchor} → ${s.anchor}`,
          kind: "modified",
          before: b.text,
          after: s.text,
          wordDiff: buildWordSpans(b.text, s.text),
        });
      }
      for (let k = pairCount; k < cur.value.length; k += 1) {
        const b = cur.value[k]!;
        removedCount += 1;
        pushRow({ anchor: b.anchor, kind: "removed", before: b.text, after: "" });
      }
      for (let k = pairCount; k < addedPart.value.length; k += 1) {
        const s = addedPart.value[k]!;
        addedCount += 1;
        pushRow({ anchor: s.anchor, kind: "added", before: "", after: s.text });
      }
      i += 1;
      continue;
    }
    if (cur.removed) {
      for (const b of cur.value) {
        removedCount += 1;
        pushRow({ anchor: b.anchor, kind: "removed", before: b.text, after: "" });
      }
    } else if (cur.added) {
      for (const s of cur.value) {
        addedCount += 1;
        pushRow({ anchor: s.anchor, kind: "added", before: "", after: s.text });
      }
    }
  }
  return { rows, addedCount, removedCount, modifiedCount, truncated };
}

async function computeOfficeDiffMeta(params: {
  format: OfficeDraftFormat;
  targetPath: string;
  stagedPath: string;
  baseRevision: string;
  opsSummary: string;
  projectRoot: string;
  draftsDir: string;
  dataDir?: string | null;
  protectedFilePatterns?: string[];
  signal?: AbortSignal;
}): Promise<OfficeDraftMeta> {
  const { format, targetPath, stagedPath, baseRevision, opsSummary, projectRoot, draftsDir, signal } = params;
  const rows: OfficeDraftDiffRow[] = [];
  let addedCount = 0;
  let removedCount = 0;
  let modifiedCount = 0;
  let truncated = false;

  if (format === "pptx") {
    const [baseBlocks, stagedBlocks] = await Promise.all([
      extractPptxSlideBlocks(targetPath, signal),
      extractPptxSlideBlocks(stagedPath, signal),
    ]);
    const diff = diffPptxBlocks(baseBlocks, stagedBlocks);
    rows.push(...diff.rows);
    addedCount = diff.addedCount;
    removedCount = diff.removedCount;
    modifiedCount = diff.modifiedCount;
    truncated = diff.truncated;
  } else {
    const cmp = await compareWorkspaceDocuments(
      {
        projectRoot,
        basePath: targetPath,
        targetPath: stagedPath,
        sheetAlignMode: "coordinate",
      },
      {
        dataDir: params.dataDir,
        allowedDataSubdirs: [projectRoot, draftsDir],
        protectedFilePatterns: params.protectedFilePatterns,
        signal,
      }
    );
    if (!cmp.ok) {
      throw new Error(cmp.error || "计算 Office 差异失败");
    }
    truncated = Boolean(cmp.truncated);
    addedCount = cmp.summary?.addedCount ?? 0;
    removedCount = cmp.summary?.removedCount ?? 0;
    modifiedCount = cmp.summary?.modifiedCount ?? 0;

    if (cmp.kind === "text" && cmp.textHunks) {
      for (const hunk of cmp.textHunks) {
        if (rows.length >= MAX_OFFICE_DIFF_ROWS) {
          truncated = true;
          break;
        }
        rows.push({
          id: hunk.id,
          anchor: hunk.locationLabel,
          kind: hunk.kind,
          before: hunk.baseText,
          after: hunk.targetText,
          ...(hunk.wordDiff ? { wordDiff: hunk.wordDiff } : {}),
        });
      }
    } else if (cmp.kind === "spreadsheet" && cmp.sheetDiffs) {
      for (const sheet of cmp.sheetDiffs) {
        if (sheet.status === "unchanged") continue;
        if (sheet.changedCells.length === 0) {
          if (rows.length < MAX_OFFICE_DIFF_ROWS) {
            rows.push({
              id: `row-${rows.length + 1}`,
              anchor: sheet.sheetName,
              sheet: sheet.sheetName,
              kind: sheet.status === "added" ? "added" : sheet.status === "removed" ? "removed" : "modified",
              before: sheet.status === "removed" ? `[Sheet: ${sheet.sheetName}]` : "",
              after: sheet.status === "added" ? `[Sheet: ${sheet.sheetName}]` : "",
            });
          } else {
            truncated = true;
          }
          continue;
        }
        for (const cell of sheet.changedCells) {
          if (rows.length >= MAX_OFFICE_DIFF_ROWS) {
            truncated = true;
            break;
          }
          const before = formatCellValue(cell.baseValue, cell.baseFormula);
          const after = formatCellValue(cell.targetValue, cell.targetFormula);
          const cellKind: "added" | "removed" | "modified" =
            !before && after ? "added" : before && !after ? "removed" : "modified";
          rows.push({
            id: `row-${rows.length + 1}`,
            anchor: `${sheet.sheetName}!${cell.address}`,
            sheet: sheet.sheetName,
            kind: cellKind,
            before,
            after,
            ...(cellKind === "modified" ? { wordDiff: buildWordSpans(before, after) } : {}),
          });
        }
      }
    }
  }

  const totalChanges = Math.max(rows.length, addedCount + removedCount + modifiedCount);
  if (rows.length === 0 && opsSummary.trim()) {
    rows.push({
      id: "row-1",
      anchor: format.toUpperCase(),
      kind: "modified",
      before: "",
      after: opsSummary.trim(),
    });
    modifiedCount = Math.max(1, modifiedCount);
  }

  return {
    format,
    stagedPath,
    baseRevision,
    opsSummary,
    diffRows: rows,
    addedCount,
    removedCount,
    modifiedCount,
    totalChanges: Math.max(totalChanges, rows.length),
    ...(truncated ? { truncated: true } : {}),
  };
}

function summarizeDiffSide(rows: readonly OfficeDraftDiffRow[], side: "before" | "after"): string {
  const lines: string[] = [];
  let chars = 0;
  for (const row of rows) {
    const val = side === "before" ? row.before : row.after;
    if (
      !val &&
      !(side === "before" && row.kind === "removed") &&
      !(side === "after" && row.kind === "added")
    ) {
      continue;
    }
    const line = `[${row.anchor}] ${val}`;
    if (chars + line.length + 1 > MAX_SUMMARY_CHARS) break;
    lines.push(line);
    chars += line.length + 1;
  }
  return lines.join("\n");
}

/**
 * Stages a non-destructive Office edit draft: copies the original Office file into
 * `draftsDir/office/<draftId>.<ext>`, runs the exact OOXML in-place editor on the staged copy,
 * computes structured cell/paragraph/slide diff rows, persists a `CanvasDraftRecord` (`kind: "office"`),
 * and leaves the original user file untouched until the user explicitly clicks Accept.
 */
export async function stageOfficeEditDraft(input: StageOfficeEditDraftInput): Promise<ApiToolExecResult> {
  const { tool, rawPath, ops, projectRoot, draftsDir, signal } = input;
  const format = officeFormatForTool(tool);
  if (!rawPath.trim() || ops.length === 0) {
    return { outputText: "请提供有效的文件路径 path 与非空的 ops 操作列表", isError: true };
  }
  const rawProt = isProtectedSensitiveFile(rawPath, input.permissionPolicy?.protectedFilePatterns);
  if (rawProt.protected) {
    return { outputText: `拒绝修改受保护敏感文件（命中规则「${rawProt.matchedRule}」）`, isError: true };
  }
  const targetPath = await resolveProjectPath(projectRoot, rawPath);
  const resolvedProt = isProtectedSensitiveFile(targetPath, input.permissionPolicy?.protectedFilePatterns);
  if (resolvedProt.protected) {
    return { outputText: `拒绝修改受保护敏感文件（命中规则「${resolvedProt.matchedRule}」）`, isError: true };
  }
  const label = relative(projectRoot, targetPath);
  const grant = input.documentScopes?.get(targetPath);
  await guardDocumentEdit(projectRoot, rawPath, targetPath, grant, signal);

  if (tool === "veloom_edit_xlsx") {
    const empty = emptyAppendResult(ops as Array<{ op?: unknown; rows?: unknown }>);
    if (empty) return { isError: true, outputText: JSON.stringify({ ...empty, relativePath: label }) };
  }

  const targetExt = extname(targetPath).toLowerCase().replace(/^\./, "") || format;
  const stagingDir = join(draftsDir, "office");
  await mkdir(stagingDir, { recursive: true });
  const draftId = `draft-${randomUUID()}`;
  const stagedPath = join(stagingDir, `${draftId}.${targetExt}`);

  const baseRevision = await computeFileSha256(targetPath);
  const opsSummary =
    (await officeEditPreview(targetPath, ops as Array<XlsxEditOp | DocxEditOp | PptxEditOp>).catch(
      () => ""
    )) || `${ops.length} 项修订操作`;
  await copyFile(targetPath, stagedPath);

  try {
    signal?.throwIfAborted();
    const res =
      tool === "veloom_edit_xlsx"
        ? await editXlsxInPlace(stagedPath, ops as XlsxEditOp[])
        : tool === "veloom_edit_docx"
          ? await editDocxInPlace(stagedPath, ops as DocxEditOp[])
          : await editPptxInPlace(stagedPath, ops as PptxEditOp[]);

    if (!res.written || res.appliedOps === 0) {
      await moveToSystemTrash(stagedPath).catch(() => {});
      return {
        isError: true,
        outputText: JSON.stringify({ ...res, ok: false, relativePath: label, changed: false }),
      };
    }

    const officeMeta = await computeOfficeDiffMeta({
      format,
      targetPath,
      stagedPath,
      baseRevision,
      opsSummary,
      projectRoot,
      draftsDir,
      dataDir: input.dataDir,
      protectedFilePatterns: input.permissionPolicy?.protectedFilePatterns,
      signal,
    });

    const draft: CanvasDraftRecord = {
      draftId,
      targetId: label,
      filePath: targetPath,
      kind: "office",
      originalText: summarizeDiffSide(officeMeta.diffRows, "before"),
      replacement: summarizeDiffSide(officeMeta.diffRows, "after"),
      rationale: input.rationale?.trim() || opsSummary,
      status: "pending",
      createdAt: new Date().toISOString(),
      baseRevision,
      projectRoot,
      officeMeta,
    };

    await writeCanvasDraft(draftsDir, draft);
    await input.onDraftProposed?.(draft);

    return {
      outputText: JSON.stringify(
        {
          ok: true,
          staged: true,
          draftId,
          format,
          relativePath: label,
          appliedOps: res.appliedOps,
          requestedOps: ops.length,
          totalChanges: officeMeta.totalChanges,
          addedCount: officeMeta.addedCount,
          removedCount: officeMeta.removedCount,
          modifiedCount: officeMeta.modifiedCount,
          diffPreview: officeMeta.diffRows.slice(0, 12).map((row) => ({
            anchor: row.anchor,
            kind: row.kind,
            before: row.before.slice(0, 160),
            after: row.after.slice(0, 160),
          })),
          nextStep: `原文件尚未修改。如需立即在右栏展示红绿 Diff 给用户审阅，请调用 veloom_open_workbench_view({ view: "changes_drafts", draftId: "${draftId}" })。`,
        },
        null,
        2
      ),
      locations: [{ path: targetPath }],
    };
  } catch (err) {
    await moveToSystemTrash(stagedPath).catch(() => {});
    throw err;
  }
}

function assertSafeStagedOfficePath(draftsDir: string, stagedPath: string): string {
  const stagingRoot = resolve(join(draftsDir, "office"));
  const resolved = resolve(stagedPath);
  if (!isContainedPath(resolved, stagingRoot) || resolved === stagingRoot) {
    throw new Error("Office 草稿暂存路径非法，已拒绝操作");
  }
  return resolved;
}

export async function applyStagedOfficeDraft(params: {
  draft: CanvasDraftRecord;
  targetPath: string;
  draftsDir: string;
}): Promise<{ revision: string }> {
  const { draft, targetPath, draftsDir } = params;
  const meta = draft.officeMeta;
  if (!meta?.stagedPath) {
    throw new Error("Office 草稿缺少暂存副本信息，请重新生成修订");
  }
  const stagedPath = assertSafeStagedOfficePath(draftsDir, meta.stagedPath);
  const stagedStat = await stat(stagedPath).catch(() => null);
  if (!stagedStat || !stagedStat.isFile()) {
    throw new Error("Office 草稿暂存副本已丢失或已处理，请重新生成修订");
  }
  const liveRevision = await computeFileSha256(targetPath);
  const expectedBase = meta.baseRevision || draft.baseRevision;
  if (expectedBase && liveRevision !== expectedBase) {
    throw new Error("原 Office 文件在草稿生成后已发生变更，为避免覆盖外部修改已拦截写入，请重新生成修订");
  }
  const stagedBytes = await readFile(stagedPath);
  const written = await writeBufferAtomically(targetPath, stagedBytes);
  await moveToSystemTrash(stagedPath).catch(() => {});
  return { revision: written.revision };
}

export async function rejectStagedOfficeDraft(params: {
  draft: CanvasDraftRecord;
  draftsDir: string;
}): Promise<void> {
  const stagedPath = params.draft.officeMeta?.stagedPath;
  if (!stagedPath) return;
  try {
    const safePath = assertSafeStagedOfficePath(params.draftsDir, stagedPath);
    const exists = await stat(safePath)
      .then((s) => s.isFile())
      .catch(() => false);
    if (exists) {
      await moveToSystemTrash(safePath).catch(() => {});
    }
  } catch {
    // ignore invalid/already-trashed staging file on reject
  }
}
