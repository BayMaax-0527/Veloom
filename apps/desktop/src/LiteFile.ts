import type { DatabaseSync } from "node:sqlite";
import {
  check,
  hash,
  iso,
  key,
  requireItem,
  type Original,
} from "../../../packages/context-loom/src/core/Contracts.js";
import {
  applyPatch,
  checkDeliveryAccess,
  safeLine,
} from "../../../packages/context-loom/src/core/DeliveryPrimitives.js";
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
      id === key(source, binding.fingerprint, ref.object, ref.version),
    "文件身份或版本已变化"
  );
  if (!ctx.office || !/\.(?:xlsx|docx|pptx|pdf)$/i.test(ref.locator)) await verifyFileSource(ctx, ref);
  const file = await signedFile(ctx, ref);
  return { ...file, version: ref.version, path: ref.locator };
}

export type LiteFileContext = {
  fileRef: string;
  path: string;
  text?: string;
  sheets?: Awaited<ReturnType<typeof workbookRows>>;
};

export async function readLiteFile(
  access: DeliveryAccess,
  db: DatabaseSync,
  originalId: string
): Promise<LiteFileContext> {
  const file = await readFile(access, db, originalId);
  const base = { fileRef: originalId, path: file.path };
  if (/\.xlsx$/i.test(file.path)) {
    const sheets = await workbookRows(file.bytes, file.version);
    let remaining = 24000;
    for (const sheet of sheets) {
      const selected: typeof sheet.rows = [];
      for (const row of sheet.rows) {
        remaining -= JSON.stringify(row).length;
        if (remaining < 0) break;
        selected.push(row);
      }
      sheet.rows = selected;
    }
    return { ...base, sheets: sheets.filter((s) => s.rows.length > 0) };
  }
  return { ...base, text: file.text.slice(0, 24000) };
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
        intent.before.trim() &&
        intent.after.trim() &&
        intent.before.length <= 4000 &&
        intent.after.length <= 4000 &&
        !intent.after.includes("\0"),
      "修改范围不明确或超出可核验长度"
    );
  } else {
    check(intent.op === "move_detail" && safeLine(intent.destinationSheet), "缺少工作表或明细定位");
  }
  let seal: string, preview: string, workbook: LiteFilePlan["workbook"];
  if (file.binary) {
    const result = await renderOfficePlan(file.path, file.bytes, file.version, intent);
    seal = await officeDigest(result.buffer);
    preview = result.preview;
    workbook = "workbook" in result ? result.workbook : undefined;
  } else {
    check(intent.op === "replace_text", "移动明细需要现有工作簿");
    const next = applyPatch(file.text, intent);
    if (/\.(?:json|vmap)$/i.test(file.path)) JSON.parse(next);
    check(Buffer.byteLength(next) + (file.withBom ? 3 : 0) <= 256000, "修改后超出文本大小限制");
    seal = hash("file-result", next);
    preview = "− " + intent.before + "\n+ " + intent.after;
  }
  return { ...plan, error: undefined, verified: true, preview, workbook, seal };
}
