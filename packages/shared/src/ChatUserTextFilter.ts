export const VELOOM_CANVAS_CONTEXT_OPEN = "<veloom_canvas_context>";
export const VELOOM_CANVAS_CONTEXT_CLOSE = "</veloom_canvas_context>";

const SYNTHETIC_REWRITE_PREFIXES = [
  // zh-CN
  "针对文件 `",
  "针对代码文件 `",
  "针对表格 `",
  "针对 Word 文档 `",
  "针对演示文稿 `",
  "针对 PDF 文件 `",
  "针对思维导图 `",
  "基于思维导图 `",
  "关于文件 `",
  "关于图表文件 `",
  "关于当前预览图表「",
  "参考我在内置浏览器中打开的网页",
  "请帮我审阅文件 `",
  "请帮我读取并分析项目文件 `",
  "请查看项目图表文件 `",
  "以下是当前项目分支 `",
  "以下是内置终端（",
  "参考当前预览的",
  // en-US
  "For range `",
  "For the proposed revision in `",
  "For the selected excerpt in `",
  "For the selected snippet in `",
  "For the match “",
  "Regarding the suggested revision for `",
  "Regarding the selected passage in `",
  "Regarding the selection in `",
  "Regarding the data item (",
  "Regarding the selected data point (",
  "Based on mind map `",
  "Please review the Git changes for `",
  "Here are the local changes on branch `",
  "Reference the web page open in the built-in browser",
  "Here is the selected output from the built-in terminal (",
  "Here is the recent output from the built-in terminal (",
  "Reference the previewed ",
  "Please read and analyze project file `",
  "Please inspect project chart file `",
];

const USER_INSTRUCTION_PREFIXES = [
  "改写要求：",
  "用户指令：",
  "Rewrite instruction:",
  "Rewrite instructions:",
  "User instruction:",
];

const SYSTEM_REWRITE_BOILERPLATE_PREFIXES = [
  // zh-CN
  "请直接针对这段文字按要求修订",
  "请直接按要求修订",
  "请帮我优化这段表达",
  "请帮我优化或修复这段代码",
  "请帮我润色优化或直接修改原文档对应位置：",
  "请帮我优化文案结构或修改原 PPT 对应页面：",
  "请帮我分析或修改该区域数据：",
  "请帮我分析、提炼或针对该位置给出修改建议：",
  "请结合上下文帮我解析或提炼要点：",
  "请帮我结合以上页面内容进行总结、提炼要点或继续处理：",
  "请帮我分析该页面的要点：",
  "请检查潜在问题、边界情况或优化建议：",
  "请帮我梳理这些改动并指出需要重点核对的地方：",
  "请帮我分析原因或给出下一步处理建议：",
  "请按以下要求继续迭代优化：",
  "请按以下要求继续调整并重新通过 `veloom_propose_edit` 提交修订草稿：",
  "（如需直接修改或扩充导图结构，请优先调用 `veloom_propose_mindmap_edit`",
  "节点 ID 索引：",
  "原句：",
  "建议稿：",
  "- 标题：",
  "- 链接：",
  // en-US
  "Please improve the phrasing",
  "Please improve this passage",
  "Please optimize or fix this code snippet",
  "Please polish or directly edit this part of the document:",
  "Please refine the copy and structure or update this slide:",
  "Please help analyze or update the data in this range:",
  "Please analyze, summarize, or suggest edits for this section:",
  "Please explain or summarize the key points in context:",
  "Please summarize, extract key points, or continue based on this page:",
  "Please analyze the key points of this page:",
  "Please help analyze, expand, or work from these selected nodes:",
  "Please refine it according to the following instructions and resubmit a revision draft via `veloom_propose_edit`:",
  "Please adjust it according to the instructions below and submit a revised draft via `veloom_propose_edit`:",
  "Please revise this passage accordingly",
  "Please revise as requested and submit a reviewable draft",
  "Please revise this code snippet as requested",
  "Please iterate and improve it with the following requirements:",
  "Check for potential issues, edge cases, or improvements:",
  "Please summarize these changes and flag areas needing attention:",
  "Please analyze the cause or suggest next steps:",
  "(To directly modify or expand the mind map structure",
  "Node ID index:",
  "Original:",
  "Suggested:",
  "Proposed:",
  "- Title:",
  "- URL:",
];

const CONTEXT_ONLY_BOILERPLATE_PREFIXES = [
  "原句：",
  "建议稿：",
  "节点 ID 索引：",
  "- 标题：",
  "- 链接：",
  "Original:",
  "Suggested:",
  "Proposed:",
  "Node ID index:",
  "- Title:",
  "- URL:",
];

function isSyntheticPromptHeader(text: string): boolean {
  if (SYNTHETIC_REWRITE_PREFIXES.some((prefix) => text.startsWith(prefix))) return true;
  if (text.startsWith("For ")) {
    const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
    if (
      firstLine.includes(" in Word document `") ||
      firstLine.includes(" in presentation `") ||
      firstLine.includes(" in mind map `") ||
      (firstLine.includes(" in `") && firstLine.endsWith(":"))
    ) {
      return true;
    }
  }
  return false;
}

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
 * stripping auto-injected workspace file / selection / spreadsheet / mindmap / Office / browser /
 * git / terminal excerpts and synthetic MCP rewrite tool wrappers so revoked workspace content
 * never leaks via chat. Preserves multi-line user instructions and stays strictly idempotent.
 */
export function extractPureUserChatTextForLoom(rawContent: string): string {
  if (!rawContent) return "";
  const untagged = stripTaggedCanvasContext(rawContent).trim();
  if (!untagged) return "";

  const isSyntheticCanvasPrompt = isSyntheticPromptHeader(untagged);
  if (!isSyntheticCanvasPrompt) {
    return untagged;
  }

  const lines = untagged.split(/\r?\n/);
  const userLines: string[] = [];
  let inFence = false;
  let capturingUserInstruction = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) {
      inFence = !inFence;
      capturingUserInstruction = false;
      continue;
    }
    if (inFence) continue;
    if (!trimmed) continue;
    if (i === 0 && isSyntheticPromptHeader(trimmed)) {
      capturingUserInstruction = false;
      continue;
    }
    if (trimmed.startsWith(">")) {
      capturingUserInstruction = false;
      continue;
    }

    const instrPrefix = USER_INSTRUCTION_PREFIXES.find((prefix) => trimmed.startsWith(prefix));
    if (instrPrefix) {
      const val = trimmed.slice(instrPrefix.length).trim();
      if (val) userLines.push(val);
      capturingUserInstruction = true;
      continue;
    }

    let matchedBoilerplate = false;
    for (const bp of SYSTEM_REWRITE_BOILERPLATE_PREFIXES) {
      if (trimmed.startsWith(bp)) {
        matchedBoilerplate = true;
        const isContextOnly = CONTEXT_ONLY_BOILERPLATE_PREFIXES.some((c) => bp.startsWith(c));
        if ((bp.endsWith("：") || bp.endsWith(":")) && !isContextOnly) {
          const tail = trimmed.slice(bp.length).trim();
          if (tail) userLines.push(tail);
          capturingUserInstruction = true;
        } else {
          capturingUserInstruction = false;
        }
        break;
      }
    }
    if (matchedBoilerplate) continue;
    if (
      trimmed.includes("并通过 MCP 工具 veloom_propose_edit") ||
      trimmed.includes("优先调用 `veloom_propose_mindmap_edit`") ||
      trimmed.includes("using the MCP tool veloom_propose_edit") ||
      trimmed.includes("via MCP tool veloom_propose_edit") ||
      trimmed.includes("calling the `veloom_propose_mindmap_edit` tool")
    ) {
      capturingUserInstruction = false;
      continue;
    }
    if (capturingUserInstruction) {
      userLines.push(trimmed);
    }
  }

  return userLines.join("\n").trim();
}
