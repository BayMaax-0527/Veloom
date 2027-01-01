/**
 * Shared workbench mental model and complete tool catalog summaries for Direct API & ACP.
 *
 * Eliminates tool black-boxes by keeping Direct API prompts and ACP `veloom-workspace`
 * MCP prompts aligned on:
 * - Right workbench pane structure (file preview/editor tabs + Changes Review: Git / Pending Drafts)
 * - Exact tool routing for text/Markdown, mindmaps, Office (.xlsx/.docx/.pptx), PDF, Mail/Calendar,
 *   audio transcription, Python, background jobs, and right-pane focus (`veloom_open_workbench_view`)
 * - Hard prohibition on shell GUI manipulation or reading Veloom's internal `dataDir`
 */
import { SPACE_INBOX_DIR_NAME } from "@veloom/shared/SpaceInbox.js";

export interface WorkbenchMentalModelOptions {
  isLoomi: boolean;
  hasSurface: boolean;
  hasCharts: boolean;
  hasMailOrCalendar?: boolean;
  hasFocus?: boolean;
  managed?: boolean;
  mounted?: ReadonlySet<string>;
}

/**
 * Concise (~220-token) shared workbench mental model injected into both Direct API and ACP sessions.
 */
export function buildWorkbenchMentalModelLines(opts: WorkbenchMentalModelOptions): string[] {
  const lines: string[] = [
    `- 右栏工作台与聚焦：Veloom 右栏包含「文件预览/编辑器标签页」与「变更审阅（Git 变更 / 待审修订）」。需要向用户展示已有文件或未确认修订 Diff 时，直接调用 veloom_open_workbench_view（view='file' | 'changes_drafts' | 'changes_git'），严禁尝试用终端/脚本/桌面操控模拟点击 Veloom 自身界面。`,
  ];
  const has = (name: string) => !opts.mounted || opts.mounted.has(name);
  if (!opts.managed && has("veloom_propose_edit"))
    lines.push("- 文本、代码、Markdown 优先用 veloom_propose_edit 提交待审修订。");
  if (!opts.managed && has("veloom_propose_mindmap_edit"))
    lines.push("- 思维导图 (.vmap) 的逐项修订用 veloom_propose_mindmap_edit。");
  const editors = ["veloom_edit_xlsx", "veloom_edit_docx", "veloom_edit_pptx"].filter(has);
  if (editors.length)
    lines.push(
      "- 保留 Office 原格式修改用 " +
        editors.join(" / ") +
        (opts.managed
          ? "。当前托管工作区没有待审草稿，默认走原地修改确认（不支持显式 mode='propose'）；需保留原件时请另建副本。"
          : "，修改原件默认在右栏生成待审修订并显示红绿 Diff。")
    );
  const create = [
    "veloom_generate_docx",
    "veloom_generate_xlsx",
    "veloom_generate_pptx",
    "veloom_generate_mindmap",
  ].filter(has);
  if (create.length)
    lines.push(
      "- 新建成品用 " + create.join(" / ") + "，未指定目录时统一存至「" + SPACE_INBOX_DIR_NAME + "/」。"
    );
  if (opts.isLoomi || opts.hasFocus === false) lines.shift();
  if (opts.hasMailOrCalendar !== false && (!opts.isLoomi || opts.mounted?.has("veloom_mail_search"))) {
    lines.push(
      `- 内置邮箱与日历：查邮件/查日程直接调用 veloom_mail_list_accounts / veloom_mail_search / veloom_mail_read 与 veloom_calendar_list_sources / veloom_calendar_list_events（只读不改邮件已读态）；回复邮件优先核对 replyTo 地址，inReplyTo 填原邮件的 messageId。如需发邮件、回复邮件或新建个人日程，直接在回复正文输出 veloom-ui 交互面板的 LoomiDraft（填 to、title、body 及可选 cc/account/inReplyTo，明确需要对方回复时传 followUpExpectation:{expectsReply:true}，有明确截止时间才附 expectedByMs，单位 Unix 毫秒）或 LoomiEvent（填 title、time、startIso、endIso 及可选 location/calendarId），由用户本人在卡片上核对编辑并点击确认后由宿主真实执行。`
    );
  }

  lines.push(
    `- 边界红线：严禁访问 Veloom 内部数据目录（dataDir / SQLite / 快照）或受保护凭据文件（.env / .ssh / 私钥），严禁在未授权时静默访问项目外路径。`
  );

  return lines;
}

/**
 * Dynamic one-line reference of all mounted ACP host/workspace tools so zero tools remain a black box.
 */
export function buildAcpMountedToolsSummary(input: {
  isLoomi: boolean;
  hasCharts: boolean;
  hasSurface: boolean;
  managed?: boolean;
  replication?: boolean;
  loomToolsEnabled?: boolean;
}): string[] {
  const { isLoomi } = input;
  if (isLoomi)
    return [
      "- 在已授权范围内查找文件用 glob_project_files，读取材料用 veloom_read_document，按页检查用 veloom_document_render。",
      "- 读取技能与对照表用 veloom_read_skill，提交保存用 veloom_save_personal_skill。持续关注用 veloom_loom_watch。",
      ...(!input.managed ? ["- 读取画布选区用 veloom_get_canvas_selection。"] : []),
      ...(input.replication
        ? [
            "- 本轮复刻可用 veloom_run_python，后台任务用 veloom_job_list / veloom_job_output / veloom_job_kill，目标用 veloom_get_goal / veloom_update_goal。需要用户决定时用 veloom_ask_user。",
          ]
        : []),
    ];
  const lines: string[] = [
    `- 查文件与画布上下文：glob_project_files（项目内文件匹配）、veloom_read_document（分页读 Word/Excel/PPT/文本文档）、veloom_get_canvas_selection（读取用户当前在右栏/空间选中的片段）、veloom_document_render（渲染文档/表格真实页面 PNG 视觉快照）、veloom_document_convert / veloom_document_recalculate（格式转换与公式重算）、veloom_git_inspect（只读查看项目 Git 状态与差异）。`,
    `- 音视频与计算：veloom_transcribe_audio（音视频离线/云端转写）、veloom_run_python（便携隔离 Python 含 DuckDB/openpyxl/pandas/python-docx/python-pptx）及后台任务控制 veloom_job_list / veloom_job_output / veloom_job_kill。`,
    `- 脉络记忆与技能：${input.loomToolsEnabled === false ? "" : "veloom_loom_search / veloom_loom_work / veloom_loom_watch（检索已授权脉络记忆与事项）、"}veloom_read_skill（按名称读技能/参数对照表分片）、veloom_save_personal_skill（仅在用户明确要求保存个人技能或 /replicate /replay 时提交草稿审阅）、veloom_ask_user（结构化向用户提问）。`,
  ];
  return lines;
}

/**
 * Concise supplement ensuring every built-in Direct API tool is explicitly named in the system prompt.
 */
export function buildDirectApiToolVisibilitySupplement(opts: {
  isLoomi: boolean;
  mounted?: ReadonlySet<string>;
  managed?: boolean;
}): string {
  const available = opts.mounted;
  const extra = [
    "list_project_files",
    "glob_project_files",
    "read_project_file",
    "veloom_read_document",
    "search_project_files",
    "edit_project_file",
    "write_project_file",
    "web_fetch",
    "veloom_run_command",
    "veloom_read_pdf",
    "veloom_edit_pdf",
    "veloom_loom_watch",
    "veloom_get_canvas_selection",
    "veloom_document_render",
    "veloom_document_convert",
    "veloom_document_recalculate",
    "veloom_git_inspect",
    "veloom_transcribe_audio",
    "veloom_save_personal_skill",
    "read_external_reference",
  ].filter((name) => !available || available.has(name));
  return [
    "工作台本轮工具速查",
    ...buildWorkbenchMentalModelLines({
      isLoomi: opts.isLoomi,
      mounted: available,
      managed: opts.managed,
      hasSurface: true,
      hasCharts: true,
      hasFocus: !available || available.has("veloom_open_workbench_view"),
      hasMailOrCalendar: !available || available.has("veloom_mail_search"),
    }),
    extra.join("、"),
  ].join("\n");
}
