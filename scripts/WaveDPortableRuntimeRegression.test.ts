import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { PortableRuntimeInstaller } from "../apps/desktop/src/PortableRuntimeInstaller.js";
import {
  buildIsolatedPythonEnv,
  buildUvDownloadCandidates,
  isSafePythonPackageSpec,
  PORTABLE_CORE_PACKAGES,
  PORTABLE_PYTHON_VERSION,
  resolvePortableRuntimePaths,
  resolvePypiIndexUrls,
  resolveUvPlatformArtifact,
  UV_VERSION,
} from "../apps/desktop/src/PortableRuntimeManifest.js";
import { PortableRuntimeService } from "../apps/desktop/src/PortableRuntimeService.js";
import {
  executePortablePythonTool,
  PORTABLE_PYTHON_TOOL_NAME,
} from "../apps/desktop/src/PortableRuntimeTools.js";
import { checkSearchOffBypass } from "../apps/desktop/src/WorkspaceWebSearch.js";
import { isSearchEngineSerpUrl } from "../apps/desktop/src/WebSearchPolicy.js";

const execFileAsync = promisify(execFile);

test("Wave D: PortableRuntimeManifest SHA-256 digests, package validation, and isolated Python env", () => {
  assert.equal(UV_VERSION, "0.7.12");
  assert.equal(PORTABLE_PYTHON_VERSION, "3.12");
  assert.equal(PORTABLE_CORE_PACKAGES.length, 12);
  for (const [platform, arch] of [
    ["darwin", "arm64"],
    ["darwin", "x64"],
    ["win32", "x64"],
    ["win32", "arm64"],
    ["linux", "x64"],
    ["linux", "arm64"],
  ] as const) {
    const art = resolveUvPlatformArtifact(platform, arch);
    assert.ok(art, `Missing artifact for ${platform}-${arch}`);
    assert.match(art.sha256, /^[0-9a-f]{64}$/);
  }
  assert.equal(resolveUvPlatformArtifact("freebsd" as NodeJS.Platform, "x64"), null);

  // Mirror ordering
  const mirrorUrls = buildUvDownloadCandidates(resolveUvPlatformArtifact("darwin", "arm64")!, "mirror");
  assert.equal(mirrorUrls.length, 2);
  assert.ok(mirrorUrls[0]!.url.includes("ghfast.top"));
  assert.ok(mirrorUrls[1]!.url.startsWith("https://github.com/astral-sh/uv/releases/"));
  const indices = resolvePypiIndexUrls("mirror");
  assert.ok(indices[0]!.includes("tsinghua"));
  assert.ok(indices.includes("https://pypi.org/simple"));

  // Safe package specifiers
  assert.equal(isSafePythonPackageSpec("polars>=1.0"), true);
  assert.equal(isSafePythonPackageSpec("scikit-learn[extra]==1.5.0"), true);
  assert.equal(isSafePythonPackageSpec("--index-url=http://evil"), false);
  assert.equal(isSafePythonPackageSpec("git+https://evil.com/repo.git"), false);
  assert.equal(isSafePythonPackageSpec("numpy; rm -rf /"), false);

  // Isolated env strips host PYTHONPATH/PYTHONHOME & sensitive Veloom/Electron/Node vars
  const paths = resolvePortableRuntimePaths("/tmp/veloom-data", "darwin");
  const env = buildIsolatedPythonEnv(paths, {
    PATH: "/usr/bin",
    PYTHONHOME: "/bad/home",
    PYTHONPATH: "/bad/site",
    PYTHONSTARTUP: "/bad/startup.py",
    VELOOM_INTERNAL_TOKEN: "secret",
    ELECTRON_RUN_AS_NODE: "1",
    NODE_OPTIONS: "--require /evil.js",
  });
  assert.equal(env.PYTHONHOME, undefined);
  assert.equal(env.PYTHONPATH, undefined);
  assert.equal(env.PYTHONSTARTUP, undefined);
  assert.equal(env.VELOOM_INTERNAL_TOKEN, undefined);
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.equal(env.VIRTUAL_ENV, paths.venvDir);
  assert.equal(env.PYTHONNOUSERSITE, "1");
  assert.ok(env.PATH?.startsWith(paths.venvBinDir));

  // Audit P1 fix: search-off bypass blocks SERP access through browser navigate & portable python
  assert.ok(
    checkSearchOffBypass(
      "veloom_browser_navigate",
      { url: "https://www.google.com/search?q=veloom" },
      isSearchEngineSerpUrl
    )
  );
  assert.ok(
    checkSearchOffBypass(
      "veloom_run_python",
      { code: 'import urllib.request; urllib.request.urlopen("https://www.bing.com/search?q=test")' },
      isSearchEngineSerpUrl
    )
  );
});

test("Wave D: PortableRuntimeInstaller verifies SHA-256, rejects tampered uv archive, installs, runs isolated Python, and uninstalls cleanly", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "veloom-waved-"));
  const dataDir = join(workDir, "data");
  const projDir = join(workDir, "project");
  const pkgWork = join(workDir, "pkg-src");
  await mkdir(join(pkgWork, "uv-mock"), { recursive: true });
  await mkdir(projDir, { recursive: true });

  const hostPlatform: NodeJS.Platform = process.platform;
  const uvBinaryName: "uv" | "uv.exe" = hostPlatform === "win32" ? "uv.exe" : "uv";
  const runtimePaths = resolvePortableRuntimePaths(dataDir, hostPlatform);
  const mockPyRunner = join(runtimePaths.venvBinDir, "mock-python-runner.cjs");

  // Create a real tar.gz archive containing a mock uv binary
  const uvScript = join(pkgWork, "uv-mock", uvBinaryName);
  await writeFile(uvScript, "#!/bin/sh\necho uv-mock\n", "utf8");
  await chmod(uvScript, 0o755);
  const tgzPath = join(workDir, "uv-mock.tar.gz");
  await execFileAsync("tar", ["-czf", tgzPath, "-C", pkgWork, "uv-mock"]);
  const tgzBytes = await readFile(tgzPath);
  const tgzSha256 = createHash("sha256").update(tgzBytes).digest("hex");

  let tamper = false;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.url?.endsWith("/uv-mock.tar.gz")) {
      res.writeHead(200);
      res.end(tamper ? Buffer.from("corrupted-uv-tarball") : tgzBytes);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const uvCommands: string[][] = [];
    const installer = new PortableRuntimeInstaller(dataDir, {
      platform: hostPlatform,
      arch: process.arch,
      officialBaseUrl: baseUrl,
      mirrorBaseUrl: baseUrl,
      artifactOverride: {
        archiveName: "uv-mock.tar.gz",
        archiveKind: "tar.gz",
        sha256: tgzSha256,
        approxBytes: tgzBytes.byteLength,
        binaryName: uvBinaryName,
      },
      runUv: async (_uvBin, args) => {
        uvCommands.push([...args]);
        if (args[0] === "venv") {
          await mkdir(runtimePaths.venvBinDir, { recursive: true });
          // Place runner inside venvBinDir so Linux bwrap (which only binds projectRoot + runtime rootDir) can read it
          await writeFile(
            mockPyRunner,
            `const fs = require("node:fs");
const scriptPath = process.argv[process.argv.length - 1];
console.log("PY_OK:" + (process.env.PYTHONNOUSERSITE || "") + ":" + process.cwd() + ":" + fs.readFileSync(scriptPath, "utf8").trim());
`,
            "utf8"
          );
          // Create a tiny mock python executable backed by node for portable deterministic testing
          await writeFile(
            runtimePaths.venvPythonPath,
            `#!/bin/sh\nexec "${process.execPath}" "${mockPyRunner}" "$2"\n`,
            "utf8"
          );
          await chmod(runtimePaths.venvPythonPath, 0o755);
        }
        return { stdout: "ok", stderr: "" };
      },
      runPython: async () => ({ stdout: "VELOOM_PY_OK\n", stderr: "" }),
    });

    // 1. Tampered archive must be rejected by SHA-256 verification
    tamper = true;
    const badRes = await installer.install("official");
    assert.equal(badRes.ok, false);
    assert.match(badRes.error ?? "", /SHA-256/);
    assert.equal(await installer.isReady(), false);

    // 2. Clean install succeeds and records manifest
    tamper = false;
    const okRes = await installer.install("official");
    assert.equal(okRes.ok, true, okRes.error);
    assert.equal(await installer.isReady(), true);
    assert.ok(uvCommands.some((c) => c[0] === "python" && c[1] === "install"));
    assert.ok(uvCommands.some((c) => c[0] === "venv"));
    assert.ok(uvCommands.some((c) => c[0] === "pip" && c[1] === "install" && c.includes("duckdb")));

    const status = await installer.inspectStatus();
    assert.equal(status.state, "ready");
    assert.ok(status.installedPackages.includes("duckdb"));

    // 3. Service executes inline code with cwd locked to projectRoot and PYTHONNOUSERSITE=1
    const service = new PortableRuntimeService({
      dataDir,
      fetchImpl: fetch,
      emitInstallProgress: () => {},
      ...(hostPlatform === "win32"
        ? {
            resolvePythonLaunch: (_py, args) => ({
              command: process.execPath,
              args: [mockPyRunner, ...args],
            }),
          }
        : {}),
    });
    const runToolRes = await executePortablePythonTool(
      { code: "print(42)" },
      {
        projectRoot: projDir,
        runtimeService: service,
        permit: async () => true,
        denied: () => ({ isError: true, outputText: "denied" }),
      }
    );
    assert.ok(!runToolRes.isError, runToolRes.outputText);
    const parsedOut = JSON.parse(runToolRes.outputText) as { ok: boolean; stdout: string };
    assert.equal(parsedOut.ok, true);
    assert.ok(parsedOut.stdout.includes("PY_OK:1:"));
    assert.ok(parsedOut.stdout.includes("print(42)"));

    // 4. Extra package install rejects unsafe specs & requires permit()
    const unsafePkgRes = await executePortablePythonTool(
      { action: "install_packages", packages: ["--evil=1"] },
      {
        projectRoot: projDir,
        runtimeService: service,
        permit: async () => true,
        denied: () => ({ isError: true, outputText: "denied" }),
      }
    );
    assert.equal(unsafePkgRes.isError, true);

    let installPermLiveConfirm: boolean | undefined;
    const deniedPkgRes = await executePortablePythonTool(
      { action: "install_packages", packages: ["polars"] },
      {
        projectRoot: projDir,
        runtimeService: service,
        permit: async (p) => {
          installPermLiveConfirm = p.requireLiveConfirm;
          return false;
        },
        denied: () => ({ isError: true, outputText: "denied" }),
      }
    );
    assert.equal(deniedPkgRes.isError, true);
    assert.equal(deniedPkgRes.outputText, "denied");
    assert.equal(installPermLiveConfirm, true);

    // Audit P1 fix: out-of-workspace scriptPath rejected BEFORE calling permit()
    let permitCalledForEscape = false;
    const escapeScriptRes = await executePortablePythonTool(
      { scriptPath: "../../etc/passwd" },
      {
        projectRoot: projDir,
        runtimeService: service,
        permit: async () => {
          permitCalledForEscape = true;
          return true;
        },
        denied: () => ({ isError: true, outputText: "denied" }),
      }
    );
    assert.equal(escapeScriptRes.isError, true);
    assert.equal(permitCalledForEscape, false);
    assert.equal(PORTABLE_PYTHON_TOOL_NAME, "veloom_run_python");

    // 5. Uninstall moves runtime dir to Trash / clears ready state
    const unRes = await installer.uninstall();
    assert.equal(unRes.ok, true);
    assert.equal(await installer.isReady(), false);
    const existsAfter = await stat(installer.getPaths().rootDir)
      .then(() => true)
      .catch(() => false);
    assert.equal(existsAfter, false);

    // 6. When not installed, tool returns friendly setup prompt without error spam
    const notReadyRes = await executePortablePythonTool(
      { code: "print(1)" },
      {
        projectRoot: projDir,
        runtimeService: service,
        permit: async () => true,
        denied: () => ({ isError: true, outputText: "denied" }),
      }
    );
    assert.ok(!notReadyRes.isError);
    assert.equal(JSON.parse(notReadyRes.outputText).ready, false);
  } finally {
    server.close();
    await rm(workDir, { recursive: true, force: true }); // iron-rule-3-allow: atomic-temp
  }
});
