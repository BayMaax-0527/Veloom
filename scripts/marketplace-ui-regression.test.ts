import assert from "node:assert/strict";
import test from "node:test";
import type { MarketplacePluginItem, McpServerConfig, ScheduledTaskRecord } from "../packages/shared/src/types.js";
import { buildInstalledPluginEntries, findDwsSchedule, normalizeUnifiedCategory, readArgs } from "../packages/ui/src/components/pluginPresentation.js";

test("market cards attach MCP metadata only to the server explicitly marked installed", () => {
  const item: MarketplacePluginItem = { id: "registry:docs", name: "docs", displayName: "资料库", shortDescription: "搜索", category: "知识与文档",
    sourceId: "registry", sourceName: "Registry", sourceKind: "mcp_registry", engineScope: "all", capabilities: ["mcp"], installed: true,
    installedMcpId: "installed", installSpec: { kind: "mcp_http", url: "https://test.invalid/mcp" } };
  const mcpServers: McpServerConfig[] = ["manual-same-name", "installed"].map((id) => ({
    id, name: "docs", url: "https://test.invalid/mcp", transport: "http", enabled: true, source: "user",
  }));
  const entries = buildInstalledPluginEntries({ plugins: [], mcpServers, authProbes: {}, catalog: {items: [item], sources: [], discoveredInstalled: [], fetchedAt: ""} });
  assert.equal(entries[0].marketplaceItem, undefined);
  assert.equal(entries[0].sourceName, "本机配置");
  assert.equal(entries[0].authState, "checking");
  assert.equal(entries[1].marketplaceItem?.id, item.id);
});

test("connector argument editing round-trips whitespace, empty and multiline values", () => {
  const args = ["--input", "/path with spaces/file", "", "a\nb"];
  assert.deepEqual(readArgs(JSON.stringify(args)), args);
  assert.deepEqual(readArgs(""), []);
  assert.throws(() => readArgs('{"arg":"--bad"}'));
});

test("market categorization keeps DevOps and video out of developer tools", () => {
  assert.equal(normalizeUnifiedCategory("DevOps"), "云服务与运维");
  assert.equal(normalizeUnifiedCategory("Video"), "设计与媒体");
  assert.equal(normalizeUnifiedCategory("知识库"), "知识与文档");
});

test("DWS schedule reuse is bound to project, confirmed profile, selected group and Loom", () => {
  const row = { id: "current", projectId: "one", prompt: "整理本区间内的钉钉待办", dingtalk: {profile: "work", groupId: null}, loom: {id:"notes"} } as ScheduledTaskRecord;
  const legacy = { ...row, id: "legacy", dingtalk: null, prompt: "使用本机 dws CLI（结合 dingtalk-* 技能）汇总我今天的重点待办" };
  assert.equal(findDwsSchedule([legacy, row], "one", "work", null, "notes")?.id, "current");
  assert.equal(findDwsSchedule([row], "one", "different", null, "notes"), undefined);
  assert.equal(findDwsSchedule([row], "one", "work", "cidGroup", "notes"), undefined);
  assert.equal(findDwsSchedule([row], "one", "work", null, "other"), undefined);
  assert.equal(findDwsSchedule([legacy, row], "other", "work", null, "notes"), undefined);
  assert.equal(findDwsSchedule([legacy], "one", "work", null, "notes")?.id, "legacy");
});
