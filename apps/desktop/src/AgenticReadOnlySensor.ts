import { runApiTurn, type ApiToolDefinition } from "../../../packages/acp-gateway/src/Index.js";
import {
  aggregateThreadedSenseSlices,
  appendUnifiedSenseChunks,
  formatOwnerBlock,
  isLowSignalNoiseSlice,
  sha256Hex,
  type LoomKernel,
} from "../../../packages/context-loom/src/Index.js";
import type {
  ApiProviderProfile,
  LoomDomainScope,
  LoomExternalSourceConfig,
  LoomSenseDeltaItem,
  LoomSourceCheckpoint,
} from "../../../packages/shared/src/Types.js";

export interface ReadOnlySenseTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<{ outputText: string; isError?: boolean }>;
}

export interface AgenticSenseCompute {
  run: (request: {
    systemPrompt: string;
    userPrompt: string;
    tools: ApiToolDefinition[];
    executeTool: (name: string, args: Record<string, unknown>) => Promise<{ outputText: string; isError?: boolean }>;
  }) => Promise<void>;
}

export function createDirectApiSenseCompute(options: {
  profile: ApiProviderProfile;
  modelId?: string | null;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): AgenticSenseCompute {
  return {
    run: async (req) => {
      options.signal?.throwIfAborted();
      const result = await runApiTurn({
        profile: options.profile,
        modelId: options.modelId ?? null,
        thoughtLevel: null,
        fetchImpl: options.fetchImpl,
        signal: options.signal,
        maxToolRounds: 8,
        systemPrompt: req.systemPrompt,
        messages: [{ role: "user", content: req.userPrompt }],
        tools: req.tools,
        executeTool: req.executeTool,
        callbacks: {},
      });
      options.signal?.throwIfAborted();
      if (result.stopReason === "cancelled") {
        throw new Error("只读巡检已中止");
      }
    },
  };
}

const EMIT_SLICE_TOOL: ApiToolDefinition = {
  name: "loom_emit_sense_slice",
  kind: "edit",
  description:
    "Emit one standardized, high-signal inbound evidence slice extracted from the read-only source so Context Loom can distill it. Skip pure noise/spam/empty acks; call 0 times if nothing worthwhile happened.",
  inputSchema: {
    type: "object",
    properties: {
      sourceLocator: { type: "string", description: "Stable locator for this item (e.g. channel/thread/doc URL or ID)" },
      eventAt: { type: "string", description: "ISO 8601 timestamp of the event (defaults to current time if unknown)" },
      actorPrincipal: { type: "string", description: "Sender / speaker / author name or email if known" },
      isOwnerAction: { type: "boolean", description: "True if this action/message was authored by the owner themselves" },
      threadKey: { type: "string", description: "Optional thread/conversation/topic key for grouping related items" },
      title: { type: "string", description: "Concise item title or subject" },
      excerpt: { type: "string", description: "Factual content excerpt preserving key decisions, names, dates, and context" },
    },
    required: ["sourceLocator", "excerpt"],
  },
};

/**
 * Universal AI-native Read-Only Sensor (Agentic Sensor).
 * Works with ANY parameterized MCP server, future plugin, or natural-language `scopeInstruction`
 * without a single line of vendor-specific adapter code in Veloom.
 *
 * Security boundary:
 * - Receives ONLY strictly read-only tools pre-filtered by `filterReadOnlyToolNames`.
 * - Only permitted write primitive is `loom_emit_sense_slice` (in-memory collector -> unified pipeline).
 * - Zero outbound send/delete/mutate capability.
 */
export async function runAgenticReadOnlySensor(params: {
  kernel: LoomKernel;
  source: LoomExternalSourceConfig;
  readOnlyTools: ReadOnlySenseTool[];
  skillHints?: string[];
  compute: AgenticSenseCompute;
  ownerIdentifiers?: readonly string[];
  nowIso?: string;
  signal?: AbortSignal;
}): Promise<LoomSenseDeltaItem[]> {
  const { kernel, source, readOnlyTools, compute } = params;
  if (readOnlyTools.length === 0) return [];

  const untilIso = params.nowIso ?? new Date().toISOString();
  const cursorKey = `ext:${source.sourceId}:agentic`;
  const prevCursor = kernel.getIngestCursor(cursorKey);
  const fromIso = prevCursor?.cursorValue || new Date(Date.parse(untilIso) - 24 * 60 * 60 * 1000).toISOString();
  const domainScope: LoomDomainScope = source.domainScope === "personal" ? "personal" : "work";
  const headerTag = `[归属域：${domainScope === "personal" ? "个人" : "工作"}][来源：${source.displayName}]${source.scopeInstruction ? ` [巡检范围：${source.scopeInstruction}]` : ""}`;

  const toolByName = new Map(readOnlyTools.map((t) => [t.name, t]));
  const emitted: LoomSenseDeltaItem[] = [];
  const MAX_EMITS = 16;

  const tools: ApiToolDefinition[] = [
    ...readOnlyTools.map((t) => ({
      name: t.name,
      kind: "read" as const,
      description: t.description,
      inputSchema: t.inputSchema,
    })),
    EMIT_SLICE_TOOL,
  ];

  const systemPrompt = [
    "你是 Veloom 的通用只读增量巡检器（Universal Read-Only Sensor）。",
    "职责：仅调用已授权的只读外部工具，检索指定时间窗内的新增高价值动态，并调用 `loom_emit_sense_slice` 标准化输出给脉络蒸馏内核。",
    "硬性准则：",
    "1. 严格只读：绝不尝试修改、回复或发送任何外部内容；若工具报错或需要未配置的参数，直接跳过不要死循环重试。",
    "2. 宁缺毋滥：验证码、纯寒暄、营销广告、无实质内容的系统推送一律跳过；若本窗口没有值得关注的新动态，0 次调用 `loom_emit_sense_slice` 直接结束即可。",
    "3. 保留事实与身份：每条 `loom_emit_sense_slice` 尽量保留准确的发言人/发件人（`actorPrincipal`）、事件时间（`eventAt`）与同一话题/群聊的 `threadKey`，原文事实不要编造。",
    `4. 最多输出 ${MAX_EMITS} 条高价值切片；相关碎片消息可合并进同一条切片。`,
  ].join("\n");

  const skillSection =
    params.skillHints && params.skillHints.length > 0
      ? `\n[关联插件使用参考]\n${params.skillHints.slice(0, 3).join("\n---\n").slice(0, 2_400)}`
      : "";

  const userPrompt = [
    formatOwnerBlock(kernel),
    "",
    `[巡检来源：${source.displayName} (${source.sourceType})]`,
    `- 时间窗口：${fromIso} ～ ${untilIso}`,
    `- 用户巡检范围要求：${source.scopeInstruction || "关注与主人直接相关的待办、决策、关键沟通与重要文档变更"}`,
    skillSection,
    "",
    "请使用可用只读工具拉取本窗口内的增量变化，筛选高价值信息后调用 `loom_emit_sense_slice` 输出。",
  ]
    .filter(Boolean)
    .join("\n");

  await compute.run({
    systemPrompt,
    userPrompt,
    tools,
    executeTool: async (name, args) => {
      if (name === "loom_emit_sense_slice") {
        if (emitted.length >= MAX_EMITS) {
          return { outputText: JSON.stringify({ accepted: false, reason: "已达单轮最大切片上限" }) };
        }
        const excerptRaw = String(args.excerpt ?? "").trim();
        const title = typeof args.title === "string" ? args.title.trim() : "";
        const actor = typeof args.actorPrincipal === "string" ? args.actorPrincipal.trim() : "";
        const sourceLocator = String(args.sourceLocator ?? `${source.sourceId}/item`).trim();
        const threadKey = typeof args.threadKey === "string" ? args.threadKey.trim() : "";
        const rawEventAt = typeof args.eventAt === "string" ? args.eventAt.trim() : "";
        const eventAt = rawEventAt && !Number.isNaN(Date.parse(rawEventAt)) ? new Date(rawEventAt).toISOString() : untilIso;

        if (!excerptRaw) {
          return { outputText: JSON.stringify({ accepted: false, reason: "excerpt 不能为空" }), isError: true };
        }
        if (isLowSignalNoiseSlice({ title, actorPrincipal: actor, body: excerptRaw }).noisy) {
          return { outputText: JSON.stringify({ accepted: false, skippedNoise: true }) };
        }

        const sliceHash = sha256Hex(`${source.sourceId}|${sourceLocator}|${actor}|${excerptRaw.slice(0, 400)}`);
        const itemKey = `${cursorKey}:slice:${sliceHash.slice(0, 14)}`;
        const formatted = [
          headerTag,
          title ? `主题：${title}` : "",
          actor ? `发言/发起方：${actor}` : "",
          excerptRaw,
        ]
          .filter(Boolean)
          .join("\n");

        appendUnifiedSenseChunks(
          emitted,
          {
            sourceKey: itemKey,
            sourceKind: "external_plugin",
            sourceLocator,
            channelId: source.sourceId,
            isolationKey: `${source.sourceId}:${threadKey || sliceHash.slice(0, 12)}`,
            eventAt,
            actorPrincipal: actor || null,
            isOwnerAction: args.isOwnerAction === true,
            threadKey: threadKey || null,
            excerpt: formatted,
            metadata: {
              pluginId: source.pluginId,
              collector: "agentic_readonly",
              domainScope,
              scopeInstruction: source.scopeInstruction,
              contentRevision: sliceHash,
            },
          },
          [{ sourceKey: itemKey, cursorValue: sliceHash, contentHash: sliceHash }],
          { kernel, ownerIdentifiers: params.ownerIdentifiers }
        );
        return { outputText: JSON.stringify({ accepted: true, emittedCount: emitted.length }) };
      }

      const tool = toolByName.get(name);
      if (!tool) {
        return { outputText: `只读巡检沙箱拒绝未授权工具：${name}`, isError: true };
      }
      return tool.execute(args);
    },
  });

  params.signal?.throwIfAborted();

  const aggregated = aggregateThreadedSenseSlices(emitted);
  const windowCheckpoint: LoomSourceCheckpoint = {
    sourceKey: cursorKey,
    cursorValue: untilIso,
    previousCursorValue: prevCursor?.cursorValue ?? null,
  };
  const last = aggregated.at(-1);
  if (last) {
    last.sourceCheckpoints = [...(last.sourceCheckpoints ?? []), windowCheckpoint];
  } else {
    kernel.setIngestCursor(cursorKey, untilIso);
  }
  return aggregated;
}
