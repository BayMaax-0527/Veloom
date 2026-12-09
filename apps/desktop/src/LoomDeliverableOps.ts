import { mkdir, writeFile } from "node:fs/promises";
import { dirname, relative } from "node:path";
import { LoomGuardrailError, type LoomAvailableDispatchChannel } from "../../../packages/context-loom/src/Index.js";
import {
  eligibleMailSenders,
  formatMailSender,
  isNativeMailPreview,
} from "../../../packages/shared/src/OfficeConnectorTypes.js";
import type {
  LoomActionDeliverableExportInput,
  LoomActionDeliverableExportResult,
  LoomActionItem,
  LoomDispatchPreview,
  MailAccountConfig,
  PluginManifest,
} from "../../../packages/shared/src/Types.js";
import { resolveProjectPath } from "../../../packages/shared/src/ProjectFiles.js";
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

export function buildNativeMailDispatchChannels(
  accounts: MailAccountConfig[],
  plugins?: PluginManifest[]
): LoomAvailableDispatchChannel[] {
  return eligibleMailSenders(accounts, plugins)
    .map((acc) => {
      const domainLabel = acc.domainScope === "personal" ? "个人 (personal)" : "工作 (work)";
      return {
        adapterKind: "native_channel" as const,
        channelLabel: `邮件 · ${formatMailSender(acc)}`,
        actionName: "send_mail",
        description: `经由 ${acc.email} 发信（归属域：${domainLabel}，严禁跨工作/个人域混用）。待审预览的 payload 必须包含 accountId=${JSON.stringify(acc.id)} 和 from=${JSON.stringify(acc.email)}`,
        requiredParams: ["accountId", "from", "to", "subject", "body"],
      };
    });
}

interface MailReviewContext {
  plugins?: PluginManifest[];
  domainScope?: "personal" | "work";
}

function requireMailSender(accounts: MailAccountConfig[], id: unknown, context: MailReviewContext): MailAccountConfig {
  const account = eligibleMailSenders(accounts, context.plugins, context.domainScope ?? "work").find((a) => a.id === id);
  if (!account) {
    throw new LoomGuardrailError("MAIL_SENDER_UNAVAILABLE", "请重新选择可用的发件账号，保存终稿后重新审阅");
  }
  return account;
}

export function bindReviewedMailAccount(
  preview: LoomDispatchPreview | null, accounts: MailAccountConfig[], mailAccountId: string, context: MailReviewContext = {}
): LoomDispatchPreview {
  if (!preview || !isNativeMailPreview(preview)) throw new Error("该草稿没有直连邮件派发预览");
  const account = requireMailSender(accounts, mailAccountId, context);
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
  plugins?: PluginManifest[];
  domainScope?: "personal" | "work";
  actionName: string;
  channelLabel: string;
  targetLabel: string;
  payload: Record<string, unknown>;
  draftText: string | null;
}): Promise<{ ok: boolean; receiptId?: string | null; rawOutput?: unknown; error?: string }> {
  if (params.actionName !== "send_mail" && params.actionName !== "reply_mail") {
    throw new LoomGuardrailError("UNSUPPORTED_NATIVE_ACTION", `不支持的直连通道动作：${params.actionName}`);
  }
  const account = requireMailSender(params.accounts, params.payload.accountId, params);
  if (!account.password || params.payload.from !== account.email) {
    throw new LoomGuardrailError("MAIL_SENDER_REVIEW_REQUIRED", "发件身份或凭据已变更，请重新选择发件账号并审阅终稿");
  }
  const to = String(params.payload.to ?? params.targetLabel ?? "").trim();
  const subject = String(params.payload.subject ?? "工作跟进").trim();
  const body = (params.draftText ?? String(params.payload.body ?? "")).trim();
  if (!to || !body) {
    throw new LoomGuardrailError("MAIL_PARAMS_INCOMPLETE", "发信缺少收件人 (to) 或正文内容");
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
