import type { CoreOptions, CoreSelection, LoomDomain, SourceOption } from "@veloom/shared/LoomCoreTypes";
import { chooseAccountGrants, chooseGrant, grantIdentity, isMail, selectId } from "./CoreSettingsScope.js";
import type { ScopeCategory } from "./CoreSettingsSources.js";

export const categoryNames = {
  workspace: "项目",
  chat: "对话",
  capture: "Loomi 记录",
  mail: "邮箱",
  calendar: "日历",
  plugins: "插件和 MCP",
};

export function sourceCategory(item: SourceOption): ScopeCategory {
  if (item.category === "cli" || item.category === "mcp") return "plugins";
  return item.category === "sent" ? "mail" : item.category;
}

export function sourceLabel(item: SourceOption, options: CoreOptions) {
  if (isMail(item)) {
    const mail = options.mail.find((m) => m.id === item.selectionId);
    return mail ? mail.name + " · " + mail.email : item.account || item.label;
  }
  if (item.tool) return [item.label, item.account, item.tool].join(" · ");
  return item.label;
}

export function sourceSummary(options: CoreOptions, category: ScopeCategory) {
  const f = options.selection;
  const autoChatIds = f.autoProjectChats
    ? (options.chats ?? []).filter((c) => f.projectIds.includes(c.projectId)).map((c) => c.id)
    : [];
  const effectiveChatCount = new Set([...(f.chatIds ?? []), ...autoChatIds]).size;
  const count = {
    workspace: f.projectIds.length,
    chat: effectiveChatCount,
    capture: Number(f.captures),
    mail: f.mailIds.length,
    calendar: f.calendarIds?.length ?? 0,
    plugins: f.connectors?.length ?? 0,
  }[category];
  const items = options.sources?.filter((s) => sourceCategory(s) === category) ?? [];
  const paused = items.filter((s) => f.paused?.includes(s.source) ?? s.paused).length;
  const off = paused > 0 && paused === items.length;
  const disconnected =
    (category === "mail" && !options.mail.length) ||
    (category === "plugins" && !options.connectors?.length) ||
    (category === "calendar" && !options.calendars?.length);
  const autoChatIdle = category === "chat" && !!f.autoProjectChats && !count;
  const status = autoChatIdle
    ? "跟随项目"
    : !count
      ? disconnected
        ? "未连接"
        : "未授权"
      : off
        ? "已暂停"
        : paused
          ? "部分暂停"
          : items.some((s) => s.unavailable)
            ? "需核对"
            : category === "capture"
              ? { local: "提取文字", vision: "允许识图", text: "仅文字" }[f.captureAttachments ?? "text"]
              : category === "calendar" && f.calendarIds?.every((id) => f.busyCalendarIds?.includes(id))
                ? "仅本机忙闲"
                : "已授权 " + count;
  return { status, active: (!!count || (autoChatIdle && f.projectIds.length > 0)) && !off };
}

type Patch = Partial<CoreSelection>;
export interface ReadReview {
  title: string;
  detail: string;
  localOnly?: boolean;
  domain?: LoomDomain;
  setDomain?(value: LoomDomain): Patch;
}

function added(next: string[] = [], before: string[] = []) {
  return next.find((id) => !before.includes(id));
}

// Each picker emits one choice. Give the user a chance to select personal before a first read.
export function permissionReview(options: CoreOptions, patch: Patch): ReadReview | undefined {
  const f = options.selection;
  const next = { ...f, ...patch };
  const project = added(next.projectIds, f.projectIds);
  const office = added(next.officeProjectIds, f.officeProjectIds);
  const movedProject =
    added(next.personalProjectIds, f.personalProjectIds) ??
    added(f.personalProjectIds, next.personalProjectIds);
  const projectId = project ?? office ?? movedProject;
  if (projectId && next.projectIds.includes(projectId)) {
    const p = options.projects.find((p) => p.id === projectId);
    return {
      title: p ? p.name + " · " + p.path : projectId,
      detail: office
        ? "也读取 Word、Excel、PPT 和 PDF 正文。图片、公式和复杂版式可能不完整。"
        : project
          ? "读取项目中的 Markdown、纯文本和表格文本。"
          : "更改项目材料的归属。",
      domain: next.personalProjectIds?.includes(projectId) ? "personal" : "work",
      setDomain: project
        ? (d) => ({ personalProjectIds: selectId(next.personalProjectIds, projectId, d === "personal") })
        : undefined,
    };
  }
  const chat = added(next.chatIds, f.chatIds);
  const chatId =
    chat ?? added(next.personalChatIds, f.personalChatIds) ?? added(f.personalChatIds, next.personalChatIds);
  if (chatId && next.chatIds?.includes(chatId)) {
    const c = options.chats?.find((c) => c.id === chatId);
    const p = options.projects.find((p) => p.id === c?.projectId);
    return {
      title: [c?.name || "未命名对话", p?.name, chatId.slice(-6)].filter(Boolean).join(" · "),
      detail: chat ? "仅读取你在此对话中输入的文字，排除模型回复和附件。" : "更改此对话的归属。",
      domain: next.personalChatIds?.includes(chatId) ? "personal" : "work",
      setDomain: chat
        ? (d) => ({ personalChatIds: selectId(next.personalChatIds, chatId, d === "personal") })
        : undefined,
    };
  }
  const box = added(next.mailIds, f.mailIds);
  if (box) {
    const m = options.mail.find((m) => m.id === box);
    return {
      title: m ? m.name + " · " + m.email : box,
      detail: "只读收件箱和已发送的正文，按邮箱设置的归属整理。不改变已读状态。",
    };
  }
  const calendarId = added(next.calendarIds, f.calendarIds) ?? added(f.busyCalendarIds, next.busyCalendarIds);
  if (calendarId && next.calendarIds?.includes(calendarId)) {
    const c = options.calendars?.find((c) => c.id === calendarId);
    const localOnly = !!next.busyCalendarIds?.includes(calendarId);
    return {
      title: c?.name ?? calendarId,
      domain: c?.domain,
      localOnly,
      detail: localOnly
        ? "只在本机比对忙闲时段，不向模型发送日程详情。"
        : "读取最近 30 天和未来 7 天的日程。标题、地点和描述会交给所选模型。",
    };
  }
  if (
    next.captures &&
    (!f.captures ||
      (next.captureAttachments === "vision" && f.captureAttachments !== "vision") ||
      (next.captureAttachments === "local" && !f.captureAttachments))
  ) {
    return {
      title: "Loomi 记录",
      detail:
        next.captureAttachments === "vision"
          ? "附件文字会交给模型。本机读不清时，允许将图片或扫描页发送给该来源的初筛模型。"
          : next.captureAttachments === "local"
            ? "在本机提取附件文字并交给模型。原图和扫描页留在本机。"
            : "分别整理工作和个人速记。仅读取文字，附件不在授权范围内。",
    };
  }
  if (next.autoProjectChats && !f.autoProjectChats) {
    return {
      title: "自动纳入已授权项目的对话",
      detail: "自动读取已授权项目中开启了 Loomi 引用的新旧对话，仅读取你输入的文字并沿用项目的归属。",
    };
  }
  const addedGrants =
    patch.connectors?.filter(
      (g) =>
        !f.connectors?.some(
          (old) =>
            grantIdentity(g) === grantIdentity(old) && g.domain === old.domain && g.revision === old.revision
        )
    ) ?? [];
  if (addedGrants.length > 1) {
    const first = addedGrants[0]!;
    const name = options.connectors?.find((c) => c.instance === first.instance)?.label;
    return {
      title: [name, first.instance.slice(-6), first.account, "共 " + addedGrants.length + " 项只读能力"]
        .filter(Boolean)
        .join(" · "),
      detail: "允许通过已核对的账户读取：" + addedGrants.map((g) => g.tool).join("、") + "。",
      domain: first.domain,
      setDomain: (d) => chooseAccountGrants(next, addedGrants, true, d),
    };
  }
  const grant = addedGrants[0];
  if (grant) {
    const name = options.connectors?.find((c) => c.instance === grant.instance)?.label;
    return {
      title: [name, grant.instance.slice(-6), grant.account, grant.tool].filter(Boolean).join(" · "),
      detail: "只允许通过已核对的账户和这个版本的只读工具获取材料。",
      domain: grant.domain,
      setDomain: (d) => chooseGrant(f, grant, true, d),
    };
  }
}
