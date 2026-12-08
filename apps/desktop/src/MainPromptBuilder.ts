import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import {
  extractApiProfileId,
  isApiProviderId,
} from "../../../packages/acp-gateway/src/Index.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import { readLoomFile } from "../../../packages/context-loom/src/Loom.js";
import {
  buildAvailableDispatchChannels,
  LoomKernel,
  PostChatDistillationManager,
  runCoalaFastCycle,
  type LoomPhaseRunner,
} from "../../../packages/context-loom/src/Index.js";
import { GLOBAL_LOOM_ID } from "../../../packages/shared/src/LoomTypes.js";
import type {
  LoomProducedArtifact,
  MessageRecord,
  PromptAttachment,
  ProviderId,
  UsageInfo,
} from "../../../packages/shared/src/Types.js";
import { MAX_CHAT_IMAGES_PER_MESSAGE } from "./ChatAttachments.js";
import { compileFileAttachmentForPrompt, compileLoomNoteForPrompt } from "./DocumentPromptCompiler.js";
import { buildNativeMailDispatchChannels } from "./LoomDeliverableOps.js";
import { createAcpLoomPhaseRunner, createDirectApiLoomPhaseRunner } from "./LoomRunner.js";
import {
  assertInsideProject,
  electronFetch,
  engineSpawnEnv,
  getLoomPluginState,
  type MainRuntime,
  notifyLoom2Updated,
} from "./MainRuntime.js";
import { isAllowedRuleFilePath } from "./ProviderMentionHelpers.js";
import { isBackgroundPausedByBudget } from "./SecurityRules.js";
import { computeBudgetStatus } from "./SettingsSystemIpc.js";

const PLAN_SNAPSHOT_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  ".cache",
  "__pycache__",
  ".venv",
]);

export async function buildLoomRunnerForProvider(
  rt: MainRuntime,
  params: {
    providerId: ProviderId;
    project: { id: string; name: string; path: string };
    modelId?: string | null;
    thoughtLevel?: string | null;
    signal?: AbortSignal;
    onUsage?: (usage: UsageInfo) => void;
    usageSource?: "loom_manual" | "loom_post_chat";
    onTextDelta?: (text: string) => void;
  }
): Promise<LoomPhaseRunner | null> {
  const source = params.usageSource;
  const onUsage = source ? (usage: UsageInfo) => rt.db.recordUsageEvent({
    projectId: params.project.id,
    source,
    providerId: params.providerId,
    modelId: params.modelId,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    thoughtTokens: usage.thoughtTokens,
    cachedTokens: usage.cachedTokens,
    totalTokens: usage.totalTokens,
    contextUsed: usage.used,
    contextSize: usage.size,
    costAmount: usage.cost?.amount,
    costCurrency: usage.cost?.currency,
  }) : params.onUsage;
  if (isApiProviderId(params.providerId)) {
    const profileId = extractApiProfileId(params.providerId);
    const profile = (await rt.configStore.listApiProfiles()).find((p) => p.id === profileId && p.enabled);
    if (!profile) return null;
    return createDirectApiLoomPhaseRunner({
      profile,
      modelId: params.modelId,
      thoughtLevel: params.thoughtLevel,
      fetchImpl: electronFetch,
      signal: params.signal,
      onUsage,
      onTextDelta: params.onTextDelta,
    });
  }
  const providers = await detectDesktopAcpProviders(rt, { onlyInstalledOrAdded: false });
  const provider = providers.find((p) => p.id === params.providerId && p.cliInstalled && p.launchCommand);
  if (!provider || !provider.launchCommand) return null;
  return createAcpLoomPhaseRunner({
    providerId: params.providerId,
    command: provider.launchCommand,
    args: provider.launchArgs ?? [],
    projectId: GLOBAL_LOOM_ID,
    projectName: params.project.name,
    projectRoot: params.project.path,
    dataRoot: rt.dataDir,
    workspaceMcpScript: rt.workspaceMcpScript,
    modelId: params.modelId,
    thoughtLevel: params.thoughtLevel,
    onUsage,
    env: await engineSpawnEnv(rt, provider),
    signal: params.signal,
    onTextDelta: params.onTextDelta,
  });
}

export async function snapshotProjectFiles(
  projectRoot: string
): Promise<Map<string, { size: number; mtimeMs: number }>> {
  const result = new Map<string, { size: number; mtimeMs: number }>();
  const MAX_FILES = 4000;
  const MAX_DEPTH = 8;

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > MAX_DEPTH || result.size >= MAX_FILES) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (result.size >= MAX_FILES) break;
      if (entry.name.startsWith(".") || PLAN_SNAPSHOT_SKIP_DIRS.has(entry.name)) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        try {
          const info = await stat(fullPath);
          const rel = relative(projectRoot, fullPath).replace(/\\/g, "/");
          if (rel && !rel.startsWith("..")) {
            result.set(rel, { size: info.size, mtimeMs: info.mtimeMs });
          }
        } catch {
          // ignore transient file disappearing
        }
      }
    }
  }

  await walk(projectRoot, 0);
  return result;
}

export async function diffProducedArtifacts(
  projectRoot: string,
  before: Map<string, { size: number; mtimeMs: number }>,
  explicitRelPaths: string[]
): Promise<LoomProducedArtifact[]> {
  const after = await snapshotProjectFiles(projectRoot);
  const changedPaths = new Set<string>();
  for (const [rel, cur] of after) {
    const prev = before.get(rel);
    if (!prev || prev.size !== cur.size || Math.abs(prev.mtimeMs - cur.mtimeMs) > 0.5) {
      changedPaths.add(rel);
    }
  }
  for (const rawRel of explicitRelPaths) {
    const rel = rawRel.replace(/\\/g, "/").trim();
    if (rel && !rel.startsWith("..") && after.has(rel)) {
      changedPaths.add(rel);
    }
  }

  const now = new Date().toISOString();
  const artifacts: LoomProducedArtifact[] = [];
  const MAX_HASH_BYTES = 25 * 1024 * 1024;
  for (const rel of [...changedPaths].sort().slice(0, 40)) {
    const absPath = join(projectRoot, rel);
    try {
      const info = await stat(absPath);
      if (!info.isFile()) continue;
      let contentHash: string;
      if (info.size <= MAX_HASH_BYTES) {
        const buf = await readFile(absPath);
        contentHash = createHash("sha256").update(buf).digest("hex");
      } else {
        contentHash = createHash("sha256").update(`${rel}:${info.size}:${info.mtimeMs}`).digest("hex");
      }
      artifacts.push({
        relativePath: rel,
        sizeBytes: info.size,
        contentHash,
        producedAt: now,
      });
    } catch {
      // skip if removed
    }
  }
  return artifacts;
}

export function beginLinkedPlanTurn(
  rt: MainRuntime,
  _projectId: string,
  actionId: string,
  sessionId: string
): boolean {
  const kernel = new LoomKernel({ dataRoot: rt.dataDir, projectId: GLOBAL_LOOM_ID });
  try {
    const action = kernel.getAction(actionId);
    if (!action || action.actionKind !== "plan") return false;
    if (
      action.status === "completed" ||
      action.status === "deleted" ||
      action.status === "dismissed" ||
      action.status === "rejected_as_wrong"
    ) {
      return false;
    }
    if (action.status !== "executing" || action.linkedSessionId !== sessionId) {
      kernel.startPlanExecution({ actionId, sessionId });
      notifyLoom2Updated(rt, GLOBAL_LOOM_ID, "plan_executing");
    }
    return true;
  } catch {
    return false;
  } finally {
    kernel.close();
  }
}

export function completeLinkedPlanTurn(
  rt: MainRuntime,
  _projectId: string,
  actionId: string,
  sessionId: string,
  summary: string,
  producedArtifacts: LoomProducedArtifact[]
): void {
  const kernel = new LoomKernel({ dataRoot: rt.dataDir, projectId: GLOBAL_LOOM_ID });
  try {
    kernel.recordPlanExecutionTurnResult({
      actionId,
      sessionId,
      summary: summary.slice(0, 800),
      producedArtifacts,
    });
    notifyLoom2Updated(rt, GLOBAL_LOOM_ID, "plan_turn_completed");
  } catch (err) {
    console.error("记录执行方案产出物失败", err);
  } finally {
    kernel.close();
  }
}

export function abortLinkedPlanTurn(
  rt: MainRuntime,
  _projectId: string,
  actionId: string,
  errorMessage?: string
): void {
  const kernel = new LoomKernel({ dataRoot: rt.dataDir, projectId: GLOBAL_LOOM_ID });
  try {
    kernel.revertPlanExecutionOnAbort({ actionId, errorMessage });
    notifyLoom2Updated(rt, GLOBAL_LOOM_ID, "plan_turn_aborted");
  } catch {
    // ignore revert error
  } finally {
    kernel.close();
  }
}

export function createPostChatDistiller(rt: MainRuntime): PostChatDistillationManager {
  return new PostChatDistillationManager({
    debounceMs: 150_000,
    onTrigger: async (snap) => {
      const project = rt.db?.getProject(snap.projectId);
      if (!project) return null;
      const prefs = await rt.configStore.getAppPreferences();
      if (prefs.agent?.postChatAutoDistill === false || prefs.agent?.loomAutoCycleEnabled === false) {
        return null;
      }
      if (isBackgroundPausedByBudget(computeBudgetStatus(rt))) {
        return null;
      }
      const providerId = prefs.loomBackgroundProviderId ?? prefs.defaultProviderId;
      if (!providerId) return null;
      const runner = await buildLoomRunnerForProvider(rt, {
        providerId,
        project,
        modelId: prefs.loomBackgroundProviderId ? prefs.loomBackgroundModelId ?? null : null,
        usageSource: "loom_post_chat",
      });
      if (!runner) return null;
      const [plugins, mcpServers, mailAccounts] = await Promise.all([
        rt.configStore.listPlugins(),
        rt.configStore.listMcpServers(),
        rt.configStore.listMailAccounts(),
      ]);
      const availableDispatchChannels = buildAvailableDispatchChannels({
        plugins,
        mcpServers,
        extraChannels: buildNativeMailDispatchChannels(mailAccounts, plugins),
      });
      const kernel = new LoomKernel({ dataRoot: rt.dataDir, projectId: GLOBAL_LOOM_ID });
      try {
        const report = await runCoalaFastCycle({
          kernel,
          projectRoot: project.path,
          runner,
          chatSessions: [{ sessionId: snap.sessionId, sessionTitle: snap.sessionTitle, messages: snap.messages }],
          onlyWorkspaceRelativePaths: snap.writtenWorkspaceFiles,
          availableDispatchChannels,
          triggerSource: "post_chat",
        });
        if (!report.skippedZeroToken) notifyLoom2Updated(rt, GLOBAL_LOOM_ID, "post_chat");
        return report;
      } catch (error) {
        console.error("对话收尾脉络自动沉淀失败", error);
        return null;
      } finally {
        kernel.close();
      }
    },
  });
}

export function buildConversationHandoff(all: MessageRecord[]): string | null {
  if (all.length === 0) return null;
  const recent = all.slice(-8);
  const lines: string[] = [];
  let totalChars = 0;
  const MAX_TOTAL = 6000;
  const MAX_TURN = 750;
  for (const msg of recent) {
    const roleLabel = msg.role === "user" ? "用户" : msg.role === "assistant" ? "助手" : "系统";
    const body = (msg.content || "").trim();
    if (!body) continue;
    const clipped = body.length > MAX_TURN ? `${body.slice(0, MAX_TURN)}…` : body;
    const line = `[${roleLabel}]: ${clipped}`;
    if (totalChars + line.length > MAX_TOTAL) break;
    lines.push(line);
    totalChars += line.length;
  }
  if (lines.length === 0) return null;
  return [
    "<veloom_conversation_handoff>",
    "以下是当前对话在此前的历史摘要（因切换 AI 引擎或重启应用重新建立了 ACP 会话）。请自然承接上下文继续回答用户的最新请求，无需重复开场白：",
    ...lines,
    "</veloom_conversation_handoff>",
  ].join("\n");
}

export async function buildPromptBlocks(
  rt: MainRuntime,
  params: {
    text: string;
    attachments?: PromptAttachment[];
    projectRoot: string;
    projectId?: string;
    loomInjection?: string | null;
    handoff?: string | null;
  }
): Promise<acp.ContentBlock[]> {
  const textParts: string[] = [];
  if (params.loomInjection) {
    textParts.push(params.loomInjection);
  }
  if (params.handoff) {
    textParts.push(params.handoff);
  }

  const refLines: string[] = [];
  const imageBlocks: acp.ContentBlock[] = [];
  const attachments = params.attachments ?? [];
  const assertInside = (targetPath: string, projectRoot: string, allowMissing?: boolean) =>
    assertInsideProject(rt, targetPath, projectRoot, allowMissing);

  for (const att of attachments) {
    if (att.kind === "image" && att.dataBase64) {
      if (imageBlocks.length < MAX_CHAT_IMAGES_PER_MESSAGE) {
        imageBlocks.push({
          type: "image",
          mimeType: att.mimeType || "image/png",
          data: att.dataBase64,
        });
      }
    } else if (att.kind === "file" && att.path) {
      const remainingBudget = Math.max(0, MAX_CHAT_IMAGES_PER_MESSAGE - imageBlocks.length);
      const compiled = await compileFileAttachmentForPrompt({
        attachment: att,
        projectRoot: params.projectRoot,
        authorizedLocalPaths: rt.authorizedChatLocalPaths,
        assertInsideProject: assertInside,
        remainingImageBudget: remainingBudget,
        imageIndexOffset: imageBlocks.length,
      });
      refLines.push(compiled.textRef);
      for (const img of compiled.images) {
        imageBlocks.push({
          type: "image",
          mimeType: img.mimeType,
          data: img.data,
        });
      }
    } else if (att.kind === "pasted_text" && att.previewText) {
      const safeName = (att.name || "粘贴文本").replace(/"/g, "'");
      refLines.push(`<veloom_pasted_text name="${safeName}">\n${att.previewText}\n</veloom_pasted_text>`);
    } else if (att.kind === "loom_note") {
      let fullContent = att.previewText ?? "";
      let noteBaseDir: string | null = null;
      if (!fullContent && att.id.startsWith("loom2:")) {
        const docId = att.id.slice("loom2:".length);
        const kernel = new LoomKernel({ dataRoot: rt.dataDir, projectId: GLOBAL_LOOM_ID });
        try {
          const doc = kernel.readDoc(docId, "body");
          if (doc?.body) {
            fullContent = doc.body;
          }
        } catch {
          fullContent = "";
        } finally {
          kernel.close();
        }
      } else if (!fullContent && att.relativePath) {
        try {
          const loom = await getLoomPluginState(rt);
          const res = await readLoomFile(loom.dir, att.relativePath);
          fullContent = res.content;
          noteBaseDir = dirname(resolve(loom.dir, att.relativePath));
        } catch {
          fullContent = "";
        }
      }
      const remainingBudget = Math.max(0, MAX_CHAT_IMAGES_PER_MESSAGE - imageBlocks.length);
      const compiled = await compileLoomNoteForPrompt({
        attachment: att,
        content: fullContent,
        projectRoot: params.projectRoot,
        baseDir: noteBaseDir,
        authorizedLocalPaths: rt.authorizedChatLocalPaths,
        assertInsideProject: assertInside,
        remainingImageBudget: remainingBudget,
        imageIndexOffset: imageBlocks.length,
      });
      refLines.push(compiled.textRef);
      for (const img of compiled.images) {
        imageBlocks.push({
          type: "image",
          mimeType: img.mimeType,
          data: img.data,
        });
      }
    } else if (att.kind === "rule" && att.path) {
      if (isAllowedRuleFilePath(att.path, params.projectRoot, [rt.dataDir])) {
        try {
          const raw = (await readFile(att.path, "utf8")).trim();
          const clipped = raw.length > 16_000 ? `${raw.slice(0, 16_000)}\n…（规则正文已截断）` : raw;
          refLines.push(
            `<referenced_rule name="${att.name}" scope="${att.sourceLabel || "规则"}" path="${att.relativePath || att.path}">\n${clipped}\n</referenced_rule>`
          );
        } catch {
          refLines.push(
            `<referenced_rule name="${att.name}" scope="${att.sourceLabel || "规则"}" path="${att.relativePath || att.path}">（未能读取规则文件内容）</referenced_rule>`
          );
        }
      }
    } else if (att.kind === "conversation" && att.sessionId) {
      const refSession = rt.db.getSession(att.sessionId);
      const refMessages = rt.db.listMessages(att.sessionId);
      const turns: string[] = [];
      let totalChars = 0;
      for (const msg of refMessages.slice(-12)) {
        const body = (msg.content || "").trim();
        if (!body) continue;
        const snippet = body.length > 900 ? `${body.slice(0, 900)}…` : body;
        const line = `${msg.role === "user" ? "用户" : "助手"}：${snippet}`;
        if (totalChars + line.length > 6000 && turns.length > 0) break;
        turns.push(line);
        totalChars += line.length;
      }
      const title = refSession?.title || att.name;
      refLines.push(
        `<referenced_conversation title="${title}" session_id="${att.sessionId}">\n${
          turns.length > 0 ? turns.join("\n\n") : "（该历史对话暂无可提取正文）"
        }\n</referenced_conversation>`
      );
    } else if (att.kind === "plugin") {
      const desc = (att.previewText || att.name).trim();
      refLines.push(
        `<referenced_plugin name="${att.name}" source="${att.sourceLabel || "插件"}">\n${desc}\n用户已显式引用该插件/MCP 能力，请优先结合其提供的工具、技能或数据接口完成本次任务。\n</referenced_plugin>`
      );
    }
  }

  if (refLines.length > 0) {
    textParts.push(`<veloom_referenced_context>\n${refLines.join("\n\n")}\n</veloom_referenced_context>`);
  }

  const userText =
    params.text.trim() ||
    (imageBlocks.length > 0 ? "请结合附带的图片内容进行说明与处理。" : "请结合附带的参考内容进行说明与处理。");
  textParts.push(userText);

  const blocks: acp.ContentBlock[] = [{ type: "text", text: textParts.join("\n\n") }, ...imageBlocks];
  return blocks;
}
