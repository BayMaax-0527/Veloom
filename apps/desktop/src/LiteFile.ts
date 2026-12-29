import type { DatabaseSync } from "node:sqlite";
import { check, hash, iso, requireItem, type Original } from "@veloom/context-loom/core/Contracts.js";
import {
  applyHunksPatch,
  applyPatch,
  checkDeliveryAccess,
  formatTextHunksPreview,
  safeLine,
} from "@veloom/context-loom/core/DeliveryPrimitives.js";
import { validLiteOriginalId } from "@veloom/context-loom/lite/LoomOriginalVersions";
import type { LiteFilePlan } from "@veloom/shared/LoomLite.js";
import { deliveryFileContext, type DeliveryAccess } from "./CoreDelivery.js";
import { signedFile, verifyFileSource } from "./CoreDeliveryFile.js";
import { officeDigest, renderOfficePlan } from "./LiteFileOffice.js";
import { workbookRows } from "./LiteFileWorkbook.js";

async function readFile(access: DeliveryAccess, db: DatabaseSync, id: string) {
  const record = requireItem(
    db
      .prepare(
        "SELECT o.*,s.collection_state,s.category FROM originals o JOIN sources_cursor s USING(source_id) WHERE original_id=? AND o.active=1"
      )
      .get(id),
    "未找到当前文件版本"
  );
  const source = String(record.source_id);
  check(
    access.enabled && record.category === "workspace" && record.collection_state === "active",
    "工作区读取未授权"
  );
  checkDeliveryAccess(access.auth, [source]);
  const binding = requireItem(access.auth.bindings.find((b) => b.source === source));
  const ctx = deliveryFileContext(access, binding);
  const { stamp } = JSON.parse(String(record.metadata_json)) as Pick<Original, "stamp">;
  const ref = {
    source,
    object: String(record.external_object),
    version: String(record.version_stamp),
    locator: String(record.locator),
    stamp,
    when: iso(Number(record.occurred_at)),
  };
  check(
    record.domain === binding.domain &&
      ref.locator === ref.object &&
      safeLine(ref.locator) &&
      validLiteOriginalId(binding, record),
    "文件身份或版本已变化"
  );
  if (!ctx.office || !/\.(?:xlsx|docx|pptx|pdf)$/i.test(ref.locator)) await verifyFileSource(ctx, ref);
  const file = await signedFile(ctx, ref);
  return {
    ...file,
    version: ref.version,
    path: ref.locator,
    partial: stamp?.endsWith(":partial") || undefined,
  };
}

export type LiteFileContext = {
  fileRef: string;
  path: string;
  text?: string;
  offset: number;
  length: number;
  next?: number;
  partial?: boolean;
  sheets?: Awaited<ReturnType<typeof workbookRows>>;
};

export async function readLiteFile(
  access: DeliveryAccess,
  db: DatabaseSync,
  originalId: string,
  offset = 0
): Promise<LiteFileContext> {
  check(Number.isSafeInteger(offset) && offset >= 0, "文件读取起点无效");
  const file = await readFile(access, db, originalId);
  const base = { fileRef: originalId, path: file.path, offset };
  const invalid = "文件读取起点超出范围";
  if (/\.xlsx$/i.test(file.path)) {
    const all = (await workbookRows(file.bytes, file.version)).filter((s) => !s.hidden);
    const length = all.reduce((n, s) => n + s.rows.length, 0);
    check(offset === 0 || offset < length, invalid);
    let remaining = 24000,
      cursor = 0;
    const sheets: typeof all = [];
    for (const sheet of all) {
      for (const row of sheet.rows) {
        if (cursor < offset) {
          cursor++;
          continue;
        }
        remaining -= JSON.stringify(row).length;
        if (remaining < 0) {
          check(cursor > offset, "工作表单行超出可核验范围");
          return { ...base, sheets, length, next: cursor };
        }
        if (sheets.at(-1)?.name !== sheet.name) sheets.push({ name: sheet.name, rows: [] });
        sheets.at(-1)!.rows.push(row);
        cursor++;
      }
    }
    return { ...base, length, sheets };
  }
  const { length } = file.text;
  check(offset === 0 || offset < length, invalid);
  const start = /[\uDC00-\uDFFF]/.test(file.text.charAt(offset)) ? offset - 1 : offset;
  let end = Math.min(length, start + 24000);
  if (/[\uDC00-\uDFFF]/.test(file.text.charAt(end))) end--;
  return {
    ...base,
    offset: start,
    length,
    text: file.text.slice(start, end),
    next: end < length ? end : undefined,
    partial: file.partial,
  };
}

// The renderer can edit a proposed replacement, but it cannot assert that an edit
// was verified. Only this host path can create the preview and expected digest.
export async function verifyLitePlan(
  access: DeliveryAccess,
  db: DatabaseSync,
  plan: LiteFilePlan
): Promise<LiteFilePlan> {
  const file = await readFile(access, db, plan.fileRef);
  const intent = plan.intent;
  if (intent.op === "replace_text") {
    check(
      intent.before !== intent.after &&
        Boolean(intent.before.trim()) &&
        intent.before.length <= 4000 &&
        intent.after.length <= 4000 &&
        !intent.before.includes("\0") &&
        !intent.after.includes("\0"),
      "修改范围不明确或超出可核验长度"
    );
  } else if (intent.op === "replace_hunks") {
    check(
      Array.isArray(intent.hunks) &&
        intent.hunks.length >= 1 &&
        intent.hunks.length <= 8 &&
        intent.hunks.every(
          (h) =>
            h.before !== h.after &&
            Boolean(h.before.trim()) &&
            h.before.length <= 4000 &&
            h.after.length <= 4000 &&
            !h.before.includes("\0") &&
            !h.after.includes("\0")
        ),
      "修改范围不明确或超出可核验长度"
    );
  } else if (intent.op === "move_detail") {
    check(Boolean(intent.rowRef.trim()) && safeLine(intent.destinationSheet), "缺少工作表或明细定位");
  } else if (intent.op === "update_cells") {
    check(
      safeLine(intent.sheet) &&
        Boolean(intent.rowRef.trim()) &&
        Array.isArray(intent.edits) &&
        intent.edits.length >= 1 &&
        intent.edits.length <= 16,
      "缺少工作表或单元格定位"
    );
  } else {
    check(
      intent.op === "append_detail_row" &&
        safeLine(intent.sheet) &&
        Array.isArray(intent.values) &&
        intent.values.length >= 1 &&
        intent.values.length <= 256,
      "缺少工作表或追加行内容"
    );
  }
  let seal: string, preview: string, workbook: LiteFilePlan["workbook"];
  if (file.binary) {
    const result = await renderOfficePlan(file.path, file.bytes, file.version, intent);
    seal = await officeDigest(result.buffer);
    preview = result.preview;
    workbook = "workbook" in result ? result.workbook : undefined;
  } else {
    check(intent.op === "replace_text" || intent.op === "replace_hunks", "移动或更新表格明细需要现有工作簿");
    const next =
      intent.op === "replace_text" ? applyPatch(file.text, intent) : applyHunksPatch(file.text, intent.hunks);
    if (/\.(?:json|vmap)$/i.test(file.path)) JSON.parse(next);
    check(Buffer.byteLength(next) + (file.withBom ? 3 : 0) <= 256000, "修改后超出文本大小限制");
    seal = hash("file-result", next);
    preview =
      intent.op === "replace_text"
        ? "− " + intent.before + "\n+ " + intent.after
        : formatTextHunksPreview(intent.hunks);
  }
  return { ...plan, error: undefined, verified: true, preview, workbook, seal };
}
