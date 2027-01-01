import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  collectProviderRules,
  dedupeMentionPlugins,
  findProviderRule,
  normalizePluginDedupKey,
} from "../apps/desktop/src/ProviderMentionHelpers.js";
import { extractProviderConfigState } from "../packages/acp-gateway/src/Client.js";
import type { AvailableCommandItem, PromptAttachment, SkillInfo } from "../packages/shared/src/Types.js";
import {
  buildMentionOptions,
  buildSlashOptions,
  mergePromptAttachments,
  normalizeSlashCommandKey,
} from "../packages/ui/src/components/ComposerHelpers.js";

test("buildSlashOptions separates CLI built-in commands from skills and deduplicates Codex $/namespace variants", () => {
  const acpCommands: AvailableCommandItem[] = [
    { name: "plan", description: "Turn plan mode on." },
    { name: "mcp", description: "Show MCP servers", hint: "[reconnect]" },
    { name: "compact", description: "Compact conversation" },
    { name: "$impeccable", description: "Design frontend interfaces" },
    { name: "$pdf:pdf", description: "Read, create, inspect PDF files" },
    { name: "chrome-devtools", description: "Uses Chrome DevTools via MCP" },
  ];
  const localSkills: SkillInfo[] = [
    {
      name: "impeccable",
      description: "Local impeccable skill",
      path: "/skills/impeccable/SKILL.md",
      scope: "global",
    },
    { name: "pdf", description: "Local pdf skill", path: "/skills/pdf/SKILL.md", scope: "global" },
    {
      name: "veloom-extra",
      description: "Project skill",
      path: "/proj/.agents/skills/veloom-extra/SKILL.md",
      scope: "project",
    },
  ];

  assert.equal(normalizeSlashCommandKey("/$pdf:pdf"), "pdf");
  assert.equal(normalizeSlashCommandKey("$impeccable"), "impeccable");

  const options = buildSlashOptions("", acpCommands, localSkills, ["chrome-devtools"]);
  const names = options.map((o) => o.displayName);

  // Built-in commands appear first in CLI order, skills follow with zero duplicates
  assert.deepEqual(
    options.filter((o) => o.category === "command").map((o) => o.displayName),
    ["plan", "mcp", "compact", "side", "goal", "replicate", "replay"]
  );
  assert.equal(options.find((o) => o.displayName === "mcp")?.hint, "[reconnect]");

  const skillNames = options.filter((o) => o.category === "skill").map((o) => o.displayName);
  assert.deepEqual(skillNames, ["impeccable", "pdf", "chrome-devtools", "veloom-extra"]);
  assert.equal(names.filter((n) => n === "impeccable").length, 1);
  assert.equal(names.filter((n) => n === "pdf").length, 1);
  // Preserves Codex invocation token on deduped ACP skill
  assert.equal(options.find((o) => o.displayName === "impeccable")?.name, "$impeccable");
  assert.equal(options.find((o) => o.displayName === "pdf")?.name, "$pdf:pdf");

  // Preserve the existing command order and append the two Veloom replication commands.
  const standaloneBuiltins = buildSlashOptions("", [], [])
    .filter((o) => o.category === "command")
    .map((o) => o.displayName);
  assert.deepEqual(standaloneBuiltins, ["plan", "compact", "side", "goal", "replicate", "replay"]);
  const collision = buildSlashOptions(
    "replay",
    [{ name: "$replay", description: "native skill" }],
    [{ ...localSkills[0], name: "replay" }]
  );
  assert.deepEqual(
    collision.map(({ category, name }) => [category, name]),
    [["command", "replay"]]
  );
});

test("buildMentionOptions aggregates 5 groups cleanly and removes workspace files already listed as rules", () => {
  const options = buildMentionOptions("", {
    loom: [
      {
        id: "loom2:d1",
        kind: "loom_note",
        name: "Q3 规划",
        subtitle: "事项与项目",
        path: "/loom/docs/q3.md",
        relativePath: "docs/q3.md",
      },
    ],
    rules: [
      {
        id: "rule:agents",
        kind: "rule",
        name: "AGENTS.md",
        subtitle: "AGENTS.md",
        path: "/ws/AGENTS.md",
        relativePath: "AGENTS.md",
        sourceLabel: "工作区规则",
      },
    ],
    plugins: [
      {
        id: "plugin:agy:gmail",
        kind: "plugin",
        name: "Gmail",
        subtitle: "Read and send Gmail",
        pluginId: "agy:gmail",
        sourceLabel: "Antigravity 本机已装",
      },
    ],
    conversations: [
      {
        id: "conversation:s1",
        kind: "conversation",
        name: "昨日周会复盘",
        subtitle: "历史对话 · 2026-12-07",
        sessionId: "s1",
        sourceLabel: "历史对话",
      },
    ],
    files: [
      {
        id: "file:/ws/AGENTS.md",
        kind: "file",
        name: "AGENTS.md",
        subtitle: "AGENTS.md",
        path: "/ws/AGENTS.md",
        relativePath: "AGENTS.md",
      },
      {
        id: "file:/ws/README.md",
        kind: "file",
        name: "README.md",
        subtitle: "README.md",
        path: "/ws/README.md",
        relativePath: "README.md",
      },
    ],
  });

  assert.deepEqual(
    options.map((o) => `${o.kind}:${o.name}`),
    ["loom_note:Q3 规划", "rule:AGENTS.md", "plugin:Gmail", "conversation:昨日周会复盘", "file:README.md"]
  );

  // Deduplicating attachments across conversation / plugin / rule kinds
  const initial: PromptAttachment[] = [
    { id: "conversation:s1", kind: "conversation", name: "昨日周会复盘", sessionId: "s1" },
    { id: "plugin:agy:gmail", kind: "plugin", name: "Gmail", pluginId: "agy:gmail" },
  ];
  const merged = mergePromptAttachments(initial, [
    { id: "conversation:s1-dup", kind: "conversation", name: "昨日周会复盘", sessionId: "s1" },
    { id: "plugin:gmail-dup", kind: "plugin", name: "Gmail", pluginId: "agy:gmail" },
    { id: "rule:agents", kind: "rule", name: "AGENTS.md", path: "/ws/AGENTS.md" },
  ]);
  assert.equal(merged.added.length, 1);
  assert.equal(merged.nextAttachments.length, 3);
});

test("collectProviderRules isolates global rules by provider, deduplicates symlinks, and enforces rule path guard", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "veloom-mention-rules-"));
  const fakeHome = join(root, "home");
  const workspace = join(root, "workspace");
  try {
    await mkdir(join(fakeHome, ".gemini", "rules"), { recursive: true });
    await mkdir(join(fakeHome, ".codex"), { recursive: true });
    await mkdir(join(workspace, ".veloom", "rules"), { recursive: true });

    await writeFile(join(workspace, "AGENTS.md"), "# Workspace Rules\n", "utf8");
    await writeFile(join(workspace, ".veloom", "rules", "style.md"), "# Style\n", "utf8");
    await writeFile(join(fakeHome, ".gemini", "GEMINI.md"), "# Gemini Global\n", "utf8");
    try {
      await symlink(join(fakeHome, ".gemini", "GEMINI.md"), join(fakeHome, ".gemini", "AGENTS.md"));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
        t.skip("symlink requires elevation on Windows");
        return;
      }
      throw err;
    }
    await writeFile(join(fakeHome, ".codex", "AGENTS.md"), "# Codex Global\n", "utf8");

    const agyRules = await collectProviderRules("antigravity", workspace, fakeHome);
    assert.deepEqual(
      agyRules.map((r) => `${r.scope}:${r.name}`),
      ["workspace:AGENTS.md", "workspace:style.md", "provider:GEMINI.md"]
    );

    const codexRules = await collectProviderRules("codex", workspace, fakeHome);
    assert.deepEqual(
      codexRules.map((r) => `${r.scope}:${r.name}`),
      ["workspace:AGENTS.md", "workspace:style.md", "provider:AGENTS.md"]
    );

    assert.ok(findProviderRule(agyRules, join(fakeHome, ".gemini", "GEMINI.md")));
    assert.ok(findProviderRule(agyRules, join(workspace, "AGENTS.md")));
    assert.equal(findProviderRule(agyRules, join(fakeHome, ".codex", "AGENTS.md")), undefined);
    assert.equal(findProviderRule(agyRules, "/etc/passwd"), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("dedupeMentionPlugins collapses provider-native, Veloom, and MCP duplicates while preserving skills", () => {
  assert.equal(normalizePluginDedupKey("agy:chrome-devtools-plugin"), "chromedevtools");
  assert.equal(normalizePluginDedupKey("mcp:chrome-devtools-mcp"), "chromedevtools");

  const merged = dedupeMentionPlugins([
    {
      id: "plugin:agy:chrome-devtools-plugin",
      name: "chrome-devtools-plugin",
      displayName: "Chrome DevTools",
      description: "Browser debugging via Antigravity",
      sourceLabel: "Antigravity 本机已装",
      capabilities: ["skill", "mcp"],
      skillNames: ["chrome-devtools", "a11y-debugging"],
    },
    {
      id: "plugin:mcp:chrome-devtools-mcp",
      name: "chrome-devtools-mcp",
      displayName: "Chrome DevTools MCP",
      description: "MCP · npx chrome-devtools-mcp",
      sourceLabel: "MCP 服务",
      capabilities: ["mcp"],
    },
    {
      id: "plugin:veloom:mail",
      name: "veloom-mail",
      displayName: "邮箱连接器",
      description: "内置邮箱收发插件",
      sourceLabel: "内置插件",
      capabilities: ["skill"],
    },
  ]);

  assert.equal(merged.length, 2);
  assert.equal(merged[0].displayName, "Chrome DevTools");
  assert.deepEqual(merged[0].skillNames, ["chrome-devtools", "a11y-debugging"]);
  assert.equal(merged[1].displayName, "邮箱连接器");
});

test("extractProviderConfigState preserves cached ACP commands across config_option_update", () => {
  const initial = {
    ...extractProviderConfigState("antigravity", []),
    commands: [{ name: "plan", description: "Plan carefully" }],
  };
  const updated = extractProviderConfigState(
    "antigravity",
    [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gemini-4-neon",
        options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
      },
    ],
    undefined,
    initial
  );
  assert.equal(updated.currentModelId, "gemini-4-neon");
  assert.deepEqual(updated.commands, [{ name: "plan", description: "Plan carefully" }]);
});
