import { readFile, stat } from "node:fs/promises";
import { basename, extname, relative, sep } from "node:path";
import type {
  DocumentCompareRequest,
  DocumentCompareResult,
  DocumentCompareSheetAlignMode,
  DocumentCompareSheetDiff,
  DocumentCompareTextHunk,
  DocumentCompareWordSpan,
} from "@veloom/shared";
import { isTextReviewableExt } from "@veloom/shared/AttachmentTypes.js";
import {
  MAX_PDF_DOCUMENT_BYTES,
  MAX_WHOLE_DOCUMENT_BYTES,
  readStructuredDocument,
} from "@veloom/shared/DocumentReader.js";
import { MAX_OFFICE_ARCHIVE_BYTES } from "@veloom/shared/SafeOfficeZip.js";
import { isProtectedSensitiveFile } from "@veloom/shared/SecurityRules.js";
import { diffArrays, diffWordsWithSpace } from "diff";
import {
  compareWorkbooks,
  decodeCompareTextBuffer,
  loadSpreadsheetForCompare,
} from "./DocumentCompareSpreadsheet.js";
import { isBlockedSensitiveHostPath } from "./SecurityRules.js";

const SPREADSHEET_COMPARE_EXTS = new Set([".xlsx", ".xlsm", ".xls", ".csv", ".tsv"]);
const RICH_TEXT_DOC_EXTS = new Set([".docx", ".doc", ".pdf"]);
const MAX_TEXT_HUNKS = 400;
const MAX_COMPARE_BLOCKS = 20_000;
const MAX_DIFF_EDIT_LENGTH = 4_000;
const MAX_DIFF_TIMEOUT_MS = 2_500;
const MAX_WORD_DIFF_CHARS = 8_000;
const MAX_AI_PROMPT_CHARS = 12_000;
const PDF_PAGE_HEADER_PREFIX = "[第 ";
const PDF_PAGE_HEADER_MID = " 页 / 共 ";
const PDF_PAGE_HEADER_SUFFIX = " 页]";
const PDF_EMPTY_TEXT_LAYER_PLACEHOLDER = "（本页无内嵌文字层）";

interface AnchoredTextBlock {
  locationLabel: string;
  text: string;
}

export interface CompareDocumentsHostOptions {
  ignoreFormulaCache?: boolean;
  dataDir?: string | null;
  allowedDataSubdirs?: string[];
  protectedFilePatterns?: string[];
  signal?: AbortSignal;
}

function classifyCompareCategory(ext: string): "text" | "spreadsheet" | null {
  const lower = ext.toLowerCase();
  if (SPREADSHEET_COMPARE_EXTS.has(lower)) return "spreadsheet";
  if (RICH_TEXT_DOC_EXTS.has(lower)) return "text";
  if (lower !== "" && isTextReviewableExt(lower)) return "text";
  return null;
}

export function extractPdfPageNumber(headerLine: string): number | null {
  const trimmed = headerLine.trim();
  if (!trimmed.startsWith(PDF_PAGE_HEADER_PREFIX) || !trimmed.endsWith(PDF_PAGE_HEADER_SUFFIX)) {
    return null;
  }
  const midIdx = trimmed.indexOf(PDF_PAGE_HEADER_MID, PDF_PAGE_HEADER_PREFIX.length);
  if (midIdx < 0) return null;
  const pagePart = trimmed.slice(PDF_PAGE_HEADER_PREFIX.length, midIdx);
  const totalPart = trimmed.slice(
    midIdx + PDF_PAGE_HEADER_MID.length,
    trimmed.length - PDF_PAGE_HEADER_SUFFIX.length
  );
  if (!/^\d+$/.test(pagePart) || !/^\d+$/.test(totalPart)) return null;
  const page = Number.parseInt(pagePart, 10);
  const total = Number.parseInt(totalPart, 10);
  return Number.isSafeInteger(page) && page > 0 && Number.isSafeInteger(total) && total > 0 ? page : null;
}

async function extractAnchoredTextBlocks(
  filePath: string,
  signal?: AbortSignal
): Promise<AnchoredTextBlock[]> {
  const ext = extname(filePath).toLowerCase();

  if (ext === ".docx") {
    const doc = await readStructuredDocument({ filePath, mode: "read", layer: "text", signal });
    const blocks: AnchoredTextBlock[] = [];
    let current: AnchoredTextBlock | null = null;
    for (const rawLine of doc.text.split(/\r?\n/)) {
      const m = /^\[(paragraph:\d+(?: table:\d+\/R\d+C\d+)?|word\/[^\]]+)\]\s?(.*)$/.exec(rawLine);
      if (m) {
        if (current && (current.text.trim() || current.locationLabel.includes(" · table:")))
          blocks.push(current);
        const rawLoc = m[1]!;
        const loc = rawLoc.startsWith("paragraph:")
          ? rawLoc.replace("paragraph:", "P").replace(" table:", " · table:")
          : rawLoc;
        current = { locationLabel: loc, text: m[2] ?? "" };
      } else if (current) {
        current.text = current.text ? `${current.text}\n${rawLine}` : rawLine;
      } else if (rawLine.trim()) {
        blocks.push({ locationLabel: `P${blocks.length + 1}`, text: rawLine.trim() });
      }
    }
    if (current && (current.text.trim() || current.locationLabel.includes(" · table:"))) blocks.push(current);
    if (blocks.length === 0 && doc.unavailable.length > 0) {
      throw new Error(`无法提取文档正文（${doc.unavailable[0]}）`);
    }
    return blocks;
  }

  if (ext === ".pdf") {
    const doc = await readStructuredDocument({ filePath, mode: "read", layer: "text", signal });
    const blocks: AnchoredTextBlock[] = [];
    let currentPage = 1;
    let paraInPage = 0;
    let emptyPlaceholderPages = 0;
    for (const rawLine of doc.text.split(/\r?\n/)) {
      const pageNum = extractPdfPageNumber(rawLine);
      if (pageNum !== null) {
        currentPage = pageNum;
        paraInPage = 0;
        continue;
      }
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      if (trimmed === PDF_EMPTY_TEXT_LAYER_PLACEHOLDER) {
        emptyPlaceholderPages += 1;
        continue;
      }
      paraInPage += 1;
      blocks.push({ locationLabel: `Page ${currentPage} · P${paraInPage}`, text: trimmed });
    }
    if (blocks.length === 0 && (emptyPlaceholderPages > 0 || doc.unavailable.length > 0)) {
      throw new Error(
        `PDF「${basename(filePath)}」缺少可提取的内嵌文字层（疑似扫描件或纯图片 PDF），无法进行纯文本逐段对比`
      );
    }
    return blocks;
  }

  if (ext === ".doc") {
    const doc = await readStructuredDocument({ filePath, mode: "read", layer: "text", signal });
    const blocks: AnchoredTextBlock[] = [];
    for (const rawLine of doc.text.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      blocks.push({ locationLabel: `P${blocks.length + 1}`, text: trimmed });
    }
    if (blocks.length === 0 && doc.unavailable.length > 0) {
      throw new Error(`无法提取文档正文（${doc.unavailable[0]}）`);
    }
    return blocks;
  }

  const raw = await readFile(filePath, { signal });
  const text = decodeCompareTextBuffer(raw);
  const lines = text.split(/\r?\n/);
  const blocks: AnchoredTextBlock[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    blocks.push({ locationLabel: `L${i + 1}`, text: line });
  }
  return blocks;
}

function buildWordDiffSpans(baseText: string, targetText: string): DocumentCompareWordSpan[] | undefined {
  if (baseText.length > MAX_WORD_DIFF_CHARS || targetText.length > MAX_WORD_DIFF_CHARS) {
    return undefined;
  }
  const rawParts = diffWordsWithSpace(baseText, targetText);
  const merged: DocumentCompareWordSpan[] = [];
  for (const part of rawParts) {
    if (!part.value) continue;
    const kind: DocumentCompareWordSpan["kind"] = part.added ? "added" : part.removed ? "removed" : "equal";
    const prev = merged[merged.length - 1];
    if (prev && prev.kind === kind) {
      prev.value += part.value;
    } else {
      merged.push({ kind, value: part.value });
    }
  }
  return merged;
}

function diffAnchoredTextBlocks(
  baseBlocks: AnchoredTextBlock[],
  targetBlocks: AnchoredTextBlock[]
): {
  hunks: DocumentCompareTextHunk[];
  addedCount: number;
  removedCount: number;
  modifiedCount: number;
  truncated: boolean;
} {
  let truncated = baseBlocks.length > MAX_COMPARE_BLOCKS || targetBlocks.length > MAX_COMPARE_BLOCKS;
  const boundedBase =
    baseBlocks.length > MAX_COMPARE_BLOCKS ? baseBlocks.slice(0, MAX_COMPARE_BLOCKS) : baseBlocks;
  const boundedTarget =
    targetBlocks.length > MAX_COMPARE_BLOCKS ? targetBlocks.slice(0, MAX_COMPARE_BLOCKS) : targetBlocks;

  if (
    !truncated &&
    boundedBase.length === boundedTarget.length &&
    boundedBase.every((b, idx) => b.text === boundedTarget[idx]!.text)
  ) {
    return { hunks: [], addedCount: 0, removedCount: 0, modifiedCount: 0, truncated: false };
  }

  // Keep stable Word coordinates even when adjacent cells have identical text.
  // For structural edits, continue aligning inserted/deleted paragraphs by content.
  const sameLayout =
    boundedBase.length === boundedTarget.length &&
    boundedBase.every(
      (b, i) => b.locationLabel.startsWith("P") && b.locationLabel === boundedTarget[i]!.locationLabel
    );
  const parts = diffArrays(boundedBase, boundedTarget, {
    comparator: (left, right) =>
      left.text === right.text && (!sameLayout || left.locationLabel === right.locationLabel),
    maxEditLength: MAX_DIFF_EDIT_LENGTH,
    timeout: MAX_DIFF_TIMEOUT_MS,
  });

  if (!parts) {
    // Diff exceeded bounded edit-distance or timeout budget — fall back to linear positional comparison
    // so main-process CPU stays O(N) instead of freezing in O(ND).
    const fallbackHunks: DocumentCompareTextHunk[] = [];
    let addedCount = 0;
    let removedCount = 0;
    let modifiedCount = 0;
    const maxLen = Math.max(boundedBase.length, boundedTarget.length);
    for (let idx = 0; idx < maxLen; idx += 1) {
      const b = boundedBase[idx];
      const t = boundedTarget[idx];
      if (b && t && b.text === t.text) continue;
      if (b && t) {
        modifiedCount += 1;
        if (fallbackHunks.length < MAX_TEXT_HUNKS) {
          fallbackHunks.push({
            id: `hunk-${fallbackHunks.length + 1}`,
            kind: "modified",
            locationLabel:
              b.locationLabel === t.locationLabel
                ? b.locationLabel
                : `${b.locationLabel} → ${t.locationLabel}`,
            baseLocation: b.locationLabel,
            targetLocation: t.locationLabel,
            baseText: b.text,
            targetText: t.text,
          });
        }
      } else if (b) {
        removedCount += 1;
        if (fallbackHunks.length < MAX_TEXT_HUNKS) {
          fallbackHunks.push({
            id: `hunk-${fallbackHunks.length + 1}`,
            kind: "removed",
            locationLabel: b.locationLabel,
            baseLocation: b.locationLabel,
            baseText: b.text,
            targetText: "",
          });
        }
      } else if (t) {
        addedCount += 1;
        if (fallbackHunks.length < MAX_TEXT_HUNKS) {
          fallbackHunks.push({
            id: `hunk-${fallbackHunks.length + 1}`,
            kind: "added",
            locationLabel: t.locationLabel,
            targetLocation: t.locationLabel,
            baseText: "",
            targetText: t.text,
          });
        }
      }
    }
    return { hunks: fallbackHunks, addedCount, removedCount, modifiedCount, truncated: true };
  }

  const hunks: DocumentCompareTextHunk[] = [];
  let addedCount = 0;
  let removedCount = 0;
  let modifiedCount = 0;
  let seq = 0;

  const pushHunk = (hunk: Omit<DocumentCompareTextHunk, "id">) => {
    seq += 1;
    if (hunk.kind === "added") addedCount += 1;
    else if (hunk.kind === "removed") removedCount += 1;
    else modifiedCount += 1;
    if (hunks.length < MAX_TEXT_HUNKS) {
      hunks.push({ id: `hunk-${seq}`, ...hunk });
    } else {
      truncated = true;
    }
  };

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (!part.added && !part.removed) continue;

    if (part.removed && i + 1 < parts.length && parts[i + 1]!.added) {
      const removedItems = part.value;
      const addedItems = parts[i + 1]!.value;
      const paired = Math.min(removedItems.length, addedItems.length);
      for (let k = 0; k < paired; k++) {
        const b = removedItems[k]!;
        const t = addedItems[k]!;
        const loc =
          b.locationLabel === t.locationLabel ? b.locationLabel : `${b.locationLabel} → ${t.locationLabel}`;
        pushHunk({
          kind: "modified",
          locationLabel: loc,
          baseLocation: b.locationLabel,
          targetLocation: t.locationLabel,
          baseText: b.text,
          targetText: t.text,
          wordDiff: buildWordDiffSpans(b.text, t.text),
        });
      }
      for (let k = paired; k < removedItems.length; k++) {
        const b = removedItems[k]!;
        pushHunk({
          kind: "removed",
          locationLabel: b.locationLabel,
          baseLocation: b.locationLabel,
          baseText: b.text,
          targetText: "",
        });
      }
      for (let k = paired; k < addedItems.length; k++) {
        const t = addedItems[k]!;
        pushHunk({
          kind: "added",
          locationLabel: t.locationLabel,
          targetLocation: t.locationLabel,
          baseText: "",
          targetText: t.text,
        });
      }
      i += 1;
      continue;
    }

    if (part.removed) {
      for (const b of part.value) {
        pushHunk({
          kind: "removed",
          locationLabel: b.locationLabel,
          baseLocation: b.locationLabel,
          baseText: b.text,
          targetText: "",
        });
      }
    } else if (part.added) {
      for (const t of part.value) {
        pushHunk({
          kind: "added",
          locationLabel: t.locationLabel,
          targetLocation: t.locationLabel,
          baseText: "",
          targetText: t.text,
        });
      }
    }
  }

  return { hunks, addedCount, removedCount, modifiedCount, truncated };
}

function buildAiReviewPrompt(result: {
  kind: "text" | "spreadsheet";
  baseFileName: string;
  targetFileName: string;
  baseRelativePath: string;
  targetRelativePath: string;
  sheetAlignMode?: DocumentCompareSheetAlignMode;
  addedCount: number;
  removedCount: number;
  modifiedCount: number;
  textHunks?: DocumentCompareTextHunk[];
  sheetDiffs?: DocumentCompareSheetDiff[];
  truncated?: boolean;
}): string {
  const totalChanges = result.addedCount + result.removedCount + result.modifiedCount;
  const headerLines = [
    "请基于以下由本地确定性对比引擎提取的真实差异，审阅两版文档之间的商务、法务、合规或财务影响（无需重读未变动内容）：",
    `- 基准版（v1）：${result.baseRelativePath || result.baseFileName}`,
    `- 目标版（v2）：${result.targetRelativePath || result.targetFileName}`,
    `- 差异统计：共 ${totalChanges} 处（新增 ${result.addedCount}、删除 ${result.removedCount}、修改 ${result.modifiedCount}）${result.truncated ? "（展示已按上限截断）" : ""}`,
  ];
  if (result.kind === "spreadsheet" && result.sheetAlignMode) {
    headerLines.push(
      `- 表格对齐模式：${result.sheetAlignMode === "first_column_key" ? "按首列主键对齐" : "按行列坐标对齐"}`
    );
  }
  if (totalChanges === 0) {
    return `${headerLines.join("\n")}\n\n两份文档内容完全一致，未检测到任何实质差异。`;
  }

  const lines = [...headerLines, "", "## 差异明细"];
  let charBudget = lines.join("\n").length;

  const appendBounded = (line: string): boolean => {
    if (charBudget + line.length + 1 > MAX_AI_PROMPT_CHARS) return false;
    lines.push(line);
    charBudget += line.length + 1;
    return true;
  };

  if (result.kind === "text" && result.textHunks) {
    for (const h of result.textHunks) {
      const snippetBase = h.baseText.length > 400 ? `${h.baseText.slice(0, 400)}…` : h.baseText;
      const snippetTarget = h.targetText.length > 400 ? `${h.targetText.slice(0, 400)}…` : h.targetText;
      const block =
        h.kind === "added"
          ? `- [${h.locationLabel}] 新增：${snippetTarget}`
          : h.kind === "removed"
            ? `- [${h.locationLabel}] 删除：${snippetBase}`
            : `- [${h.locationLabel}] 修改：\n  - 旧：${snippetBase}\n  - 新：${snippetTarget}`;
      if (!appendBounded(block)) {
        lines.push("...（其余差异因长度上限已省略）");
        break;
      }
    }
  } else if (result.kind === "spreadsheet" && result.sheetDiffs) {
    for (const s of result.sheetDiffs) {
      if (s.status === "unchanged") continue;
      if (!appendBounded(`### Sheet「${s.sheetName}」（${s.status}）`)) break;
      for (const c of s.changedCells) {
        const keyPart = c.rowKey ? ` [${c.rowKey}]` : "";
        const formulaPart =
          c.baseFormula || c.targetFormula
            ? ` (公式: ${c.baseFormula ?? "无"} → ${c.targetFormula ?? "无"})`
            : "";
        const line = `- ${s.sheetName}!${c.address}${keyPart}: ${JSON.stringify(c.baseValue)} → ${JSON.stringify(c.targetValue)}${formulaPart}`;
        if (!appendBounded(line)) {
          lines.push("...（其余单元格差异因长度上限已省略）");
          return lines.join("\n");
        }
      }
    }
  }

  lines.push("", "请按风险等级（高/中/低）总结关键变动、潜在条款/金额风险及修改建议，并引用对应位置编号。");
  return lines.join("\n");
}

function validateSafeCompareTarget(
  filePath: string,
  projectRoot: string,
  options?: CompareDocumentsHostOptions
): string | null {
  const prot = isProtectedSensitiveFile(filePath, options?.protectedFilePatterns);
  if (prot.protected) {
    return `安全拦截：拒绝对比受保护敏感文件「${basename(filePath)}」（命中规则：${prot.matchedRule}）`;
  }
  const blocked = isBlockedSensitiveHostPath({
    realTargetPath: filePath,
    dataDir: options?.dataDir,
    allowedDataSubdirs: options?.allowedDataSubdirs ?? [projectRoot],
    protectedFilePatterns: options?.protectedFilePatterns,
  });
  if (blocked.blocked) {
    return `安全拦截：拒绝访问受保护路径「${basename(filePath)}」（${blocked.reason}）`;
  }
  return null;
}

/**
 * Deterministic, zero-LLM-token dual-document comparison engine for contracts (`.docx`/`.doc`/`.pdf`/`.md`/`.txt`)
 * and quotes/spreadsheets (`.xlsx`/`.xlsm`/`.xls`/`.csv`/`.tsv`). Pure Node with zero Electron imports.
 */
export async function compareWorkspaceDocuments(
  request: DocumentCompareRequest,
  options?: CompareDocumentsHostOptions
): Promise<DocumentCompareResult> {
  const startedAt = Date.now();
  try {
    const { projectRoot, basePath, targetPath } = request;
    const sheetAlignMode: DocumentCompareSheetAlignMode = request.sheetAlignMode ?? "coordinate";

    const baseGuard = validateSafeCompareTarget(basePath, projectRoot, options);
    if (baseGuard) return { ok: false, error: baseGuard };
    const targetGuard = validateSafeCompareTarget(targetPath, projectRoot, options);
    if (targetGuard) return { ok: false, error: targetGuard };

    const [baseStat, targetStat] = await Promise.all([stat(basePath), stat(targetPath)]);
    if (!baseStat.isFile() || !targetStat.isFile()) {
      return { ok: false, error: "请选择两个有效的普通文件进行对比（不支持对比文件夹）" };
    }

    const baseExt = extname(basePath).toLowerCase();
    const targetExt = extname(targetPath).toLowerCase();
    const baseCategory = classifyCompareCategory(baseExt);
    const targetCategory = classifyCompareCategory(targetExt);

    if (!baseCategory || !targetCategory) {
      return {
        ok: false,
        error:
          "暂不支持对比该文件格式（支持 .docx / .doc / .pdf / .md / .txt 及 .xlsx / .xls / .csv / .tsv）",
      };
    }
    if (baseCategory !== targetCategory) {
      return {
        ok: false,
        error: "无法跨类型对比：文档类文件与表格类文件不能直接对比，请选择同类别文件",
      };
    }

    const checkSize = (ext: string, size: number, label: string): string | null => {
      if (ext === ".pdf" && size > MAX_PDF_DOCUMENT_BYTES) {
        return `${label}超过 120 MB PDF 对比上限`;
      }
      if ([".docx", ".xlsx", ".xlsm", ".xls"].includes(ext) && size > MAX_OFFICE_ARCHIVE_BYTES) {
        return `${label}超过 Office 文档安全解析上限`;
      }
      if (size > MAX_WHOLE_DOCUMENT_BYTES && ext !== ".pdf") {
        return `${label}超过 40 MB 对比上限`;
      }
      return null;
    };
    const baseSizeErr = checkSize(baseExt, baseStat.size, basename(basePath));
    if (baseSizeErr) return { ok: false, error: baseSizeErr };
    const targetSizeErr = checkSize(targetExt, targetStat.size, basename(targetPath));
    if (targetSizeErr) return { ok: false, error: targetSizeErr };

    const baseFileName = basename(basePath);
    const targetFileName = basename(targetPath);
    const baseRelativePath = relative(projectRoot, basePath).replaceAll(sep, "/");
    const targetRelativePath = relative(projectRoot, targetPath).replaceAll(sep, "/");

    if (baseCategory === "text") {
      const [baseBlocks, targetBlocks] = await Promise.all([
        extractAnchoredTextBlocks(basePath, options?.signal),
        extractAnchoredTextBlocks(targetPath, options?.signal),
      ]);
      const diffed = diffAnchoredTextBlocks(baseBlocks, targetBlocks);
      const totalChanges = diffed.addedCount + diffed.removedCount + diffed.modifiedCount;
      const elapsedMs = Math.max(0, Date.now() - startedAt);
      const aiReviewPrompt = buildAiReviewPrompt({
        kind: "text",
        baseFileName,
        targetFileName,
        baseRelativePath,
        targetRelativePath,
        addedCount: diffed.addedCount,
        removedCount: diffed.removedCount,
        modifiedCount: diffed.modifiedCount,
        textHunks: diffed.hunks,
        truncated: diffed.truncated,
      });
      return {
        ok: true,
        kind: "text",
        baseFileName,
        targetFileName,
        baseRelativePath,
        targetRelativePath,
        summary: {
          addedCount: diffed.addedCount,
          removedCount: diffed.removedCount,
          modifiedCount: diffed.modifiedCount,
          totalChanges,
          identical: totalChanges === 0,
          elapsedMs,
        },
        textHunks: diffed.hunks,
        ...(diffed.truncated ? { truncated: true } : {}),
        aiReviewPrompt,
      };
    }

    const [baseSheets, targetSheets] = await Promise.all([
      loadSpreadsheetForCompare(basePath, options?.signal),
      loadSpreadsheetForCompare(targetPath, options?.signal),
    ]);
    const diffed = compareWorkbooks(baseSheets, targetSheets, sheetAlignMode, options?.ignoreFormulaCache);
    const totalChanges = diffed.addedCount + diffed.removedCount + diffed.modifiedCount;
    const elapsedMs = Math.max(0, Date.now() - startedAt);
    const aiReviewPrompt = buildAiReviewPrompt({
      kind: "spreadsheet",
      baseFileName,
      targetFileName,
      baseRelativePath,
      targetRelativePath,
      sheetAlignMode,
      addedCount: diffed.addedCount,
      removedCount: diffed.removedCount,
      modifiedCount: diffed.modifiedCount,
      sheetDiffs: diffed.sheetDiffs,
      truncated: diffed.truncated,
    });
    return {
      ok: true,
      kind: "spreadsheet",
      baseFileName,
      targetFileName,
      baseRelativePath,
      targetRelativePath,
      sheetAlignMode,
      summary: {
        addedCount: diffed.addedCount,
        removedCount: diffed.removedCount,
        modifiedCount: diffed.modifiedCount,
        totalChanges,
        identical: totalChanges === 0,
        elapsedMs,
      },
      sheetDiffs: diffed.sheetDiffs,
      ...(diffed.truncated ? { truncated: true } : {}),
      aiReviewPrompt,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
