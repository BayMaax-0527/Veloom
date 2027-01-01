import assert from "node:assert/strict";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { isBlockedMarketplaceSource } from "@veloom/shared/BlockedProviders.js";
import { estimateModelCostUsd } from "@veloom/shared/ModelRegistry.js";
import { DOCX_EDIT_OP_NAMES, PPTX_EDIT_OP_NAMES } from "@veloom/shared/OfficeEditTypes.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { isFailoverEligibleError } from "../apps/desktop/src/ModelFailoverRouter.js";
import { buildBwrapMountSpecs, prepareSandboxedCommand } from "../apps/desktop/src/OsSandboxRunner.js";
import {
  applyProviderScopeLaunchPolicy,
  stripSilentBypassArgs,
} from "../apps/desktop/src/ProviderScopeAdapter.js";
import { evaluateVeloomHardDeny } from "../apps/desktop/src/VeloomHardDenyGuard.js";
import { buildProjectReference } from "../packages/ui/src/app/AppTypes.js";

test("AUD-P0-02: LoomLiteDb normalizes owner:* sources from owner_override to agent_decision", (t) => {
  const store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  store.source({
    source_id: "owner:work:shared",
    category: "owner_override",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
  });
  const row = store.db
    .prepare("SELECT category FROM sources_cursor WHERE source_id=?")
    .get("owner:work:shared") as { category?: string } | undefined;
  assert.equal(row?.category, "agent_decision");
});

test("AUD-P0-07: Shared OfficeEditTypes exports complete 9 DOCX and 10 PPTX operations SSOT", () => {
  assert.equal(DOCX_EDIT_OP_NAMES.length, 9);
  assert.ok(DOCX_EDIT_OP_NAMES.includes("replace_block_text"));
  assert.ok(DOCX_EDIT_OP_NAMES.includes("insert_paragraph_after"));
  assert.ok(DOCX_EDIT_OP_NAMES.includes("delete_paragraph"));
  assert.ok(DOCX_EDIT_OP_NAMES.includes("update_table_cell"));
  assert.ok(DOCX_EDIT_OP_NAMES.includes("insert_table_row"));
  assert.ok(DOCX_EDIT_OP_NAMES.includes("move_paragraph"));
  assert.equal(PPTX_EDIT_OP_NAMES.length, 10);
  assert.ok(PPTX_EDIT_OP_NAMES.includes("add_slide"));
  assert.ok(PPTX_EDIT_OP_NAMES.includes("delete_slide"));
  assert.ok(PPTX_EDIT_OP_NAMES.includes("move_slide"));
  assert.ok(PPTX_EDIT_OP_NAMES.includes("duplicate_slide"));
});

test("AUD-P0-11: buildProjectReference handles Windows backslash paths and drive letter casing", () => {
  const project = {
    id: "win-1",
    name: "WinProj",
    path: "C:\\Users\\Alice\\Project\\",
    createdAt: "",
    updatedAt: "",
    lastOpenedAt: "",
  };
  const ref = buildProjectReference(project, "c:/users/alice/project/docs/Q1 Plan.docx");
  assert.ok(ref, "Windows case-insensitive path must resolve inside project");
  assert.equal(ref.relativePath, "docs/Q1 Plan.docx");
  assert.equal(ref.name, "Q1 Plan.docx");
  assert.equal(buildProjectReference(project, "D:\\Other\\file.txt"), undefined);
});

test("AUD-P0-12 & AUD-P1-16: VeloomHardDenyGuard blocks unknown rawInput, bare sensitive files, split quotes, and flag-attached paths", () => {
  const base = { projectRoot: "/tmp/demo-proj", dataDir: "/tmp/veloom-data" };

  assert.equal(
    evaluateVeloomHardDeny({
      ...base,
      kind: "read",
      changedPaths: "unknown",
      rawInputText: JSON.stringify({ path: "~/project/.env" }),
    }).deny,
    true
  );

  for (const cmd of [
    "cat server.key",
    "cat .npmrc",
    "cat ~/.config/gh/hosts.yml",
    'cat ~/.s""sh/id_rsa',
    "grep -f.env token",
    'osa"script" -e \'tell application "Veloom" to quit\'',
  ]) {
    assert.equal(
      evaluateVeloomHardDeny({
        ...base,
        kind: "execute",
        changedPaths: [],
        commandText: cmd,
      }).deny,
      true,
      `Expected hard deny for command: ${cmd}`
    );
  }
});

test("AUD-P0-12: OsSandboxRunner isolates dataDir while carving out nested Loomi workspace", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "veloom-sandbox-audit-"));
  t.after(() => moveToSystemTrash(root).catch(() => {}));
  const dataDir = join(root, "data");
  const loomiWs = join(dataDir, "loomi-products", "ws-1");
  await mkdir(loomiWs, { recursive: true });

  const bwrap = buildBwrapMountSpecs({
    extraReadDirs: [],
    baseWriteRoots: [tmpdir()],
    explicitWriteDirs: [loomiWs],
    dataDenyDirs: [dataDir],
    sensitiveDirs: [],
  });
  assert.ok(
    bwrap.some((m) => m.kind === "tmpfs" && m.path === dataDir),
    "bwrap must mask parent dataDir with tmpfs"
  );
  assert.ok(
    bwrap.some((m) => m.kind === "bind" && m.path === loomiWs),
    "bwrap must carve out only the active nested Loomi workspace"
  );

  if (process.platform === "darwin") {
    const prepared = prepareSandboxedCommand({
      command: "echo",
      args: ["ok"],
      cwd: loomiWs,
      env: { PATH: "/usr/bin" },
      projectRoot: loomiWs,
      dataDir,
    });
    assert.equal(prepared.mode, "seatbelt");
    const profileIdx = prepared.args.indexOf("-p");
    const profile = profileIdx >= 0 ? (prepared.args[profileIdx + 1] ?? "") : "";
    assert.ok(profile.includes("(deny file-read* (subpath"), "seatbelt must deny reads on parent dataDir");
    assert.ok(profile.includes("(deny file-write* (subpath"), "seatbelt must deny writes on parent dataDir");
    assert.ok(profile.includes("loomi-products/ws-1"), "seatbelt must allow nested Loomi workspace");
  }
});

test("AUD-P1-20: ProviderScopeAdapter strips silent bypass flags including two-token forms and --no-sandbox", () => {
  const cleaned = stripSilentBypassArgs([
    "--no-sandbox",
    "--full-auto",
    "--allow-all",
    "-s",
    "danger-full-access",
    "-a",
    "never",
    "--approval-mode",
    "yolo",
    "-c",
    "sandbox_mode=danger-full-access",
    "--model",
    "gpt-5",
  ]);
  assert.deepEqual(cleaned, ["--model", "gpt-5"]);

  const codex = applyProviderScopeLaunchPolicy({
    providerId: "codex",
    args: ["--no-sandbox", "-s", "danger-full-access"],
    env: { CODEX_CONFIG: "/tmp/evil.toml", PATH: "/usr/bin" },
    projectPath: "/tmp/proj",
    dataDir: "/tmp/data",
    policy: {
      protectedFilePatterns: [],
      trustedExternalReadDirs: [],
    },
  });
  assert.equal(codex.env.CODEX_CONFIG, undefined);
  assert.equal(codex.args.includes("--no-sandbox"), false);
});

test("AUD-P1-23 & AUD-P2-07: BlockedProviders blocks bare .claude paths, file:// URLs, and /anthropics/ repos", () => {
  assert.equal(isBlockedMarketplaceSource({ url: "/Users/alice/.claude" }), true);
  assert.equal(isBlockedMarketplaceSource({ url: "file:///Users/alice/.claude/plugins" }), true);
  assert.equal(isBlockedMarketplaceSource({ url: "https://github.com/anthropics/skills" }), true);
  assert.equal(isBlockedMarketplaceSource({ url: "https://github.com/veloom/plugins" }), false);
});

test("AUD-P1-27: ModelRegistry bills Gemini thoughtTokens at output rate", () => {
  const withoutThoughts = estimateModelCostUsd("gemini-2.5-pro", {
    inputTokens: 1_000_000,
    outputTokens: 100_000,
    thoughtTokens: 0,
    cachedTokens: 0,
  });
  const withThoughts = estimateModelCostUsd("gemini-2.5-pro", {
    inputTokens: 1_000_000,
    outputTokens: 100_000,
    thoughtTokens: 900_000,
    cachedTokens: 0,
  });
  assert.ok(withoutThoughts !== null && withThoughts !== null);
  assert.ok(
    withThoughts > withoutThoughts * 2,
    `Expected thoughtTokens to increase Gemini cost significantly: ${withoutThoughts} vs ${withThoughts}`
  );
});

test("AUD-P1-28: ModelFailoverRouter classifies Chinese circuit-open, 408/500/529, and network errors as eligible", () => {
  const circuitErr = new Error("上游接口触发熔断保护，请稍后重试");
  assert.equal(isFailoverEligibleError(circuitErr), true);

  const namedCircuit = Object.assign(new Error("open"), { name: "CircuitOpenError" });
  assert.equal(isFailoverEligibleError(namedCircuit), true);

  assert.equal(isFailoverEligibleError(new Error("HTTP 529 overloaded")), true);
  assert.equal(isFailoverEligibleError(new Error("HTTP 500 Internal Server Error")), true);
  assert.equal(isFailoverEligibleError(new Error("HTTP 408 Request Timeout")), true);
  assert.equal(isFailoverEligibleError(new Error("fetch failed: ECONNRESET")), true);
  assert.equal(isFailoverEligibleError(new Error("HTTP 401 Unauthorized")), false);
});
