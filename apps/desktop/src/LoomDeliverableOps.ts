import { mkdir, writeFile } from "node:fs/promises";
import { dirname, relative } from "node:path";
import { LoomGuardrailError, type LoomAvailableDispatchChannel } from "../../../packages/context-loom/src/Index.js";
import { canDispatchMail, formatMailSender, isNativeMailPreview } from "../../../packages/shared/src/OfficeConnectorTypes.js";
import type {
  LoomActionDeliverableExportInput,
  LoomActionDeliverableExportResult,
  LoomActionItem,
  LoomDispatchPreview,
  LoomMeetingImportInput,
  MailAccountConfig,
} from "../../../packages/shared/src/Types.js";
import { createUniqueProjectFile, resolveProjectPath } from "../../../packages/shared/src/ProjectFiles.js";
import { sendSmtpMail } from "./MailClient.js";
import { writeOfficeDeliverableToProject } from "./OfficeWorkspaceOps.js";

function sanitizeFileSlug(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[\\/:*?"<>|\r\n]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return cleaned || fallback;
}

export function buildNativeMailDispatchChannels(accounts: MailAccountConfig[]): LoomAvailableDispatchChannel[] {
  return accounts
    .filter(canDispatchMail)
    .map((acc) => ({
      adapterKind: "native_channel" as const,
      channelLabel: `邮件 · ${formatMailSender(acc)}`,
      actionName: "send_mail",
      description: `经由 ${acc.email} 发信。待审预览的 payload 必须包含 accountId=${JSON.stringify(acc.id)} 和 from=${JSON.stringify(acc.email)}`,
      requiredParams: ["accountId", "from", "to", "subject", "body"],
    }));
}

function requireMailSender(accounts: MailAccountConfig[], id: unknown): MailAccountConfig {
  const account = accounts.find((a) => a.id === id && canDispatchMail(a));
  if (!account) {
    throw new LoomGuardrailError("MAIL_SENDER_UNAVAILABLE", "请重新选择可用的发件账号，保存终稿后重新审阅");
  }
  return account;
}

export function bindReviewedMailAccount(
  preview: LoomDispatchPreview | null, accounts: MailAccountConfig[], mailAccountId: string
): LoomDispatchPreview {
  if (!preview || !isNativeMailPreview(preview)) throw new Error("该草稿没有直连邮件派发预览");
  const account = requireMailSender(accounts, mailAccountId);
  const sender = formatMailSender(account);
  return {
    ...preview, channelLabel: `邮件 · ${sender}`,
    payload: { ...preview.payload, accountId: account.id, from: account.email },
    readableFields: [
      { label: "发件账号", value: sender },
      ...preview.readableFields.filter((field) => !["发件账号", "发件人", "from"].includes(field.label.toLowerCase())),
    ],
  };
}

export async function executeNativeMailDispatch(params: {
  accounts: MailAccountConfig[];
  actionName: string;
  channelLabel: string;
  targetLabel: string;
  payload: Record<string, unknown>;
  draftText: string | null;
}): Promise<{ ok: boolean; receiptId?: string | null; rawOutput?: unknown; error?: string }> {
  if (params.actionName !== "send_mail" && params.actionName !== "reply_mail") {
    return { ok: false, error: `不支持的直连通道动作：${params.actionName}` };
  }
  const account = requireMailSender(params.accounts, params.payload.accountId);
  if (!account.password || params.payload.from !== account.email) {
    throw new LoomGuardrailError("MAIL_SENDER_REVIEW_REQUIRED", "发件身份或凭据已变更，请重新选择发件账号并审阅终稿");
  }
  const to = String(params.payload.to ?? params.targetLabel ?? "").trim();
  const subject = String(params.payload.subject ?? "工作跟进").trim();
  const body = (params.draftText ?? String(params.payload.body ?? "")).trim();
  if (!to || !body) {
    return { ok: false, error: "发信缺少收件人 (to) 或正文内容" };
  }
  const sent = await sendSmtpMail(account, {
    to,
    cc: typeof params.payload.cc === "string" ? params.payload.cc : undefined,
    subject,
    body,
    inReplyTo: typeof params.payload.inReplyTo === "string" ? params.payload.inReplyTo : undefined,
    references: typeof params.payload.references === "string" ? params.payload.references : undefined,
  });
  return { ok: true, receiptId: sent.messageId, rawOutput: sent };
}

export function compileActionToMarkdown(action: LoomActionItem): string {
  const lines: string[] = [
    `# ${action.title}`,
    "",
    `> 生成自空间脉络待办中心 · 更新时间：${new Date().toLocaleString("zh-CN", { hour12: false })}`,
    "",
  ];
  if (action.reasoningView.goal) {
    lines.push("## 一、目标与结论", "", action.reasoningView.goal, "");
  }
  if (action.reasoningView.origin) {
    lines.push("## 二、背景与来龙去脉", "", action.reasoningView.origin, "");
  }
  const draft = action.draftText ?? action.aiDraftText;
  if (draft && draft.trim()) {
    lines.push("## 三、方案 / 汇报正文", "", draft.trim(), "");
  }
  const plan = action.executionPlan ?? action.aiExecutionPlan;
  if (plan) {
    lines.push("## 三、执行方案与行动计划", "", plan.summary, "");
    if (plan.steps.length > 0) {
      lines.push("### 执行步骤", "");
      plan.steps.forEach((step, idx) => lines.push(`${idx + 1}. ${step}`));
      lines.push("");
    }
    if (plan.deliverables.length > 0) {
      lines.push("### 预期产出物", "", "| 目标路径 | 说明 | 格式 |", "| --- | --- | --- |");
      for (const item of plan.deliverables) {
        lines.push(`| ${item.path} | ${item.description} | ${item.format ?? "-"} |`);
      }
      lines.push("");
    }
    if (plan.acceptanceCriteria && plan.acceptanceCriteria.length > 0) {
      lines.push("### 验收标准", "");
      for (const c of plan.acceptanceCriteria) lines.push(`- ${c}`);
      lines.push("");
    }
  }
  if (action.decisionOptions.length > 0) {
    lines.push("## 备选方案对比", "");
    for (const opt of action.decisionOptions) {
      lines.push(`- **${opt.label}**：${opt.quote}`);
    }
    lines.push("");
  }
  if (action.reasoningView.considerations) {
    lines.push("## 综合研判与考量", "", action.reasoningView.considerations, "");
  }
  if (action.reasoningView.risks.length > 0) {
    lines.push("## 风险与注意事项", "");
    for (const risk of action.reasoningView.risks) lines.push(`- ${risk}`);
    lines.push("");
  }
  if (action.reasoningView.appliedRules.length > 0) {
    lines.push("## 遵循的规则与口径", "");
    for (const rule of action.reasoningView.appliedRules) lines.push(`- ${rule}`);
    lines.push("");
  }
  return lines.join("\n").trim() + "\n";
}

export async function exportActionDeliverableToProject(params: {
  projectRoot: string;
  action: LoomActionItem;
  input: LoomActionDeliverableExportInput;
  onWorkspaceFileWritten?: (absPath: string) => void;
}): Promise<LoomActionDeliverableExportResult> {
  const markdown = compileActionToMarkdown(params.action);
  const slug = sanitizeFileSlug(params.action.shortLabel || params.action.title, "方案文档");
  const datePrefix = new Date().toISOString().slice(0, 10);

  if (params.input.format === "markdown") {
    const rel = params.input.relativePath?.trim() || `deliverables/${datePrefix}-${slug}.md`;
    const normalizedRel = rel.toLowerCase().endsWith(".md") ? rel : `${rel}.md`;
    const absPath = await resolveProjectPath(params.projectRoot, normalizedRel, true);
    await mkdir(dirname(absPath), { recursive: true });
    const buf = Buffer.from(markdown, "utf8");
    await writeFile(absPath, buf);
    params.onWorkspaceFileWritten?.(absPath);
    return {
      ok: true,
      path: absPath,
      relativePath: relative(params.projectRoot, absPath),
      bytes: buf.byteLength,
    };
  }

  const ext = params.input.format === "docx" ? ".docx" : ".pptx";
  const rel = params.input.relativePath?.trim() || `deliverables/${datePrefix}-${slug}${ext}`;
  const saved = await writeOfficeDeliverableToProject({
    projectRoot: params.projectRoot,
    format: params.input.format,
    relativePath: rel,
    title: params.action.title,
    markdown,
  });
  params.onWorkspaceFileWritten?.(saved.path);
  return { ok: true, ...saved };
}

export async function importMeetingNoteToProject(params: {
  projectRoot: string;
  input: LoomMeetingImportInput;
  onWorkspaceFileWritten?: (absPath: string) => void;
}): Promise<{ path: string; relativePath: string }> {
  const cleanTitle = params.input.title.trim() || "会议纪要";
  const dateStr = (params.input.meetingDate?.trim() || new Date().toISOString().slice(0, 10)).replace(/[^0-9-]/g, "");
  const slug = sanitizeFileSlug(cleanTitle, "meeting-note");
  const rel = `_meetings/${dateStr || "meeting"}-${slug}.md`;
  const body = [
    `# ${cleanTitle}`,
    "",
    `- 会议日期：${dateStr || new Date().toISOString().slice(0, 10)}`,
    ...(params.input.participants?.trim() ? [`- 参会人员：${params.input.participants.trim()}`] : []),
    "- 来源：会议纪要 / 逐字稿导入（待抽取行动项、负责人与截止时间）",
    "",
    "---",
    "",
    params.input.content.trim(),
    "",
  ].join("\n");

  const absPath = await createUniqueProjectFile(params.projectRoot, rel, body);
  params.onWorkspaceFileWritten?.(absPath);
  return { path: absPath, relativePath: relative(params.projectRoot, absPath) };
}
