import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { replicationRoles } from "@veloom/shared/Replication.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type { PromptAttachment, VeloomApi } from "@veloom/shared/Types.js";
import JSZip from "jszip";

const bridge: {
  api?: VeloomApi;
  calls: Array<[string, string[]]>;
  invoke?: (channel: string, ...args: unknown[]) => Promise<unknown>;
} = { calls: [] };
(globalThis as Record<string, unknown>).__replicationIntake = bridge;
const hook = registerHooks({
  resolve: (name, ctx, next) =>
    name === "electron"
      ? {
          shortCircuit: true,
          url:
            "data:text/javascript," +
            encodeURIComponent(`
const b=globalThis.__replicationIntake;
export const contextBridge={exposeInMainWorld:(key,api)=>{b.api=api}},
webUtils={getPathForFile:f=>f.path},ipcRenderer={invoke:(...args)=>b.invoke(...args)},app={isReady:()=>false},nativeImage={};`),
        }
      : next(name, ctx),
});
const { expandReplicationInputs, inspectHostPathsForChat } = await import(
  "../apps/desktop/src/ChatAttachments.js"
);
const { DEFAULT_IPC_ARGS_SCHEMAS } = await import("../apps/desktop/src/IpcSchemas.js");
await import("../apps/desktop/src/Preload.js");
hook.deregister();
const tick = AbortSignal.timeout(30000);
const pick = (attachments: PromptAttachment[]) =>
  attachments
    .filter((item) => replicationRoles(attachments).get(item.id) === "target")
    .map((item) => item.path);

test("desktop drop supports multiple IPC batches without sending Office bytes to the renderer", async () => {
  bridge.invoke = async (channel, ...args) => {
    DEFAULT_IPC_ARGS_SCHEMAS[channel].parse(args);
    const paths = args[0] as string[];
    bridge.calls.push([channel, paths]);
    return { attachments: paths.map((path) => ({ kind: "file", path, id: path, name: path })), warnings: [] };
  };
  const paths = Array.from({ length: 133 }, (_, i) => "/home/desk/" + i + ".xlsx");
  const api = bridge.api!.files;
  const result = await api.resolveDroppedFiles(
    paths.map((path) => ({ path, name: path, type: "application/vnd.ms-excel" }) as unknown as File),
    null
  );
  const inspected = await api.inspectLocalPaths(paths, null, "replicate");
  assert.deepEqual(
    result.attachments.map((a) => a.path),
    paths
  );
  assert.deepEqual(
    inspected.attachments.map((a) => a.path),
    paths
  );
  assert.deepEqual(
    bridge.calls.map(([channel, paths]) => [channel.split(":").at(-1), paths.length]),
    ["inspectNativeDrop", "inspectLocalPaths"].flatMap((channel) => [64, 64, 5].map((n) => [channel, n]))
  );
  assert.ok(!result.attachments.some((a) => a.dataBase64));
  DEFAULT_IPC_ARGS_SCHEMAS["veloom:chat:send"].parse([
    "main",
    "/replicate",
    inspected.attachments,
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
});

test("folder expansion, shuffled workbook roles and explicit overrides reach the Python input list", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "VeloomReplicationIntake")));
  t.after(async () => {
    await moveToSystemTrash(root);
  });
  const projectRoot = join(root, "project"),
    folder = join(root, "inputs");
  await mkdir(projectRoot);
  await mkdir(folder);
  const book = new JSZip();
  book.file("xl/worksheets/sheet1.xml", "<worksheet><c><f>SUM(B1:B2)</f></c></worksheet>");
  const plain = await book.generateAsync({ type: "nodebuffer" });
  book.file("xl/worksheets/sheet2.xml", "<worksheet><c><f>SUM('S1'!B2:B4)</f></c></worksheet>");
  book.file("xl/drawings/charts/chart1.xml", "<chartSpace/>");
  const report = await book.generateAsync({ type: "nodebuffer" });
  const target = join(folder, "A.xlsx");
  await writeFile(target, report);
  const details = Array.from({ length: 37 }, (_, i) => join(folder, String(i), "A.xlsx"));
  for (const file of [...details, join(folder, ".private", "A.xlsx"), join(folder, "00", "~$X.xlsx")]) {
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, plain);
  }
  if (process.platform !== "win32") await symlink(details[0], join(folder, "ignored.xlsx"));
  const options = { authorizedLocalPaths: new Set<string>(), projectRoot, dataDir: join(root, "data") };
  const regular = await inspectHostPathsForChat({ ...options, rawPaths: [folder] });
  assert.equal(regular.attachments.length, 1);
  assert.equal(regular.attachments[0].isDirectory, true);
  assert.deepEqual([...options.authorizedLocalPaths], [folder]);
  const expanded = await inspectHostPathsForChat({
    ...options,
    rawPaths: [folder, details[0]],
    purpose: "replicate",
  });
  assert.deepEqual(expanded.warnings, []);
  assert.equal(expanded.attachments.length, 38);
  assert.deepEqual(new Set(expanded.attachments.map((a) => a.path)), new Set([target, ...details]));
  assert.deepEqual(expanded.attachments.find((a) => a.path === target)?.replicationStructure, {
    linkedSheets: true,
    summaryFormulas: true,
    reportObjects: true,
    multipleSheets: true,
  });
  assert.deepEqual(pick(expanded.attachments), [target]);
  assert.deepEqual(pick(expanded.attachments.toReversed()), [target]);
  assert.deepEqual(pick(expanded.attachments.filter((a) => a.path !== target)), []);
  const direct = await expandReplicationInputs(
    new Map([[folder, regular.attachments[0]]]),
    projectRoot,
    options.dataDir,
    [],
    tick,
    true
  );
  assert.deepEqual(direct.paths, new Set([target, ...details]));
  assert.deepEqual(
    JSON.parse(direct.prompt).files.filter((f: { role: string }) => f.role === "target"),
    [{ path: target, role: "target" }]
  );
  const manual = expanded.attachments.map((a) =>
    a.path === details[2] ? { ...a, replicationRole: "target" as const } : a
  );
  assert.deepEqual(pick(manual), [details[2]]);
  const selected = await expandReplicationInputs(
    new Map(manual.map((a) => [a.path!, a])),
    projectRoot,
    options.dataDir,
    [],
    tick,
    true
  );
  assert.deepEqual(
    JSON.parse(selected.prompt).files.filter((f: { role: string }) => f.role === "target"),
    [{ path: details[2], role: "target" }]
  );
});

test("long paths preserve distinct file and directory identities across replication preview and send", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "VeloomIntakePaths")));
  t.after(async () => {
    await moveToSystemTrash(root);
  });
  const nested = ["east", "west"].map((region) =>
    join(root, region, ...Array.from({ length: 6 }, (_, i) => String(i) + "d".repeat(86)))
  );
  const paths = nested.map((dir) => join(dir, "summary.xlsx"));
  for (const dir of nested) await mkdir(dir, { recursive: true });
  const book = new JSZip();
  book.file("xl/worksheets/sheet1.xml", "<worksheet/>");
  const sample = await book.generateAsync({ type: "nodebuffer" });
  for (const file of paths) await writeFile(file, sample);
  const options = {
    authorizedLocalPaths: new Set<string>(),
    projectRoot: join(root, "project"),
    dataDir: join(root, "store"),
  };
  const intake = async (rawPaths: string[], purpose?: "replicate") => {
    const { attachments, warnings } = await inspectHostPathsForChat({ ...options, rawPaths, purpose });
    assert.deepEqual(warnings, []);
    DEFAULT_IPC_ARGS_SCHEMAS["veloom:chat:send"].parse([
      "main",
      "/replicate",
      attachments,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    assert.equal(new Set(attachments.map((a) => a.id)).size, 2);
    return attachments;
  };
  const folders = await intake(nested);
  assert.ok(folders.every((a) => a.isDirectory));
  const files = await intake(paths);
  const expanded = await intake(nested, "replicate");
  assert.deepEqual(
    expanded.map((a) => a.path),
    paths
  );
  assert.deepEqual(
    expanded.map((a) => a.id),
    files.map((a) => a.id)
  );
  assert.ok(paths.every((path) => options.authorizedLocalPaths.has(path)));
});

test("a single worksheet total in a same-format directory is suggested independently of directory ordering", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "VeloomIntakeSingle")));
  t.after(() => moveToSystemTrash(root).catch(() => {}));
  const target = join(root, "B.xlsx");
  for (const name of ["A", "B", "C"]) {
    const book = new JSZip();
    book.file(
      "xl/worksheets/sheet1.xml",
      name === "B"
        ? "<x:worksheet><x:c><x:f>SUM(C6:C8)</x:f></x:c></x:worksheet>"
        : "<x:worksheet><x:c><x:f>A2+B2</x:f></x:c></x:worksheet>"
    );
    await writeFile(join(root, name + ".xlsx"), await book.generateAsync({ type: "nodebuffer" }));
  }
  const { attachments } = await inspectHostPathsForChat({
    authorizedLocalPaths: new Set(),
    projectRoot: root,
    dataDir: join(root, "data"),
    rawPaths: [root],
    purpose: "replicate",
  });
  assert.deepEqual(pick(attachments.toReversed()), [target]);
  const files = attachments.map(({ id, name, path, kind }) => ({ id, name, path, kind }));
  DEFAULT_IPC_ARGS_SCHEMAS["veloom:loomi:chat"].parse(["/replicate", "work", { attachments: files }]);
});
