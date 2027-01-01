import assert from "node:assert/strict";
import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { registerHooks } from "node:module";
import test, { type TestContext } from "node:test";
import { mixedPdf } from "./DocumentReaderFixtures.js";
import { crc32, deflateSync } from "node:zlib";
import { splitChatImagePayloads } from "../apps/desktop/src/ChatAttachments.js";
import {
  bindDocumentScopes,
  buildApiChatHistory,
  restoreChatImageAttachments,
} from "../apps/desktop/src/ChatImageHistory.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { compileFileAttachmentForPrompt } from "../apps/desktop/src/DocumentPromptCompiler.js";
import { readDocumentTool } from "../packages/shared/src/DocumentReader.js";
import { createDefaultMindMap } from "../packages/shared/src/Mindmap.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { resolveProjectPath } from "../packages/shared/src/ProjectFiles.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import type { PromptAttachment } from "../packages/shared/src/Types.js";

async function workspace(t: TestContext) {
  const projectRoot = await realpath(await mkdtemp(join(tmpdir(), "veloom-coverage-")));
  t.after(() => moveToSystemTrash(projectRoot).catch(() => {}));
  return {
    projectRoot,
    authorizedLocalPaths: new Set<string>(),
    assertInsideProject: (path: string, root: string) => resolveProjectPath(root, path),
  };
}

function pixel(n: number) {
  const int = (value: number) => {
    const buf = Buffer.alloc(4);
    buf.writeUInt32BE(value);
    return buf;
  };
  const chunk = (name: string, data: Buffer) => {
    const bytes = Buffer.concat([Buffer.from(name), data]);
    return Buffer.concat([int(data.length), bytes, int(crc32(bytes))]);
  };
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.concat([int(1), int(1), Buffer.from([8, 2, 0, 0, 0])])),
    chunk("IDAT", deflateSync(Buffer.from([0, n, 0, 255 - n]))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

async function materials(t: TestContext) {
  const access = await workspace(t);
  const images: PromptAttachment[] = [];
  const lines: string[] = [];
  for (let n = 1; n <= 11; n++) {
    const bytes = pixel(n);
    const name = "image" + n + ".png";
    await writeFile(join(access.projectRoot, name), bytes);
    images.push({
      kind: "image",
      name,
      id: "shot" + n,
      mimeType: "image/png",
      dataBase64: bytes.toString("base64"),
    });
    lines.push("![" + n + "](" + name + ")");
  }
  const text = lines.join("\n").padEnd(17236 - 12, "x") + "END_SENTINEL";
  const path = join(access.projectRoot, "source.md");
  await writeFile(path, text);
  const attachment: PromptAttachment = { kind: "file", name: "source.md", id: "source", path };
  return { access, images, attachment };
}

test("R01 Markdown keeps the original tail and all eleven visual inputs", async (t) => {
  const { access, images, attachment } = await materials(t);
  for (const remainingImageBudget of [10, 100]) {
    const result = await compileFileAttachmentForPrompt({ ...access, attachment, remainingImageBudget });
    assert.deepEqual([result.textRef.includes("END_SENTINEL"), result.images.length], [true, 11]);
    assert.deepEqual(
      result.images.map((image) => image.data),
      images.map((image) => image.dataBase64)
    );
  }
});

test("R02 splitting, SQLite reopen, branch and retry preserve ordered image payloads", async (t) => {
  const { access, images } = await materials(t);
  const persisted = splitChatImagePayloads(images);
  const restored = await restoreChatImageAttachments(images, access);
  assert.deepEqual(
    [persisted.attachments, restored].map((set) => set.filter((i) => i.dataBase64).length),
    [11, 11]
  );
  const dbPath = join(access.projectRoot, "messages.db");
  let db = new VeloomDatabase(dbPath);
  t.after(() => db.close());
  const session = db.createSession(db.upsertProject("P", access.projectRoot).id, "api:test", "S");
  images[10].dataBase64 = Buffer.alloc(192000, 11).toString("base64");
  const message = db.addMessage({
    sessionId: session.id,
    role: "user",
    content: "compare",
    attachments: images,
  });
  assert.equal(message.attachments?.[10].dataBase64, undefined);
  const fork = db.forkSessionFromMessage(session.id, message.id);
  db.close();
  db = new VeloomDatabase(dbPath);
  for (const id of [session.id, fork.id]) {
    const messages = db.listMessages(id);
    const replay = await buildApiChatHistory(messages, (m) => db.getMessageAttachmentsForPrompt(m), access);
    const retry = await restoreChatImageAttachments(db.getMessageAttachmentsForPrompt(messages[0]), access);
    for (const items of [replay[0].images, retry]) {
      assert.equal(items?.length, 11);
      assert.deepEqual(
        items?.map((i) => i.dataBase64),
        images.map((i) => i.dataBase64)
      );
    }
  }
});

async function promptBuilder() {
  const mock =
    "data:text/javascript," +
    encodeURIComponent(
      "export const net={},app={isReady:()=>false},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
        "nativeTheme={},Notification={},session={},safeStorage={},screen={},nativeImage={},protocol={};"
    );
  const hook = registerHooks({
    resolve(name, context, next) {
      return name === "electron" ? { shortCircuit: true, url: mock } : next(name, context);
    },
  });
  try {
    return await import("../apps/desktop/src/MainPromptBuilder.js");
  } finally {
    hook.deregister();
  }
}

test("R02 prompt assembly keeps source identity and order across explicit, embedded and pasted material", async (t) => {
  const { buildPromptBlocks, promptText, promptMaterials, promptImages } = await promptBuilder();
  const { access, images, attachment } = await materials(t);
  const rt = { authorizedChatLocalPaths: access.authorizedLocalPaths } as MainRuntime;
  const text = "What is on image 11?";
  const props = { ...access, protectedFilePatterns: [], text };
  assert.equal(promptText(await buildPromptBlocks(rt, props)), text);
  const documentScopes = await bindDocumentScopes([attachment], access);
  const pasted: PromptAttachment = {
    kind: "pasted_text",
    id: "p",
    name: "pasted",
    previewText: "abc".repeat(10000) + "PASTE_END",
  };
  const original = await buildPromptBlocks(rt, {
    ...props,
    attachments: [images[0], attachment, pasted, ...images.slice(1)],
  });
  const reversed = await buildPromptBlocks(rt, { ...props, attachments: [attachment, ...images] });
  const current = promptImages(original);
  const reordered = promptImages(reversed);
  assert.equal(current.length, 22);
  assert.equal(current[0].source, "user");
  assert.equal(current[11].source, "document");
  assert.equal(current[12].source, "user");
  assert.equal(current[11].imageIndex, 11);
  assert.equal(current[11].dataBase64, images[10].dataBase64);
  assert.equal(current[11].imageId, reordered[10].imageId);
  assert.equal(current[0].imageId, reordered[11].imageId);
  assert.equal(new Set(current.map((i) => i.imageId)).size, 22);
  assert.match(promptText(original), /veloom_read_document/);
  assert.doesNotMatch(promptText(original), /END_SENTINEL|PASTE_END/);
  const documents = promptMaterials(original);
  assert.equal(documents.length, 2);
  assert.match(documents[0].text, /END_SENTINEL/);
  assert.match(documents[1].text, /PASTE_END/);
  assert.equal(documents[0].sourceId, current[11].sourceId);
  assert.equal(documents[0].revision, attachment.documentRef?.revision);
  const reread = await readDocumentTool(
    { path: attachment.path, imageNumbers: [11, 9, 10] },
    { ...access, documentScopes }
  );
  assert.deepEqual(
    reread.images.map((i) => i.imageId),
    [current[11].imageId, current[9].imageId, current[10].imageId]
  );
});

test("R05 historical branch scopes survive retry, reject replacement and do not block new turns", async (t) => {
  const access = await workspace(t);
  const path = join(access.projectRoot, "plan.vmap");
  const doc = createDefaultMindMap("root");
  doc.nodes["n-1"].note = "X".repeat(22000) + "BRANCH_TAIL";
  doc.nodes["n-2"].note = "OTHER_BRANCH";
  await writeFile(path, JSON.stringify(doc));
  const attachment: PromptAttachment = { kind: "file", id: "map", path, name: "plan", nodeIds: ["n-1"] };
  const documentScopes = await bindDocumentScopes([attachment], access);
  const compiled = await compileFileAttachmentForPrompt({ ...access, attachment });
  assert.match(compiled.textRef, /BRANCH_TAIL/);
  assert.doesNotMatch(compiled.textRef, /OTHER_BRANCH/);
  const history = JSON.parse(JSON.stringify([attachment]));
  assert.deepEqual(await bindDocumentScopes([], access, history), documentScopes);
  for (const mode of ["catalog", "read", "search"]) {
    const result = await readDocumentTool(
      { path, mode, query: mode === "search" ? "OTHER_BRANCH" : undefined },
      { ...access, documentScopes }
    );
    assert.doesNotMatch(result.outputText, /OTHER_BRANCH/);
  }
  await assert.rejects(readDocumentTool({ path, nodeIds: ["n-2"] }, { ...access, documentScopes }));
  doc.nodes["n-1"].note = "NEW_VERSION";
  await writeFile(path, JSON.stringify(doc));
  await assert.rejects(compileFileAttachmentForPrompt({ ...access, attachment }), /重新选择/);
  const stale = await bindDocumentScopes([], access, history);
  await assert.rejects(readDocumentTool({ path }, { ...access, documentScopes: stale }));
  const fresh = await bindDocumentScopes([{ ...attachment, documentRef: undefined }], access, history);
  assert.match(
    (await readDocumentTool({ path }, { ...access, documentScopes: fresh })).outputText,
    /NEW_VERSION/
  );
});

test("R05 lost grants, name-only history, unavailable image numbers and an external document cannot extend access", async (t) => {
  const access = await workspace(t);
  const other = await workspace(t);
  const secret = join(access.projectRoot, "private.png");
  await writeFile(secret, pixel(17));
  const external = join(other.projectRoot, "brief.md");
  await writeFile(
    external,
    "![private](" +
      secret +
      ")\n![remote](https://example.invalid/a.png)\n![asset](data:image/png;base64," +
      pixel(19).toString("base64") +
      ")"
  );
  access.authorizedLocalPaths.add(external);
  const attachment: PromptAttachment = { kind: "file", path: external, id: "ext", name: "brief.md" };
  const compiled = await compileFileAttachmentForPrompt({ ...access, attachment });
  assert.deepEqual(
    compiled.images.map((i) => i.imageNumber),
    [3]
  );
  assert.equal(compiled.unavailable?.length, 2);
  assert.equal(compiled.images[0].data, pixel(19).toString("base64"));
  const image: PromptAttachment = {
    kind: "image",
    name: "private.png",
    id: "i",
    relativePath: "private.png",
  };
  assert.equal((await restoreChatImageAttachments([image], access))[0].dataBase64, undefined);
  const protectedAccess = { ...access, protectedFilePatterns: ["private.png"] };
  assert.equal(
    (
      await restoreChatImageAttachments(
        [{ ...image, path: secret, dataBase64: pixel(17).toString("base64") }],
        protectedAccess
      )
    )[0].dataBase64,
    undefined
  );
  const allowed = { ...image, path: secret, dataBase64: pixel(17).toString("base64") };
  await bindDocumentScopes([allowed], access);
  await writeFile(secret, pixel(18));
  assert.equal((await restoreChatImageAttachments([allowed], access))[0].dataBase64, undefined);
  access.authorizedLocalPaths.clear();
  assert.doesNotMatch(
    (await compileFileAttachmentForPrompt({ ...access, attachment })).textRef,
    /private\.png/
  );
  await assert.rejects(
    compileFileAttachmentForPrompt({ ...access, attachment, signal: AbortSignal.abort() }),
    { name: "AbortError" }
  );
});

test("R04 mixed PDF retains late scanned and mixed pages and reports local OCR gaps independently", async (t) => {
  const access = await workspace(t);
  const path = join(access.projectRoot, "mixed.pdf");
  await writeFile(path, mixedPdf());
  const attachment: PromptAttachment = { kind: "file", id: "pdf", name: "mixed.pdf", path };
  const seen: number[] = [];
  const compiled = await compileFileAttachmentForPrompt({
    ...access,
    attachment,
    recognizePage: async (bytes, pdf) => {
      assert.equal(pdf, false);
      seen.push(bytes.length);
      if (seen.length === 1) throw new Error("unavailable");
      return { text: "OCR_SECOND", partial: true };
    },
  });
  assert.equal(compiled.totalPages, 32);
  assert.match(compiled.textRef, /PAGE_32_TOKEN/);
  assert.match(compiled.textRef, /OCR_SECOND/);
  assert.deepEqual(
    compiled.images.map((i) => i.page),
    [31, 32]
  );
  assert.deepEqual(
    compiled.images.map((i) => Buffer.from(i.data, "base64").length),
    seen
  );
  assert.deepEqual(
    compiled.unavailable?.map((gap) => gap.split(" ")[0]),
    ["page:31", "page:32"]
  );
  const original = await readDocumentTool({ path, layer: "image", imageNumbers: [32, 31] }, access);
  assert.deepEqual(
    original.images.map((i) => i.dataBase64),
    compiled.images.map((i) => i.data).reverse()
  );
});

test("R05 changing a linked image invalidates that occurrence even when Markdown bytes stay identical", async (t) => {
  const { access, attachment } = await materials(t);
  const documentScopes = await bindDocumentScopes([attachment], access);
  await writeFile(join(access.projectRoot, "image9.png"), pixel(64));
  const retry = await compileFileAttachmentForPrompt({ ...access, attachment });
  assert.equal(retry.images.length, 10);
  assert.equal(retry.images.at(-1)?.imageNumber, 11);
  assert.match(retry.unavailable?.join("") ?? "", /#9/);
  const part = await readDocumentTool(
    { path: attachment.path, layer: "image", imageNumbers: [11, 9] },
    { ...access, documentScopes }
  );
  assert.deepEqual(
    part.images.map((image) => image.imageNumber),
    [11]
  );
  const parsed = JSON.parse(part.outputText);
  assert.equal(parsed.complete, false);
  assert.match(parsed.unavailable.join(""), /image:9/);
});

test("R03 initial workbook material uses actual cell coordinates past preview and old reader bounds", async (t) => {
  const { default: ExcelJS } = await import("exceljs");
  const access = await workspace(t);
  const path = join(access.projectRoot, "deep.xlsx");
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet("data");
  for (let row = 1; row <= 4001; row++) sheet.getCell("A" + row).value = "v".repeat(128) + row;
  sheet.getCell("BH1").value = "value60";
  sheet.getCell("BI1").value = "value61";
  sheet.getCell("A4001").value = "END_ROW";
  for (let n = 2; n <= 4; n++) book.addWorksheet("tab" + n).getCell("C1").value = "SHEET_" + n;
  await book.xlsx.writeFile(path);
  const attachment: PromptAttachment = { kind: "file", name: "deep.xlsx", path, id: "book" };
  const compiled = await compileFileAttachmentForPrompt({ ...access, attachment });
  assert.ok(compiled.textRef.length > 500000);
  for (const cell of ['BH1: "value60"', 'BI1: "value61"', 'A4001: "END_ROW"', 'C1: "SHEET_4"'])
    assert.ok(compiled.textRef.includes(cell), cell);
  assert.deepEqual(compiled.sheets, ["data", "tab2", "tab3", "tab4"]);
  assert.deepEqual(compiled.unavailable, []);
});
