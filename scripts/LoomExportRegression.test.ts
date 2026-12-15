import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { renameSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, rename, symlink, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { BrowserWindow, MessageBoxOptions, OpenDialogOptions } from "electron";
import { exportFolder, writeMarkdown } from "../apps/desktop/src/CoreExportFiles.js";
import { exportOrigins, isExportedFile, recordExportOrigin } from "../apps/desktop/src/CoreExportOrigins.js";
import { makeSnapshot } from "../packages/context-loom/src/core/Snapshot.js";
import type { CoreDocument, CoreProposal, CoreState } from "../packages/shared/src/LoomCoreTypes.js";
import {
  exportMarkdown,
  exportPrefix,
  isLoomExport,
  type ExportRequest,
} from "../packages/shared/src/LoomExport.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { setUp, task } from "./fixtures/CoreHarness.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { isolatedRoot, noon, original, owner, workspace } from "./fixtures/CoreSamples.js";
import { writingInputs, writingReplay, writingSamples } from "./fixtures/WritingSamples.js";
import { accessSample } from "./fixtures/LibraryAccessSample.js";

const url = "data:text/javascript," + encodeURIComponent("export const dialog={}");
const mock = (await import(url)).dialog;
const hooks = registerHooks({
  resolve(name, context, next) {
    return name === "electron" ? { shortCircuit: true, url } : next(name, context);
  },
});
const { exportDocuments: publish, invalidateCoreExports } = await import(
  "../apps/desktop/src/CoreExport.js"
).finally(() => hooks.deregister());
const record = async (digest: string) => assert.match(digest, /^[a-f0-9]{64}$/);
const exportDocuments = (
  rt: Parameters<typeof publish>[0],
  input: ExportRequest,
  read: () => Promise<CoreState>
) => publish(rt, input, read, record);

function document(id: string, extra: Partial<CoreDocument> = {}): CoreDocument {
  return {
    id,
    revision: 1,
    title: "月报",
    body: "## 结论\n\n**正文**",
    author: "human",
    createdAt: noon,
    note: "修订历史",
    domain: "work",
    topic: "事项",
    period: "四季度",
    group: "小组",
    status: "current",
    evidence: [],
    links: [],
    proposals: [],
    conclusion: "内部判断",
    decisions: [],
    reasons: [],
    unknowns: [],
    memory: [
      { text: "不属于正文", createdAt: noon, id: "internal", active: true, kind: "idea", canUndo: false },
    ],
    ...extra,
  };
}

function selection(docs: CoreDocument[]): ExportRequest {
  return { documents: docs.map(({ id, revision }) => ({ id, revision })) };
}

function host(t: TestContext, documents: CoreDocument[]) {
  const root = isolatedRoot(t);
  const state: CoreState = {
    options: {
      enabled: true,
      selection: { ...owner, rules: "" },
      revision: 6,
      provider: "profile-only",
      model: "not-needed",
      projects: [],
      mail: [],
    },
    documents,
    coverage: [],
    actions: [],
  };
  const webContents = { isDestroyed: () => false, mainFrame: {} };
  const window = { isDestroyed: () => false, webContents } as unknown as BrowserWindow;
  const rt = { mainWindow: window, isQuitting: false };
  const trace = { picks: 0, warnings: [] as MessageBoxOptions[], cancel: false, accept: true, reads: 0 };
  const read = async () => {
    trace.reads++;
    return state;
  };
  mock.showOpenDialog = async (owner: BrowserWindow, params: OpenDialogOptions) => {
    assert.equal(owner, window);
    assert.ok(params.properties?.includes("openDirectory"));
    trace.picks++;
    return { canceled: trace.cancel, filePaths: [root] };
  };
  mock.showMessageBox = async (owner: BrowserWindow, params: MessageBoxOptions) => {
    assert.equal(owner, window);
    assert.equal(params.type, "warning");
    assert.equal(params.defaultId, params.cancelId);
    assert.match(params.message, /敏感/);
    trace.warnings.push(params);
    return { response: trace.accept ? 1 : 0 };
  };
  return { root, state, rt, trace, read };
}

test("D Markdown export copies only the committed revision and never writes edits, moves or trash back to SQLite", async (t) => {
  const kernel = setUp(t);
  kernel.seed();
  assert.equal((await kernel.run()).status, "completed");
  const d = kernel.docs.list()[0];
  const body = "## 本人核对\n\n- **甲**\n- 乙\n\n原样保留空行 \n";
  const committed = kernel.docs.change("edit", { ...task(d.id, d.revision), title: "确认口径", body });
  const before = kernel.digest();
  const { root, rt, state } = host(t, kernel.docs.list());
  const input = selection(state.documents);
  const read = async () => ({ ...state, documents: kernel.docs.list() });
  const result = await exportDocuments(rt, input, read);
  assert.equal(result.canceled, false);
  assert.equal(result.folder, root);
  assert.equal(result.items.length, 1);
  const item = result.items[0];
  assert.equal(item.status, "written");
  assert.equal(item.revision, committed.revision);
  const expected = "# 确认口径\n\n" + body;
  assert.equal(item.sha256, createHash("sha256").update(expected).digest("hex"));
  assert.deepEqual(await readdir(root), [item.file]);
  const path = join(root, item.file);
  assert.equal(await readFile(path, "utf8"), expected);
  const moved = join(root, "外部改名.md");
  await rename(path, moved);
  await writeFile(moved, "外部修改");
  assert.equal(kernel.digest(), before);
  if (process.platform === "darwin") await moveToSystemTrash(moved);
  assert.equal(kernel.digest(), before);
  assert.equal(kernel.docs.history(d.id).at(-1)?.body, body);
  const old = await exportDocuments(rt, selection([d]), read);
  assert.deepEqual(old.items, [{ ...selection([d]).documents[0], status: "failed", issue: "changed" }]);
});

test("D each visible selection is explicit, safe on clashes, links, long multibyte names and mixed pending/history states", async (t) => {
  const entries = [
    document("a"),
    document("b", { status: "pending" }),
    document("c", { status: "history" }),
    document("d", { title: "../\\路径\u202e 🔆" + "五".repeat(120) }),
    document("restricted", { status: "restricted" }),
  ];
  const { root, rt, read, state, trace } = host(t, entries);
  const preset = exportPrefix + "月报.md";
  const original = join(root, preset);
  await writeFile(original, "用户原件");
  await symlink(original, join(root, exportPrefix + "月报（2）.md"));
  const input = selection(entries);
  state.documents.push(document("late"));
  const result = await exportDocuments(rt, input, read);
  assert.equal(result.canceled, false);
  assert.equal(trace.picks, 1);
  assert.equal(trace.warnings.length, 0);
  assert.equal(result.items.length, 5);
  assert.deepEqual(result.items.at(-1), {
    id: "restricted",
    revision: 1,
    status: "failed",
    issue: "changed",
  });
  const names = new Set<string>();
  for (const [i, item] of result.items.slice(0, 4).entries()) {
    assert.equal(item.status, "written");
    assert.ok(!names.has(item.file));
    names.add(item.file);
    assert.ok(isLoomExport(item.file));
    assert.ok(isLoomExport("subdir\\" + item.file));
    assert.doesNotMatch(item.file, /[/\\\u202e]/);
    assert.ok(Buffer.byteLength(item.file) <= 255);
    assert.equal(await readFile(join(root, item.file), "utf8"), exportMarkdown(entries[i]));
  }
  assert.equal(await readFile(original, "utf8"), "用户原件");
  assert.equal((await lstat(join(root, exportPrefix + "月报（2）.md"))).isSymbolicLink(), true);
  assert.equal((await readdir(root)).length, 6);
  assert.ok(
    !isLoomExport("月报.md") && !isLoomExport("脉络导出·标题.md.bak") && !isLoomExport("脉络导出·旧/原件.md")
  );
  assert.ok(isLoomExport("工作区/脉络导出·标题.MD"));
});

test("D one risk warning for the selected batch, both dialogs can cancel and no disclosure metadata is exported", async (t) => {
  const documents = [
    document("a", { risk: "private-risk-marker" }),
    document("b", { body: "薪酬明细" }),
    document("c", { body: "补助口径" }),
    document("d", { domain: "personal" }),
    document("other", { title: "未选主题" }),
  ];
  const { root, rt, read, state, trace } = host(t, documents);
  state.options.selection.rules = "补助不发群";
  const input = selection(documents.slice(0, 4));
  trace.cancel = true;
  assert.deepEqual(await exportDocuments(rt, input, read), { canceled: true, items: [] });
  assert.equal(trace.reads, 0);
  trace.cancel = false;
  trace.accept = false;
  assert.deepEqual(await exportDocuments(rt, input, read), { canceled: true, items: [] });
  assert.deepEqual(await readdir(root), []);
  assert.equal(trace.warnings.length, 1);
  assert.match(trace.warnings[0].message, /4 篇/);
  assert.doesNotMatch(trace.warnings[0].detail!, /private-risk-marker|未选主题|薪酬明细|补助不发群/);
  trace.accept = true;
  const result = await exportDocuments(rt, input, read);
  assert.equal(trace.warnings.length, 2);
  for (const [i, item] of result.items.entries()) {
    assert.equal(item.status, "written");
    assert.equal(await readFile(join(root, item.file), "utf8"), exportMarkdown(documents[i]));
  }
});

test("D stale, removed, same-revision substitutions, credential-bearing and revoked items are never written", async (t) => {
  const documents = Array.from({ length: 7 }, (_, i) => document(String(i)));
  documents.push(document("credential", { body: "api_key=example-secret-value" }));
  const { root, rt, read, state, trace } = host(t, documents);
  const input = selection(documents);
  const result = await exportDocuments(rt, input, async () => {
    const current = await read();
    if (trace.reads === 2) {
      current.documents[1].revision++;
      current.documents[2].body = "替换";
      current.documents[3].status = "restricted";
      current.documents[4].risk = "new";
    }
    if (trace.reads === 7) invalidateCoreExports(rt);
    if (trace.reads === 8) state.options.revision++;
    return current;
  });
  assert.deepEqual(
    result.items.map((i) => (i.status === "written" ? "ok" : i.issue)),
    ["ok", "changed", "changed", "changed", "changed", "changed", "changed", "credentials"]
  );
  assert.equal((await readdir(root)).length, 1);
  assert.doesNotMatch(JSON.stringify(result), /example-secret-value/);
  state.options.enabled = false;
  const disabled = await exportDocuments(rt, selection([documents[0]]), read);
  assert.equal(disabled.items[0].status, "failed");
  assert.equal((await readdir(root)).length, 1);
});

test("D renderer paths, duplicate targets, input substitution, owner loss and concurrent pickers cannot grant a write", async (t) => {
  const docs = [document("a")];
  const { root, rt, read, trace } = host(t, docs);
  const input = selection(docs);
  for (const value of [
    { ...input, path: root },
    { documents: [] },
    selection([...docs, ...docs]),
    { documents: [{ ...input.documents[0], body: "替换" }] },
    { documents: [{ id: "a", revision: 0 }] },
  ]) {
    await assert.rejects(exportDocuments(rt, value, read), /请选择/);
  }
  assert.equal(trace.picks, 0);
  let resume!: () => void;
  const ready = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const first = exportDocuments(rt, input, async () => {
    await ready;
    return read();
  });
  await assert.rejects(exportDocuments(rt, input, read), /正在进行/);
  rt.isQuitting = true;
  resume();
  assert.equal((await first).canceled, true);
  assert.deepEqual(await readdir(root), []);
});

test("D one failed write or a changed folder does not turn the batch into a successful export", async (t) => {
  const docs = [document("ok"), document("error"), document("change")];
  const { root, rt, read, trace } = host(t, docs);
  const chosen = join(root, "chosen"),
    other = join(root, "other"),
    moved = join(root, "moved");
  await mkdir(chosen);
  await mkdir(other);
  mock.showOpenDialog = async () => ({ canceled: false, filePaths: [chosen] });
  const result = await exportDocuments(rt, selection(docs), async () => {
    const state = await read();
    if (trace.reads === 3) throw new Error("不要通过 IPC 泄露此错误中的路径或账户");
    if (trace.reads === 4) {
      await rename(chosen, moved);
      await symlink(other, chosen);
    }
    return state;
  });
  assert.deepEqual(
    result.items.map((i) => (i.status === "written" ? "ok" : i.issue)),
    ["ok", "unavailable", "destination"]
  );
  assert.equal((await readdir(moved)).length, 1);
  assert.deepEqual(await readdir(other), []);
  await assert.rejects(exportDocuments(rt, selection(docs), read), /链接/);
});

test("D an authorization lost between exclusive create and the first byte leaves no unapproved document", async (t) => {
  const root = isolatedRoot(t);
  const folder = await exportFolder(root);
  let count = 0;
  const result = await writeMarkdown(folder, "敏感标题", "正文", () => ++count < 2, record);
  assert.equal(result.status, "failed");
  if (process.platform === "darwin") assert.deepEqual(await readdir(root), []);
  else assert.equal(result.issue, "unverified"); // No desktop trash provider in bare Node outside macOS.
});

test("D canceling after a concurrent file replacement cannot recycle another writer's file", async (t) => {
  const root = isolatedRoot(t);
  const folder = await exportFolder(root);
  const replacement = join(root, "existing.md"),
    target = join(root, exportPrefix + "临时.md");
  const held = join(root, "reservation.md");
  await writeFile(replacement, "已有数据");
  let count = 0;
  const result = await writeMarkdown(
    folder,
    "临时",
    "正文",
    () => {
      if (++count === 1) return true;
      renameSync(target, held);
      renameSync(replacement, target);
      return false;
    },
    record
  );
  assert.equal(result.status, "failed");
  assert.equal(result.issue, "unverified");
  assert.equal(await readFile(target, "utf8"), "已有数据");
  assert.equal(await readFile(held, "utf8"), "");
});

test("D ambiguous documents and untrusted state failures cannot expose private details or grant a copy", async (t) => {
  const docs = [document("duplicate"), document("duplicate", { domain: "personal" })];
  const { root, rt, read, trace } = host(t, docs);
  const input = selection([docs[0]]);
  const result = await exportDocuments(rt, input, read);
  assert.equal(result.items[0].status, "failed");
  assert.equal(trace.warnings.length, 0);
  assert.deepEqual(await readdir(root), []);
  await assert.rejects(
    exportDocuments(rt, input, async () => {
      throw new Error("private/database.sqlite");
    }),
    (error: Error) => error.message.includes("授权") && !error.message.includes("private")
  );
});

async function manuscript(t: TestContext, index = 0) {
  const kernel = setUp(t, [workspace]);
  const sample = writingSamples[index];
  kernel.set(workspace, ...writingInputs(sample).map((text, i) => original(text, "材料" + i + ".md")));
  const progress = await kernel.run({
    ...kernel.service,
    async infer(req) {
      return { text: JSON.stringify(writingReplay(req)), reported: fixtureModel };
    },
  });
  assert.equal(progress.status, "completed", progress.issues.join());
  const env = host(t, kernel.docs.list());
  env.state.coverage = kernel.journal.coverage();
  const [doc] = env.state.documents,
    [proposal] = doc.proposals;
  const item = { id: doc.id, revision: doc.revision, proposal: proposal.id };
  return { ...env, doc, proposal, item, kernel, input: { documents: [item] } };
}

for (const [index, sample] of writingSamples.entries()) {
  test(
    "F only the explicit saved preview is copied, including after a hand edit · " + sample.title,
    async (t) => {
      const { kernel, doc, proposal, item, input, root, rt, state, trace } = await manuscript(t, index);
      const read = async () => ({ ...state, documents: kernel.docs.list() });
      const save = (request: ExportRequest) =>
        publish(rt, request, read, async (digest) => recordExportOrigin(kernel.db, digest));
      const before = makeSnapshot(kernel.db);
      const result = await save(input);
      assert.equal(result.items.length, 1);
      const first = result.items[0];
      assert.equal(first.status, "written");
      const expected =
        proposal.kind === "plan" ? exportMarkdown(proposal) : sample.title + "\n" + sample.facts;
      assert.equal(first.sha256, createHash("sha256").update(expected).digest("hex"));
      assert.equal(await readFile(join(root, first.file), "utf8"), expected);
      assert.equal(first.file, exportPrefix + sample.title + ".md");
      assert.equal(trace.warnings.length, index === 3 ? 1 : 0);
      assert.deepEqual(makeSnapshot(kernel.db), before);
      const body = "  # 本人定稿\r\n\r\n- 先自查  \r\n\r\n联系组内 reviewer@example.test\r\n";
      const edited = kernel.docs.change("preview", {
        ...task(doc.id, doc.revision),
        proposal: proposal.id,
        body,
      });
      const stable = makeSnapshot(kernel.db);
      const request = { documents: [{ ...item, revision: edited.revision }] };
      assert.equal((await save(input)).items[0].status, "failed");
      trace.accept = false;
      assert.deepEqual(await save(request), { canceled: true, items: [] });
      assert.doesNotMatch(trace.warnings.at(-1)!.detail!, /reviewer|先自查|组内/);
      assert.deepEqual(await readdir(root), [first.file]);
      trace.accept = true;
      const copy = (await save(request)).items[0];
      assert.equal(copy.status, "written");
      assert.notEqual(copy.file, first.file);
      assert.equal(await readFile(join(root, copy.file), "utf8"), body);
      assert.equal(await readFile(join(root, first.file), "utf8"), expected);
      const renamed = join(root, "项目收集.md");
      await rename(join(root, copy.file), renamed);
      assert.ok(isExportedFile(await lstat(renamed), new Set(exportOrigins(kernel.db))));
      const plain = (await save(selection(kernel.docs.list()))).items[0];
      assert.equal(plain.status, "written");
      assert.equal(await readFile(join(root, plain.file), "utf8"), exportMarkdown(kernel.docs.list()[0]));
      assert.deepEqual(makeSnapshot(kernel.db), stable);
      assert.equal(kernel.docs.list()[0].proposals[0].body, body);
    }
  );
}

test("F a manuscript request accepts only one explicit proposal identifier and cannot supply bytes, a path or an action", async (t) => {
  const { root, item, rt, read, trace } = await manuscript(t);
  for (const documents of [
    [item, { id: "other", revision: 1 }],
    [{ ...item, path: root }],
    [{ ...item, body: "伪造" }],
    [{ ...item, kind: "draft" }],
    [{ ...item, target: "other@example.test" }],
    [{ ...item, proposal: undefined }],
    [{ ...item, proposal: " " }],
    [{ ...item, proposal: "a\n" }],
    [{ ...item, proposal: null }],
  ]) {
    await assert.rejects(exportDocuments(rt, { documents } as ExportRequest, read), /请选择/);
  }
  assert.equal(trace.picks, 0);
  assert.deepEqual(await readdir(root), []);
});

test("F a missing, ambiguous, targeted, stale, paused or invalid preview never falls back to another text", async (t) => {
  const { root, rt, input, state, doc, proposal, read, trace } = await manuscript(t);
  const original = structuredClone(doc);
  const others = { ...proposal, id: "other", body: "不要挑选其他文稿" };
  const variants: Partial<CoreProposal>[] = [
    { id: "absent" },
    { kind: "draft" },
    { kind: "patch" },
    { kind: "decision" },
    { kind: "todo" },
    { state: "pending" },
    { state: "changed", edited: true, replacement: "未采用" },
    { target: "mail" },
    { targetRef: "private" },
    { body: " \n" },
    { body: "正文\0" },
    { body: "\ud800" },
    { title: "  " },
    { refs: ["missing"] },
    { refs: [] },
    { replacement: "旧稿旁的新预览" },
  ];
  const reject = async () => assert.equal((await exportDocuments(rt, input, read)).items[0].status, "failed");
  for (const variant of variants) {
    doc.proposals = [others, { ...proposal, ...variant }];
    await reject();
  }
  doc.proposals = [proposal, { ...proposal, kind: "draft" }];
  await reject();
  for (const status of ["pending", "history", "restricted"] as const) {
    Object.assign(doc, original, { status });
    await reject();
  }
  Object.assign(doc, original, { pendingStage: "S4" });
  await reject();
  delete doc.pendingStage;
  state.options.selection.paused = [workspace.source];
  await reject();
  state.options.selection.paused = [];
  state.coverage[0].status = "partial";
  await reject();
  state.coverage[0].status = "complete";
  for (const [part, marker] of [
    ["title", "api_key"],
    ["body", "OPENAI_API_KEY"],
    ["body", "refreshToken"],
    ["body", "Cookie"],
    ["body", "client_secret"],
  ] as const) {
    doc.proposals = [{ ...proposal, [part]: marker + "=example-secret-value" }];
    const result = await exportDocuments(rt, input, read);
    assert.deepEqual(result.items, [{ ...input.documents[0], status: "failed", issue: "credentials" }]);
    assert.doesNotMatch(JSON.stringify(result), /example-secret-value/);
  }
  assert.equal(trace.warnings.length, 0);
  assert.deepEqual(await readdir(root), []);
});

test("F recheck the exact projection at confirmation and before writing, without exporting private metadata", async (t) => {
  const { root, rt, input, state, doc, proposal, read, trace } = await manuscript(t);
  const current = {
    ...proposal,
    risk: "私有提醒",
    why: "内部判断",
    edited: true,
    body: "本周进展\n\n本人撰写。",
  };
  const copy = async (change: () => void) => {
    doc.proposals = [{ ...current }];
    trace.reads = 0;
    const result = await exportDocuments(rt, input, async () => {
      if (trace.reads === 1) change();
      return read();
    });
    assert.equal(result.items[0].status, "failed");
    assert.deepEqual(await readdir(root), []);
  };
  await copy(() => {
    doc.proposals[0].body += "新正文";
  });
  await copy(() => {
    doc.proposals[0].title += "新标题";
  });
  await copy(() => {
    doc.proposals[0].kind = "plan";
  });
  await copy(() => {
    state.options.revision++;
  });
  doc.proposals = [{ ...current }];
  const stale = await publish(rt, input, read, async () => {
    doc.proposals[0].state = "changed";
  });
  assert.equal(stale.items[0].status, "failed");
  if (process.platform === "darwin") assert.deepEqual(await readdir(root), []);
  doc.proposals = [{ ...current }];
  doc.memory = [
    { text: "保留的私人记忆", createdAt: noon, id: "internal", active: true, kind: "idea", canUndo: false },
  ];
  doc.editedPreview = { id: proposal.id, title: proposal.title, target: "邮箱", body: "其他版本" };
  doc.proposals.push({ ...current, id: "x", kind: "draft", target: "lead@example.test", body: "私人回信" });
  const item = (await exportDocuments(rt, input, read)).items[0];
  assert.equal(item.status, "written");
  assert.equal(await readFile(join(root, item.file), "utf8"), current.body);
  assert.doesNotMatch(
    JSON.stringify(trace.warnings),
    /私有提醒|内部判断|其他版本|私人记忆|lead@example|私人回信/
  );
});

test("F invalidate a manuscript while choosing a destination or confirming sensitive material, even at the same revision", async (t) => {
  const { root, rt, input, proposal, read, trace } = await manuscript(t);
  proposal.risk = "仅用于提醒";
  const pick = mock.showOpenDialog;
  mock.showOpenDialog = (...args: unknown[]) => {
    invalidateCoreExports(rt);
    return pick(...args);
  };
  assert.equal((await exportDocuments(rt, input, read)).items[0].status, "failed");
  assert.equal(trace.warnings.length, 0);
  mock.showOpenDialog = pick;
  const confirm = mock.showMessageBox;
  mock.showMessageBox = (...args: unknown[]) => {
    invalidateCoreExports(rt);
    return confirm(...args);
  };
  assert.equal((await exportDocuments(rt, input, read)).items[0].status, "failed");
  assert.equal(trace.warnings.length, 1);
  assert.deepEqual(await readdir(root), []);
});

test("Library export uses only the selected saved document and records file identity before any bytes, even without tasks", async (t) => {
  const { state, doc } = accessSample();
  const { root, rt, trace } = host(t, []);
  const kernel = setUp(t, [workspace]);
  state.options.selection.paused = [workspace.source];
  state.coverage[0].paused = true;
  state.coverage[0].status = "disabled";
  doc.risk = "内部资料";
  const copy = await publish(
    rt,
    selection([doc]),
    async () => state,
    async (digest) => {
      const names = await readdir(root);
      assert.equal(names.length, 1);
      assert.equal((await lstat(join(root, names[0]))).size, 0);
      recordExportOrigin(kernel.db, digest);
    }
  );
  assert.equal(trace.warnings.length, 1);
  const item = copy.items[0];
  assert.equal(item.status, "written");
  assert.equal(await readFile(join(root, item.file), "utf8"), "# " + doc.title + "\n\n" + doc.body);
  assert.ok(isLoomExport(item.file));
  const renamed = join(root, "培训制度.md");
  await rename(join(root, item.file), renamed);
  assert.ok(isExportedFile(await lstat(renamed), new Set(exportOrigins(kernel.db))));
  assert.equal(state.documents.length + state.actions.length, 0);
});

test("A library handle cannot select a judgment shadow, ambiguous ID, obsolete revision, other source or preview", async (t) => {
  const { state, doc } = accessSample();
  const { rt, root } = host(t, []);
  const [valid] = selection([doc]).documents;
  state.documents = [document(doc.id, { revision: doc.revision, body: "不应直接导出的工作判断" })];
  const attempt = async (entry = valid) =>
    (await exportDocuments(rt, { documents: [entry] }, async () => state)).items[0];
  const rejected = { ...valid, status: "failed", issue: "changed" };
  assert.equal((await attempt({ ...valid, revision: doc.revision - 1 })).status, "failed");
  assert.equal((await attempt({ ...valid, proposal: "preview" })).status, "failed");
  state.library = [];
  assert.deepEqual(await attempt(), rejected);
  state.library = [doc, doc];
  assert.deepEqual(await attempt(), rejected);
  state.library = [doc];
  state.options.enabled = false;
  assert.deepEqual(await attempt(), rejected);
  state.options.enabled = true;
  state.options.sources = [];
  assert.deepEqual(await attempt(), rejected);
  assert.deepEqual(await readdir(root), []);
});

test("Source replacement while reserving a library export stops before the first byte, even if its wording is unchanged", async (t) => {
  const { state, doc } = accessSample();
  const { root, rt } = host(t, []);
  let registered = false;
  const result = await publish(
    rt,
    selection([doc]),
    async () => state,
    async () => {
      registered = true;
      doc.evidence[0].version = "new-original";
    }
  );
  assert.ok(registered);
  assert.equal(result.items[0].status, "failed");
  for (const name of await readdir(root)) assert.equal((await lstat(join(root, name))).size, 0);
});
