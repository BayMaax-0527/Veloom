import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { convertClipboardHtmlToMarkdown } from "@veloom/shared/HtmlToMarkdownPaste.js";
import type { ApiProviderProfile } from "@veloom/shared/Types.js";
import { AppAutoUpdater, compareSemver, validateUpdateFeedUrl } from "../apps/desktop/src/AppAutoUpdater.js";
import { ApprovalSuggestionTracker } from "../apps/desktop/src/ApprovalRuleSuggestions.js";
import {
  LocalCliSocketServer,
  parseVeloomDeepLink,
  resolveLocalCliTokenPath,
} from "../apps/desktop/src/DeepLinkAndLocalCli.js";
import {
  classifyProfilePrivacyTier,
  resolveFailoverCandidates,
  runWithSamePrivacyFailover,
} from "../apps/desktop/src/ModelFailoverRouter.js";
import {
  createTurnCheckpointRecorder,
  listTurnCheckpoints,
  rewindSessionFilesToMessage,
} from "../apps/desktop/src/TurnCheckpointService.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import {
  extractImageOcrFallback,
  formatImageOcrFallbackBlock,
} from "../apps/desktop/src/VisionOcrFallback.js";
import {
  evaluateWinExternalSelectionProbe,
  readWinExternalSelection,
} from "../apps/desktop/src/WinExternalSelection.js";
import { loadWorkspaceInstructions } from "../apps/desktop/src/WorkspaceInstructionsLoader.js";
import { executeChatTurn, setup } from "./fixtures/DialogHarness.js";

function makeProfile(overrides: Partial<ApiProviderProfile>): ApiProviderProfile {
  return {
    id: "p1",
    name: "Provider 1",
    protocol: "openai-compatible",
    baseUrl: "https://api.example.invalid/v1",
    apiKey: "test-key-123456",
    models: ["model-a", "model-b"],
    defaultModel: "model-a",
    enabled: true,
    ...overrides,
  };
}

test("M-1: same-provider/same-recipient model switch skips history_preview, while key/provider change still prompts", async (t) => {
  const h = setup(t);
  let prompts = 0;
  h.runtime.answer = (preview) => {
    prompts += 1;
    return JSON.stringify({ mode: "full", selected: preview.materials.map((m) => m.id) });
  };
  h.db.updateSessionConfig(h.session.id, { providerId: "api:one", modelId: "model-a" });
  assert.deepEqual(await executeChatTurn(h.runtime as never, h.session.id, "first", []), { ok: true });
  assert.equal(prompts, 0);

  // Pure model switch on same provider & same credentials -> silent, zero popup
  h.db.updateSessionConfig(h.session.id, { providerId: "api:one", modelId: "model-b" });
  assert.deepEqual(await executeChatTurn(h.runtime as never, h.session.id, "second", []), { ok: true });
  assert.equal(prompts, 0);
  assert.equal(h.db.historyScope(h.session.id)?.model, "model-b");

  // Credential change on same provider -> MUST prompt again
  h.profile.apiKey = "rotated-key-999";
  assert.deepEqual(await executeChatTurn(h.runtime as never, h.session.id, "third", []), { ok: true });
  assert.equal(prompts, 1);

  // Mid-stream cancel on SAME provider/recipient must NOT downgrade scope to "unverified" or trigger bogus handoff modal on recovery
  const { saveCancelledAssistant } = await import("../apps/desktop/src/ChatTurnPersistence.js");
  const { prepareHandoff } = await import("../apps/desktop/src/ChatHandoff.js");
  const sessNow = h.db.getSession(h.session.id)!;
  const sameTurnHandoff = await prepareHandoff(
    h.runtime as never,
    sessNow,
    h.profile,
    h.db.listMessages(h.session.id),
    [],
    "will-cancel",
    new AbortController().signal,
    false
  );
  assert.equal(sameTurnHandoff.notice, undefined);
  saveCancelledAssistant({
    rt: h.runtime as never,
    sessionId: h.session.id,
    providerId: sessNow.providerId,
    rawBlocks: [{ id: "partial", type: "text", text: "partial..." }],
    handoffNotice: sameTurnHandoff.notice,
    commitCancelled: () => sameTurnHandoff.commit({ unverified: Boolean(sameTurnHandoff.notice) }),
  });
  assert.notEqual(h.db.historyScope(h.session.id)?.recipient, "unverified");
  assert.deepEqual(await executeChatTurn(h.runtime as never, h.session.id, "recover-after-cancel", []), {
    ok: true,
  });
  assert.equal(prompts, 1);

  // Structured continuation handoff preserves goals, assistant conclusions, and file references
  const { buildStructuredContinuationHandoff } = await import("../apps/desktop/src/ChatHandoff.js");
  const handoffText = buildStructuredContinuationHandoff([
    {
      id: "m1",
      sessionId: h.session.id,
      role: "user",
      content: "Summarize Q4 metrics",
      thought: "",
      toolCalls: [],
      providerId: "api:one",
      createdAt: new Date().toISOString(),
      attachments: [{ id: "f1", kind: "file", name: "q4.xlsx", relativePath: "reports/q4.xlsx" }],
    },
    {
      id: "m2",
      sessionId: h.session.id,
      role: "assistant",
      content: "Revenue grew 18% YoY.",
      thought: "",
      toolCalls: [],
      providerId: "api:one",
      createdAt: new Date().toISOString(),
    },
  ]);
  assert.match(handoffText, /## Goals/);
  assert.match(handoffText, /Summarize Q4 metrics/);
  assert.match(handoffText, /## Recent Conclusions/);
  assert.match(handoffText, /Revenue grew 18%/);
  assert.match(handoffText, /reports\/q4\.xlsx/);
});

test("M-1: VisionOcrFallback extracts bounded OCR text and degrades cleanly on error/empty", async () => {
  const b64 = Buffer.from("fake-image-bytes").toString("base64");
  const okRes = await extractImageOcrFallback({
    dataBase64: b64,
    mimeType: "image/png",
    label: "invoice.png",
    maxChars: 10,
    ocrRunner: async () => ({ text: "Invoice #1234567890 Total", partial: false }),
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.text, "Invoice #1");
  assert.equal(okRes.partial, true);
  assert.match(
    formatImageOcrFallbackBlock("invoice.png", okRes.text, okRes.partial),
    /<veloom_image_ocr_fallback label="invoice\.png" partial="true">/
  );

  const errRes = await extractImageOcrFallback({
    dataBase64: b64,
    mimeType: "image/png",
    label: "broken.png",
    ocrRunner: async () => {
      throw new Error("ocr unavailable");
    },
  });
  assert.deepEqual(errRes, { ok: false, text: "", partial: false });
});

test("M-4: WorkspaceInstructionsLoader walks AGENTS.md + .veloom/rules, blocks symlinks & ignores CLAUDE.md", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "veloom-p4-inst-"));
  const outside = await mkdtemp(join(tmpdir(), "veloom-p4-out-"));
  t.after(async () => {
    await moveToSystemTrash(root).catch(() => {});
    await moveToSystemTrash(outside).catch(() => {});
  });
  await mkdir(join(root, ".veloom", "rules"), { recursive: true });
  await mkdir(join(root, "sub", "deep"), { recursive: true });
  await writeFile(join(root, "AGENTS.md"), "Root instruction", "utf8");
  await writeFile(join(root, "CLAUDE.md"), "FORBIDDEN CLAUDE RULE", "utf8");
  await writeFile(join(root, ".veloom", "rules", "01.md"), "Rule one", "utf8");
  await writeFile(join(root, "sub", "AGENTS.md"), "Subdir instruction", "utf8");
  const secretFile = join(outside, "escape.md");
  await writeFile(secretFile, "SECRET ESCAPE", "utf8");
  await symlink(secretFile, join(root, ".veloom", "rules", "escape.md"));

  const targetFile = join(root, "sub", "deep", "note.txt");
  await writeFile(targetFile, "hi", "utf8");

  const loaded = await loadWorkspaceInstructions({
    projectRoot: root,
    focusPaths: [targetFile],
    maxTotalChars: 4000,
  });
  assert.deepEqual(loaded.sources, ["AGENTS.md", ".veloom/rules/01.md", "sub/AGENTS.md"]);
  assert.match(loaded.prompt, /Root instruction/);
  assert.match(loaded.prompt, /Subdir instruction/);
  assert.doesNotMatch(loaded.prompt, /FORBIDDEN CLAUDE RULE/);
  assert.doesNotMatch(loaded.prompt, /SECRET ESCAPE/);

  // Budget enforcement
  const capped = await loadWorkspaceInstructions({
    projectRoot: root,
    focusPaths: [targetFile],
    maxTotalChars: 260,
  });
  assert.ok(capped.prompt.length <= 360);
});

test("M-4: HtmlToMarkdownPaste converts rich HTML and returns null for plain text", () => {
  assert.equal(convertClipboardHtmlToMarkdown("<div>plain text only</div>"), null);
  assert.equal(convertClipboardHtmlToMarkdown("hello world"), null);
  const md = convertClipboardHtmlToMarkdown(
    '<h2>Summary</h2><table><tr><th>Key</th><th>Val</th></tr><tr><td>A</td><td>1</td></tr></table><p>See <a href="https://example.com">Docs</a> and <a href="javascript:alert(1)">Bad</a></p><ul><li>One</li><li>Two</li></ul>'
  );
  assert.ok(md);
  assert.match(md, /## Summary/);
  assert.match(md, /\| Key \| Val \|/);
  assert.match(md, /\| --- \| --- \|/);
  assert.match(md, /\| A \| 1 \|/);
  assert.match(md, /\[Docs\]\(https:\/\/example\.com\)/);
  assert.doesNotMatch(md, /javascript:/);
  assert.match(md, /- One/);
});

test("M-4: ApprovalSuggestionTracker suggests remembering only read-only approvals at threshold 3", () => {
  const tracker = new ApprovalSuggestionTracker(3);
  assert.equal(
    tracker.recordManualApproval("s1", { kind: "read", permKey: "k1", title: "Read", isReadOnly: true }),
    null
  );
  assert.equal(
    tracker.recordManualApproval("s1", { kind: "read", permKey: "k1", title: "Read", isReadOnly: true }),
    null
  );
  const third = tracker.recordManualApproval("s1", {
    kind: "read",
    permKey: "k1",
    title: "Read",
    isReadOnly: true,
  });
  assert.equal(third?.suggestRemember, true);
  assert.equal(third?.count, 3);

  // Writes MUST never trigger remember suggestion even after 5 approvals
  for (let i = 0; i < 5; i += 1) {
    assert.equal(
      tracker.recordManualApproval("s1", { kind: "edit", permKey: "w1", title: "Write", isReadOnly: false }),
      null
    );
  }
});

test("B-9: ModelFailoverRouter enforces strict same-privacy failover and switches on 429/503", async () => {
  const localPrimary = makeProfile({
    id: "ollama",
    baseUrl: "http://127.0.0.1:11434/v1",
    apiKey: "",
    models: ["qwen2.5"],
    defaultModel: "qwen2.5",
  });
  const localBackup = makeProfile({
    id: "lmstudio",
    baseUrl: "http://localhost:1234/v1",
    apiKey: "",
    models: ["llama3"],
    defaultModel: "llama3",
  });
  const cloudBackup = makeProfile({
    id: "cloud1",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-cloud",
    models: ["gpt-4.1"],
    defaultModel: "gpt-4.1",
  });
  assert.equal(classifyProfilePrivacyTier(localPrimary), "local");
  assert.equal(classifyProfilePrivacyTier(cloudBackup), "cloud");

  // Local primary MUST NEVER include cloudBackup
  const localCandidates = resolveFailoverCandidates({
    primaryProfile: localPrimary,
    primaryModelId: "qwen2.5",
    allProfiles: [localPrimary, cloudBackup, localBackup],
    routing: {
      fallbackChain: [
        { profileId: "cloud1", modelId: "gpt-4.1" },
        { profileId: "lmstudio", modelId: "llama3" },
      ],
    },
  });
  assert.deepEqual(
    localCandidates.map((c) => `${c.profile.id}:${c.modelId}`),
    ["ollama:qwen2.5", "lmstudio:llama3"]
  );

  // Switch on HTTP 429
  const outcome = await runWithSamePrivacyFailover(localCandidates, async (cand) => {
    if (cand.profile.id === "ollama") {
      const err = new Error("Rate limit exceeded") as Error & { status: number };
      err.status = 429;
      throw err;
    }
    return `ok:${cand.profile.id}`;
  });
  assert.equal(outcome.value, "ok:lmstudio");
  assert.equal(outcome.switchedFrom?.profileId, "ollama");
  assert.equal(outcome.attempts, 2);

  // Never failover on HTTP 400
  await assert.rejects(() =>
    runWithSamePrivacyFailover(localCandidates, async () => {
      const err = new Error("Bad request") as Error & { status: number };
      err.status = 400;
      throw err;
    })
  );
});

test("B-9: AppAutoUpdater checks semver, rejects HTTP feed, and verifies SHA-256 checksums", async (t) => {
  assert.equal(compareSemver("0.2.0-alpha.2", "0.2.0-alpha.1"), 1);
  assert.equal(compareSemver("0.2.0", "0.2.0-alpha.9"), 1);
  assert.equal(compareSemver("0.2.0", "0.2.0"), 0);
  assert.throws(() => validateUpdateFeedUrl("http://example.com/feed.json"));
  assert.throws(() => validateUpdateFeedUrl("https://169.254.169.254/latest.json"));
  assert.throws(() => validateUpdateFeedUrl("https://127.0.0.1/latest.json"));

  const dataDir = await mkdtemp(join(tmpdir(), "veloom-p4-upd-"));
  t.after(async () => {
    await moveToSystemTrash(dataDir).catch(() => {});
  });
  const goodPayload = Buffer.from("veloom-binary-payload-v2");
  const goodHash = createHash("sha256").update(goodPayload).digest("hex");
  const manifest = {
    version: "0.3.0",
    releaseDate: "2026-12-26",
    notes: "Upgrade",
    platforms: {
      "darwin-arm64": {
        url: "https://updates.example.invalid/veloom-0.3.0.zip",
        sha256: goodHash,
        size: goodPayload.length,
      },
    },
  };
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const manifestBody = JSON.stringify(manifest);
  const manifestSig = sign(null, Buffer.from(manifestBody, "utf8"), privateKey).toString("base64");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const updater = new AppAutoUpdater({
    currentVersion: "0.2.0-alpha.2",
    dataDir,
    feedUrl: "https://updates.example.invalid/latest.json",
    publicKey: publicKeyPem,
    platformKey: "darwin-arm64",
    fetchImpl: async (url) => {
      if (String(url).endsWith("latest.json")) {
        return new Response(manifestBody, {
          status: 200,
          headers: { "content-type": "application/json", "x-veloom-signature": manifestSig },
        });
      }
      return new Response(goodPayload, { status: 200 });
    },
  });
  const avail = await updater.checkForUpdates();
  assert.equal(avail.state, "available");
  assert.equal(avail.availableVersion, "0.3.0");
  const done = await updater.downloadAvailableUpdate();
  assert.equal(done.state, "downloaded");
  assert.ok(done.downloadedPath);

  // Corrupted payload must fail SHA-256 verification
  const badUpdater = new AppAutoUpdater({
    currentVersion: "0.2.0-alpha.2",
    dataDir,
    feedUrl: "https://updates.example.invalid/latest.json",
    publicKey: publicKeyPem,
    platformKey: "darwin-arm64",
    fetchImpl: async (url) => {
      if (String(url).endsWith("latest.json")) {
        return new Response(manifestBody, {
          status: 200,
          headers: { "content-type": "application/json", "x-veloom-signature": manifestSig },
        });
      }
      return new Response(Buffer.from("tampered"), { status: 200 });
    },
  });
  await badUpdater.checkForUpdates();
  const failed = await badUpdater.downloadAvailableUpdate();
  assert.equal(failed.state, "error");
  assert.match(failed.error ?? "", /SHA-256/);
});

test("B-9: parseVeloomDeepLink and LocalCliSocketServer validate strictly and authenticate via token", async (t) => {
  assert.deepEqual(parseVeloomDeepLink("veloom://open?project=demo"), { type: "open", project: "demo" });
  assert.deepEqual(parseVeloomDeepLink("veloom://chat?prompt=Hello&project=demo"), {
    type: "chat",
    prompt: "Hello",
    project: "demo",
  });
  assert.deepEqual(parseVeloomDeepLink("veloom://loomi"), { type: "loomi" });
  assert.deepEqual(parseVeloomDeepLink("veloom://loomi?mode=popup"), { type: "loomi", popup: true });
  assert.equal(parseVeloomDeepLink("veloom://loomi?mode=evil"), null);
  assert.equal(parseVeloomDeepLink("veloom://file?path=../secret.txt"), null);
  assert.equal(parseVeloomDeepLink("veloom://file?path=/Users/u/.ssh/id_rsa"), null);
  assert.equal(parseVeloomDeepLink("veloom://file?path=.env.production"), null);
  assert.equal(parseVeloomDeepLink("veloom://exec?cmd=rm"), null);
  assert.equal(parseVeloomDeepLink("https://example.com"), null);
  assert.equal(parseVeloomDeepLink(`veloom://chat?prompt=${"a".repeat(9000)}`), null);

  if (process.platform === "win32") return;
  const dataDir = await mkdtemp(join(tmpdir(), "veloom-p4-cli-"));
  const received: string[] = [];
  const server = new LocalCliSocketServer({
    dataDir,
    onDeepLink: (action) => received.push(action.type),
    getStatus: () => ({ ok: true, mode: "desktop" }),
  });
  t.after(async () => {
    await server.stop();
    await moveToSystemTrash(dataDir).catch(() => {});
  });
  const { endpoint } = await server.start();
  const token = (
    await import("node:fs/promises").then((fs) => fs.readFile(resolveLocalCliTokenPath(dataDir), "utf8"))
  ).trim();

  const call = (payload: unknown) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const sock = createConnection(endpoint);
      let raw = "";
      sock.once("error", reject);
      sock.once("connect", () => sock.write(`${JSON.stringify(payload)}\n`));
      sock.on("data", (c) => (raw += c.toString("utf8")));
      sock.once("end", () => resolve(JSON.parse(raw)));
    });

  const unauth = await call({ token: "wrong", command: "ping" });
  assert.equal(unauth.ok, false);
  assert.equal(unauth.error, "unauthorized");

  const okLink = await call({ token, command: "deep-link", url: "veloom://loomi" });
  assert.equal(okLink.ok, true);
  assert.deepEqual(received, ["loomi"]);
});

test("B-9: WinExternalSelection enforces password block, app blocklist, self PID, and non-win32 guard", async () => {
  const nonWin = await readWinExternalSelection({ epoch: 1, platform: "darwin" });
  assert.deepEqual(nonWin, { snapshot: null, reason: "unsupported_platform" });

  assert.equal(
    evaluateWinExternalSelectionProbe(
      {
        status: "ok",
        appName: "Notepad",
        processName: "notepad.exe",
        pid: 10,
        isPassword: true,
        selectedText: "pw",
      },
      { epoch: 1 }
    ).reason,
    "secure_field"
  );
  assert.equal(
    evaluateWinExternalSelectionProbe(
      { status: "ok", appName: "1Password", processName: "1password.exe", pid: 20, selectedText: "secret" },
      { epoch: 1 }
    ).reason,
    "password_manager"
  );
  assert.equal(
    evaluateWinExternalSelectionProbe(
      { status: "ok", appName: "Veloom", processName: "veloom.exe", pid: 99, selectedText: "self" },
      { epoch: 1, selfPid: 99 }
    ).reason,
    "self_app"
  );
  const ok = await readWinExternalSelection({
    epoch: 7,
    platform: "win32",
    selfPid: 99,
    runner: async () =>
      JSON.stringify({
        status: "ok",
        appName: "Word",
        processName: "WINWORD.EXE",
        pid: 42,
        isPassword: false,
        selectedText: "Quarterly forecast",
      }),
  });
  assert.equal(ok.reason, "ok");
  assert.equal(ok.snapshot?.text, "Quarterly forecast");
  assert.equal(ok.snapshot?.epoch, 7);
});

test("ACP pre-write checkpoint recorder enables rewinding newly generated and edited Office/PDF files", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "veloom-p4-acp-rewind-"));
  const projectRoot = join(workDir, "project");
  const dataDir = join(workDir, "data");
  await mkdir(projectRoot, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  const db = new VeloomDatabase(":memory:");
  t.after(async () => {
    db.close();
    await moveToSystemTrash(workDir).catch(() => {});
  });
  const proj = db.upsertProject("rewind-proj", projectRoot);
  const sess = db.createSession(proj.id, "opencode", "ACP Rewind Test");

  const existingPdf = join(projectRoot, "existing-report.pdf");
  const createdDocx = join(projectRoot, "generated-brief.docx");
  await writeFile(existingPdf, "ORIGINAL_PDF_BYTES", "utf8");

  const userMsg = db.addMessage({
    sessionId: sess.id,
    role: "user",
    content: "Generate DOCX and update PDF",
    providerId: "opencode",
  });
  const rawDb = db.getRawDatabase();
  const recorder = createTurnCheckpointRecorder({
    db: rawDb,
    dataDir,
    sessionId: sess.id,
    turnId: "acp-turn-rewind-1",
    anchorMessageId: userMsg.id,
  });

  await recorder.captureBeforeWrite(existingPdf);
  await recorder.captureBeforeWrite(createdDocx);
  await writeFile(existingPdf, "MODIFIED_PDF_BYTES", "utf8");
  await writeFile(createdDocx, "NEW_DOCX_BYTES", "utf8");

  const checkpoints = listTurnCheckpoints(rawDb, sess.id, userMsg.id);
  assert.equal(checkpoints.length, 2);

  const rewound = await rewindSessionFilesToMessage({
    db: rawDb,
    dataDir,
    sessionId: sess.id,
    anchorMessageId: userMsg.id,
    projectRoot,
  });
  assert.deepEqual(rewound.skipped, []);
  assert.deepEqual(rewound.restored, [existingPdf]);
  assert.deepEqual(rewound.trashed, [createdDocx]);
  assert.equal(await readFile(existingPdf, "utf8"), "ORIGINAL_PDF_BYTES");
  assert.equal(existsSync(createdDocx), false);
});
