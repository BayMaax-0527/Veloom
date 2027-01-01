import { createHash } from "node:crypto";
import type * as acp from "@agentclientprotocol/sdk";
import { sanitizeApprovalText, sanitizeJsonForApprovalDisplay } from "./ApprovalTextSanitizer.js";

export const MAX_APPROVAL_DETAIL_CHARS = 16_000;
const MAX_PERM_KEY_RAW_ARGS_CHARS = 1024;
const STRICT_MCP_TITLE_RE = /^mcp\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_:-]+)$/;

const SHELL_COMMAND_INPUT_KEYS = [
  "command",
  "cmd",
  "Command",
  "Cmd",
  "shell_command",
  "shellCommand",
  "ShellCommand",
] as const;

const BUILTIN_WORKSPACE_MCP_TOOL_ENTRIES: ReadonlyArray<readonly [string, string]> = [
  ["glob_project_files", "查找项目文件"],
  ["veloom_get_canvas_selection", "读取当前工作台选区"],
  ["veloom_propose_mindmap_edit", "提交思维导图修订建议"],
  ["veloom_propose_edit", "提交修订草稿"],
  ["veloom_run_python", "运行便携 Python 分析"],
  ["veloom_job_list", "列出后台任务"],
  ["veloom_job_output", "读取后台任务输出"],
  ["veloom_job_kill", "停止后台任务"],
  ["veloom_save_personal_skill", "审阅并保存技能或参数对照表"],
  ["veloom_read_skill", "读取技能或参数对照表"],
  ["veloom_open_workbench_view", "聚焦右栏工作台视图"],
  ["veloom_git_inspect", "查看项目 Git 状态与差异"],
  ["veloom_document_convert", "转换 Office 文档格式"],
  ["veloom_document_recalculate", "重算表格公式"],
  ["veloom_transcribe_audio", "转写音视频文件"],
  ["veloom_mail_list_accounts", "查看内置邮箱账号"],
  ["veloom_mail_search", "检索邮箱邮件"],
  ["veloom_mail_read", "读取邮件正文"],
  ["veloom_calendar_list_sources", "查看内置日历源"],
  ["veloom_calendar_list_events", "查询日程安排"],
  ["veloom_todo_write", "更新会话待办清单"],
  ["veloom_ask_user", "向用户提问"],
  ["veloom_exit_plan_mode", "提交计划审批"],
  ["veloom_document_render", "查看文档快照"],
  ["veloom_read_pdf", "读取 PDF 文档"],
  ["veloom_edit_pdf", "编辑 PDF 文档"],
  ["veloom_present_files", "展示成果交付卡"],
  ["veloom_get_goal", "查看持续目标状态"],
  ["veloom_create_goal", "创建持续执行目标"],
  ["veloom_update_goal", "更新持续目标进度"],
  ["veloom_browser_navigate", "内置浏览器打开网址"],
  ["veloom_browser_snapshot", "获取内置浏览器交互快照"],
  ["veloom_browser_act", "操控内置浏览器页面元素"],
  ["veloom_browser_scroll_wait", "滚动内置浏览器页面"],
  ["veloom_browser_extract", "提取内置浏览器页面内容"],
  ["veloom_browser_screenshot", "截取内置浏览器当前视口"],
  ["veloom_browser_request_human", "邀请人工接管内置浏览器"],
  ["veloom_present", "暂存 Loomi 结构化成果"],
  ["veloom_loomi_settings", "查看或调整 Loomi 设置"],
];

export const BUILTIN_WORKSPACE_MCP_TOOL_LABELS: ReadonlyMap<string, string> = new Map(
  BUILTIN_WORKSPACE_MCP_TOOL_ENTRIES
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function clipApprovalDetail(text: string, maxChars = MAX_APPROVAL_DETAIL_CHARS): string {
  const clean = sanitizeApprovalText(text);
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars)}\n…[已截断：原始共 ${clean.length} 字符]`;
}

function normalizeShellCommandValue(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (trimmed) parts.push(trimmed);
      } else if (typeof item === "number" || typeof item === "boolean") {
        parts.push(String(item));
      }
    }
    return parts.join(" ").trim();
  }
  return "";
}

export function extractShellCommandText(rawInput: unknown, fallbackTitle?: string | null): string {
  if (isRecord(rawInput)) {
    for (const key of SHELL_COMMAND_INPUT_KEYS) {
      if (!(key in rawInput)) continue;
      const extracted = normalizeShellCommandValue(rawInput[key]);
      if (extracted) return extracted;
    }
  }
  return typeof fallbackTitle === "string" ? fallbackTitle.trim() : "";
}

export function hasShellCommandInput(rawInput: unknown): boolean {
  return extractShellCommandText(rawInput).length > 0;
}

export function getBuiltinWorkspaceMcpToolLabel(tool?: string): string | undefined {
  return tool ? BUILTIN_WORKSPACE_MCP_TOOL_LABELS.get(tool) : undefined;
}

export function formatMcpApprovalDisplay(input: {
  server?: string;
  tool?: string;
  fallbackTitle?: string | null;
  description?: string;
  readableHint?: string;
  argsPreview?: string;
}): { title: string; summary: string } {
  const { server, tool, fallbackTitle, description, readableHint, argsPreview } = input;
  const isBuiltinWorkspace = server === "veloom-workspace";
  const builtinLabel = isBuiltinWorkspace ? getBuiltinWorkspaceMcpToolLabel(tool) : undefined;

  let title: string;
  if (builtinLabel) {
    title = builtinLabel;
  } else if (server && tool) {
    title = `MCP 工具：${server} / ${tool}`;
  } else if (server) {
    title = `MCP 确认：${server}`;
  } else {
    title = sanitizeApprovalText(fallbackTitle?.trim() || "") || "MCP 工具调用确认";
  }

  const summaryParts: string[] = [];
  if (server && tool) {
    summaryParts.push(
      isBuiltinWorkspace
        ? `工作台工具「${server} / ${tool}」请求执行操作，请确认是否允许。`
        : `外部 MCP 工具「${server} / ${tool}」请求执行操作，请确认是否允许。`
    );
  } else if (server) {
    summaryParts.push(`MCP 服务「${server}」请求执行操作，请确认是否允许。`);
  } else {
    summaryParts.push("AI 请求调用外部 MCP 工具，请确认是否允许。");
  }
  if (description) {
    summaryParts.push(description);
  } else if (readableHint) {
    summaryParts.push(clipApprovalDetail(readableHint));
  }
  if (argsPreview) {
    summaryParts.push(`参数：${argsPreview}`);
  }

  return {
    title: sanitizeApprovalText(title),
    summary: sanitizeApprovalText(summaryParts.join("\n")),
  };
}

export function summarizeNativePermission(params: acp.RequestPermissionRequest): {
  title: string;
  kind: string;
  summary: string;
} {
  const tc = params.toolCall;
  const rawTitle = sanitizeApprovalText(tc?.title || tc?.kind || "执行操作").trim() || "执行操作";
  const kind = tc?.kind || "other";
  const isSensitiveNativeKind = kind === "execute" || kind === "edit" || kind === "delete" || kind === "move";

  if (!isSensitiveNativeKind) {
    if (
      rawTitle === "veloom_get_canvas_selection" ||
      rawTitle === "mcp.veloom-workspace.veloom_get_canvas_selection"
    ) {
      return {
        title: "读取当前工作台选区",
        kind,
        summary: "允许 AI 读取你在 Veloom 中打开的文件与选中段落。",
      };
    }
    if (
      rawTitle === "veloom_propose_mindmap_edit" ||
      rawTitle === "mcp.veloom-workspace.veloom_propose_mindmap_edit"
    ) {
      return {
        title: "提交思维导图修订建议",
        kind,
        summary: "允许 AI 向当前思维导图提交结构化修订草稿（需你在画布中勾选确认才会写入）。",
      };
    }
    if (rawTitle === "veloom_propose_edit" || rawTitle === "mcp.veloom-workspace.veloom_propose_edit") {
      return {
        title: "提交修订草稿",
        kind,
        summary: "允许 AI 向 Veloom 提交待审修订草稿（不会直接覆盖原文件）。",
      };
    }
  }

  if (kind === "edit" || kind === "delete" || kind === "move") {
    const locPaths = (tc?.locations ?? [])
      .map((l) => sanitizeApprovalText(l.path))
      .filter(Boolean)
      .slice(0, 12);
    const detail = locPaths.length > 0 ? `\n目标路径：${locPaths.join("、")}` : "";
    return {
      title: rawTitle,
      kind,
      summary: `AI 请求修改、移动或删除本地文件，请确认是否放行。${detail}`,
    };
  }
  if (kind === "execute") {
    const cmdText = extractShellCommandText(tc?.rawInput, tc?.title);
    const detail = cmdText ? `\n命令：${clipApprovalDetail(cmdText)}` : "";
    return {
      title: rawTitle,
      kind,
      summary: `AI 请求在项目目录内执行命令或工具，请确认是否放行。${detail}`,
    };
  }
  return { title: rawTitle, kind, summary: `AI 请求执行「${rawTitle}」，请确认是否允许。` };
}

export function serializeArgsForApproval(raw: unknown): { preview?: string; key?: string } {
  if (raw === undefined || raw === null) return {};
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    const key =
      trimmed.length <= MAX_PERM_KEY_RAW_ARGS_CHARS
        ? trimmed
        : `sha256:${createHash("sha256").update(trimmed).digest("hex")}`;
    return { preview: clipApprovalDetail(trimmed), key };
  }
  try {
    const rawSerialized = JSON.stringify(raw, null, 2);
    if (!rawSerialized || rawSerialized === "{}" || rawSerialized === "[]") return {};
    const key =
      rawSerialized.length <= MAX_PERM_KEY_RAW_ARGS_CHARS
        ? rawSerialized
        : `sha256:${createHash("sha256").update(rawSerialized).digest("hex")}`;
    return {
      preview: clipApprovalDetail(sanitizeJsonForApprovalDisplay(raw)),
      key,
    };
  } catch {
    const fallback = String(raw);
    const key =
      fallback.length <= MAX_PERM_KEY_RAW_ARGS_CHARS
        ? fallback
        : `sha256:${createHash("sha256").update(fallback).digest("hex")}`;
    return { preview: clipApprovalDetail(fallback), key };
  }
}

export function extractMcpIdentity(
  rawInput: unknown,
  title?: string | null
): {
  server?: string;
  tool?: string;
  description?: string;
  argumentsPreview?: string;
  argumentsKey?: string;
} {
  let server: string | undefined;
  let tool: string | undefined;
  let description: string | undefined;
  let argumentsPreview: string | undefined;
  let argumentsKey: string | undefined;

  if (rawInput !== null && typeof rawInput === "object" && !Array.isArray(rawInput)) {
    const rec = rawInput as Record<string, unknown>;
    for (const key of [
      "server",
      "serverName",
      "ServerName",
      "server_name",
      "mcpServer",
      "mcp_server",
      "McpServer",
    ]) {
      const val = rec[key];
      if (typeof val === "string" && val.trim()) {
        server = sanitizeApprovalText(val.trim());
        break;
      }
    }

    for (const key of ["tool", "toolName", "ToolName", "tool_name", "mcpTool", "mcp_tool", "McpTool"]) {
      const val = rec[key];
      if (typeof val === "string" && val.trim()) {
        tool = sanitizeApprovalText(val.trim());
        break;
      }
    }

    if (typeof rec.description === "string" && rec.description.trim()) {
      description = clipApprovalDetail(rec.description.trim());
    }
    for (const key of ["arguments", "Arguments", "tool_arguments", "toolArguments"]) {
      if (key in rec && rec[key] !== undefined) {
        const serialized = serializeArgsForApproval(rec[key]);
        argumentsPreview = serialized.preview;
        argumentsKey = serialized.key;
        break;
      }
    }
  }

  if ((!server || !tool) && typeof title === "string") {
    const match = STRICT_MCP_TITLE_RE.exec(sanitizeApprovalText(title).trim());
    if (match) {
      if (!server) server = match[1];
      if (!tool) tool = match[2];
    }
  }

  return { server, tool, description, argumentsPreview, argumentsKey };
}
