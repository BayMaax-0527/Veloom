export const VELOOM_CANVAS_CONTEXT_OPEN = "<veloom_canvas_context>";
export const VELOOM_CANVAS_CONTEXT_CLOSE = "</veloom_canvas_context>";

const SYNTHETIC_REWRITE_PREFIXES = [
  "针对文件 `",
  "针对代码文件 `",
  "针对表格 `",
  "针对 Word 文档 `",
  "针对演示文稿 `",
  "基于思维导图 `",
];

const SYSTEM_REWRITE_BOILERPLATE_PREFIXES = [
  "请直接针对这段文字按要求修订",
  "请直接按要求修订",
  "请帮我优化这段表达",
  "请帮我优化或修复这段代码",
  "请帮我润色优化或直接修改原文档对应位置：",
  "请帮我优化文案结构或修改原 PPT 对应页面：",
  "请帮我分析或修改该区域数据：",
  "请帮我分析、提炼或针对该位置给出修改建议：",
  "请按以下要求继续调整并重新通过 `veloom_propose_edit` 提交修订草稿：",
  "（如需直接修改或扩充导图结构，请优先调用 `veloom_propose_mindmap_edit`",
  "节点 ID 索引：",
  "原句：",
  "建议稿：",
];

function stripTaggedCanvasContext(raw: string): string {
  let text = raw;
  for (;;) {
    const start = text.indexOf(VELOOM_CANVAS_CONTEXT_OPEN);
    if (start < 0) break;
    const end = text.indexOf(VELOOM_CANVAS_CONTEXT_CLOSE, start + VELOOM_CANVAS_CONTEXT_OPEN.length);
    if (end < 0) {
      text = text.slice(0, start);
      break;
    }
    text = text.slice(0, start) + text.slice(end + VELOOM_CANVAS_CONTEXT_CLOSE.length);
  }
  return text;
}

/**
 * Extracts only the user's genuinely typed natural-language input for Context Loom chat ingestion,
 * stripping auto-injected workspace file / selection / spreadsheet / mindmap / Office excerpts
 * and synthetic MCP rewrite tool wrappers so revoked workspace content never leaks via chat.
 */
export function extractPureUserChatTextForLoom(rawContent: string): string {
  if (!rawContent) return "";
  const untagged = stripTaggedCanvasContext(rawContent).trim();
  if (!untagged) return "";

  const isSyntheticCanvasPrompt =
    SYNTHETIC_REWRITE_PREFIXES.some((prefix) => untagged.startsWith(prefix)) ||
    untagged.includes("veloom_propose_edit") ||
    untagged.includes("veloom_propose_mindmap_edit");

  if (!isSyntheticCanvasPrompt) {
    return untagged;
  }

  const lines = untagged.split(/\r?\n/);
  const userLines: string[] = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !trimmed) continue;
    if (i === 0 && SYNTHETIC_REWRITE_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) {
      continue;
    }
    if (trimmed.startsWith(">")) continue;

    if (trimmed.startsWith("改写要求：")) {
      const val = trimmed.slice("改写要求：".length).trim();
      if (val) userLines.push(val);
      continue;
    }
    if (trimmed.startsWith("用户指令：")) {
      const val = trimmed.slice("用户指令：".length).trim();
      if (val) userLines.push(val);
      continue;
    }

    let matchedBoilerplate = false;
    for (const bp of SYSTEM_REWRITE_BOILERPLATE_PREFIXES) {
      if (trimmed.startsWith(bp)) {
        matchedBoilerplate = true;
        if (bp.endsWith("：")) {
          const tail = trimmed.slice(bp.length).trim();
          if (
            tail &&
            !bp.startsWith("原句：") &&
            !bp.startsWith("建议稿：") &&
            !bp.startsWith("节点 ID 索引：")
          ) {
            userLines.push(tail);
          }
        }
        break;
      }
    }
    if (matchedBoilerplate) continue;
    if (trimmed.includes("veloom_propose_edit") || trimmed.includes("veloom_propose_mindmap_edit")) {
      continue;
    }
  }

  return userLines.join("\n").trim();
}
