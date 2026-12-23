/**
 * macOS · npm run build
 * node_modules/.bin/tsx scripts/loom-eval/LibraryDesktop.ts [--output <existing absolute directory>]
 *
 * Three cold starts of this checkout's built desktop. Only the native folder
 * choice is automated, returning the new temporary export directory. The app,
 * renderer, preload, IPC, worker, SQLite, exporter and readback are unmodified.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { moveToSystemTrash } from "../../packages/shared/src/SafeTrash.js";
import { newParagraph, newTitle, withReplay, type LocalReplay } from "./LibraryDesktopFixture.js";

const tree = realpathSync(fileURLToPath(new URL("../..", import.meta.url)));
const electron = createRequire(import.meta.url)("electron") as string;
const files = [
  "dist/desktop/main.js",
  "dist/desktop/preload.cjs",
  "dist/desktop/CoreWorker.cjs",
  "dist/ui/index.html",
];
function hashes() {
  const digest = (name: string) => {
    const path = join(tree, name);
    assert.ok(realpathSync(path) === path && statSync(path).isFile(), "请先构建当前工作树");
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  };
  const ui = readdirSync(join(tree, "dist/ui/assets"))
    .sort()
    .map((name) => [name, digest("dist/ui/assets/" + name)]);
  return {
    ...Object.fromEntries(files.map((name) => [name, digest(name)])),
    uiAssets: createHash("sha256").update(JSON.stringify(ui)).digest("hex"),
  };
}

function verifyCurrentDatabase(root: string) {
  const path = join(root, "Profile/veloom-data/loom-core/loom-lite.sqlite");
  assert.equal(realpathSync(path), path);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
    const row = db
      .prepare(`SELECT
 (SELECT count(*) FROM originals WHERE active=1 AND raw_text LIKE '%运营组 2026年四季度%') AS originals,
 (SELECT count(*) FROM narrative_facts WHERE recorded_until IS NULL AND narrative LIKE '%450元%') AS policy,
 (SELECT count(*) FROM work_items WHERE item_kind='owner_todo') AS duties,
 count(*) AS outputs,sum(json_extract(p.value,'$.edited')=1 AND instr(json_extract(p.value,'$.content'),?)>0) AS human
 FROM work_cards c,json_each(c.facets_json,'$.artifacts') p`)
      .get(newParagraph);
    assert.deepEqual({ ...row }, { originals: 6, policy: 1, duties: 1, outputs: 4, human: 1 });
    return row;
  } finally {
    db.close();
  }
}
function verifyDatabase(root: string) {
  const path = join(root, "Profile/veloom-data/loom-core/state.sqlite");
  assert.equal(realpathSync(path), path);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
    const counts = db
      .prepare(`SELECT
      (SELECT COUNT(*) FROM library_heads) AS documents,
      (SELECT COUNT(*) FROM duties WHERE phase='current') AS duties,
      (SELECT COUNT(*) FROM duty_outputs) AS outputs,
      (SELECT COUNT(*) FROM library_heads h JOIN library_versions v
       ON h.id=v.document AND h.revision=v.revision JOIN json_each(v.data,'$.parts') p
       JOIN library_nodes n ON n.document=h.id AND n.anchor=json_extract(p.value,'$.id')
       AND n.revision=json_extract(p.value,'$.revision')
       WHERE json_extract(v.data,'$.title')=? AND json_extract(n.data,'$.text')=?
       AND json_extract(n.data,'$.human')=1) AS human`)
      .get(newTitle, newParagraph);
    assert.ok(
      counts &&
        Number(counts.documents) >= 2 &&
        counts.duties === 1 &&
        counts.outputs === 4 &&
        counts.human === 1,
      "SQLite 中的已保存文档或稿件不符"
    );
    return counts;
  } finally {
    db.close();
  }
}

type Step = "seed" | "exercise" | "reopen";
async function launch(root: string, output: string, step: Step, replay?: LocalReplay) {
  const home = join(root, "Home");
  const child = spawn(
    electron,
    [
      "--user-data-dir=" + join(root, "Profile"),
      "--use-mock-keychain",
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      "--no-proxy-server",
      join(root, "LibraryDesktopSession.mjs"),
    ],
    {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        HOME: home,
        CFFIXED_USER_HOME: home,
        TMPDIR: root,
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        LANG: "zh_CN.UTF-8",
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_CACHE_HOME: join(home, ".cache"),
        VELOOM_SMOKE_TEST: "1",
        VELOOM_INTERACTIVE_SMOKE: "1",
        VELOOM_LIBRARY_TEST: JSON.stringify({ step, output, replay }),
      },
    }
  );
  let stdout = "",
    stderr = "",
    timedOut = false;
  child.stdout.on("data", (b) => {
    stdout = (stdout + b).slice(-32000);
  });
  child.stderr.on("data", (b) => {
    stderr = (stderr + b).slice(-4000);
  });
  let force: NodeJS.Timeout | undefined;
  const finish = () => {
    child.kill("SIGTERM");
    force ??= setTimeout(() => child.kill("SIGKILL"), 4000);
  };
  const timer = setTimeout(() => {
    timedOut = true;
    finish();
  }, 60000);
  process.once("SIGTERM", finish);
  process.once("SIGINT", finish);
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    const report = stdout.split(/\r?\n/).filter((line) => line.startsWith("LIBRARY_RESULT "));
    if (timedOut || code !== 0 || report.length !== 1 || !stdout.includes("VELOOM_SMOKE_READY")) {
      const logs = (stdout + "\n" + stderr).replaceAll(replay?.token ?? "NO_SECRET", "[hidden]");
      writeFileSync(join(output, step + "Failure.txt"), logs, { flag: "wx" });
      throw new Error(step + " 未通过，参见 " + join(output, step + "Failure.txt"));
    }
    const data = JSON.parse(report[0].slice("LIBRARY_RESULT ".length));
    assert.ok(data.step === step && data.passed);
    console.log(JSON.stringify(data));
    return data;
  } finally {
    process.removeListener("SIGTERM", finish);
    process.removeListener("SIGINT", finish);
    clearTimeout(timer);
    clearTimeout(force);
  }
}

async function run(args: string[]) {
  assert.equal(process.platform, "darwin", "该验收使用 macOS 废纸篓和隔离启动配置");
  assert.ok(
    !args.length || (args.length === 2 && args[0] === "--output" && isAbsolute(args[1])),
    "可选参数 --output 应为已存在的绝对目录"
  );
  const before = hashes();
  const output = mkdtempSync(join(realpathSync(args[1] ?? "/tmp"), "LibraryDesktop."));
  console.log("证据目录 " + output);
  const root = realpathSync(mkdtempSync("/tmp/VeloomLibrary."));
  try {
    for (const folder of ["Home", "Profile", "AppData", "Session", "Logs", "Crash", "Exports"]) {
      mkdirSync(join(root, folder), { mode: 0o700 });
    }
    await build({
      entryPoints: [join(tree, "scripts/loom-eval/LibraryDesktopSession.ts")],
      platform: "node",
      format: "esm",
      target: "node24",
      bundle: true,
      external: ["electron"],
      define: { __LIBRARY_TREE__: JSON.stringify(tree) },
      outfile: join(root, "LibraryDesktopSession.mjs"),
    });
    const steps: Array<{ replayRequests: number }> = [];
    const calls = await withReplay(
      async (config) => {
        steps.push(await launch(root, output, "seed", config));
        steps.push(await launch(root, output, "exercise", config));
      },
      async () => {
        steps.push(await launch(root, output, "reopen"));
      }
    );
    const database = calls.includes("understand") ? verifyCurrentDatabase(root) : verifyDatabase(root);
    assert.deepEqual(hashes(), before, "验收中构建已变化，请重新运行");
    assert.equal(
      steps.reduce((sum, step) => sum + step.replayRequests, 0),
      calls.length
    );
    const summary = {
      builds: before,
      calls,
      steps,
      database,
      picker: "仅返回临时导出目录",
      model: "仅本机合成回放",
    };
    writeFileSync(join(output, "Report.json"), JSON.stringify(summary, null, 2) + "\n", { flag: "wx" });
    console.log(JSON.stringify({ calls, database }));
  } finally {
    assert.equal(realpathSync(root), root);
    await moveToSystemTrash(root);
    assert.ok(!existsSync(root));
    console.log("临时数据库、配置、导出文件与启动器已移入废纸篓");
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await run(process.argv.slice(2));
}
