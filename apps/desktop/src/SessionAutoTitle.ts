import type * as acp from "@agentclientprotocol/sdk";
import { inspectNativeSearchCapability } from "../../../packages/acp-gateway/src/ApiNativeSearch.js";
import { runApiTurn } from "../../../packages/acp-gateway/src/Index.js";
import type {
  ApiProviderProfile,
  PromptAttachment,
  ProviderId,
  SessionRecord,
  UsageInfo,
} from "../../../packages/shared/src/Types.js";

const AUTO_TITLE_TIMEOUT_MS = 12_000;
const AUTO_TITLE_DEFAULT_MAX_LENGTH = 36;
const FALLBACK_TITLE_DEFAULT_MAX_LENGTH = 28;
const EXCERPT_MAX_CHARS = 600;

const COMPLETE_VELOOM_TAG_RE = /<veloom_[a-z0-9_]+(?:\s+[^>]*)?>[\s\S]*?<\/veloom_[a-z0-9_]+>/gi;
const TRAILING_VELOOM_OPEN_RE = /<veloom_[a-z0-9_]*(?:\s+[^>]*)?>?[\s\S]*$/i;
const STRAY_VELOOM_CLOSE_RE = /<\/veloom_[a-z0-9_]*>?/gi;

const WRAPPER_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['"', '"'],
  ["'", "'"],
  ["“", "”"],
  ["‘", "’"],
  ["「", "」"],
  ["『", "』"],
  ["《", "》"],
  ["【", "】"],
  ["`", "`"],
];

const AUTO_TITLE_SYSTEM_PROMPT = [
  "你是对话标题生成助手。请根据用户首轮提问与助手回复，提炼一个简洁准确的对话标题。",
  "要求：",
  "1. 使用与用户提问一致的语言；中文控制在 6–18 个字，英文控制在 3–7 个词；",
  "2. 只输出标题文本本身，不要添加引号、书名号、序号、前缀（如「标题：」）或句尾标点；",
  "3. 准确概括核心意图或主题，绝不复述系统指令、提示词规则或 XML 标签。",
].join("\n");

export function stripVeloomWrapperTags(raw: string): string {
  return raw
    .replace(COMPLETE_VELOOM_TAG_RE, " ")
    .replace(TRAILING_VELOOM_OPEN_RE, "")
    .replace(STRAY_VELOOM_CLOSE_RE, " ");
}

function normalizeForComparison(text: string): string {
  return text.toLowerCase().replace(/[\s，,。.：:;；!！?？"'`~—\-_/\\()（）[\]【】<>《》「」『』]+/g, "");
}

function matchesCustomInstructionsLeak(candidate: string, customInstructions?: string | null): boolean {
  const custom = customInstructions?.trim();
  if (!custom) return false;
  const normCustom = normalizeForComparison(custom);
  const normCandidate = normalizeForComparison(candidate);
  if (normCustom.length < 6 || normCandidate.length < 4) return false;
  if (normCustom.startsWith(normCandidate)) return true;
  const prefixAnchor = normCustom.slice(0, Math.min(normCustom.length, 16));
  return prefixAnchor.length >= 6 && normCandidate.startsWith(prefixAnchor);
}

function stripOuterWrappers(text: string): string {
  let out = text.trim();
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    for (const [open, close] of WRAPPER_PAIRS) {
      if (out.startsWith(open) && out.endsWith(close) && out.length > open.length + close.length) {
        out = out.slice(open.length, out.length - close.length).trim();
        changed = true;
      }
    }
    if (!changed) break;
  }
  return out;
}

export function sanitizeAutoSessionTitle(
  raw: string | null | undefined,
  options?: { customInstructions?: string | null; maxLength?: number }
): string | null {
  if (!raw || typeof raw !== "string") return null;
  const maxLength = Math.max(8, options?.maxLength ?? AUTO_TITLE_DEFAULT_MAX_LENGTH);
  const stripped = stripVeloomWrapperTags(raw);
  const firstLine = stripped
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return null;

  let cleaned = firstLine
    .replace(/^#{1,6}\s+/, "")
    .replace(/^[-*•]\s+/, "")
    .replace(/^\d+[.)、]\s+/, "")
    .replace(/^(?:对话)?标题\s*[:：]\s*/i, "")
    .replace(/^title\s*[:：]\s*/i, "")
    .replace(/\s+/g, " ")
    .replace(/[。.：:;；]+$/u, "")
    .trim();
  cleaned = stripOuterWrappers(cleaned)
    .replace(/[。.：:;；]+$/u, "")
    .trim();

  if (!cleaned || cleaned === "新对话") return null;
  if (cleaned.startsWith("<") || /<veloom_/i.test(cleaned)) return null;
  if (matchesCustomInstructionsLeak(cleaned, options?.customInstructions)) return null;

  return cleaned.slice(0, maxLength).trim() || null;
}

export function assemblePromptContentBlocks(params: {
  text: string;
  refLines?: string[];
  handoff?: string | null;
  loomInjection?: string | null;
  imageBlocks?: acp.ContentBlock[];
}): acp.ContentBlock[] {
  const imageBlocks = params.imageBlocks ?? [];
  const refLines = (params.refLines ?? []).filter(Boolean);
  // Keep the user's actual message in block 0 so ACP CLIs that derive session titles
  // from the beginning of the first user turn never see Veloom's internal XML wrappers.
  const userText =
    params.text.trim() ||
    (imageBlocks.length > 0
      ? "请结合附带的图片内容进行说明与处理。"
      : "请结合附带的参考内容进行说明与处理。");
  const injectedParts: string[] = [];
  if (refLines.length > 0) {
    injectedParts.push(`<veloom_referenced_context>\n${refLines.join("\n\n")}\n</veloom_referenced_context>`);
  }
  if (params.handoff) {
    injectedParts.push(params.handoff);
  }
  if (params.loomInjection) {
    injectedParts.push(params.loomInjection);
  }

  const blocks: acp.ContentBlock[] = [{ type: "text", text: userText }];
  if (injectedParts.length > 0) {
    blocks.push({ type: "text", text: injectedParts.join("\n\n") });
  }
  blocks.push(...imageBlocks);
  return blocks;
}

export function sanitizeFallbackSessionTitle(
  raw: string | null | undefined,
  maxLength = FALLBACK_TITLE_DEFAULT_MAX_LENGTH
): string {
  if (!raw || typeof raw !== "string") return "新对话";
  const firstLine = stripVeloomWrapperTags(raw)
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .find(Boolean);
  if (!firstLine) return "新对话";
  const clamped = firstLine.slice(0, Math.max(8, maxLength)).trim();
  return clamped || "新对话";
}

function buildAutoTitleUserPrompt(params: {
  userText: string;
  assistantText: string;
  attachments?: PromptAttachment[];
}): string {
  const parts: string[] = [];
  const userExcerpt = stripVeloomWrapperTags(params.userText).trim().slice(0, EXCERPT_MAX_CHARS);
  if (userExcerpt) {
    parts.push(`用户首轮提问：\n${userExcerpt}`);
  }
  const attNames = (params.attachments ?? [])
    .filter((a) => a.kind !== "loom_note")
    .slice(0, 4)
    .map((a) => (a.kind === "image" ? `[图片] ${a.name}` : a.name))
    .filter(Boolean);
  if (attNames.length > 0) {
    parts.push(`附带文件：${attNames.join("、")}`);
  }
  // A separate title request must not replay a matter label echoed in the model's answer.
  const assistantExcerpt = params.attachments?.some((a) => a.kind === "loom_note")
    ? ""
    : params.assistantText.trim().slice(0, EXCERPT_MAX_CHARS);
  if (assistantExcerpt) {
    parts.push(`助手首轮回复摘要：\n${assistantExcerpt}`);
  }
  parts.push("请直接输出一个简洁的对话标题：");
  return parts.join("\n\n");
}

export interface GenerateApiAutoSessionTitleParams {
  profile: ApiProviderProfile;
  modelId: string | null;
  userText: string;
  assistantText: string;
  attachments?: PromptAttachment[];
  customInstructions?: string | null;
  parentSignal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface GenerateApiAutoSessionTitleResult {
  title: string | null;
  usage: UsageInfo | null;
  durationMs: number;
}

export async function generateApiAutoSessionTitle(
  params: GenerateApiAutoSessionTitleParams
): Promise<GenerateApiAutoSessionTitleResult> {
  const startedAt = Date.now();
  const modelId = params.modelId || params.profile.defaultModel || params.profile.models[0] || null;
  const onlyMatter = params.attachments?.length && params.attachments.every((a) => a.kind === "loom_note");
  if (!modelId || (onlyMatter && !stripVeloomWrapperTags(params.userText).trim())) {
    return { title: null, usage: null, durationMs: 0 };
  }
  const searchCap = inspectNativeSearchCapability({ profile: params.profile, modelId });
  if (searchCap.forcedByModel && !searchCap.canDisableSearch) {
    return { title: null, usage: null, durationMs: 0 };
  }
  const userPrompt = buildAutoTitleUserPrompt({
    userText: params.userText,
    assistantText: params.assistantText,
    attachments: params.attachments,
  });

  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (params.parentSignal) {
    if (params.parentSignal.aborted) {
      return { title: null, usage: null, durationMs: 0 };
    }
    params.parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? AUTO_TITLE_TIMEOUT_MS);

  let rawReply = "";
  let reportedUsage: UsageInfo | null = null;
  try {
    await runApiTurn({
      profile: params.profile,
      modelId,
      thoughtLevel: null,
      systemPrompt: AUTO_TITLE_SYSTEM_PROMPT,
      messages: [{ role: "user", content: userPrompt }],
      callbacks: {
        onTextDelta: (delta) => {
          if (rawReply.length < 240) {
            rawReply += delta;
          }
        },
        onUsage: (usage) => {
          reportedUsage = usage;
        },
      },
      signal: controller.signal,
      nativeSearch: { enabled: false, forceDisable: true },
      maxToolRounds: 0,
      maxRetries: 0,
      fetchImpl: params.fetchImpl,
    });
  } catch {
    return { title: null, usage: reportedUsage, durationMs: Date.now() - startedAt };
  } finally {
    clearTimeout(timer);
    params.parentSignal?.removeEventListener("abort", onParentAbort);
  }

  const title = sanitizeAutoSessionTitle(rawReply, {
    customInstructions: params.customInstructions,
    maxLength: AUTO_TITLE_DEFAULT_MAX_LENGTH,
  });
  return {
    title,
    usage: reportedUsage,
    durationMs: Date.now() - startedAt,
  };
}

export interface ScheduleApiAutoSessionTitleRuntime {
  autoTitleEligibleSessions: Set<string>;
  getSession: (sessionId: string) => SessionRecord | null;
  renameSession: (sessionId: string, title: string) => SessionRecord;
  emitSessionUpdated: (sessionId: string, session: SessionRecord) => void;
  recordUsage?: (usage: UsageInfo, durationMs: number) => void;
  parentSignal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export async function runApiAutoSessionTitleTask(
  rt: ScheduleApiAutoSessionTitleRuntime,
  params: {
    sessionId: string;
    profile: ApiProviderProfile;
    modelId: string | null;
    providerId: ProviderId;
    userText: string;
    assistantText: string;
    attachments?: PromptAttachment[];
    customInstructions?: string | null;
    timeoutMs?: number;
  }
): Promise<SessionRecord | null> {
  if (!rt.autoTitleEligibleSessions.has(params.sessionId)) return null;
  const result = await generateApiAutoSessionTitle({
    profile: params.profile,
    modelId: params.modelId,
    userText: params.userText,
    assistantText: params.assistantText,
    attachments: params.attachments,
    customInstructions: params.customInstructions,
    parentSignal: rt.parentSignal,
    fetchImpl: rt.fetchImpl,
    timeoutMs: params.timeoutMs,
  });

  if (result.usage && rt.recordUsage) {
    try {
      rt.recordUsage(result.usage, result.durationMs);
    } catch {
      // ignore usage write failure
    }
  }

  if (!rt.autoTitleEligibleSessions.has(params.sessionId)) {
    return null;
  }
  rt.autoTitleEligibleSessions.delete(params.sessionId);

  if (!result.title) return null;
  const existing = rt.getSession(params.sessionId);
  if (!existing) return null;
  if (existing.title === result.title) return existing;

  try {
    const updated = rt.renameSession(params.sessionId, result.title);
    rt.emitSessionUpdated(params.sessionId, updated);
    return updated;
  } catch {
    return null;
  }
}
