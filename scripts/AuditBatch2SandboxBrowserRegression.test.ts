import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createLoomerMcpServer, startMcpHttpServer } from "../packages/loomer/src/mcp/Index.js";
import { createReversiblePiiShield } from "../packages/shared/src/ReversiblePiiShield.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { isBlockedRuntimeEnvVarName, sanitizeRuntimeEnvVars } from "../packages/shared/src/SecurityRules.js";
import { executeAudioTranscribeTool } from "../apps/desktop/src/AudioTranscribeTool.js";
import { BrowserBridge } from "../apps/desktop/src/BrowserBridge.js";
import { classifyHighRiskBrowserAction } from "../apps/desktop/src/BrowserBridgePolicy.js";
import {
  closeLocalHtmlPreviewServer,
  serveLocalHtmlPreview,
} from "../apps/desktop/src/LocalHtmlPreviewServer.js";
import { OFFICE_DOCUMENT_TOOL_DEFINITIONS } from "../apps/desktop/src/OfficeDocumentPaths.js";
import {
  buildBwrapMountSpecs,
  buildSeatbeltProfile,
  prepareSandboxedCommand,
} from "../apps/desktop/src/OsSandboxRunner.js";
import { setAcpPiiUnmasker } from "../apps/desktop/src/TurnPrivacyRouter.js";
import { evaluateVeloomHardDeny } from "../apps/desktop/src/VeloomHardDenyGuard.js";

const electronMockUrl =
  "data:text/javascript," +
  encodeURIComponent(
    "export const net={},app={isReady:()=>false,getPath:()=>'/tmp',getLocale:()=>'zh-CN'},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
      "nativeTheme={},Notification={},session={},safeStorage={},screen={},nativeImage={},protocol={};"
  );
const electronHook = registerHooks({
  resolve(name, context, next) {
    return name === "electron" ? { shortCircuit: true, url: electronMockUrl } : next(name, context);
  },
});
const { createAcpHostWorkspaceToolHandler } = await import(
  "../apps/desktop/src/AcpHostWorkspaceTools.js"
).finally(() => electronHook.deregister());

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function resolvePythonWithOfficeDeps(): string | null {
  const candidates = [
    "/home/antigravity/.cache/veloom-py-test/bin/python",
    process.env.VELOOM_TEST_PYTHON ?? "",
    "python3",
  ].filter(Boolean);
  for (const bin of candidates) {
    const res = spawnSync(bin, ["-c", "import docx, pptx, lxml"], { timeout: 5000, stdio: "ignore" });
    if (res.status === 0) return bin;
  }
  return null;
}

test("AUD-11: Word.py and Presentation.py block XXE external entity expansion in theme1.xml", async (t) => {
  const py = resolvePythonWithOfficeDeps();
  if (!py) return t.skip("Python with python-docx/python-pptx/lxml not available");

  const root = await realpath(await mkdtemp(join(tmpdir(), "veloom-aud11-")));
  t.after(async () => {
    await moveToSystemTrash(root);
  });
  const secretPath = join(root, "host-secret.txt");
  await writeFile(secretPath, "TOP_SECRET_HOST_TOKEN_98765", "utf8");

  const script = `
import json, sys, zipfile
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(join(REPO_ROOT, "apps/desktop/src"))})
import docx, pptx
from VeloomOffice.Word import inspect_docx_reference
from VeloomOffice.Presentation import inspect_pptx_reference

root = Path(${JSON.stringify(root)})
secret_uri = Path(${JSON.stringify(secretPath)}).as_uri()
xxe_theme = f'''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<!DOCTYPE theme [<!ENTITY xxe SYSTEM "{secret_uri}">]>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Theme-&xxe;">
  <a:themeElements/>
</a:theme>'''.encode("utf-8")

def inject_zip_entry(src: Path, dst: Path, target_entry: str, payload: bytes):
    with zipfile.ZipFile(src, "r") as zin, zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as zout:
        replaced = False
        for item in zin.infolist():
            if item.filename == target_entry:
                zout.writestr(item, payload)
                replaced = True
            else:
                zout.writestr(item, zin.read(item.filename))
        if not replaced:
            zout.writestr(target_entry, payload)

raw_docx = root / "base.docx"
d = docx.Document()
d.add_paragraph("hello")
d.save(raw_docx)
evil_docx = root / "evil.docx"
inject_zip_entry(raw_docx, evil_docx, "word/theme/theme1.xml", xxe_theme)

raw_pptx = root / "base.pptx"
p = pptx.Presentation()
p.slides.add_slide(p.slide_layouts[0])
p.save(raw_pptx)
evil_pptx = root / "evil.pptx"
inject_zip_entry(raw_pptx, evil_pptx, "ppt/theme/theme1.xml", xxe_theme)

w_info = inspect_docx_reference(str(evil_docx))
p_info = inspect_pptx_reference(str(evil_pptx))
print(json.dumps({"docx": w_info.get("theme"), "pptx": p_info.get("theme")}))
`;
  const run = spawnSync(py, ["-B", "-c", script], { encoding: "utf8", timeout: 20_000 });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  assert.equal(run.stdout.includes("TOP_SECRET_HOST_TOKEN_98765"), false);
});

test("AUD-08 & AUD-53: BrowserBridge prevents title/aria-label masking high-risk actions and ignores subframe/manual redirects", async () => {
  // 1. AUD-08: benign title or aria-label cannot mask high-risk visible text or AX name
  const paymentDecision = classifyHighRiskBrowserAction({
    action: "click",
    elementRole: "button",
    elementName: "Next",
    elementNameCandidates: ["Next", "Confirm Payment $999"],
    url: "https://shop.example.com/checkout",
  });
  assert.equal(paymentDecision.highRisk, true);

  const sendDecision = classifyHighRiskBrowserAction({
    action: "click",
    elementRole: "button",
    elementName: "Ctrl+Enter",
    elementNameCandidates: ["Ctrl+Enter", "Send Email"],
    url: "https://mail.example.com/compose",
  });
  assert.equal(sendDecision.highRisk, true);

  // 2. AUD-53: manual tab redirect and subframe redirect must never hijack top-level guest.loadURL
  const bridge = new BrowserBridge({
    openBrowserTab: () => {},
    emitState: () => {},
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  const listeners = new Map<string, (...args: unknown[]) => void>();
  let topLevelLoadCalls = 0;
  const mockGuest = {
    id: 777,
    isDestroyed: () => false,
    getType: () => "webview",
    getURL: () => "https://portal.example.com/dashboard",
    getTitle: () => "Portal",
    loadURL: async () => {
      topLevelLoadCalls += 1;
    },
    stop: () => {},
    on: (ev: string, fn: (...args: unknown[]) => void) => {
      listeners.set(ev, fn);
    },
    once: () => {},
    debugger: {
      isAttached: () => false,
      attach: () => {},
      detach: () => {},
      on: () => {},
      sendCommand: async () => ({}),
    },
  };
  assert.equal(bridge.registerGuest(mockGuest as never, "persist:veloom-browser"), true);

  let preventedSubframe = false;
  listeners.get("will-redirect")?.(
    {
      preventDefault: () => {
        preventedSubframe = true;
      },
    },
    "https://sso.example.com/iframe-callback",
    false,
    false
  );
  assert.equal(preventedSubframe, false);
  assert.equal(topLevelLoadCalls, 0);

  let preventedManualMainFrame = false;
  listeners.get("will-redirect")?.(
    {
      preventDefault: () => {
        preventedManualMainFrame = true;
      },
    },
    "https://portal.example.com/after-post",
    false,
    true
  );
  assert.equal(preventedManualMainFrame, false);
  assert.equal(topLevelLoadCalls, 0);
});

test("AUD-09 & AUD-56: Linux credential stores, non-/tmp bridge sockets, and isolated TMPDIR for selected inputs", async (t) => {
  assert.equal(isBlockedRuntimeEnvVarName("TMPDIR"), true);
  assert.equal(isBlockedRuntimeEnvVarName("TEMP"), true);
  assert.equal(isBlockedRuntimeEnvVarName("TMP"), true);
  assert.deepEqual(sanitizeRuntimeEnvVars({ TMPDIR: "/var/tmp/hijack", SAFE_FLAG: "1" }), { SAFE_FLAG: "1" });

  assert.equal(
    evaluateVeloomHardDeny({ commandText: "cat ~/.local/share/keyrings/login.keyring" }).deny,
    true
  );
  assert.equal(evaluateVeloomHardDeny({ commandText: "tar czf - ~/.password-store" }).deny, true);

  // AUD-56 Seatbelt SBPL ordering when attachment lives directly in $TMPDIR
  const sbpl = buildSeatbeltProfile({
    baseWriteRoots: ["/Users/demo/Proj", "/var/folders/aa/bb/T"],
    explicitWriteDirs: ["/var/folders/aa/bb/T/veloom-sbx-tmp-1"],
    dataDenyDirs: ["/Users/demo/Library/Application Support/Veloom"],
    postCarveOutDenyDirs: [],
    blockedSocketRegexes: [],
    sensitiveDirs: ["/Users/demo/.ssh"],
    sensitiveFiles: [],
    extraReadDirs: ["/var/folders/aa/bb/T/veloom-sbx-tmp-1"],
    readOnlyFiles: ["/var/folders/aa/bb/T/input.xlsx"],
    selectedInputRoot: "/Users/demo/Proj",
    previousInputs: [],
    allowNetwork: false,
  });
  const denyTmpReadIdx = sbpl.indexOf('(deny file-read* (subpath "/var/folders/aa/bb/T"))');
  const allowIsoReadIdx = sbpl.indexOf(
    '(allow file-read* (subpath "/var/folders/aa/bb/T/veloom-sbx-tmp-1"))'
  );
  const denyTmpWriteIdx = sbpl.indexOf('(deny file-write* (subpath "/var/folders/aa/bb/T"))');
  const allowIsoWriteIdx = sbpl.indexOf(
    '(allow file-write* (subpath "/var/folders/aa/bb/T/veloom-sbx-tmp-1"))'
  );
  assert.ok(denyTmpReadIdx >= 0 && allowIsoReadIdx > denyTmpReadIdx);
  assert.ok(denyTmpWriteIdx >= 0 && allowIsoWriteIdx > denyTmpWriteIdx);

  // AUD-09 bwrap postCarveOutDenyDirs masks bridge socket dirs inside non-/tmp TMPDIR
  const specs = buildBwrapMountSpecs({
    extraReadDirs: [],
    baseWriteRoots: ["/home/demo/proj", "/var/tmp"],
    explicitWriteDirs: [],
    dataDenyDirs: [],
    postCarveOutDenyDirs: ["/var/tmp/vl-mcp-secret"],
    sensitiveDirs: ["/home/demo/.local/share/keyrings", "/home/demo/.password-store"],
  });
  const specMap = new Map(specs.map((s) => [s.path, s.kind]));
  assert.equal(specMap.get("/var/tmp"), "bind");
  assert.equal(specMap.get("/var/tmp/vl-mcp-secret"), "tmpfs");
  assert.equal(specMap.get("/home/demo/.local/share/keyrings"), "tmpfs");
  assert.equal(specMap.get("/home/demo/.password-store"), "tmpfs");

  // Live Linux bwrap verification when available
  const root = await realpath(await mkdtemp(join(tmpdir(), "veloom-aud56-")));
  t.after(async () => {
    await moveToSystemTrash(root);
  });
  const customTmp = join(root, "custom-tmp");
  const proj = join(root, "proj");
  const fakeHome = join(root, "home");
  const keyringDir = join(fakeHome, ".local", "share", "keyrings");
  const socketDir = join(customTmp, "vl-mcp-live");
  await mkdir(customTmp, { recursive: true });
  await mkdir(proj, { recursive: true });
  await mkdir(keyringDir, { recursive: true });
  await mkdir(socketDir, { recursive: true });

  const selectedInTmp = join(customTmp, "selected.txt");
  const siblingInTmp = join(customTmp, "sibling-secret.txt");
  const keyringSecret = join(keyringDir, "login.keyring");
  const socketSecret = join(socketDir, "bridge.sock");
  await writeFile(selectedInTmp, "SELECTED_OK", "utf8");
  await writeFile(siblingInTmp, "SIBLING_SECRET", "utf8");
  await writeFile(keyringSecret, "KEYRING_SECRET", "utf8");
  await writeFile(socketSecret, "SOCKET_SECRET", "utf8");

  const prepared = prepareSandboxedCommand({
    command: process.execPath,
    args: [
      "-e",
      `const fs = require("node:fs");
       const os = require("node:os");
       const path = require("node:path");
       const tmpFile = path.join(os.tmpdir(), "probe.txt");
       fs.writeFileSync(tmpFile, "TMP_WRITE_OK");
       const canRead = (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return null; } };
       console.log(JSON.stringify({
         tmpBack: fs.readFileSync(tmpFile, "utf8"),
         selected: canRead(process.argv[1]),
         sibling: canRead(process.argv[2]),
         keyring: canRead(process.argv[3]),
         socket: canRead(process.argv[4])
       }));`,
      selectedInTmp,
      siblingInTmp,
      keyringSecret,
      socketSecret,
    ],
    cwd: proj,
    projectRoot: proj,
    env: { ...process.env, HOME: fakeHome, TMPDIR: customTmp },
    allowNetwork: false,
    isolateSelectedInputs: true,
    readOnlyFiles: [selectedInTmp],
  });
  try {
    if (prepared.mode === "bwrap" || prepared.mode === "seatbelt") {
      const out = spawnSync(prepared.command, prepared.args, {
        cwd: proj,
        env: prepared.env,
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.equal(out.status, 0, out.stderr || out.stdout);
      assert.deepEqual(JSON.parse(out.stdout.trim()), {
        tmpBack: "TMP_WRITE_OK",
        selected: "SELECTED_OK",
        sibling: null,
        keyring: null,
        socket: null,
      });
    }
  } finally {
    prepared.cleanup?.();
  }
});

test("AUD-10: ACP host workspace handler blocks connectors and enforces localOnly Python isolation", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "veloom-aud10-")));
  t.after(async () => {
    await moveToSystemTrash(root);
  });
  const ac = new AbortController();
  const entry: Record<string, unknown> = {
    inTurn: true,
    providerId: "codex",
    activeEventSessionId: "sess-1",
    turnWrittenFiles: new Set<string>(),
  };
  const shield = createReversiblePiiShield();
  setAcpPiiUnmasker(entry as never, {
    shield,
    text: shield.createStreamUnmasker(),
    thought: shield.createStreamUnmasker(),
  });

  const rt: Record<string, unknown> = {
    dataDir: join(root, "data"),
    activeTurns: new Map([["sess-1", { signal: ac.signal }]]),
    liveSessions: new Map([["sess-1", entry]]),
    cachedPreferences: { privacyRouting: { enabled: true } },
    configStore: {
      getPermissionPolicy: async () => ({ protectedFilePatterns: [] }),
    },
    portableRuntimeService: {
      isReady: async () => false,
    },
  };

  const handler = createAcpHostWorkspaceToolHandler({
    rt: rt as never,
    sessionId: "sess-1",
    project: { id: "proj-1", name: "Proj", path: root },
    entry: entry as never,
  });

  const mailRes = await handler("veloom_mail_list_accounts", {}, ac.signal);
  assert.equal(mailRes.isError, true);

  const pyRes = await handler("veloom_run_python", { code: "print(1)" }, ac.signal);
  assert.equal(pyRes.isError, true);
});

test("AUD-76: AudioTranscribe readOnlyMountDirs/dataDir, HTML preview dataDir guard, render schema, and Loomer Host header guard", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "veloom-aud76-")));
  t.after(async () => {
    closeLocalHtmlPreviewServer();
    await moveToSystemTrash(root);
  });

  // 1. AudioTranscribeTool supports readOnlyMountDirs and blocks dataDir
  const projDir = join(root, "workspace");
  const mountDir = join(root, "mounted-audio");
  const dataDir = join(projDir, "veloom-data");
  await mkdir(projDir, { recursive: true });
  await mkdir(mountDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  const mountedWav = join(mountDir, "meeting.wav");
  const secretWav = join(dataDir, "secret.wav");
  await writeFile(mountedWav, "RIFF", "utf8");
  await writeFile(secretWav, "RIFF", "utf8");

  const okMount = await executeAudioTranscribeTool(
    { path: mountedWav },
    {
      projectRoot: projDir,
      dataDir,
      readOnlyMountDirs: [mountDir],
      transcribeAudioFile: async (p) => ({
        ok: true,
        engine: "offline",
        durationSec: 1,
        text: `transcribed:${p}`,
        segments: [],
      }),
    }
  );
  assert.equal(Boolean(okMount.isError), false);

  const blockedData = await executeAudioTranscribeTool(
    { path: secretWav },
    {
      projectRoot: projDir,
      dataDir,
      readOnlyMountDirs: [mountDir],
      transcribeAudioFile: async () => ({
        ok: true,
        engine: "offline",
        durationSec: 1,
        text: "leaked",
        segments: [],
      }),
    }
  );
  assert.equal(blockedData.isError, true);

  // 2. LocalHtmlPreviewServer blocks nested dataDir JSON even when projectRoot contains dataDir
  const indexHtml = join(projDir, "index.html");
  const secretJson = join(dataDir, "preferences.json");
  await writeFile(indexHtml, "<!doctype html><title>ok</title>", "utf8");
  await writeFile(secretJson, '{"secret":true}', "utf8");
  const preview = await serveLocalHtmlPreview(indexHtml, projDir, { dataDir });
  const baseTokenUrl = preview.url.slice(0, preview.url.lastIndexOf("/"));
  const status = await new Promise<number>((resolveStatus, rejectStatus) => {
    const req = httpRequest(`${baseTokenUrl}/veloom-data/preferences.json`, (res) => {
      res.resume();
      resolveStatus(res.statusCode ?? 0);
    });
    req.on("error", rejectStatus);
    req.end();
  });
  assert.equal(status, 404);

  // 3. veloom_document_render schema accepts numeric pages, sheet, and chart
  const renderDef = OFFICE_DOCUMENT_TOOL_DEFINITIONS.find((d) => d.name === "veloom_document_render");
  assert.ok(renderDef);
  const props = (renderDef.inputSchema as { properties: Record<string, { anyOf?: Array<{ type: string }> }> })
    .properties;
  assert.ok(props.pages?.anyOf?.some((x) => x.type === "number"));
  assert.ok(props.sheet?.anyOf?.some((x) => x.type === "number"));
  assert.ok(props.chart?.anyOf?.some((x) => x.type === "number"));

  // 4. Loomer McpHttpServer rejects non-loopback Host header on /v1/search and /mcp
  const mcp = createLoomerMcpServer({ memoryConfig: { dbPath: join(root, "loomer.sqlite") } });
  const handle = await startMcpHttpServer(mcp, {
    port: 0,
    token: "aud76-secret-token",
  });
  try {
    for (const route of ["/v1/search", "/mcp"]) {
      const code = await new Promise<number>((resolveCode, rejectCode) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: handle.port,
            path: route,
            method: "POST",
            headers: {
              Host: "dns-rebind.evil.example",
              Authorization: "Bearer aud76-secret-token",
              "Content-Type": "application/json",
            },
          },
          (res) => {
            res.resume();
            resolveCode(res.statusCode ?? 0);
          }
        );
        req.on("error", rejectCode);
        req.end(JSON.stringify({ query: "test" }));
      });
      assert.equal(code, 403, `Expected 403 Forbidden host on ${route}`);
    }
  } finally {
    await handle.close();
    mcp.close();
  }
});
