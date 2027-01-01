import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { BoundedLruSet } from "../packages/shared/src/LlmResilience.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import type { PromptAttachment } from "../packages/shared/src/Types.js";

// Lightweight Electron shim so desktop IPC & prompt builder modules run cleanly under Node --test.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "electron") {
      return { shortCircuit: true, url: "data:text/javascript,export default {};" };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "data:text/javascript,export default {};") {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          export const app = { getPath: () => process.env.TEMP || process.env.TMPDIR || "/tmp", isPackaged: false };
          export const shell = { trashItem: async () => {}, openPath: async () => "", showItemInFolder: () => {} };
          export const dialog = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true, filePath: "" }) };
          export const ipcMain = { handle: () => {} };
          export const ipcRenderer = { invoke: async () => {}, on: () => {}, off: () => {}, removeListener: () => {} };
          export const contextBridge = { exposeInMainWorld: () => {} };
          export const webUtils = { getPathForFile: () => "" };
          export const protocol = { handle: () => {}, registerSchemesAsPrivileged: () => {} };
          export const Menu = { buildFromTemplate: () => ({}) };
          export const Tray = class {};
          export const clipboard = { readText: () => "", writeText: () => {} };
          export const powerMonitor = { on: () => {} };
          export const net = { fetch: globalThis.fetch };
          export const screen = { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }) };
          export const nativeImage = { createFromBuffer: () => ({ isEmpty: () => true }) };
          export const BrowserWindow = class {};
          export const nativeTheme = { shouldUseDarkColors: false, on: () => {} };
          export const safeStorage = { isEncryptionAvailable: () => false };
          export const session = { fromPartition: () => ({}), defaultSession: { resolveProxy: async () => "DIRECT" } };
          export const Notification = class {};
          export const globalShortcut = { register: () => false, unregisterAll: () => {} };
          export default { app, shell, dialog, ipcMain, ipcRenderer, contextBridge, webUtils, protocol, Menu, Tray, clipboard, powerMonitor, net, screen, nativeImage, BrowserWindow, nativeTheme, safeStorage, session, Notification, globalShortcut };
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const {
  inspectHostPathsForChat,
  isChatImageBase64WithinLimit,
  MAX_CHAT_IMAGE_BASE64_LENGTH,
  MAX_CHAT_IMAGE_BYTES,
  revokeTemporaryAttachmentPaths,
  splitChatImagePayloads,
} = await import("../apps/desktop/src/ChatAttachments.js");
const { bindDocumentScopes, restoreChatImageAttachments } = await import(
  "../apps/desktop/src/ChatImageHistory.js"
);
const { OFFICE_FOUNDATIONS_IPC_SCHEMAS } = await import("../apps/desktop/src/IpcOfficeFoundationsSchemas.js");
const { DEFAULT_IPC_ARGS_SCHEMAS } = await import("../apps/desktop/src/IpcSchemas.js");
const { revokeSelectedFiles, selectFiles } = await import("../apps/desktop/src/LoomiFiles.js");
const { buildPromptBlocks } = await import("../apps/desktop/src/MainPromptBuilder.js");
const { collectSessionAuthorizedPaths } = await import("../apps/desktop/src/MainTurnHelpers.js");

// Minimal valid 1x1 PNG (red pixel) and a distinct 1x1 PNG (black pixel) for redaction tests
const ORIGINAL_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);
const REDACTED_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

test("revokeTemporaryAttachmentPaths removes raw, resolved, symlink/realpath, and trashed-path entries from both LRU sets", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "veloom-wave2-revoke-"));
  try {
    const fileA = join(dir, "secret-id-card.png");
    const fileB = join(dir, "external-contract.png");
    const keepFile = join(dir, "keep-me.png");
    const linkToA = join(dir, "alias-id.png");
    await writeFile(fileA, ORIGINAL_PNG_BYTES);
    await writeFile(fileB, ORIGINAL_PNG_BYTES);
    await writeFile(keepFile, ORIGINAL_PNG_BYTES);
    try {
      await symlink(fileA, linkToA);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
        t.skip("symlink requires elevation on Windows");
        return;
      }
      throw err;
    }

    const realA = await realpath(fileA);
    const realB = await realpath(fileB);
    const realKeep = await realpath(keepFile);

    const authorizedChatLocalPaths = new BoundedLruSet<string>(16);
    const selectedExternalPaths = new BoundedLruSet<string>(16);
    authorizedChatLocalPaths.add(realA);
    authorizedChatLocalPaths.add(realKeep);
    selectedExternalPaths.add(fileB);
    selectedExternalPaths.add(realA);

    // Revoke via symlink path + raw external path + unknown path + duplicate
    const revoked = await revokeTemporaryAttachmentPaths(
      [linkToA, fileB, join(dir, "non-existent.png"), linkToA],
      authorizedChatLocalPaths,
      selectedExternalPaths
    );
    assert.equal(revoked, 3, "Should remove realA from both sets and fileB from external set");
    assert.equal(authorizedChatLocalPaths.has(realA), false);
    assert.equal(selectedExternalPaths.has(realA), false);
    assert.equal(selectedExternalPaths.has(fileB), false);
    assert.equal(selectedExternalPaths.has(realB), false);
    assert.equal(authorizedChatLocalPaths.has(realKeep), true, "Unrelated path must remain authorized");

    // Re-revoking unknown or already-revoked paths is a safe no-op
    const revokedAgain = await revokeTemporaryAttachmentPaths(
      [fileA, "/definitely/not/present/file.png"],
      authorizedChatLocalPaths,
      selectedExternalPaths
    );
    assert.equal(revokedAgain, 0);

    // Even if the file was already trashed before revoke is called, parent realpath matching still prunes it
    const ephemeral = join(dir, "trashed-before-revoke.png");
    await writeFile(ephemeral, ORIGINAL_PNG_BYTES);
    const realEphemeral = await realpath(ephemeral);
    authorizedChatLocalPaths.add(realEphemeral);
    await moveToSystemTrash(ephemeral);

    const revokedAfterTrash = await revokeTemporaryAttachmentPaths(
      [ephemeral],
      authorizedChatLocalPaths,
      selectedExternalPaths
    );
    assert.equal(revokedAfterTrash, 1);
    assert.equal(authorizedChatLocalPaths.has(realEphemeral), false);

    // LoomiFiles per-window selection map also revokes cleanly
    const mockSender = {};
    selectFiles(mockSender, [fileB, keepFile]);
    const removedLoomi = await revokeSelectedFiles(mockSender, [realB]);
    assert.equal(removedLoomi, 1);
    assert.equal(await revokeSelectedFiles(mockSender, [fileB]), 0);
  } finally {
    await moveToSystemTrash(dir);
  }
});

test("veloom:chat:revokeTempAttachmentPaths Zod schema enforces strict bounds", () => {
  const channel = "veloom:chat:revokeTempAttachmentPaths";
  const schema = DEFAULT_IPC_ARGS_SCHEMAS[channel];
  assert.ok(schema, `Missing schema for ${channel}`);
  assert.equal(schema, OFFICE_FOUNDATIONS_IPC_SCHEMAS[channel]);

  // Valid
  assert.equal(schema.safeParse([[]]).success, true);
  assert.equal(schema.safeParse([["/tmp/a.png", "/tmp/b.png"]]).success, true);
  assert.equal(schema.safeParse([Array.from({ length: 32 }, (_, i) => `/tmp/img-${i}.png`)]).success, true);

  // Invalid
  assert.equal(schema.safeParse([]).success, false, "Missing tuple arg must fail");
  assert.equal(schema.safeParse([null]).success, false, "Non-array must fail");
  assert.equal(schema.safeParse([[""]]).success, false, "Empty path string must fail");
  assert.equal(
    schema.safeParse([["/".repeat(4097)]]).success,
    false,
    "Path longer than 4096 chars must fail"
  );
  assert.equal(
    schema.safeParse([Array.from({ length: 33 }, (_, i) => `/tmp/img-${i}.png`)]).success,
    false,
    "More than 32 paths must fail"
  );
  assert.equal(schema.safeParse([["/tmp/a.png"], "extra"]).success, false, "Extra tuple arg must fail");
});

test("redacted in-memory image attachment leaks zero disk paths and performs zero disk reads across Direct/ACP pipelines", async () => {
  const base = await mkdtemp(join(tmpdir(), "veloom-wave2-redacted-"));
  const projectRoot = join(base, "project");
  const secretDir = join(base, "external-secrets");
  try {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(projectRoot, { recursive: true });
    await mkdir(secretDir, { recursive: true });

    const originalSecretPath = join(secretDir, "unredacted-passport.png");
    await writeFile(originalSecretPath, ORIGINAL_PNG_BYTES);
    const realSecretPath = await realpath(originalSecretPath);

    // Step 1: User drags original local image into composer -> inspectHostPathsForChat authorizes realSecretPath
    const authorizedChatLocalPaths = new BoundedLruSet<string>(32);
    const selectedExternalPaths = new BoundedLruSet<string>(32);
    const intake = await inspectHostPathsForChat({
      rawPaths: [originalSecretPath],
      projectRoot,
      authorizedLocalPaths: authorizedChatLocalPaths,
    });
    assert.equal(intake.attachments.length, 1);
    assert.equal(authorizedChatLocalPaths.has(realSecretPath), true);

    // Step 2: User redacts image in Mode B -> frontend replaces dataBase64, clears path/relativePath/documentRef/fileIdentity,
    // and invokes revokeTempAttachmentPaths([oldPath])
    const revokedCount = await revokeTemporaryAttachmentPaths(
      [intake.attachments[0]!.path!],
      authorizedChatLocalPaths,
      selectedExternalPaths
    );
    assert.equal(revokedCount, 1);
    assert.equal(authorizedChatLocalPaths.has(realSecretPath), false);

    const redactedAttachment: PromptAttachment = {
      id: intake.attachments[0]!.id,
      kind: "image",
      name: "unredacted-passport.png",
      mimeType: "image/png",
      size: Buffer.from(REDACTED_PNG_BASE64, "base64").byteLength,
      dataBase64: REDACTED_PNG_BASE64,
      path: undefined,
      relativePath: undefined,
      documentRef: undefined,
      fileIdentity: undefined,
    };

    // Spy assertInsideProject must NEVER be called for path-disconnected redacted image
    let diskProbeCount = 0;
    const strictAccess = {
      projectRoot,
      authorizedLocalPaths: authorizedChatLocalPaths,
      assertInsideProject: async () => {
        diskProbeCount += 1;
        throw new Error("Should never probe disk for redacted in-memory image");
      },
    };

    // Step 3: restoreChatImageAttachments preserves redacted bytes with zero disk reads
    const restored = await restoreChatImageAttachments([redactedAttachment], strictAccess);
    assert.equal(diskProbeCount, 0);
    assert.equal(restored.length, 1);
    assert.equal(restored[0]!.dataBase64, REDACTED_PNG_BASE64);
    assert.equal(restored[0]!.path, undefined);

    // Step 4: bindDocumentScopes and collectSessionAuthorizedPaths grant ZERO local paths (ACP CLI cannot read disk original)
    const scopes = await bindDocumentScopes(restored, strictAccess);
    assert.equal(scopes.size, 0);
    assert.equal(diskProbeCount, 0);

    const mockRt = {
      dataDir: join(base, "data"),
      authorizedChatLocalPaths,
      configStore: {
        getPermissionPolicy: async () => ({ protectedFilePatterns: [] }),
      },
    } as unknown as import("../apps/desktop/src/MainRuntime.js").MainRuntime;

    const sessionAuthPaths = collectSessionAuthorizedPaths(mockRt, restored, [], () => []);
    assert.equal(sessionAuthPaths.size, 0);

    // Step 5: buildPromptBlocks emits ONLY redacted bytes and ZERO local disk paths
    const blocks = await buildPromptBlocks(mockRt, {
      text: "请分析脱敏后的图片",
      attachments: restored,
      projectRoot,
      authorizedLocalPaths: sessionAuthPaths,
      assertInsideProject: strictAccess.assertInsideProject,
    });
    assert.equal(diskProbeCount, 0);
    const serialized = JSON.stringify(blocks);
    assert.ok(!serialized.includes(originalSecretPath), "Original raw path must not appear in prompt blocks");
    assert.ok(!serialized.includes(realSecretPath), "Original realpath must not appear in prompt blocks");
    assert.ok(!serialized.includes('"path"'), "Redacted image metadata must omit path key completely");

    const imageBlocks = blocks.filter((b) => b.type === "image");
    assert.equal(imageBlocks.length, 1);
    assert.equal((imageBlocks[0] as { data: string }).data, REDACTED_PNG_BASE64);

    // Whitespace-only path is also safely ignored without disk probe or path leak
    const wsPathAttachment: PromptAttachment = {
      ...redactedAttachment,
      id: "img-ws-path",
      path: "   ",
    };
    const wsBlocks = await buildPromptBlocks(mockRt, {
      text: "check whitespace path",
      attachments: [wsPathAttachment],
      projectRoot,
      authorizedLocalPaths: new Set(),
      assertInsideProject: strictAccess.assertInsideProject,
    });
    assert.equal(diskProbeCount, 0);
    assert.ok(!JSON.stringify(wsBlocks).includes('"path"'));
  } finally {
    await moveToSystemTrash(base);
  }
});

test("MAX_CHAT_IMAGE_BYTES (15 MB) is enforced across limit helper, splitChatImagePayloads, restoreChatImageAttachments & buildPromptBlocks", async () => {
  assert.equal(MAX_CHAT_IMAGE_BYTES, 15 * 1024 * 1024);
  assert.equal(isChatImageBase64WithinLimit(""), false);
  assert.equal(isChatImageBase64WithinLimit(REDACTED_PNG_BASE64), true);

  const exactLimitBase64 = "A".repeat(MAX_CHAT_IMAGE_BASE64_LENGTH);
  const overLimitBase64 = "A".repeat(MAX_CHAT_IMAGE_BASE64_LENGTH + 4);
  assert.equal(isChatImageBase64WithinLimit(exactLimitBase64), true);
  assert.equal(isChatImageBase64WithinLimit(overLimitBase64), false);

  const oversizedAttachment: PromptAttachment = {
    id: "img-oversize",
    kind: "image",
    name: "huge.png",
    mimeType: "image/png",
    dataBase64: overLimitBase64,
  };

  assert.throws(() => splitChatImagePayloads([oversizedAttachment]), /15 MB/);

  const restored = await restoreChatImageAttachments([oversizedAttachment], {
    projectRoot: tmpdir(),
    authorizedLocalPaths: new Set(),
    assertInsideProject: async () => {
      throw new Error("Should not touch disk");
    },
  });
  assert.equal(restored[0]!.dataBase64, undefined, "Oversized image payload must be stripped on restore");

  const mockRt = {
    dataDir: tmpdir(),
    authorizedChatLocalPaths: new Set<string>(),
    configStore: { getPermissionPolicy: async () => ({ protectedFilePatterns: [] }) },
  } as unknown as import("../apps/desktop/src/MainRuntime.js").MainRuntime;

  const blocks = await buildPromptBlocks(mockRt, {
    text: "inspect huge image",
    attachments: [oversizedAttachment],
    projectRoot: tmpdir(),
    authorizedLocalPaths: new Set(),
    assertInsideProject: async () => {
      throw new Error("Should not touch disk");
    },
  });
  assert.equal(
    blocks.filter((b) => b.type === "image").length,
    0,
    "Oversized image must not emit an image content block"
  );
  assert.ok(
    blocks.some((b) => b.type === "text" && b.text.includes("15 MB")),
    "Oversized image should record 15 MB limit notice"
  );
});

test("ImageAnnotate.module.css enforces 100% opaque redaction fills (zero fill-opacity < 1) and defines live canvas & drag outline rules", async () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const cssPath = join(repoRoot, "packages/ui/src/components/ImageAnnotate.module.css");
  const cssText = await readFile(cssPath, "utf8");

  for (const selector of [".redactMosaicFill", ".redactDarkFill", ".redactLightFill"]) {
    const escaped = selector.replace(".", "\\.");
    const blockMatch = cssText.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
    assert.ok(blockMatch, `Missing CSS rule block for ${selector}`);
    const body = blockMatch[1]!;
    const opacityMatches = [...body.matchAll(/fill-opacity\s*:\s*([0-9.]+)/g)];
    assert.ok(opacityMatches.length > 0, `Missing fill-opacity declaration in ${selector}`);
    for (const match of opacityMatches) {
      assert.equal(
        Number(match[1]),
        1,
        `${selector} must enforce fill-opacity: 1 (found ${match[1]} — semi-transparent redactions leak underlying text)`
      );
    }
  }

  const canvasMatch = cssText.match(/\.redactCanvas\s*\{([^}]*)\}/);
  assert.ok(canvasMatch, "Missing .redactCanvas rule in ImageAnnotate.module.css");
  assert.match(canvasMatch[1]!, /position\s*:\s*absolute\b/);
  assert.match(canvasMatch[1]!, /inset\s*:\s*0\b/);
  assert.match(canvasMatch[1]!, /width\s*:\s*100%/);
  assert.match(canvasMatch[1]!, /height\s*:\s*100%/);
  assert.match(canvasMatch[1]!, /pointer-events\s*:\s*none\b/);

  const outlineMatch = cssText.match(/\.redactDragOutline\s*\{([^}]*)\}/);
  assert.ok(outlineMatch, "Missing .redactDragOutline rule in ImageAnnotate.module.css");
  assert.match(outlineMatch[1]!, /fill\s*:\s*none\b/);
  assert.match(outlineMatch[1]!, /stroke\s*:\s*var\(--vl-border-strong\)/);
  assert.match(outlineMatch[1]!, /stroke-dasharray\s*:\s*4\s+3\b/);
});

test("project preview citations join a new replication without a previous drop grant", async () => {
  const { currentReplicationInputs } = await import("../apps/desktop/src/ReplicationPrompt.js");
  const projectRoot = await realpath(await mkdtemp(join(tmpdir(), "veloom-preview-inputs-")));
  try {
    const authorizedChatLocalPaths = new Set<string>();
    const rt = { authorizedChatLocalPaths } as Parameters<typeof collectSessionAuthorizedPaths>[0];
    for (const kind of ["pdf", "spreadsheet"] as const) {
      const name = kind === "pdf" ? "Notes.pdf" : "Book.xlsx";
      const path = join(projectRoot, name);
      await writeFile(path, "project preview");
      const item: PromptAttachment = {
        kind: "file",
        name,
        id: name,
        path,
        docScope:
          kind === "pdf"
            ? { kind, startPage: 1, label: "1" }
            : { kind, sheet: "Data", range: "A1:B3", label: "Data!A1:B3" },
      };
      const references = [item];
      const scopes = await bindDocumentScopes(references, {
        projectRoot,
        authorizedLocalPaths: authorizedChatLocalPaths,
        assertInsideProject: async (file) => file,
      });
      const authorized = collectSessionAuthorizedPaths(rt, references, [], () => undefined, scopes);
      const selection = currentReplicationInputs(
        kind === "pdf" ? "/replicate" : "/replay",
        references,
        [],
        authorized
      );
      assert.deepEqual([...selection.values()], [item]);
      assert.equal(collectSessionAuthorizedPaths(rt, references, [], () => undefined, new Map()).size, 0);
      assert.equal(authorizedChatLocalPaths.size, 0);
    }
  } finally {
    await moveToSystemTrash(projectRoot);
  }
});
