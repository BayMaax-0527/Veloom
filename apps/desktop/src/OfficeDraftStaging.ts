import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import type { ApiToolExecResult } from "@veloom/acp-gateway";
import type {
  CanvasDraftRecord,
  DocumentCompareWordSpan,
  OfficeDraftDiffRow,
  OfficeDraftFormat,
  OfficeDraftMeta,
  PermissionPolicy,
} from "@veloom/shared";
import { canvasDraftPath, writeCanvasDraft } from "@veloom/shared/CanvasState.js";
import { withPathWriteLock } from "@veloom/shared/DirectoryWriteLock.js";
import { readOffice } from "@veloom/shared/DocumentOffice.js";
import { type DocumentScope, guardDocumentEdit } from "@veloom/shared/DocumentReader.js";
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
import { createUniqueProjectFile, resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { isContainedPath } from "@veloom/shared/SensitivePathRules.js";
import { diffArrays, diffWordsWithSpace } from "diff";
import { compareWorkspaceDocuments } from "./DocumentCompareEngine.js";
import { capturePreEditSnapshot } from "./FileSnapshotStore.js";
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

async function extractPptxSlideBlocks(filePath: string, signal?: AbortSignal): Promise<SlideAnchorBlock[]> {
  const blocks: SlideAnchorBlock[] = [];
  await readOffice({ filePath, mode: "read", layer: "text", signal }, ".pptx", (page, lines, notes) => {
    for (const [index, line] of lines.entries()) {
      const text = line.trim();
      if (text) blocks.push({ anchor: `Slide ${page} · ${notes ? "Notes " : ""}#${index + 1}`, text });
    }
  });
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
  structureChanges?: Awaited<ReturnType<typeof editPptxInPlace>>["structureChanges"];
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
    addedCount = diff.addedCount;
    removedCount = diff.removedCount;
    modifiedCount = diff.modifiedCount;
    for (const change of params.structureChanges ?? []) {
      const kind = !change.after ? "removed" : !change.before ? "added" : "modified";
      if (kind === "removed") removedCount++;
      else if (kind === "added") addedCount++;
      else modifiedCount++;
      if (rows.length < MAX_OFFICE_DIFF_ROWS)
        rows.push({
          id: "structure-" + rows.length,
          anchor: "Slide " + change.page,
          kind,
          before: change.before,
          after: change.after,
        });
    }
    truncated =
      diff.truncated || diff.rows.length + (params.structureChanges?.length ?? 0) > MAX_OFFICE_DIFF_ROWS;
    rows.push(...diff.rows.slice(0, MAX_OFFICE_DIFF_ROWS - rows.length));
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
        ignoreFormulaCache: true,
        protectedFilePatterns: params.protectedFilePatterns ? [...params.protectedFilePatterns] : undefined,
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
      if (res.ok && "changedSheets" in res && !res.appliedOps)
        return {
          outputText: JSON.stringify({
            ok: true,
            changed: false,
            staged: false,
            relativePath: label,
            summary: res.summary,
          }),
        };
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
      structureChanges: "structureChanges" in res ? res.structureChanges : undefined,
      protectedFilePatterns: input.permissionPolicy?.protectedFilePatterns,
      signal,
    });

    if ("invalidatedCaches" in res && res.invalidatedCaches) {
      officeMeta.invalidatedCaches = res.invalidatedCaches;
    }
    officeMeta.tool = tool;
    officeMeta.ops = ops;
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
          invalidatedCaches: officeMeta.invalidatedCaches,
          addedCount: officeMeta.addedCount,
          removedCount: officeMeta.removedCount,
          modifiedCount: officeMeta.modifiedCount,
          diffPreview: officeMeta.diffRows.slice(0, 12).map((row) => ({
            anchor: row.anchor,
            kind: row.kind,
            before: row.before.slice(0, 160),
            after: row.after.slice(0, 160),
          })),
          nextStep: `原文件尚未修改。草稿可在工作台的待审修订中查看。若当前提供定位工具，可调用 veloom_open_workbench_view({ view: "changes_drafts", draftId: "${draftId}" })。`,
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

export class OfficeDraftConflict extends Error {
  constructor() {
    super("原 Office 文件在草稿生成后已发生变更，保留了原件及草稿。");
  }
}

export async function applyStagedOfficeDraft(params: {
  draft: CanvasDraftRecord;
  targetPath: string;
  draftsDir: string;
  dataDir?: string;
  saveAsCopy?: boolean;
}): Promise<{ revision: string; copyPath?: string }> {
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
  const written = await withPathWriteLock(targetPath, async () => {
    const expected = meta.baseRevision || draft.baseRevision;
    if (params.saveAsCopy) {
      let bytes: Buffer | null = null;
      const currentRev = await computeFileSha256(targetPath).catch(() => null);
      if (currentRev && currentRev !== expected && meta.tool && Array.isArray(meta.ops) && meta.ops.length) {
        // Re-apply staged ops onto the latest target file so "Save as copy" preserves prior accepted drafts.
        const replayTmp = join(
          draftsDir,
          "office",
          `copy-${randomUUID()}.${extname(targetPath).toLowerCase().replace(/^\./, "") || meta.format}`
        );
        try {
          await mkdir(dirname(replayTmp), { recursive: true });
          await copyFile(targetPath, replayTmp);
          const replayed =
            meta.tool === "veloom_edit_xlsx"
              ? await editXlsxInPlace(replayTmp, meta.ops as XlsxEditOp[])
              : meta.tool === "veloom_edit_docx"
                ? await editDocxInPlace(replayTmp, meta.ops as DocxEditOp[])
                : await editPptxInPlace(replayTmp, meta.ops as PptxEditOp[]);
          if (replayed.written && (replayed.appliedOps ?? 0) > 0) {
            bytes = await readFile(replayTmp);
          }
        } catch {
          // Fall back to originally staged bytes if replay conflicts on latest file.
        } finally {
          await moveToSystemTrash(replayTmp).catch(() => {});
        }
      }
      if (!bytes) bytes = await readFile(stagedPath);
      const ext = extname(targetPath);
      const destination = join(dirname(targetPath), `${basename(targetPath, ext)}-edited${ext}`);
      const copyPath = await createUniqueProjectFile(
        draft.projectRoot ?? dirname(targetPath),
        destination,
        bytes
      );
      return { revision: createHash("sha256").update(bytes).digest("hex"), copyPath };
    }
    const snapshot = await capturePreEditSnapshot(params.dataDir || draftsDir, targetPath);
    if (!snapshot.sha256 || snapshot.sha256 !== expected) throw new OfficeDraftConflict();
    const stagedBytes = await readFile(stagedPath);
    const { revision } = await writeBufferAtomically(targetPath, stagedBytes, async () => {
      if ((await computeFileSha256(targetPath)) !== expected) throw new OfficeDraftConflict();
    });
    return { revision };
  });
  await moveToSystemTrash(stagedPath).catch(() => {});
  return written;
}

export async function rebaseStagedOfficeDraft(params: {
  draft: CanvasDraftRecord;
  targetPath: string;
  draftsDir: string;
  dataDir?: string | null;
  protectedFilePatterns?: readonly string[];
}): Promise<CanvasDraftRecord | null> {
  const { draft, targetPath, draftsDir } = params;
  const meta = draft.officeMeta;
  if (!meta?.tool || !Array.isArray(meta.ops) || meta.ops.length === 0) return null;
  const targetExt = extname(targetPath).toLowerCase().replace(/^\./, "") || meta.format;
  const stagingDir = join(draftsDir, "office");
  await mkdir(stagingDir, { recursive: true });
  const newStagedPath = join(stagingDir, `${draft.draftId}-r${randomUUID().slice(0, 8)}.${targetExt}`);
  const oldStagedPath = meta.stagedPath;
  try {
    const newBaseRevision = await computeFileSha256(targetPath);
    await copyFile(targetPath, newStagedPath);
    const res =
      meta.tool === "veloom_edit_xlsx"
        ? await editXlsxInPlace(newStagedPath, meta.ops as XlsxEditOp[])
        : meta.tool === "veloom_edit_docx"
          ? await editDocxInPlace(newStagedPath, meta.ops as DocxEditOp[])
          : await editPptxInPlace(newStagedPath, meta.ops as PptxEditOp[]);
    if (!res.written || res.appliedOps === 0) {
      await moveToSystemTrash(newStagedPath).catch(() => {});
      return null;
    }
    const nextMeta = await computeOfficeDiffMeta({
      format: meta.format,
      targetPath,
      stagedPath: newStagedPath,
      baseRevision: newBaseRevision,
      opsSummary: meta.opsSummary,
      projectRoot: draft.projectRoot ?? dirname(targetPath),
      draftsDir,
      dataDir: params.dataDir,
      structureChanges: "structureChanges" in res ? res.structureChanges : undefined,
      protectedFilePatterns: params.protectedFilePatterns ? [...params.protectedFilePatterns] : undefined,
    });
    if ("invalidatedCaches" in res && res.invalidatedCaches) {
      nextMeta.invalidatedCaches = res.invalidatedCaches;
    }
    nextMeta.tool = meta.tool;
    nextMeta.ops = meta.ops;
    const updated: CanvasDraftRecord = {
      ...draft,
      baseRevision: newBaseRevision,
      originalText: summarizeDiffSide(nextMeta.diffRows, "before"),
      replacement: summarizeDiffSide(nextMeta.diffRows, "after"),
      officeMeta: nextMeta,
    };
    await writeCanvasDraft(draftsDir, updated);
    if (oldStagedPath && oldStagedPath !== newStagedPath) {
      await moveToSystemTrash(assertSafeStagedOfficePath(draftsDir, oldStagedPath)).catch(() => {});
    }
    return updated;
  } catch {
    await moveToSystemTrash(newStagedPath).catch(() => {});
    return null;
  }
}

export async function rejectStagedOfficeDraft(params: {
  draft: CanvasDraftRecord;
  draftsDir: string;
}): Promise<void> {
  const stagedPath = params.draft.officeMeta?.stagedPath;
  if (stagedPath) await moveToSystemTrash(assertSafeStagedOfficePath(params.draftsDir, stagedPath));
  await moveToSystemTrash(canvasDraftPath(params.draftsDir, params.draft.draftId));
}
