import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import { DEFAULT_IPC_ARGS_SCHEMAS as schemas } from "../apps/desktop/src/IpcSchemas.js";
import { appendStandardPdfAnnotation } from "../apps/desktop/src/PdfLibHelpers.js";
import { editPdfFromUi, inspectPdfDocument } from "../apps/desktop/src/PdfWorkbenchOps.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";

test("annotation replacement validates before mutation and keeps both annotations intact on conflict or failed rename", async (t) => {
  const projectRoot = isolatedRoot(t),
    filePath = join(projectRoot, "Review.pdf");
  const doc = await PDFDocument.create();
  const page = doc.addPage([640, 810]);
  for (const kind of ["note", "highlight"] as const) {
    appendStandardPdfAnnotation(doc, page, { kind, rect: [12, 30, 60, 80], contents: kind, author: "Alice" });
  }
  const bytes = Buffer.from(await doc.save());
  await fs.writeFile(filePath, bytes);
  const original = await inspectPdfDocument(filePath);
  assert.equal(original.annotations.length, 2);
  const input = {
    filePath,
    projectRoot,
    action: "update_annotation" as const,
    expectedRevision: original.revision,
    updateAnnotation: { page: 1, indexOnPage: 0, note: "新内容" },
  };
  const ctx = {
    safeSourcePath: filePath,
    safeProjectRoot: projectRoot,
    resolveOutputPath: async () => filePath,
    resolveMergeSourcePath: async () => filePath,
  };
  const schema = schemas["veloom:files:editPdf"];
  const invalid = { ...input, updateAnnotation: { ...input.updateAnnotation, note: "字".repeat(20001) } };
  assert.ok(!schema.safeParse([invalid]).success);
  assert.ok(!(await editPdfFromUi(invalid, ctx)).ok);
  assert.equal((await editPdfFromUi({ ...input, expectedRevision: "stale" }, ctx)).conflict, true);
  assert.deepEqual(await fs.readFile(filePath), bytes);
  doc.setTitle("Concurrent update");
  const external = Buffer.from(await doc.save());
  const changed = await editPdfFromUi(input, {
    ...ctx,
    onBeforeWrite: () => fs.writeFile(filePath, external),
  });
  assert.ok(!changed.ok);
  assert.deepEqual(await fs.readFile(filePath), external);
  await fs.writeFile(filePath, bytes);
  const rename = fs.rename;
  const fault = t.mock.method(fs, "rename", async (from: string, to: string) => {
    if (to === filePath) throw new Error("simulated rename failure");
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    const failed = await editPdfFromUi(input, ctx);
    assert.ok(!failed.ok);
    assert.match(failed.error ?? "", /simulated rename failure/);
    assert.deepEqual(await fs.readFile(filePath), bytes);
    assert.deepEqual((await inspectPdfDocument(filePath)).annotations, original.annotations);
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(schema.parse([input]), [input]);
  const saved = await editPdfFromUi(input, ctx);
  assert.ok(saved.ok, saved.error);
  const inspected = await inspectPdfDocument(filePath);
  assert.equal(inspected.revision, saved.revision);
  assert.deepEqual(inspected.annotations, [
    { ...original.annotations[0], contents: "新内容" },
    original.annotations[1],
  ]);
});
