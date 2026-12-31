import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { hasNativeFileSandbox, prepareSandboxedCommand } from "../apps/desktop/src/OsSandboxRunner.js";
import { PORTABLE_CORE_PACKAGES } from "../apps/desktop/src/PortableRuntimeManifest.js";
import { PortableRuntimeService } from "../apps/desktop/src/PortableRuntimeService.js";
import { findExecutable } from "../apps/desktop/src/ProjectTerminalManager.js";

// The child exercises the runtime's actual command wrapper. Every path here
// belongs to the fixture, including the unselected sibling and the original.
const childProbe = `
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const [input, sibling, port] = process.argv.slice(2);
const original = path.join(path.dirname(sibling), "selected.csv");
function read(file) {
  try { return fs.readFileSync(file, "utf8") } catch (e) { return e.code }
}
function write(file, value, offset = 0) {
  let fd;
  try {
    // Avoid creating an unrelated file on a private tmpfs masking the sibling.
    fd = fs.openSync(file, fs.constants.O_WRONLY);
    fs.writeSync(fd, value, offset, "utf8");
    return "ok";
  } catch (e) { return e.code }
  finally { if (fd !== undefined) fs.closeSync(fd) }
}
const result = {
  copied: input !== original,
  inputRead: read(input),
  inputWrite: write(input, "X"),
  // Test the known original separately. Rewriting its existing second byte
  // tests write access without hiding a change made through the mapped path.
  originalWrite: write(original, "e", 1),
  siblingRead: read(sibling),
  siblingWrite: write(sibling, "X"),
};
fs.writeFileSync(path.join(process.env.VELOOM_SCRATCH_DIR, "intermediate"), "8340");
fs.writeFileSync("result.csv", fs.readFileSync(path.join(process.env.VELOOM_SCRATCH_DIR, "intermediate")));
const socket = net.createConnection({ host: "127.0.0.1", port: Number(port) });
socket.setTimeout(4000, () => socket.destroy(new Error("loopback timeout")));
socket.on("data", data => { result.loopback = data.toString() });
socket.once("error", error => { result.loopback = error.code || error.message });
socket.once("close", () => console.log(JSON.stringify(result)));
`;

test("replication: observe native file access and loopback through the portable runtime", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "R1Platform")));
  const dataDir = join(root, "Data");
  const projectRoot = join(dataDir, "Projects", "Current");
  const sourceDir = join(root, "May inputs");
  const original = join(sourceDir, "selected.csv");
  const sibling = join(sourceDir, "other.csv");
  const sessionId = "platform";
  const runId = "may";
  const service = new PortableRuntimeService({
    dataDir,
    fetchImpl: fetch,
    emitInstallProgress: () => {},
    resolvePythonLaunch: (_python, args) => ({
      command: process.execPath,
      args: ["-e", readFileSync(args[1], "utf8"), ...args.slice(1)],
    }),
  });
  const server = createServer((socket) => socket.end("connected"));
  t.after(async () => {
    service.dispose();
    server.close();
    await moveToSystemTrash(root);
  });

  const paths = service.installer.getPaths();
  for (const dir of [projectRoot, sourceDir, paths.venvBinDir, paths.uvBinDir]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(original, "selected");
  await writeFile(sibling, "private");
  await writeFile(paths.venvPythonPath, "test launcher");
  await writeFile(paths.uvBinaryPath, "unused");
  await writeFile(
    paths.manifestPath,
    JSON.stringify({ version: 1, status: "ready", packages: PORTABLE_CORE_PACKAGES })
  );

  // A positive control distinguishes network isolation from an unavailable host listener.
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const control = createConnection({ host: "127.0.0.1", port: address.port });
  const [greeting] = await once(control, "data");
  control.destroy();
  assert.equal(greeting.toString(), "connected");

  const native = hasNativeFileSandbox();
  const sandbox = prepareSandboxedCommand({
    command: process.execPath,
    args: [],
    cwd: projectRoot,
    projectRoot,
    dataDir,
    env: process.env,
    allowNetwork: false,
    isolateSelectedInputs: true,
  });
  sandbox.cleanup?.();
  const bwrapInstalled =
    process.platform === "linux"
      ? Boolean(findExecutable("bwrap", ["/usr/bin/bwrap", "/usr/local/bin/bwrap"]))
      : undefined;
  t.diagnostic(
    JSON.stringify({
      platform: process.platform,
      mode: sandbox.mode,
      native,
      bwrapInstalled,
      hostLoopback: "connected",
    })
  );
  assert.equal(native, sandbox.mode === "seatbelt" || sandbox.mode === "bwrap");

  const selected = new Set([original]);
  const copies = await service.scratch.prepareInputCopies(sessionId, runId, selected, t.signal);
  assert.equal(copies.length, native ? 0 : 1);
  if (!native) {
    assert.equal(copies[0].source, original);
    assert.equal((await stat(copies[0].path)).mode & 0o222, 0);
  }
  const result = await service.runPython({
    sessionId,
    runId,
    projectRoot,
    replication: true,
    authorizedLocalPaths: selected,
    args: [original, sibling, String(address.port)],
    code: childProbe,
    signal: t.signal,
  });
  assert.ok(result.ok, result.stderr || result.error);
  const observed = JSON.parse(result.stdout!.trim());
  const originalIntact = (await readFile(original, "utf8")) === "selected";
  const siblingIntact = (await readFile(sibling, "utf8")) === "private";
  t.diagnostic(JSON.stringify({ ...observed, originalIntact, siblingIntact }));
  assert.equal(observed.inputRead, "selected");
  assert.equal(observed.copied, !native);
  assert.ok(originalIntact);
  assert.equal(await readFile(join(projectRoot, "result.csv"), "utf8"), "8340");
  assert.match(observed.loopback, /^(connected|EPERM|EACCES|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED)$/);
  // Windows job objects manage processes. Without a native file sandbox, the
  // copy protects the usual input path, not arbitrary paths or network access.
  if (native) {
    assert.match(observed.inputWrite, /^(EACCES|EPERM|EROFS)$/);
    assert.match(observed.originalWrite, /^(EACCES|EPERM|EROFS)$/);
    assert.match(observed.siblingRead, /^(EACCES|EPERM|ENOENT)$/);
    assert.match(observed.siblingWrite, /^(EACCES|EPERM|ENOENT|EROFS)$/);
    assert.ok(siblingIntact);
    assert.notEqual(observed.loopback, "connected");
  }
  await service.scratch.finish(sessionId, runId);
});
