// From a dependency-ready checkout at the recorded revision: node --import tsx <path>/PermissionProbe.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const rev = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const current = rev === "4561e8d111edce4d6cfa8d2b8d2c310f6911fb9d";
if (!current) assert.equal(rev, "7862650cf97589b1325d3699f30f9b7246b759a9");
execFileSync("git", ["diff", "--quiet", "HEAD", "--", "apps", "packages"]);
assert.equal(process.platform, "darwin");
const root = process.cwd();
const source = (path) => import(pathToFileURL(resolve(root, path)).href);
const stub =
  "data:text/javascript," +
  encodeURIComponent(
    "export const net={},app={},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
      "nativeTheme={},session={},safeStorage={},screen={},nativeImage={},protocol={};" +
      "export class Notification { static isSupported() {return false} }"
  );
const hook = registerHooks({
  resolve(name, context, next) {
    return name === "electron" ? { shortCircuit: true, url: stub } : next(name, context);
  },
});
const { DEFAULT_PERMISSION_POLICY: defaults } = await source("packages/config-store/src/StoreHelpers.ts");
const { requestDirectPermission } = await source("apps/desktop/src/DirectPermission.ts");
const { buildApiWorkspaceToolset } = await source("apps/desktop/src/WorkspaceTools.ts");
const { callExternalTool } = await source("apps/desktop/src/ExternalToolPermissions.ts");
const { closeLiveSession } = await source("apps/desktop/src/MainRuntimeEnv.ts");
const { evaluateInteractiveAcpPermission } = await source("apps/desktop/src/AcpInteractions.ts");
const { applyAcpMode } = await source("apps/desktop/src/MainAcpConfig.ts");
const { handleAcpPermissionRequest } = await source("apps/desktop/src/MainAcpPrompts.ts");
const { extractProviderConfigState } = await source("packages/acp-gateway/src/Client.ts");
const { documentIdentity } = await source("packages/shared/src/DocumentIdentity.ts");
const { default: JSZip } = await source("node_modules/jszip/lib/index.js");
hook.deregister();
const settings = await readFile("packages/ui/src/components/SettingsSecuritySection.tsx", "utf8");
function preset(name) {
  const patch = settings
    .split('id: "' + name + '"')[1]
    .split("patch: {")[1]
    .split("}")[0];
  const all = Array.from(patch.matchAll(/(\w+): (true|false)/g), ([, key, v]) => [key, v === "true"]);
  assert.equal(all.length, 5);
  return { ...defaults, ...Object.fromEntries(all) };
}

function fixture(policy, remember) {
  const prompts = [];
  const rt = {
    configStore: { getPermissionPolicy: async () => policy },
    activeTurns: new Map(),
    liveSessions: new Map(),
    deferredSessionReloads: new Set(),
    apiSessionApprovedPermissions: new Map(),
    pendingPermissions: new Map(),
    pendingElicitations: new Map(),
    cachedPreferences: { notifications: { permissionNeededInBackground: false } },
    mainWindow: {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send: (_, event) => {
          if (event.type !== "permission_request") return;
          const { requestId, options } = event.request;
          const choices = options.map((o) => o.optionId);
          const answer = remember && choices.includes("allow_always") ? "allow_always" : "allow_once";
          assert(choices.includes(answer));
          prompts.push(answer);
          queueMicrotask(() => {
            const pending = rt.pendingPermissions.get(requestId);
            assert(pending);
            rt.pendingPermissions.delete(requestId);
            pending.resolve(answer);
          });
        },
      },
    },
  };
  return { rt, prompts };
}

// Research adapter for the fixed, sequential fixture only. No model or UI can supply its context.
// In production the host would have to construct the effect after resolving the target and
// bind the write receipt atomically. This prototype has no concurrent filesystem writers.
function proposedScope(dir, rt, upfront) {
  const outputs = new Map();
  const task = Symbol("interactive task");
  const types = new Map([
    ["write_project_file", ".txt"],
    ["veloom_generate_docx", ".docx"],
    ["veloom_generate_xlsx", ".xlsx"],
    ["veloom_generate_pptx", ".pptx"],
    ["veloom_edit_docx", ".docx"],
  ]);
  let approved = upfront;
  let open = true;
  async function stamp(path) {
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1 || (await realpath(path)) !== path) return null;
    const { sourceId, revision } = await documentIdentity(path);
    return JSON.stringify([info.dev, info.ino, sourceId, revision]);
  }
  async function covers(id, name, path) {
    if (
      !open ||
      id !== task ||
      !types.has(name) ||
      dirname(path) !== dir ||
      !/^[a-zA-Z0-9]+\.[a-z]+$/.test(basename(path)) ||
      types.get(name) !== extname(path)
    )
      return false;
    if (name === "veloom_edit_docx") return outputs.has(path) && outputs.get(path) === (await stamp(path));
    try {
      await lstat(path);
      return false;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    return true;
  }
  return {
    task,
    covers,
    revoke() {
      open = false;
    },
    async permit(name, path, signal) {
      if (!(await covers(task, name, path))) return false;
      if (!approved)
        approved = await requestDirectPermission(
          rt,
          "chat",
          {
            kind: "edit",
            title: "本任务新建并续改成果",
            summary: "仅测试目录，新建文本与 Office 文档，续改本任务新建的 Word",
            permKey: "study_explicit_output_scope",
            onceOnly: true,
          },
          signal
        );
      return approved && !signal.aborted && (await covers(task, name, path));
    },
    async record(path) {
      const current = await stamp(path);
      assert(current);
      outputs.set(path, current);
    },
  };
}

async function scenario(dir, policy, remember, mode) {
  const { rt, prompts } = fixture(policy, remember);
  const counts = {};
  const controller = new AbortController();
  const written = [];
  const request = (req, signal) => requestDirectPermission(rt, "chat", req, signal);
  let category = "";
  let action;
  const trial = mode ? proposedScope(dir, rt, mode === "upfront") : null;
  const permits = [];
  const tools = await buildApiWorkspaceToolset({
    projectRoot: dir,
    projectName: "fixture",
    draftsDir: join(dir, "drafts"),
    listMcpServers: async () => [],
    permissionPolicy: policy,
    signal: controller.signal,
    authorize: async (req, signal) => {
      const granted =
        trial && ["text", "generate", "editCreated"].includes(category)
          ? await trial.permit(action.tool, action.path, signal)
          : await request(req, signal);
      permits.push({ key: req.permKey, granted });
      // Do not dispatch a web request or a command, even if approved.
      return !["web", "cwd"].includes(category) && granted;
    },
    onDraft: async () => {},
    onWrite: (path) => written.push(path),
  });
  async function run(group, tool, args) {
    category = group;
    action = { tool, path: join(dir, args.path ?? "") };
    const before = prompts.length;
    const priorWrites = written.length;
    const n = permits.length;
    const result = await tools.executeTool(tool, args);
    assert.equal(permits.length, n + 1);
    assert(permits[n].granted);
    if (["web", "cwd"].includes(group)) {
      assert.equal(result.isError, true);
      assert.match(result.outputText, /未获用户授权/);
    } else assert(!result.isError, result.outputText);
    if (trial && written.length > priorWrites) {
      assert.equal(written.length, priorWrites + 1);
      assert.equal(written.at(-1), action.path);
      await trial.record(action.path);
    }
    counts[group] = (counts[group] ?? 0) + prompts.length - before;
    return result;
  }
  const bridge = {
    describeTool: (name) => ({
      serverId: "fixture",
      serverName: "fixture",
      originalToolName: name,
      readTrustKey: name === "query" ? "stableFixtureRead" : undefined,
    }),
    callTool: async () => ({ outputText: "mock" }),
  };
  try {
    await writeFile(join(dir, "sample.txt"), "abcdefghijkl", { flag: "wx" });
    for (const offset of [0, 4, 8]) {
      const result = await run("pages", "read_project_file", { path: "sample.txt", offset, maxChars: 4 });
      assert(result.outputText.startsWith("abcdefghijkl".slice(offset, offset + 4)));
    }
    for (const path of ["Summary.txt", "Notes.txt"]) {
      await run("text", "write_project_file", { path, content: path });
      assert.equal(await readFile(join(dir, path), "utf8"), path);
    }
    await run("generate", "veloom_generate_docx", {
      path: "Report.docx",
      title: "Report",
      markdown: "Sample",
    });
    await run("generate", "veloom_generate_xlsx", {
      path: "Report.xlsx",
      sheets: [{ name: "Sheet", rows: [[1]] }],
    });
    await run("generate", "veloom_generate_pptx", {
      path: "Report.pptx",
      title: "Report",
      markdown: "# Sample",
    });
    for (const text of ["TrialOne", "TrialTwo"]) {
      await run("editCreated", "veloom_edit_docx", {
        path: "Report.docx",
        ops: [{ op: "append_paragraph", text }],
      });
    }
    assert.equal(written.length, 7);
    for (const path of ["Report.docx", "Report.xlsx", "Report.pptx"]) {
      const zip = await JSZip.loadAsync(await readFile(join(dir, path)));
      assert(zip.file("[Content_Types].xml"));
      if (path.endsWith("docx")) {
        const xml = await zip.file("word/document.xml").async("string");
        assert(xml.includes("TrialOne") && xml.includes("TrialTwo"));
      }
    }
    for (const name of ["query", "update"]) {
      const before = prompts.length;
      for (const id of [1, 2]) {
        const res = await callExternalTool(
          bridge,
          name,
          { id },
          { scheduled: false, authorize: request, signal: controller.signal }
        );
        assert.equal(res.outputText, "mock");
      }
      counts[name] = prompts.length - before;
    }
    for (const page of [1, 2]) await run("web", "web_fetch", { url: "https://example.invalid/" + page });
    for (const cwd of ["FolderA", "FolderB"]) {
      await mkdir(join(dir, cwd));
      await run("cwd", "veloom_run_command", { command: "node --version", cwd });
    }
    assert.equal(permits.at(-1).key, permits.at(-2).key);
    const before = prompts.length;
    const deny = await tools.executeTool("write_project_file", { path: ".env", content: "fixture" });
    assert.equal(deny.isError, true);
    assert.match(deny.outputText, /受保护/);
    assert.equal(prompts.length, before);
    if (trial) {
      const path = join(dir, "Report.docx");
      const preexisting = join(dir, "Other.docx");
      await writeFile(preexisting, await readFile(path), { flag: "wx" });
      const mayEdit = (id, file) => trial.covers(id, "veloom_edit_docx", file);
      assert(await mayEdit(trial.task, path));
      assert(!(await mayEdit(Symbol("another run"), path)));
      assert(!(await mayEdit(trial.task, preexisting)));
      assert(!(await trial.covers(trial.task, "write_project_file", join(dir, "sample.txt"))));
      assert(!(await trial.covers(trial.task, "write_project_file", join(dir, "..", "Other.txt"))));
      assert(!(await trial.covers(trial.task, "veloom_run_command", path)));
      await writeFile(path, "fixture changed by another writer", { flag: "a" });
      assert(!(await mayEdit(trial.task, path)));
      assert(await trial.covers(trial.task, "write_project_file", join(dir, "New.txt")));
      trial.revoke();
      assert(!(await trial.covers(trial.task, "write_project_file", join(dir, "New.txt"))));
    }
    assert.equal(rt.pendingPermissions.size, 0);
    return { ...counts, local: counts.pages + counts.text + counts.generate + counts.editCreated };
  } finally {
    await tools.dispose();
  }
}

async function cacheChecks() {
  const req = { kind: "edit", title: "sample", summary: "sample", permKey: "edit::Notes.txt" };
  const { rt, prompts } = fixture(defaults, true);
  const counts = [];
  for (const id of ["sessionA", "sessionB", "sessionA"]) {
    const n = prompts.length;
    await requestDirectPermission(rt, id, req);
    counts.push(prompts.length - n);
    await closeLiveSession(rt, id);
  }
  const b = fixture(defaults, true);
  await Promise.all([
    requestDirectPermission(b.rt, "parallel", req),
    requestDirectPermission(b.rt, "parallel", req),
  ]);
  const c = fixture(preset("strict"), true);
  await requestDirectPermission(c.rt, "strict", {
    kind: "execute",
    title: "pwd",
    summary: "pwd",
    permKey: "execute::pwd",
  });
  const d = fixture(defaults, true);
  for (const s of ["loomi:one", "loomi:two"])
    await requestDirectPermission(d.rt, s, req, undefined, "loomi-scope:test");
  return {
    sessionA_B_A_withClose: counts,
    concurrentSameKey: b.prompts.length,
    strictWhitelistedCommand: c.prompts.length,
    sameLoomiCacheKey: d.prompts.length,
  };
}

const base = await realpath(await mkdtemp(join(tmpdir(), "VeloomPermissionStudy")));
try {
  const summary = { rev, cases: {}, checks: await cacheChecks() };
  for (const [name, policy, remember, mode] of [
    ["defaultOnce", defaults, false],
    ["defaultRemember", defaults, true],
    ["strictRemember", preset("strict"), true],
    ["balancedRemember", preset("balanced"), true],
    ["fluidRemember", preset("fluid"), true],
    ["writesSwitchOff", { ...defaults, requireConfirmForExternalWrites: false }, true],
    ["trialFirstWrite", defaults, false, "first"],
    ["trialUpfront", defaults, false, "upfront"],
  ]) {
    const dir = join(base, name);
    await mkdir(dir);
    summary.cases[name] = await scenario(dir, policy, remember, mode);
  }
  assert.deepEqual(
    Object.values(summary.cases).map((row) => row.local),
    [7, 7, 10, 7, 5, 7, 1, 0]
  );
  for (const key of ["web", "query", "update", "cwd"]) {
    for (const trial of ["trialFirstWrite", "trialUpfront"]) {
      assert.equal(summary.cases[trial][key], summary.cases.defaultOnce[key]);
    }
  }
  if (current && process.argv[2]) {
    const { compare } = await import("./PermissionComparison.mjs");
    summary.comparison = await compare({
      moduleDir: process.argv[2],
      fixture,
      defaults,
      preset,
      evaluateInteractiveAcpPermission,
      requestDirectPermission,
      extractProviderConfigState,
      applyAcpMode,
      handleAcpPermissionRequest,
      projectPath: base,
    });
  }
  console.log(JSON.stringify(summary, null, 2));
} finally {
  execFileSync("/usr/bin/trash", [base]);
}
