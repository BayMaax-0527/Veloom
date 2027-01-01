import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { getNativePermissionKey } from "../apps/desktop/src/AcpInteractions.js";
import {
  canonicalPathForContainment,
  classifyToolScope,
  filterSafeUserPermissionOptions,
  selectSafeAutoAllowOption,
} from "../apps/desktop/src/AcpScopePolicy.js";
import { createAcpToolCallTracker } from "../apps/desktop/src/AcpToolCallTracker.js";
import {
  applyProviderScopeLaunchPolicy,
  buildOpenCodeV2PermissionRules,
} from "../apps/desktop/src/ProviderScopeAdapter.js";
import { evaluateVeloomHardDeny } from "../apps/desktop/src/VeloomHardDenyGuard.js";
import { attachClientFsBrokerage } from "../packages/acp-gateway/src/ClientBrokerage.js";

async function makeTempDir(prefix: string): Promise<string> {
  const base = await realpath(tmpdir()).catch(() => tmpdir());
  return mkdtemp(join(base, prefix));
}

test("AcpScopePolicy blocks symlink escape outside workspace and fails closed on unknown paths", {
  skip: process.platform === "win32",
}, async () => {
  const root = await makeTempDir("veloom-scope-proj-");
  const outside = await makeTempDir("veloom-scope-outside-");
  const trusted = await makeTempDir("veloom-scope-trusted-");
  try {
    const secretFile = join(outside, "secret.txt");
    await writeFile(secretFile, "outside", "utf8");
    const linkInside = join(root, "escape-link.txt");
    await symlink(secretFile, linkInside);

    const escaped = classifyToolScope({
      kind: "read",
      changedPaths: [linkInside],
      projectRoot: root,
    });
    assert.equal(escaped.scope, "outside_workspace");
    assert.ok(escaped.outsidePaths.length >= 1);

    const insideFile = join(root, "notes.md");
    await writeFile(insideFile, "ok", "utf8");
    assert.equal(
      classifyToolScope({ kind: "read", changedPaths: [insideFile], projectRoot: root }).scope,
      "in_workspace_read"
    );
    assert.equal(
      classifyToolScope({ kind: "edit", changedPaths: [insideFile], projectRoot: root }).scope,
      "in_workspace_write"
    );

    const trustedFile = join(trusted, "ref.md");
    await writeFile(trustedFile, "ref", "utf8");
    assert.equal(
      classifyToolScope({
        kind: "read",
        changedPaths: [trustedFile],
        projectRoot: root,
        trustedExternalReadDirs: [trusted],
      }).scope,
      "trusted_external_read"
    );

    assert.equal(
      classifyToolScope({ kind: "read", changedPaths: "unknown", projectRoot: root }).scope,
      "unknown"
    );
    assert.equal(
      classifyToolScope({ kind: "execute", changedPaths: [insideFile], projectRoot: root }).scope,
      "execute"
    );

    const canonical = canonicalPathForContainment(linkInside);
    assert.equal(canonical, await realpath(secretFile));
  } finally {
    await moveToSystemTrash(root).catch(() => {});
    await moveToSystemTrash(outside).catch(() => {});
    await moveToSystemTrash(trusted).catch(() => {});
  }
});

test("Redline 4: host auto-allow only selects allow_once and filters unsafe allow_always options", () => {
  const options = [
    { optionId: "always", name: "Always allow", kind: "allow_always" as const },
    { optionId: "once", name: "Allow once", kind: "allow_once" as const },
    { optionId: "reject", name: "Reject", kind: "reject_once" as const },
  ];
  assert.equal(selectSafeAutoAllowOption(options)?.optionId, "once");
  assert.equal(selectSafeAutoAllowOption([options[0]!, options[2]!]), undefined);

  const filteredExternal = filterSafeUserPermissionOptions(options, false);
  assert.equal(
    filteredExternal.some((o) => o.kind === "allow_always"),
    false
  );
  assert.equal(
    filteredExternal.some((o) => o.kind === "allow_once"),
    true
  );
});

test("AcpToolCallTracker recovers path from earlier tool_call when permission request arrives with rawInput: {}", () => {
  const tracker = createAcpToolCallTracker();
  tracker.observe(
    {
      sessionId: "sess-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc-99",
        title: "Read external file",
        kind: "read",
        locations: [{ path: "/Users/example/outside/repo/README.md" }],
        rawInput: { filePath: "/Users/example/outside/repo/README.md" },
      },
    },
    "sess-1"
  );

  const enriched = tracker.enrichPermissionRequest({
    sessionId: "sess-1",
    toolCall: {
      toolCallId: "tc-99",
      title: "external_directory",
      kind: "other",
      rawInput: {},
    },
    options: [
      { optionId: "once", name: "Allow once", kind: "allow_once" },
      { optionId: "reject", name: "Reject", kind: "reject_once" },
    ],
  });

  assert.notEqual(enriched.changedPaths, "unknown");
  assert.ok(
    Array.isArray(enriched.changedPaths) &&
      enriched.changedPaths.includes("/Users/example/outside/repo/README.md")
  );
});

test("Redlines 2 & 3: VeloomHardDenyGuard blocks dataDir, credentials, Veloom self-UI shell control, and CUA kill-switch bypass", async () => {
  const root = await makeTempDir("veloom-deny-proj-");
  const dataDir = await makeTempDir("veloom-deny-data-");
  try {
    await mkdir(join(dataDir, "file-snapshots"), { recursive: true });
    const dbFile = join(dataDir, "veloom.sqlite");
    await writeFile(dbFile, "sqlite", "utf8");
    const envFile = join(root, ".env");
    const envExample = join(root, ".env.example");
    await writeFile(envFile, "SECRET=1", "utf8");
    await writeFile(envExample, "SECRET=", "utf8");
    for (const example of [join(dataDir, ".env.example"), join(root, ".env.production", ".env.example")]) {
      assert.ok(
        evaluateVeloomHardDeny({ kind: "read", changedPaths: [example], projectRoot: root, dataDir }).deny
      );
    }
    assert.ok(
      evaluateVeloomHardDeny({
        kind: "read",
        changedPaths: [envExample],
        protectedFilePatterns: [".env.example"],
        projectRoot: root,
      }).deny
    );

    assert.equal(
      evaluateVeloomHardDeny({
        kind: "read",
        changedPaths: [dbFile],
        projectRoot: root,
        dataDir,
      }).deny,
      true
    );
    assert.equal(
      evaluateVeloomHardDeny({
        kind: "read",
        changedPaths: [envFile],
        projectRoot: root,
        dataDir,
      }).deny,
      true
    );
    assert.equal(
      evaluateVeloomHardDeny({
        kind: "read",
        changedPaths: [envExample],
        projectRoot: root,
        dataDir,
      }).deny,
      false
    );

    const checkCommand = (commandText: string, stopped: boolean) =>
      evaluateVeloomHardDeny({
        kind: "execute",
        commandText,
        projectRoot: root,
        dataDir,
        cuaKillSwitchTripped: stopped,
      }).deny;
    assert.equal(checkCommand("grep Accessibility docs/Veloom.md", false), false);
    for (const command of [
      "cat docs/Accessibility.md",
      "wc -l docs/Accessibility.md",
      'rg "AXUIElement" docs/Veloom.md | head -n 2',
      '/usr/bin/grep -i "System Events" docs/Veloom.md',
    ]) {
      assert.equal(checkCommand(command, true), false, command);
    }
    assert.equal(checkCommand("cat docs/Accessibility.md && cliclick c:10,10", true), true);
    assert.equal(checkCommand('grep "$(osascript -e test)" data.txt', true), true);
    assert.equal(checkCommand("rg --pre=osascript foo docs", true), true);
    assert.equal(checkCommand("cat .env", true), true);

    // Redline 3: shell GUI automation targeting Veloom window
    assert.equal(
      evaluateVeloomHardDeny({
        kind: "execute",
        commandText: 'osascript -e \'tell application "System Events" to click process "Veloom"\'',
        projectRoot: root,
        dataDir,
      }).deny,
      true
    );

    // Redline 3: CUA kill-switch tripped blocks desktop automation commands
    assert.equal(
      evaluateVeloomHardDeny({
        kind: "execute",
        commandText: "cliclick c:200,300",
        projectRoot: root,
        dataDir,
        cuaKillSwitchTripped: true,
      }).deny,
      true
    );
  } finally {
    await moveToSystemTrash(root).catch(() => {});
    await moveToSystemTrash(dataDir).catch(() => {});
  }
});

test("ProviderScopeAdapter enforces OpenCode v2 external_directory:ask, hard denies last, strips --yolo, and sets PWD", async () => {
  const root = await makeTempDir("veloom-provider-proj-");
  const dataDir = await makeTempDir("veloom-provider-data-");
  try {
    const rules = buildOpenCodeV2PermissionRules({
      dataDir,
      trustedExternalReadDirs: [],
      protectedFilePatterns: [],
    });
    assert.equal(rules[0]?.action, "external_directory");
    assert.equal(rules[0]?.effect, "ask");
    const templateRule = rules.findIndex((r) => r.resource === "*.env.example" && r.effect === "allow");
    assert.ok(templateRule >= 0);
    assert.ok(
      rules.some(
        (r, i) =>
          i > templateRule &&
          r.effect === "deny" &&
          r.resource.replaceAll("\\", "/").includes(dataDir.replaceAll("\\", "/"))
      )
    );
    assert.ok(rules.some((r, i) => i > templateRule && r.effect === "deny" && r.resource.includes(".ssh")));

    const launch = applyProviderScopeLaunchPolicy({
      providerId: "opencode",
      cliVersion: "2.5.1",
      args: ["acp", "--yolo", "--dangerously-skip-permissions"],
      env: { PWD: "/Users/other/repo", OLDPWD: "/Users/other/repo" },
      projectPath: root,
      dataDir,
      policy: { trustedExternalReadDirs: [], protectedFilePatterns: [] },
    });
    assert.equal(launch.args.includes("--yolo"), false);
    assert.equal(launch.args.includes("--dangerously-skip-permissions"), false);
    assert.equal(launch.env.PWD, root);
    assert.equal(launch.env.OLDPWD, root);
    const parsedConfig = JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT ?? "{}") as {
      permissions?: Array<{ action: string; effect: string }>;
    };
    assert.ok(Array.isArray(parsedConfig.permissions) && parsedConfig.permissions.length >= 2);
    assert.equal(parsedConfig.permissions[0]?.action, "external_directory");
    assert.equal(parsedConfig.permissions[0]?.effect, "ask");
  } finally {
    await moveToSystemTrash(root).catch(() => {});
    await moveToSystemTrash(dataDir).catch(() => {});
  }
});

test("ClientBrokerage intercepts ACP client readTextFile / writeTextFile requests via host broker", async () => {
  const seen: string[] = [];
  const registered = new Map<string, (ctx: { params: unknown }) => Promise<unknown>>();
  const fakeBuilder = {
    onRequest(method: string, handler: (ctx: { params: unknown }) => Promise<unknown>) {
      registered.set(method, handler);
      return fakeBuilder;
    },
  };
  attachClientFsBrokerage(
    fakeBuilder as unknown as Parameters<typeof attachClientFsBrokerage>[0],
    {
      readTextFile: async (req) => {
        seen.push(`read:${req.path}`);
        return { content: "brokered" };
      },
      writeTextFile: async (req) => {
        seen.push(`write:${req.path}`);
        return {};
      },
    },
    () => undefined
  );
  const readHandler = registered.get("fs/read_text_file");
  const writeHandler = registered.get("fs/write_text_file");
  assert.ok(readHandler && writeHandler);
  const readRes = (await readHandler({ params: { sessionId: "s1", path: "/ws/a.txt" } })) as {
    content: string;
  };
  assert.equal(readRes.content, "brokered");
  await writeHandler({ params: { sessionId: "s1", path: "/ws/b.txt", content: "hello" } });
  assert.deepEqual(seen, ["read:/ws/a.txt", "write:/ws/b.txt"]);
});

test("remembered native edits identify the resolved diff target even with identical tool summaries", () => {
  const request = {
    sessionId: "s",
    toolCall: { kind: "edit" as const, toolCallId: "e", title: "Edit file" },
    options: [],
  };
  const key = (file: string) => getNativePermissionKey(request, [file], process.cwd());
  assert.ok(key("a.md"));
  assert.equal(key("a.md"), key(join(process.cwd(), "a.md")));
  assert.notEqual(key("a.md"), key("b.md"));
  assert.equal(getNativePermissionKey(request, "unknown", process.cwd()), null);
});
