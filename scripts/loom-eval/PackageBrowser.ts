import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { VeloomApi } from "../../packages/shared/src/BridgeTypes.js";
import { moveToSystemTrash } from "../../packages/shared/src/SafeTrash.js";
import { bootstrap, outputPath, runtimeManifest } from "../PackageDesktop.js";
import { bundledPlugins, desktopEntries, requireFile, uiFiles } from "../PackageDesktopAssets.js";
import { developmentName } from "../PackageDesktopProfile.js";

const tree = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), "../.."));

/** For a local package produced by this build only. A valid ad hoc signature alone does not identify our build. */
async function verifyBundle(path: string) {
  assert.equal(process.platform, "darwin");
  assert.equal(process.arch, "arm64");
  const output = outputPath(["--output", dirname(path)]);
  const manifest = runtimeManifest(
    JSON.parse(readFileSync(requireFile(tree, "package.json"), "utf8")).version
  );
  assert.equal(path, join(output, manifest.productName + ".app"));
  assert.equal(realpathSync(path), path);
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", path], { stdio: "pipe" });
  const contents = join(path, "Contents");
  const info = JSON.parse(
    execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", requireFile(contents, "Info.plist")], {
      encoding: "utf8",
    })
  );
  assert.equal(info.CFBundleIdentifier, "local.veloom.loom-development");
  assert.equal(info.CFBundleExecutable, developmentName);
  const resources = join(contents, "Resources/app");
  assert.deepEqual(JSON.parse(readFileSync(requireFile(resources, "package.json"), "utf8")), manifest);
  assert.ok(
    readFileSync(requireFile(resources, manifest.main), "utf8") === (await bootstrap()),
    "开发包隔离入口与本树不符"
  );
  const ui = uiFiles((file) => readFileSync(requireFile(tree, file), "utf8"));
  for (const file of [...desktopEntries, ...ui, ...bundledPlugins]) {
    assert.ok(
      readFileSync(requireFile(resources, file)).equals(readFileSync(requireFile(tree, file))),
      "包内文件不一致 " + file
    );
  }
  console.log(
    JSON.stringify({
      verified: true,
      version: manifest.version,
      ui: ui.length,
      desktop: desktopEntries.length,
    })
  );
  return {
    executable: requireFile(contents, "MacOS/" + developmentName),
    page: requireFile(resources, "dist/ui/index.html"),
    worker: requireFile(resources, "dist/desktop/CoreWorker.cjs"),
  };
}

type Core = VeloomApi["loom2"]["core"];
type Methods = {
  "projects.ensureDefault": VeloomApi["projects"]["ensureDefault"];
  "files.createText": VeloomApi["files"]["createText"];
  "providers.upsertApiProfile": VeloomApi["providers"]["upsertApiProfile"];
  "extensions.togglePlugin": VeloomApi["extensions"]["togglePlugin"];
  "extensions.upsertMailAccount": VeloomApi["extensions"]["upsertMailAccount"];
  "settings.setPreferences": VeloomApi["settings"]["setPreferences"];
  "settings.runAutoBackupNow": VeloomApi["settings"]["runAutoBackupNow"];
} & {
  [K in
    | "overview"
    | "setEnabled"
    | "configure"
    | "run"
    | "inspect"
    | "edit"
    | "history"
    | "checkPreview"]: Core[K];
};
export type Call = <K extends keyof Methods>(
  name: K,
  ...args: Parameters<Methods[K]>
) => ReturnType<Methods[K]>;
type Session<T> = (call: Call) => Promise<T>;
type Profile = "Profile" | "Recovery";
type Fixture = {
  data: (profile: Profile) => string;
  worker: string;
  launch: <T>(profile: Profile, exercise: Session<T>) => Promise<T>;
};

async function timeout<T>(promise: Promise<T>, label: string, ms = 30000) {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(label + " 超时")), ms);
  });
  try {
    return await Promise.race([promise, limit]);
  } finally {
    clearTimeout(timer);
  }
}

// Own the child and its anonymous DevTools pipe. There is no debugging port, user-specified
// evaluation, or search for other browser sessions. Drive only the public preload API.
async function exercisePackage<T>(
  bundle: Awaited<ReturnType<typeof verifyBundle>>,
  root: string,
  profile: Profile,
  exercise: Session<T>
) {
  const location = join(root, profile);
  assert.equal(realpathSync(location), location);
  const home = join(root, "Home");
  const child = spawn(
    bundle.executable,
    [
      "--user-data-dir=" + location,
      "--use-mock-keychain",
      "--remote-debugging-pipe",
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      "--no-proxy-server",
    ],
    {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
      env: {
        HOME: home,
        CFFIXED_USER_HOME: home,
        TMPDIR: root,
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        LANG: "zh_CN.UTF-8",
        VELOOM_SMOKE_TEST: "1",
        VELOOM_INTERACTIVE_SMOKE: "1",
      },
    }
  );
  // Node's types do not distinguish the direction of pipes after fd 2.
  const input = child.stdio[3] as Writable;
  const output = child.stdio[4] as Readable;
  const stopped = new Promise<number | null>((done) => child.once("close", done));
  const interrupted = () => {
    child.kill("SIGTERM");
  };
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);
  let seq = 0,
    buffer = "",
    warnings = 0;
  let pending: ((response: { result?: unknown; error?: object }) => void) | undefined;
  const ready = new Promise<void>((done) => {
    let log = "";
    child.stdout!.on("data", (chunk) => {
      log = (log + chunk).slice(-1024);
      if (log.includes("VELOOM_SMOKE_READY")) done();
    });
  });
  child.stderr!.on("data", (chunk) => {
    warnings += String(chunk).match(/sandbox_extension_issue_file/g)?.length ?? 0;
  });
  const failed = new Promise<never>((_, reject) => {
    const fail = () => reject(new Error("开发包或匿名管道意外关闭"));
    child.once("error", fail);
    child.once("exit", fail);
    input.on("error", fail);
    output.on("error", fail);
    output.setEncoding("utf8").on("data", (chunk) => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf("\0")) !== -1) {
        const raw = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          const message = JSON.parse(raw);
          if (message.id === seq) pending?.(message);
        } catch {
          fail();
        }
      }
    });
  });
  async function request<R>(method: string, params = {}, sessionId?: string): Promise<R> {
    assert.equal(pending, undefined, "仅支持串行测试");
    const result = new Promise<R>((resolve, reject) => {
      pending = (response) =>
        response.error ? reject(new Error(method + " 失败")) : resolve(response.result as R);
      input.write(JSON.stringify({ id: ++seq, method, params, sessionId }) + "\0");
    });
    try {
      return await timeout(Promise.race([result, failed]), method);
    } finally {
      pending = undefined;
    }
  }
  try {
    await timeout(Promise.race([ready, failed]), "开发包冷启动");
    assert.equal(realpathSync(join(location, "DevHome")), join(location, "DevHome"));
    const { targetInfos } = await request<{ targetInfos: { type: string; targetId: string; url: string }[] }>(
      "Target.getTargets"
    );
    const page = targetInfos.find(
      (t) => t.type === "page" && t.url.startsWith("file:") && fileURLToPath(t.url) === bundle.page
    );
    assert.ok(page, "未找到开发包主页面");
    const { sessionId } = await request<{ sessionId: string }>("Target.attachToTarget", {
      targetId: page.targetId,
      flatten: true,
    });
    const call = (async (name: keyof Methods, ...args: unknown[]) => {
      const method = name.includes(".") ? name : "loom2.core." + name;
      const expression = "window.veloom." + method + "(..." + JSON.stringify(args) + ")";
      const reply = await request<{ result: { value: unknown }; exceptionDetails?: object }>(
        "Runtime.evaluate",
        { expression, awaitPromise: true, returnByValue: true },
        sessionId
      );
      if (reply.exceptionDetails) throw new Error(method + " 调用失败");
      return reply.result.value;
    }) as Call;
    const result = await exercise(call);
    input.write(JSON.stringify({ id: ++seq, method: "Browser.close" }) + "\0");
    assert.equal(await timeout(stopped, "开发包退出", 10000), 0);
    console.log(JSON.stringify({ profile, closed: true, sandboxWarnings: warnings }));
    return result;
  } finally {
    process.removeListener("SIGINT", interrupted);
    process.removeListener("SIGTERM", interrupted);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      const hard = setTimeout(() => child.kill("SIGKILL"), 4000);
      await stopped;
      clearTimeout(hard);
    }
  }
}

export async function withPackage(path: string, exercise: (fixture: Fixture) => Promise<void>) {
  const bundle = await verifyBundle(path);
  const root = realpathSync(mkdtempSync("/tmp/VeloomPackageRound."));
  try {
    for (const part of ["Home", "Profile", "Recovery"]) mkdirSync(join(root, part), { mode: 0o700 });
    await exercise({
      data: (profile) => join(root, profile, "veloom-data"),
      worker: bundle.worker,
      launch: (profile, fn) => exercisePackage(bundle, root, profile, fn),
    });
  } finally {
    assert.equal(realpathSync(root), root);
    await moveToSystemTrash(root);
    assert.ok(!existsSync(root));
    console.log(JSON.stringify({ temporaryProfilesTrashed: true }));
  }
}
