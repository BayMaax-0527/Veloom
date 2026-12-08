import {
  LOOM_MAX_DOC_CHARS,
  type LoomDocRole,
  type LoomSelfAnchor,
  type LoomUserRule,
} from "../../shared/src/Types.js";

export type LoomDocRewriteMode = "selection" | "full";

export interface LoomDocRewriteSlice {
  originalText: string;
  matchedScope: "exact" | "block" | "full";
}

export interface LoomDocRewritePromptInput {
  title: string;
  role: LoomDocRole;
  mode: LoomDocRewriteMode;
  currentContent: string;
  selectedText?: string;
  selectionStart?: number;
  instruction?: string;
  previousReplacement?: string;
  selfAnchor?: LoomSelfAnchor | null;
  rules?: readonly LoomUserRule[];
}

export interface LoomDocRewritePrompts {
  systemPrompt: string;
  userPrompt: string;
  slice: LoomDocRewriteSlice;
}

export interface LoomDocRewriteParsed {
  replacement: string;
  rationale: string;
}

const ROLE_LABELS: Record<LoomDocRole, string> = {
  entity: "人物与组织",
  matter: "事项与项目",
  domain: "领域与知识",
  case: "案例与复盘",
  playbook: "方法与套路",
};

function normalizeForLooseMatch(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```[^\n]*\n?|\n?```/g, ""))
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

interface MarkdownBlockSpan {
  start: number;
  end: number;
  raw: string;
  normalized: string;
}

function splitMarkdownBlockSpans(markdown: string): MarkdownBlockSpan[] {
  const spans: MarkdownBlockSpan[] = [];
  const regex = /\r?\n[ \t]*\r?\n+/g;
  let lastIndex = 0;
  let match = regex.exec(markdown);
  while (match) {
    const end = match.index;
    const raw = markdown.slice(lastIndex, end);
    if (raw.trim().length > 0) {
      spans.push({
        start: lastIndex,
        end,
        raw,
        normalized: normalizeForLooseMatch(raw),
      });
    }
    lastIndex = end + match[0].length;
    match = regex.exec(markdown);
  }
  const tail = markdown.slice(lastIndex);
  if (tail.trim().length > 0) {
    spans.push({
      start: lastIndex,
      end: markdown.length,
      raw: tail,
      normalized: normalizeForLooseMatch(tail),
    });
  }
  return spans;
}

/**
 * Resolves a unique slice of `currentContent` that `applyTextReplacement` can safely replace.
 * When `selectedText` comes from rendered preview / WYSIWYG mode (missing raw Markdown tokens),
 * expands to the minimal unique contiguous Markdown block span containing the selection.
 */
export function locateLoomSelectionSlice(
  currentContent: string,
  mode: LoomDocRewriteMode,
  selectedText?: string,
  selectionStart?: number
): LoomDocRewriteSlice {
  if (mode === "full") {
    return { originalText: currentContent, matchedScope: "full" };
  }
  const needle = (selectedText ?? "").trim();
  if (!needle) {
    throw new Error("请先选中需要改写的正文。");
  }
  if (selectionStart !== undefined) {
    if (!Number.isSafeInteger(selectionStart) || selectionStart < 0 ||
        currentContent.slice(selectionStart, selectionStart + needle.length) !== needle) {
      throw new Error("文档内容已变化，请重新选中需要改写的文字。");
    }
    return { originalText: needle, matchedScope: "exact" };
  }

  // 1. Exact literal match (unique occurrence)
  const exactIdx = currentContent.indexOf(needle);
  if (exactIdx >= 0) {
    if (currentContent.indexOf(needle, exactIdx + 1) >= 0) {
      throw new Error("这段文字出现了多次，请在源码中选中目标位置，或扩大选区后重试。");
    }
    return { originalText: needle, matchedScope: "exact" };
  }

  // 2. Normalized contiguous Markdown block match (unique occurrence)
  const normalizedNeedle = normalizeForLooseMatch(needle);
  if (normalizedNeedle.length >= 2) {
    const spans = splitMarkdownBlockSpans(currentContent);
    const matches: Array<{ start: number; end: number; blockCount: number }> = [];
    for (let i = 0; i < spans.length; i += 1) {
      let combined = "";
      for (let j = i; j < Math.min(spans.length, i + 8); j += 1) {
        combined = combined ? `${combined} ${spans[j].normalized}` : spans[j].normalized;
        if (combined.includes(normalizedNeedle)) {
          matches.push({ start: spans[i].start, end: spans[j].end, blockCount: j - i + 1 });
          break;
        }
      }
    }
    if (matches.length > 0) {
      // Keep only minimal spans that are not strict supersets of another matched span
      const minimal = matches.filter(
        (m) => !matches.some((other) => other !== m && other.start >= m.start && other.end <= m.end)
      );
      if (minimal.length === 1) {
        const chosen = minimal[0];
        const rawSlice = currentContent.slice(chosen.start, chosen.end);
        const verifyIdx = currentContent.indexOf(rawSlice);
        const normalized = normalizeForLooseMatch(rawSlice);
        if (normalized.indexOf(normalizedNeedle) === normalized.lastIndexOf(normalizedNeedle) &&
            verifyIdx >= 0 && currentContent.indexOf(rawSlice, verifyIdx + 1) < 0) {
          return { originalText: rawSlice, matchedScope: "block" };
        }
      }
    }
  }

  throw new Error("无法唯一定位这段文字，请在源码中选择目标片段，或扩大选区后重试。");
}

export function buildLoomDocRewritePrompts(input: LoomDocRewritePromptInput): LoomDocRewritePrompts {
  const slice = locateLoomSelectionSlice(input.currentContent, input.mode, input.selectedText, input.selectionStart);
  const roleLabel = ROLE_LABELS[input.role] ?? input.role;
  const enabledRules = (input.rules ?? []).filter((r) => r.enabled && !r.suppressed);

  const systemLines = [
    "你是个人脉络（知识文档）编辑助手，擅长将零散的脉络笔记整理成结构清晰、事实准确、便于后续检索和引用的纯 Markdown 文档。",
    "硬性要求：",
    "1. 严禁编造原文中不存在的日期、人名、数字、结论或外部承诺；如原文信息不足可保留原有表述。",
    "2. 保留纯净的中文 Markdown 排版（合理使用二级/三级标题、要点列表、加粗关键词），不要在正文中插入内部系统 ID、锚点哈希或元信息注释。",
    `3. 文档字数不得超过 ${LOOM_MAX_DOC_CHARS} 字。`,
    "4. 必须严格按以下 XML 标签格式输出，标签外不要添加额外说明或代码块围栏：",
    "<rationale>用 1-2 句简洁中文说明本次整理或改写的核心改动</rationale>",
    "<replacement>",
    "这里放可直接替换原文的最终 Markdown 内容",
    "</replacement>",
  ];

  if (input.selfAnchor && (input.selfAnchor.ownerName || input.selfAnchor.role || input.selfAnchor.goal)) {
    const parts = [
      input.selfAnchor.ownerName ? `姓名：${input.selfAnchor.ownerName}` : "",
      input.selfAnchor.role ? `角色：${input.selfAnchor.role}` : "",
      input.selfAnchor.goal ? `核心目标：${input.selfAnchor.goal}` : "",
      input.selfAnchor.bias ? `风格偏好：${input.selfAnchor.bias}` : "",
    ].filter(Boolean);
    if (parts.length > 0) {
      systemLines.push("", `用户身份背景：${parts.join("；")}`);
    }
  }

  if (enabledRules.length > 0) {
    systemLines.push("", "需遵守的用户规则：");
    for (const rule of enabledRules.slice(0, 8)) {
      systemLines.push(`- [${rule.strength === "hard" ? "硬性要求" : "偏好"}] ${rule.statement}`);
    }
  }

  const defaultInstruction =
    input.mode === "full"
      ? "请整篇重新梳理结构、合并重复表述、提炼清晰的小节标题与要点列表，保持全部关键事实完整无遗漏。"
      : "请结合上下文优化所选片段的表达，使其更清晰、准确、简洁，并与上下文语气和 Markdown 结构保持一致。";
  const instruction = input.instruction?.trim() || defaultInstruction;

  const userLines: string[] = [
    `文档标题：${input.title}`,
    `文档分类：${roleLabel}`,
    `改写范围：${
      slice.matchedScope === "exact"
        ? "仅改写下方【待替换片段】（必须可直接原位替换该片段，不要重复输出上下文其他段落）"
        : slice.matchedScope === "block"
          ? "改写下方【待替换段落】中与用户选中内容相关的部分，同时保留该段落内未涉及的其他内容，使输出可直接原位替换整段"
          : "整篇重写与整理，输出完整文档 Markdown 正文"
    }`,
    "",
    `改写要求：${instruction}`,
  ];

  if (input.previousReplacement?.trim()) {
    userLines.push("", "上一版 AI 草稿（请在此基础上按最新要求继续调整）：", input.previousReplacement.trim());
  }

  if (slice.matchedScope === "exact" || slice.matchedScope === "block") {
    if (slice.matchedScope === "block" && input.selectedText?.trim()) {
      userLines.push("", "用户重点选中的文本：", input.selectedText.trim());
    }
    userLines.push(
      "",
      "【完整文档上下文（仅供参考，请勿重复输出其他段落）】：",
      input.currentContent.slice(0, 12000),
      "",
      "【待替换原文（<replacement> 必须直接替换这一整块）】：",
      slice.originalText
    );
  } else {
    if (input.mode === "selection" && input.selectedText?.trim()) {
      userLines.push("", "用户选中的目标内容：", input.selectedText.trim());
    }
    userLines.push("", "【当前文档全文】：", input.currentContent);
  }

  return {
    systemPrompt: systemLines.join("\n"),
    userPrompt: userLines.join("\n"),
    slice,
  };
}

function stripOuterMarkdownFence(text: string): string {
  const trimmed = text.trim();
  const match = trimmed.match(/^```(?:markdown|md)?\s*\r?\n([\s\S]*?)\r?\n```$/i);
  return match ? match[1].trim() : trimmed;
}

export function parseLoomDocRewriteResponse(rawOutput: string): LoomDocRewriteParsed {
  const raw = rawOutput.trim();
  const rationaleMatch = raw.match(/<rationale>([\s\S]*?)<\/rationale>/i);
  const replacementMatch = raw.match(/<replacement>([\s\S]*?)<\/replacement>/i);

  const rationale = (rationaleMatch?.[1] ?? "").trim() || "已按要求完成脉络文档改写与结构整理";
  let replacement = replacementMatch ? replacementMatch[1] : raw;

  if (!replacementMatch && rationaleMatch) {
    replacement = raw.replace(rationaleMatch[0], "");
  }

  replacement = stripOuterMarkdownFence(replacement);
  if (!replacement) {
    throw new Error("AI 未返回有效的改写内容，请重试或补充更具体的要求。");
  }
  return { replacement, rationale };
}
