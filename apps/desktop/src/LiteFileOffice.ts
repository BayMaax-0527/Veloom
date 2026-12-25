import { createHash } from "node:crypto";
import { check } from "../../../packages/context-loom/src/core/Contracts.js";
import { applyPatch } from "../../../packages/context-loom/src/core/DeliveryPrimitives.js";
import type { LiteFilePlan } from "@veloom/shared/LoomLite.js";
import { editDocxBuffer, editPptxBuffer } from "@veloom/shared/OfficeInPlaceEditor.js";
import {
  loadBoundedOfficeZip,
  MAX_OFFICE_TOTAL_UNCOMPRESSED_BYTES,
  readBoundedZipBuffer,
  type ZipByteTracker,
} from "@veloom/shared/SafeOfficeZip.js";
import { maxOfficeBytes, readOfficeText } from "./CoreOffice.js";
import { previewMove } from "./LiteFileWorkbook.js";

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
  check(/\.(?:docx|pptx)$/i.test(path), "该文件暂不支持自动修改");
  const op = { op: "replace_text" as const, find: intent.before, replace: intent.after, replaceAll: true };
  const signal = AbortSignal.timeout(18000);
  const current = await readOfficeText(path, raw, signal);
  const expected = applyPatch(current.text, intent);
  const result = /\.docx$/i.test(path)
    ? await editDocxBuffer(raw, [{ ...op, includeHeadersFooters: false }])
    : await editPptxBuffer(raw, [{ ...op, includeNotes: false }]);
  check(result.replacements === 1, "未找到唯一的原始段落，请重新核对。");
  const verified = await readOfficeText(path, result.buffer, signal);
  check(verified.text === expected, "修改后的段落与预览不符。");
  return { buffer: result.buffer, preview: "− " + intent.before + "\n+ " + intent.after };
}
