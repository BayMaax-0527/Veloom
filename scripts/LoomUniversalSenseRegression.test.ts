import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  LoomKernel,
  aggregateThreadedSenseSlices,
  appendUnifiedSenseChunks,
  isLowSignalNoiseSlice,
  listExternalSources,
  resolveUnifiedIsOwnerAction,
  runCoalaFastCycle,
  upsertExternalSource,
} from "../packages/context-loom/src/Index.js";
import { GLOBAL_LOOM_ID, type LoomCycleProgress, type LoomSenseDeltaItem, type PluginManifest } from "../packages/shared/src/Types.js";
import { runAgenticReadOnlySensor } from "../apps/desktop/src/AgenticReadOnlySensor.js";
import { collectDeclarativeCliPluginSense } from "../apps/desktop/src/DeclarativeCliSense.js";
import { isLoomCliSource } from "../apps/desktop/src/LoomExternalSense.js";

async function withTempKernel<T>(fn: (kernel: LoomKernel) => Promise<T> | T): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "veloom-universal-sense-"));
  const kernel = new LoomKernel({ dataRoot: dir, projectId: GLOBAL_LOOM_ID });
  try {
    return await fn(kernel);
  } finally {
    kernel.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("SensePipeline filters machine noise, resolves unified owner identity, chunks at 16K, and aggregates threads", async () => {
  await withTempKernel((kernel) => {
    kernel.setSelfAnchor({
      ownerName: "林总",
      ownerPrincipal: "owner",
      ownerAliases: ["Lin", "大林"],
      role: "人力资源总监",
    });

    // 1. Deterministic low-signal machine noise filter
    assert.equal(isLowSignalNoiseSlice({ title: "您的登录验证码为 839201", body: "切勿泄露给他人" }).noisy, true);
    assert.equal(isLowSignalNoiseSlice({ actorPrincipal: "no-reply@saas.com", body: "Click here to unsubscribe from weekly newsletter." }).noisy, true);
    assert.equal(isLowSignalNoiseSlice({ body: "收到！" }).noisy, true);
    assert.equal(isLowSignalNoiseSlice({ title: "Q4研发线晋升校准沟通", actorPrincipal: "wangming@corp.com", body: "下周二先对齐A档比例红线。" }).noisy, false);

    // 2. Unified owner identity detection (selfAnchor + email addresses)
    assert.equal(
      resolveUnifiedIsOwnerAction({
        selfAnchor: kernel.getSelfAnchor(),
        actorPrincipal: "林总 <lin@corp.com>",
        ownerIdentifiers: ["lin@corp.com"],
      }),
      true
    );
    assert.equal(
      resolveUnifiedIsOwnerAction({
        selfAnchor: kernel.getSelfAnchor(),
        actorPrincipal: "王明 <wangming@corp.com>",
        ownerIdentifiers: ["lin@corp.com"],
      }),
      false
    );

    // 3. 16K unified chunking keeps a 12K meeting note intact (no legacy 4.4K slicing!), splits 22K cleanly
    const out12k: LoomSenseDeltaItem[] = [];
    appendUnifiedSenseChunks(
      out12k,
      {
        sourceKey: "src:note-12k",
        sourceKind: "external_plugin",
        sourceLocator: "ext://note/1",
        channelId: "ext:notes",
        isolationKey: "iso-12k",
        eventAt: "2026-10-01T09:00:00Z",
        actorPrincipal: "大林",
        excerpt: "A".repeat(12_000),
      },
      [{ sourceKey: "src:note-12k", cursorValue: "v1" }],
      { kernel }
    );
    assert.equal(out12k.length, 1);
    assert.equal(out12k[0]!.isOwnerAction, true);

    const out22k: LoomSenseDeltaItem[] = [];
    appendUnifiedSenseChunks(
      out22k,
      {
        sourceKey: "src:note-22k",
        sourceKind: "external_plugin",
        sourceLocator: "ext://note/2",
        channelId: "ext:notes",
        isolationKey: "iso-22k",
        eventAt: "2026-10-01T09:00:00Z",
        excerpt: `${"第一段内容\n".repeat(1_800)}${"第二段内容\n".repeat(1_800)}`,
      },
      [{ sourceKey: "src:note-22k", cursorValue: "v2" }],
      { kernel }
    );
    assert.equal(out22k.length, 2);
    assert.equal(out22k[0]!.sourceCheckpoints, undefined);
    assert.equal(out22k[1]!.sourceCheckpoints?.length, 1);

    // 4. Thread aggregation merges same-thread messages into 1 coherent slice while preserving checkpoints & owner flag
    const merged = aggregateThreadedSenseSlices([
      {
        sourceKey: "mail:1:uid:10",
        sourceKind: "external_plugin",
        sourceLocator: "mail://corp/10",
        channelId: "mail:1",
        isolationKey: "mail:1:m10",
        eventAt: "2026-10-01T09:00:00Z",
        actorPrincipal: "wangming@corp.com",
        isOwnerAction: false,
        threadKey: "q4 校准红线",
        excerpt: "研发线今年想把 A 档比例提高到 25%。",
        sourceCheckpoints: [{ sourceKey: "mail:1", cursorValue: "10" }],
      },
      {
        sourceKey: "mail:1:uid:11",
        sourceKind: "external_plugin",
        sourceLocator: "mail://corp/11",
        channelId: "mail:1",
        isolationKey: "mail:1:m11",
        eventAt: "2026-10-01T09:30:00Z",
        actorPrincipal: "lin@corp.com",
        isOwnerAction: true,
        threadKey: "q4 校准红线",
        excerpt: "原则上红线锁定在 20%，特殊骨干单列走保留审批。",
        sourceCheckpoints: [{ sourceKey: "mail:1", cursorValue: "11" }],
      },
    ]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0]!.isOwnerAction, true);
    assert.equal(merged[0]!.sourceCheckpoints?.length, 2);
    assert.match(merged[0]!.excerpt, /同主题\/同会话聚合 · 共 2 条/);
  });
});

test("Declarative CLI plugin senseSources works for any vendor-neutral CLI with pagination, sender attribution, and zero host code", async () => {
  await withTempKernel(async (kernel) => {
    kernel.setSelfAnchor({ ownerName: "林总", ownerPrincipal: "owner", ownerAliases: ["Lin"] });

    const genericPlugin: PluginManifest = {
      id: "community.connector.acme-chat",
      name: "Acme Team Chat CLI",
      version: "1.0.0",
      description: "Vendor-neutral community CLI connector",
      bundled: false,
      enabled: true,
      category: "connector",
      path: "/tmp/acme/plugin.json",
      skillsCount: 0,
      mcpServersCount: 0,
      settings: { teamId: "hr-core" },
      cli: { command: "acme-cli" },
      senseSources: [
        {
          senseId: "team_messages",
          label: "核心团队讨论",
          argsTemplate: [
            "messages",
            "list",
            "--team",
            "{{setting.teamId}}",
            "--since",
            "{{fromIso}}",
            "--until",
            "{{untilIso}}",
            "--cursor",
            "{{cursor}}",
            "--json",
          ],
          requiredSettings: ["teamId"],
          itemsPath: "data.messages",
          idPath: "id",
          timePath: "sentAt",
          actorPath: "sender.name",
          textPath: "body",
          threadPath: "threadId",
          nextCursorPath: "data.nextCursor",
          maxPages: 3,
        },
      ],
    };

    // Any enabled CLI plugin declaring `senseSources` is automatically recognized without vendor hardcoding!
    assert.equal(isLoomCliSource(genericPlugin), true);

    const source = upsertExternalSource(kernel, {
      sourceId: "cli:community.connector.acme-chat",
      pluginId: genericPlugin.id,
      displayName: genericPlugin.name,
      sourceType: "cli",
      enabled: true,
      domainScope: "work",
      scopeInstruction: "关注核心决策",
      allowedReadTools: [],
      enhancedCollectorId: "declarative_cli",
    });

    const invokedArgvs: string[][] = [];
    const items = await collectDeclarativeCliPluginSense({
      kernel,
      source,
      plugin: genericPlugin,
      nowIso: "2026-10-05T10:00:00.000Z",
      execCli: async (_cmd, argv) => {
        invokedArgvs.push(argv);
        if (!argv.includes("page-2")) {
          return {
            stdout: JSON.stringify({
              data: {
                nextCursor: "page-2",
                messages: [
                  { id: "m1", sentAt: "2026-10-05T09:00:00Z", sender: { name: "王明" }, threadId: "t-hr", body: "今年晋升校准建议下周三前完成初评。" },
                  { id: "m2", sentAt: "2026-10-05T09:02:00Z", sender: { name: "小张" }, threadId: "t-hr", body: "收到" }, // filtered noise!
                ],
              },
            }),
            stderr: "",
          };
        }
        return {
          stdout: JSON.stringify({
            data: {
              nextCursor: "",
              messages: [
                { id: "m3", sentAt: "2026-10-05T09:15:00Z", sender: { name: "林总" }, threadId: "t-hr", body: "同意下周三前完成，我来安排跨部门对齐会。" },
              ],
            },
          }),
          stderr: "",
        };
      },
    });

    // Page 1 must omit empty `--cursor`, page 2 must include `--cursor page-2`
    assert.equal(invokedArgvs.length, 2);
    assert.ok(!invokedArgvs[0]!.includes("--cursor"));
    assert.ok(invokedArgvs[1]!.includes("--cursor") && invokedArgvs[1]!.includes("page-2"));

    // m1 + m3 share threadId "t-hr" -> aggregated into 1 coherent slice, noise m2 skipped, owner action detected!
    assert.equal(items.length, 1);
    assert.equal(items[0]!.isOwnerAction, true);
    assert.match(items[0]!.excerpt, /王明/);
    assert.match(items[0]!.excerpt, /林总/);
    assert.ok(!items[0]!.excerpt.includes("小张"));
  });
});

test("AgenticReadOnlySensor runs parameterized read-only tools in a strict sandbox and blocks unauthorized tools", async () => {
  await withTempKernel(async (kernel) => {
    kernel.setSelfAnchor({ ownerName: "林总", ownerPrincipal: "owner" });
    const source = upsertExternalSource(kernel, {
      sourceId: "mcp:linear-prod",
      pluginId: "linear-prod",
      displayName: "Linear MCP",
      sourceType: "mcp",
      enabled: true,
      domainScope: "work",
      scopeInstruction: "只关注 HR 组织工具项目的阻塞问题",
      allowedReadTools: [],
      enhancedCollectorId: "agentic_readonly",
    });

    let blockedUnauthorized = false;
    const slices = await runAgenticReadOnlySensor({
      kernel,
      source,
      nowIso: "2026-10-05T12:00:00.000Z",
      readOnlyTools: [
        {
          name: "list_issues",
          description: "List issues with required team parameter",
          inputSchema: { type: "object", properties: { team: { type: "string" } }, required: ["team"] },
          execute: async (args) => ({
            outputText: JSON.stringify([{ id: "HR-42", team: args.team, title: "绩效系统权限改造阻塞", author: "王明" }]),
          }),
        },
      ],
      compute: {
        run: async (req) => {
          // Verify write/unknown tools are blocked by the read-only sandbox
          const denied = await req.executeTool("delete_issue", { id: "HR-42" });
          if (denied.isError) blockedUnauthorized = true;

          // Call parameterized read-only tool
          const fetched = await req.executeTool("list_issues", { team: "HR" });
          assert.match(fetched.outputText, /HR-42/);

          // Emit 1 real slice and 1 machine noise slice (noise must be filtered)
          await req.executeTool("loom_emit_sense_slice", {
            sourceLocator: "linear://HR-42",
            eventAt: "2026-10-05T11:30:00Z",
            actorPrincipal: "王明",
            title: "绩效系统权限改造阻塞",
            excerpt: "绩效校准模块的部门隔离权限卡在审批接口，需本周敲定方案。",
          });
          await req.executeTool("loom_emit_sense_slice", {
            sourceLocator: "linear://spam",
            title: "您的登录验证码为 123456",
            excerpt: "切勿泄露给他人",
          });
        },
      },
    });

    assert.equal(blockedUnauthorized, true);
    assert.equal(slices.length, 1);
    assert.equal(slices[0]!.actorPrincipal, "王明");
    assert.match(slices[0]!.excerpt, /绩效系统权限改造阻塞/);
  });
});

test("Source health persistence, live Fast Cycle progress callbacks, and transparent Loom activity log work end-to-end", async () => {
  await withTempKernel(async (kernel) => {
    upsertExternalSource(kernel, {
      sourceId: "mcp:broken",
      pluginId: "broken",
      displayName: "测试源",
      sourceType: "mcp",
      enabled: true,
      domainScope: "work",
      scopeInstruction: "",
      allowedReadTools: [],
      enhancedCollectorId: null,
    });

    // Record failure then recovery on unified external source health
    kernel.recordExternalSourceHealth("mcp:broken", { ok: false, error: "401 Unauthorized" });
    let sources = listExternalSources(kernel);
    assert.equal(sources[0]?.lastError, "401 Unauthorized");

    kernel.recordExternalSourceHealth("mcp:broken", { ok: true, nowIso: "2026-10-05T12:00:00.000Z" });
    sources = listExternalSources(kernel);
    assert.equal(sources[0]?.lastError, null);
    assert.equal(sources[0]?.lastSyncAt, "2026-10-05T12:00:00.000Z");

    // Fast cycle emits real-time stage progress & writes structured activity log entries
    const progressEvents: LoomCycleProgress[] = [];
    const report = await runCoalaFastCycle({
      kernel,
      triggerSource: "scheduled_fast",
      nowIso: "2026-10-05T12:10:00.000Z",
      externalPluginItems: [
        {
          sourceKey: "ext:test:1",
          sourceKind: "external_plugin",
          sourceLocator: "acme://hr/thread-1",
          channelId: "ext:test",
          isolationKey: "iso-progress-1",
          eventAt: "2026-10-05T12:05:00.000Z",
          actorPrincipal: "王明",
          excerpt: "下周对齐研发线晋升校准红线，A档控制在20%以内。",
        },
      ],
      onProgress: (p) => progressEvents.push(p),
      runner: async (req) => {
        if (req.phase === "distill") {
          const evId = req.workingMemoryPrompt.match(/evidenceVersionId:\s*(\S+)/)?.[1] ?? "";
          req.executeTool("loom_upsert_doc", {
            title: "研发线晋升校准红线",
            role: "domain",
            body: "## 比例红线\nA档比例原则上不超过 20%。",
            semanticSummary: "研发线晋升校准的A档比例红线要求",
            eventAt: "2026-10-05T12:05:00.000Z",
            evidenceVersionIds: [evId],
          });
        }
        return { summaryText: "ok", toolCallsExecuted: 1 };
      },
    });

    assert.equal(report.skippedZeroToken, false);
    assert.ok(progressEvents.some((p) => p.stage === "distill"));
    assert.ok(progressEvents.some((p) => p.stage === "reason"));
    assert.ok(progressEvents.some((p) => p.stage === "done"));

    const activities = kernel.listActivityLog(10);
    assert.ok(activities.some((a) => a.kind === "doc_upserted" && a.title.includes("研发线晋升校准红线")));
    assert.ok(activities.some((a) => a.kind === "cycle_summary"));
  });
});
