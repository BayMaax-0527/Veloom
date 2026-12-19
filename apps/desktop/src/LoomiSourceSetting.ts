import type { LoomiSetting } from "@veloom/context-loom/lite/LoomSettings";
import type { CoreOptions, CoreSelection, LoomDomain, SourceOption } from "@veloom/shared/LoomCoreTypes";
import type { MainRuntime } from "./MainRuntime.js";
import type { confirmSetting } from "./LoomiSettings.js";

type SourceChange = Extract<LoomiSetting, { op: "source" }>;
const choose = "请在「视野」里核对具体来源。没有更改权限。";
const kept = "已保留原有读取范围。";
function matches(item: SourceOption, kind: SourceChange["kind"]) {
  return (
    item.category === kind ||
    (kind === "mail" && item.category === "sent") ||
    (kind === "plugin" && (item.category === "cli" || item.category === "mcp"))
  );
}
function addition(o: CoreOptions, request: SourceChange, domain: LoomDomain) {
  const { kind, label } = request;
  const s = structuredClone(o.selection);
  const select = <T extends { name: string; id: string }>(list: T[]) => {
    const rows = list.filter((item) => label === item.name);
    return rows.length === 1 ? rows[0] : undefined;
  };
  if (kind === "workspace") {
    const item = select(o.projects);
    if (!item || s.projectIds.includes(item.id)) return;
    s.projectIds.push(item.id);
    if (domain === "personal") (s.personalProjectIds ??= []).push(item.id);
    return {
      next: s,
      detail: "项目 " + item.name + "（" + item.path + "）中的文本，不包括 Office 与 PDF 正文。",
    };
  }
  if (kind === "mail") {
    const rows = o.mail.filter((m) => !m.unavailable && (m.email === label || m.name === label));
    if (rows.length !== 1 || s.mailIds.includes(rows[0].id) || domain !== (rows[0].domain ?? "work")) return;
    s.mailIds.push(rows[0].id);
    return { next: s, detail: rows[0].email + " 的收件箱和已发送邮件。" };
  }
  if (kind === "chat") {
    const item = select(o.chats ?? []);
    if (!item || s.chatIds?.includes(item.id)) return;
    (s.chatIds ??= []).push(item.id);
    if (domain === "personal") (s.personalChatIds ??= []).push(item.id);
    return { next: s, detail: "对话「" + item.name + "」中你输入的文字，不包括模型回复和附件。" };
  }
  if (kind === "calendar") {
    const item = select(o.calendars ?? []);
    if (!item || domain !== item.domain || s.calendarIds?.includes(item.id)) return;
    (s.calendarIds ??= []).push(item.id);
    (s.busyCalendarIds ??= []).push(item.id);
    return { next: s, detail: "日历「" + item.name + "」的忙闲时段，仅在本机比对。" };
  }
  if (kind === "capture" && !s.captures) {
    s.captures = true;
    return { next: s, detail: "工作和个人两个范围的本机文字记录，分别处理，不读取附件。" };
  }
}

export async function sourceSetting(
  request: SourceChange,
  o: CoreOptions,
  domain: LoomDomain,
  text: string,
  rt: MainRuntime,
  confirm: typeof confirmSetting
) {
  const { kind, label, action } = request;
  if (label && !text.includes(label)) return choose;
  const host = rt.loomCore;
  if (action === "allow") {
    // Connector identities must come from foreground account inspection, never a model.
    const added = addition(o, request, domain);
    if (!added) return choose;
    const message =
      kind === "capture"
        ? "允许 Loomi 读取本机记录？"
        : "加入 Loomi 的" + (domain === "personal" ? "个人" : "工作") + "视野？";
    if (
      !(await confirm(
        rt,
        message,
        added.detail + (kind === "calendar" ? "" : " 授权内容会交给所选模型处理。")
      ))
    )
      return kept;
    await host.configure(added.next, o.revision);
    return "已授权。" + added.detail;
  }
  const pool = (o.sources ?? []).filter((item) => matches(item, kind) && item.domain === domain);
  const candidates = pool.filter(
    (item) =>
      !label ||
      item.label === label ||
      (kind === "mail" &&
        o.mail.some((m) => m.id === item.selectionId && (label === m.name || label === m.email)))
  );
  const first = candidates[0];
  if (
    !first ||
    candidates.some(
      (item) =>
        item.source !== first.source &&
        !(kind === "mail" && first.selectionId && first.selectionId === item.selectionId)
    )
  )
    return choose;
  if (action === "clear") {
    const { cleared } = await host.clearSource(first.source, o.revision);
    return cleared ? "已撤销读取并清除这个来源的相关记忆，外部原件未改动。" : "已取消清除。";
  }
  let next: CoreSelection;
  if (action === "remove") {
    const { withoutSource } = await import("./CoreScope.js");
    const removed = withoutSource(o, first.source);
    if (
      !(await confirm(
        rt,
        "撤销 Loomi 读取权限？",
        removed.labels.join("、") + "。相关内容将不再用于跟进，不清除历史。"
      ))
    )
      return kept;
    next = removed.next;
  } else {
    const group = kind === "mail" ? pool.filter((item) => item.selectionId === first.selectionId) : [first];
    const paused = new Set(o.selection.paused);
    for (const item of group) {
      if (action === "pause") paused.add(item.source);
      else paused.delete(item.source);
    }
    if (
      action === "resume" &&
      !(await confirm(rt, "恢复读取？", group.map((i) => i.label).join("、") + "。按已有权限继续更新。"))
    )
      return kept;
    next = { ...o.selection, paused: [...paused] };
  }
  await host.configure(next, o.revision);
  return { remove: "已撤销读取权限", resume: "已恢复读取", pause: "已暂停读取" }[action] + "。" + first.label;
}
