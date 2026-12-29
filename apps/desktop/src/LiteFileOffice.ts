import { createHash, randomBytes } from "node:crypto";
import { check } from "@veloom/context-loom/core/Contracts.js";
import {
  formatTextHunksPreview,
  resolveTolerantTextHunks,
  type ResolvedTextHunk,
} from "@veloom/shared/TolerantTextPatch.js";
import type { LiteFilePlan } from "@veloom/shared/LoomLite.js";
import {
  editDocxBuffer,
  editPptxBuffer,
  type DocxEditOp,
  type PptxEditOp,
} from "@veloom/shared/OfficeInPlaceEditor.js";
import {
  loadBoundedOfficeZip,
  MAX_OFFICE_TOTAL_UNCOMPRESSED_BYTES,
  readBoundedZipBuffer,
  type ZipByteTracker,
} from "@veloom/shared/SafeOfficeZip.js";
import { maxOfficeBytes, readOfficeText } from "./CoreOffice.js";
import { previewAppendDetailRow, previewMove, previewUpdateCells } from "./LiteFileWorkbook.js";

// ZIP entry timestamps and compressed offsets can change between preview and
// commit. Bind every member name and its bytes, ignoring only the container.
export async function officeDigest(raw: Buffer) {
  const zip = await loadBoundedOfficeZip(raw, maxOfficeBytes);
  const digest = createHash("sha256");
  const tracker: ZipByteTracker = { totalUncompressedBytes: 0 };
  for (const name of Object.keys(zip.files).sort()) {
    const member = zip.files[name];
    if (!member || member.dir) continue;
    let memberBytes: Buffer;
    try {
      memberBytes = await readBoundedZipBuffer(member, tracker, MAX_OFFICE_TOTAL_UNCOMPRESSED_BYTES);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("安全上限")) {
        throw new Error("文件展开大小超出核验范围");
      }
      throw err;
    }
    const payload = createHash("sha256").update(memberBytes).digest("hex");
    digest.update(JSON.stringify([name, payload]));
  }
  return digest.digest("hex");
}

function normalizeParagraphSpaces(raw: string): string {
  return raw.replace(/\r\n?/g, "\n").replace(/\s+/g, " ").trim();
}

interface OfficePlanHunk {
  resolved: ResolvedTextHunk;
  wholeLineDelete?: {
    paragraphText: string;
    lineStart: number;
    lineEnd: number;
  };
}

/**
 * Detects whether an `after === ""` deletion removes an entire extracted Office paragraph line,
 * adjusting the expected plain-text slice so it matches `readOfficeText` (which skips empty `<w:p>`).
 */
function classifyOfficeHunks(
  currentText: string,
  resolvedHunks: readonly ResolvedTextHunk[]
): OfficePlanHunk[] {
  return resolvedHunks.map((h) => {
    if (h.after !== "") return { resolved: h };
    const trimmedNewlines = h.matchedBefore.replace(/^\n/, "").replace(/\n$/, "");
    if (!trimmedNewlines.trim() || trimmedNewlines.includes("\n")) {
      return { resolved: h };
    }
    const leadNewline = h.matchedBefore.startsWith("\n");
    const trailNewline = h.matchedBefore.endsWith("\n");
    const lineStart = leadNewline ? h.start + 1 : h.start;
    const lineEnd = trailNewline ? h.end - 1 : h.end;
    const atLineStart = lineStart === 0 || currentText[lineStart - 1] === "\n";
    const atLineEnd = lineEnd === currentText.length || currentText[lineEnd] === "\n";
    if (!atLineStart || !atLineEnd) {
      return { resolved: h };
    }
    return {
      resolved: h,
      wholeLineDelete: {
        paragraphText: currentText.slice(lineStart, lineEnd),
        lineStart,
        lineEnd,
      },
    };
  });
}

function buildExpectedOfficeText(currentText: string, classified: readonly OfficePlanHunk[]): string {
  const sorted = [...classified].sort(
    (a, b) => a.resolved.start - b.resolved.start || a.resolved.end - b.resolved.end
  );
  const ranges: Array<{ start: number; end: number; replacement: string }> = [];
  let i = 0;
  while (i < sorted.length) {
    const item = sorted[i]!;
    if (!item.wholeLineDelete) {
      ranges.push({
        start: item.resolved.start,
        end: item.resolved.end,
        replacement: item.resolved.after,
      });
      i += 1;
      continue;
    }
    const runStart = item.wholeLineDelete.lineStart;
    let runEnd = item.wholeLineDelete.lineEnd;
    let j = i + 1;
    while (j < sorted.length) {
      const nextItem = sorted[j]!;
      if (
        nextItem.wholeLineDelete &&
        nextItem.wholeLineDelete.lineStart === runEnd + 1 &&
        currentText[runEnd] === "\n"
      ) {
        runEnd = nextItem.wholeLineDelete.lineEnd;
        j += 1;
      } else {
        break;
      }
    }
    let deleteStart = runStart;
    let deleteEnd = runEnd;
    if (deleteEnd < currentText.length && currentText[deleteEnd] === "\n") {
      deleteEnd += 1;
    } else if (deleteStart > 0 && currentText[deleteStart - 1] === "\n") {
      deleteStart -= 1;
    }
    ranges.push({ start: deleteStart, end: deleteEnd, replacement: "" });
    i = j;
  }

  let next = currentText;
  let prevStart = currentText.length + 1;
  for (let k = ranges.length - 1; k >= 0; k -= 1) {
    const r = ranges[k]!;
    const clampedEnd = Math.min(r.end, prevStart);
    next = next.slice(0, r.start) + r.replacement + next.slice(clampedEnd);
    prevStart = r.start;
  }
  return next;
}

function makeOfficeSentinelPrefix(currentText: string, classified: readonly OfficePlanHunk[]): string {
  for (;;) {
    const candidate = `VELOOMHUNK${randomBytes(8).toString("hex")}X`;
    if (
      !currentText.includes(candidate) &&
      !classified.some((item) => item.resolved.after.includes(candidate))
    ) {
      return candidate;
    }
  }
}

export async function renderOfficePlan(
  path: string,
  raw: Buffer,
  version: string,
  intent: LiteFilePlan["intent"]
) {
  if (intent.op === "move_detail") {
    check(/\.xlsx$/i.test(path), "移动明细需要受支持的工作簿");
    return previewMove(raw, version, intent);
  }
  if (intent.op === "update_cells") {
    check(/\.xlsx$/i.test(path), "更新单元格需要受支持的工作簿");
    return previewUpdateCells(raw, version, intent);
  }
  if (intent.op === "append_detail_row") {
    check(/\.xlsx$/i.test(path), "追加明细行需要受支持的工作簿");
    return previewAppendDetailRow(raw, version, intent);
  }

  check(/\.(?:docx|pptx)$/i.test(path), "该文件暂不支持自动修改");
  const isDocx = /\.docx$/i.test(path);
  const rawHunks =
    intent.op === "replace_text" ? [{ before: intent.before, after: intent.after }] : intent.hunks;
  const signal = AbortSignal.timeout(18000);
  const current = await readOfficeText(path, raw, signal);
  const resolved = resolveTolerantTextHunks(current.text, rawHunks, {
    maxHunks: 8,
    maxHunkLength: 4000,
    maxOutputBytes: 256000,
    allowWhitespaceNormalizedFallback: intent.op === "replace_hunks",
  });
  const classified = classifyOfficeHunks(current.text, resolved);
  const expected = buildExpectedOfficeText(current.text, classified);

  let updatedBuffer = raw;
  const nonDeletes = classified.filter((item) => !item.wholeLineDelete);
  const wholeDeletes = classified.filter((item) => Boolean(item.wholeLineDelete));
  const useTwoPhase = classified.length > 1 && nonDeletes.length > 0;
  const sentinelPrefix = useTwoPhase ? makeOfficeSentinelPrefix(current.text, classified) : "";
  const sentinelOf = (idx: number) => `${sentinelPrefix}${idx}X`;

  if (isDocx) {
    const allLinesNormalized = current.text.split("\n").map(normalizeParagraphSpaces);
    if (useTwoPhase) {
      const phase1Ops: DocxEditOp[] = nonDeletes.map((item, idx) => ({
        op: "replace_text",
        find: item.resolved.matchedBefore,
        replace: sentinelOf(idx),
        replaceAll: true,
        includeHeadersFooters: false,
      }));
      const phase1 = await editDocxBuffer(updatedBuffer, phase1Ops);
      check(
        (phase1.appliedOps ?? 0) === phase1Ops.length && phase1.replacements === phase1Ops.length,
        "未找到唯一的原始段落，请重新核对。"
      );
      updatedBuffer = phase1.buffer;
    } else if (nonDeletes.length === 1) {
      const item = nonDeletes[0]!;
      const repRes = await editDocxBuffer(updatedBuffer, [
        {
          op: "replace_text",
          find: item.resolved.matchedBefore,
          replace: item.resolved.after,
          replaceAll: true,
          includeHeadersFooters: false,
        },
      ]);
      check(repRes.replacements === 1, "未找到唯一的原始段落，请重新核对。");
      updatedBuffer = repRes.buffer;
    }
    for (const item of wholeDeletes) {
      const paraText = item.wholeLineDelete!.paragraphText;
      const normPara = normalizeParagraphSpaces(paraText);
      const normMatches = allLinesNormalized.filter((l) => l === normPara).length;
      if (normMatches === 1) {
        const delRes = await editDocxBuffer(updatedBuffer, [
          { op: "delete_paragraph", matchText: paraText } satisfies DocxEditOp,
        ]);
        if ((delRes.appliedOps ?? 0) === 1) {
          updatedBuffer = delRes.buffer;
          continue;
        }
      }
      const fallbackRes = await editDocxBuffer(updatedBuffer, [
        {
          op: "replace_text",
          find: paraText,
          replace: "",
          replaceAll: true,
          includeHeadersFooters: false,
        },
      ]);
      check(fallbackRes.replacements === 1, "未找到唯一的原始段落，请重新核对。");
      updatedBuffer = fallbackRes.buffer;
    }
    if (useTwoPhase) {
      const phase3Ops: DocxEditOp[] = nonDeletes.map((item, idx) => ({
        op: "replace_text",
        find: sentinelOf(idx),
        replace: item.resolved.after,
        replaceAll: true,
        includeHeadersFooters: false,
      }));
      const phase3 = await editDocxBuffer(updatedBuffer, phase3Ops);
      check(
        (phase3.appliedOps ?? 0) === phase3Ops.length && phase3.replacements === phase3Ops.length,
        "未找到唯一的原始段落，请重新核对。"
      );
      updatedBuffer = phase3.buffer;
    }
  } else {
    const pptxOps: PptxEditOp[] = useTwoPhase
      ? [
          ...nonDeletes.map(
            (item, idx): PptxEditOp => ({
              op: "replace_text",
              find: item.resolved.matchedBefore,
              replace: sentinelOf(idx),
              replaceAll: true,
              includeNotes: false,
            })
          ),
          ...wholeDeletes.map(
            (item): PptxEditOp => ({
              op: "replace_text",
              find: item.wholeLineDelete!.paragraphText,
              replace: "",
              replaceAll: true,
              includeNotes: false,
            })
          ),
          ...nonDeletes.map(
            (item, idx): PptxEditOp => ({
              op: "replace_text",
              find: sentinelOf(idx),
              replace: item.resolved.after,
              replaceAll: true,
              includeNotes: false,
            })
          ),
        ]
      : classified.map((item) => ({
          op: "replace_text",
          find: item.wholeLineDelete ? item.wholeLineDelete.paragraphText : item.resolved.matchedBefore,
          replace: item.resolved.after,
          replaceAll: true,
          includeNotes: false,
        }));
    const pptxRes = await editPptxBuffer(updatedBuffer, pptxOps);
    check(
      pptxRes.appliedOps === pptxOps.length && pptxRes.replacements === pptxOps.length,
      "未找到唯一的原始段落，请重新核对。"
    );
    updatedBuffer = pptxRes.buffer;
  }

  const verified = await readOfficeText(path, updatedBuffer, signal);
  check(verified.text === expected, "修改后的段落与预览不符。");
  const preview =
    intent.op === "replace_text"
      ? "− " + intent.before + "\n+ " + intent.after
      : formatTextHunksPreview(intent.hunks);
  return { buffer: updatedBuffer, preview };
}
