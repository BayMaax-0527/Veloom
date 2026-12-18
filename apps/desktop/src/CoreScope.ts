import type { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { clearLiteScope, clearLiteImpact, syncLiteSources } from "./LiteSourcesScope.js";
import { dialog, shell } from "electron";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import type { CoreOptions, CoreSelection, SourceOption } from "../../../packages/shared/src/LoomCoreTypes.js";
import type { ConnectorReadGrant } from "../../../packages/shared/src/ConnectorReadTypes.js";
import {
  check,
  clearIdentity,
  hash,
  requireItem,
  type Binding,
  type Authorization,
} from "../../../packages/context-loom/src/core/Contracts.js";
import type { ClearImpact } from "../../../packages/context-loom/src/core/Forget.js";
import type { MainRuntime } from "./MainRuntime.js";
import type { CoreWorkerClient } from "./CoreWorkerClient.js";
import { findAccess, type Access } from "./CoreAccess.js";

const same = (a: SourceOption, b: SourceOption) =>
  a.category === b.category &&
  !!a.selectionId &&
  a.selectionId === b.selectionId &&
  (a.category === "cli" || a.category === "mcp"
    ? a.account === b.account && a.tool === b.tool
    : a.category === "capture"
      ? a.domain === b.domain
      : true);

export function preserveChoices(previous: CoreOptions, input: CoreSelection, latest: CoreOptions) {
  const next = structuredClone(input);
  const find = (source: string) => {
    const before = previous.sources?.find((b) => b.source === source);
    return before && latest.sources?.find((b) => same(b, before));
  };
  if (input.paused) next.paused = input.paused.map((s) => find(s)?.source ?? s);
  if (input.readers)
    next.readers = input.readers.flatMap((r) => {
      const mapped = find(r.source);
      return mapped?.localOnly ? [] : [{ ...r, source: mapped?.source ?? r.source }];
    });
  return next;
}

export function checkRetainedSources(existing: Authorization, before: Access, input: CoreSelection) {
  const retained = (ids: string[], old: string[], available: string[]) =>
    ids.every((id) => !old.includes(id) || available.includes(id));
  const prior = existing.selection;
  const visible = before.options.selection;
  check(
    hash(existing.bindings) === hash(before.auth.bindings) ||
      (retained(input.projectIds, prior.projectIds, visible.projectIds) &&
        retained(input.mailIds, prior.mailIds, visible.mailIds) &&
        retained(input.calendarIds ?? [], prior.calendarIds ?? [], visible.calendarIds ?? []) &&
        retained(input.chatIds ?? [], prior.chatIds ?? [], visible.chatIds ?? [])),
    "来源身份已经变化，请重新打开设置并核实要保留的来源"
  );
}

// A timing or profile edit cannot authorize a different model to read in the background.
export function reviewAutomation(before: Access, next: Access, approvedPlan?: string) {
  const review = before.options.automationReview;
  if (approvedPlan !== undefined) {
    check(
      review === approvedPlan &&
        next.auth.engine === approvedPlan &&
        !before.options.scopeIssue &&
        !next.options.unavailable &&
        hash(before.options.selection) === hash(next.options.selection),
      "模型或视野已变化，请重新核对"
    );
  } else if (review && next.auth.automaticEngine) {
    next.auth.automaticEngine = before.auth.automaticEngine;
  }
}

export function approvedTool(grant: ConnectorReadGrant) {
  return hash(grant.instance, grant.kind, grant.account, grant.tool, grant.revision);
}

export function withoutSource(options: CoreOptions, id: string, bindings?: Binding[]) {
  const target = requireItem(
    options.sources?.find((b) => b.source === id),
    "来源不可用"
  );
  const value = requireItem(target.selectionId, "无法核实来源身份");
  const next = structuredClone(options.selection);
  const current = bindings?.find((b) => b.source === id);
  const aliases =
    current && bindings?.filter((b) => clearIdentity(b) === clearIdentity(current)).map((b) => b.source);
  const group =
    options.sources?.filter((b) =>
      aliases
        ? aliases.includes(b.source)
        : b.source === id ||
          (b.selectionId === value &&
            ((["mail", "sent"].includes(target.category) && ["mail", "sent"].includes(b.category)) ||
              (target.category === "capture" && b.category === "capture")))
    ) ?? [];
  const sources = group.map((b) => b.source);
  check(!bindings || (aliases && aliases.length === sources.length), "无法核对同一来源的其他名称");
  const ids = group.map((b) => requireItem(b.selectionId, "无法核实来源身份"));
  switch (target.category) {
    case "workspace":
      if (next.autoProjectChats) {
        const keepChats = (options.chats ?? []).filter((c) => ids.includes(c.projectId));
        if (keepChats.length) {
          next.chatIds = [...new Set([...(next.chatIds ?? []), ...keepChats.map((c) => c.id)])];
          const keepPersonal = keepChats
            .filter((c) => next.personalProjectIds?.includes(c.projectId))
            .map((c) => c.id);
          if (keepPersonal.length)
            next.personalChatIds = [...new Set([...(next.personalChatIds ?? []), ...keepPersonal])];
        }
      }
      next.projectIds = next.projectIds.filter((p) => !ids.includes(p));
      next.officeProjectIds = next.officeProjectIds?.filter((p) => !ids.includes(p));
      next.personalProjectIds = next.personalProjectIds?.filter((p) => !ids.includes(p));
      break;
    case "mail":
    case "sent":
      next.mailIds = next.mailIds.filter((p) => !ids.includes(p));
      break;
    case "calendar":
      next.calendarIds = next.calendarIds?.filter((p) => !ids.includes(p));
      next.busyCalendarIds = next.busyCalendarIds?.filter((p) => !ids.includes(p));
      break;
    case "chat":
      if (next.autoProjectChats) {
        const autoChats = (options.chats ?? []).filter((c) => next.projectIds.includes(c.projectId));
        next.chatIds = [...new Set([...(next.chatIds ?? []), ...autoChats.map((c) => c.id)])];
        const autoPersonal = autoChats
          .filter((c) => next.personalProjectIds?.includes(c.projectId))
          .map((c) => c.id);
        if (autoPersonal.length)
          next.personalChatIds = [...new Set([...(next.personalChatIds ?? []), ...autoPersonal])];
        delete next.autoProjectChats;
      }
      next.chatIds = next.chatIds?.filter((p) => p !== value);
      next.personalChatIds = next.personalChatIds?.filter((p) => p !== value);
      break;
    case "capture":
      next.captures = false;
      delete next.captureAttachments;
      break;
    case "cli":
    case "mcp":
      next.connectors = next.connectors?.filter(
        (p) => !(p.instance === value && p.account === target.account && p.tool === target.tool)
      );
  }
  next.readers = next.readers?.filter((r) => !sources.includes(r.source));
  next.paused = next.paused?.filter((s) => !sources.includes(s));
  return { next, sources, labels: group.map((b) => b.label) };
}

export async function removeSource(
  rt: MainRuntime,
  client: CoreWorkerClient,
  access: Access,
  source: string,
  revision: number,
  stop: () => Promise<void>,
  store?: LoomLiteDb
) {
  const win = rt.mainWindow;
  check(
    win && win.isVisible() && !win.isDestroyed() && access.enabled && access.auth.revision === revision,
    "请在主窗口核对最新范围"
  );
  const { next, sources, labels } = withoutSource(
    { ...access.options, selection: access.auth.selection },
    source,
    access.auth.bindings
  );
  const binding = requireItem(
    access.auth.bindings.find((b) => b.source === source),
    "该来源尚未授权"
  );
  if (store) syncLiteSources(store, access);
  const before = store ? clearLiteImpact(store, binding) : undefined;
  const impact = await client.call("impact", sources, revision);
  const { library } = impact;
  const answer = await dialog.showMessageBox(win, {
    type: "warning",
    message: "清除这些来源在 Loomi 中的记录？",
    detail: [
      labels.join("、"),
      before &&
        "将清除 Loomi 中的 " +
          before.count +
          " 条来源记录及仅依赖这些记录的内容。保留其他独立依据和本人手改。清除后仅能通过先前备份恢复。",
      (!before || impact.originals || impact.matters || impact.notes) &&
        "将移除 " +
          impact.originals +
          " 条原件摘录、" +
          impact.notes +
          " 条记忆和 " +
          impact.matters +
          " 个事项的 " +
          impact.versions +
          " 个相关版本。",
      library.versions &&
        "将核对 " +
          library.documents +
          " 份记忆文档，共 " +
          library.versions +
          " 个版本，保留由其他来源独立支持的段落及手改。混合结论和无法独立核对的批注会移除。",
      "清除范围包括同一来源的其他名称。重新选择来源也不会重新导入已清除的旧记录。",
      (!before || impact.originals || impact.matters || impact.notes || library.versions) &&
        (before
          ? "仅旧版脉络可读记录将另存至系统废纸篓。"
          : "清除前会将当前可读资料存入系统废纸篓内的独立数据库。其余来源下次更新时重新整理。"),
      impact.withheld &&
        "有 " + impact.withheld + " 个事项版本已撤权或尚未解锁，无法复制，清除后无法从废纸篓找回。",
      library.withheld.versions &&
        "其中 " +
          library.withheld.documents +
          " 份记忆文档的 " +
          library.withheld.versions +
          " 个版本已撤权或尚未解锁，无法复制，清除后无法从废纸篓找回。",
      "同时停止这次读取与未发出的授权。外部原件、已经发送的内容、其他设备、既有备份或导出文件不受影响。",
    ]
      .filter(Boolean)
      .join("\n\n"),
    buttons: ["取消", "清除来源记忆"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  if (answer.response !== 1) return { cleared: false, matters: impact.matters };
  check(!win.isDestroyed() && !rt.isQuitting && rt.mainWindow === win, "窗口已改变");
  await stop();
  const current = await findAccess(rt, access.auth.selection, revision, false, access.auth);
  check(current.enabled && hash(current.auth) === hash(access.auth), "授权已改变，请重新核对");
  let copy: ClearImpact;
  if (impact.originals || impact.matters || impact.notes || impact.library.versions) {
    const dest = await mkdtemp(join(rt.dataDir, ".loom-clear-"));
    try {
      copy = await client.call("impact", sources, revision, join(dest, "恢复记录.sqlite"), impact.seal);
    } finally {
      await shell.trashItem(dest);
    }
  } else {
    copy = await client.call("impact", sources, revision);
  }
  check(impact.seal === copy.seal, "确认期间内容有变化，请重新核对");
  const remaining = await findAccess(rt, next, revision, false, access.auth);
  const verified = await findAccess(rt, access.auth.selection, revision, false, access.auth);
  check(
    remaining.enabled &&
      verified.enabled &&
      hash(verified.auth) === hash(access.auth) &&
      hash(remaining.auth.bindings) ===
        hash(access.auth.bindings.filter((b) => !sources.includes(b.source))) &&
      !win.isDestroyed() &&
      win.isVisible() &&
      rt.mainWindow === win &&
      !rt.isQuitting,
    "授权或窗口已改变，请重新核对"
  );
  if (store && before)
    check(clearLiteImpact(store, binding).seal === before.seal, "确认期间来源内容已变化，请重新核对");
  await client.call("forget", remaining.auth, impact);
  if (store) clearLiteScope(store, binding);
  return { cleared: true, matters: impact.matters };
}

export async function allowClearedSource(
  rt: MainRuntime,
  client: CoreWorkerClient,
  access: Access,
  source: string,
  revision: number,
  stop: () => Promise<void>,
  store?: LoomLiteDb
): Promise<{ reset: boolean }> {
  const win = rt.mainWindow;
  check(
    win && win.isVisible() && !win.isDestroyed() && access.enabled && access.auth.revision === revision,
    "请在主窗口核对最新范围"
  );
  const binding = requireItem(
    access.auth.bindings.find((b) => b.source === source),
    "该来源尚未授权"
  );
  const answer = await dialog.showMessageBox(win, {
    type: "question",
    message: "允许重新读取该来源此前已清除的旧原件？",
    detail: [
      binding.label,
      "你之前清除过该来源的 Loomi 记录，系统默认仅纳入清除之后新增或修改的文件。",
      "确认后将解除该来源的历史跳过限制，下次点击「更新 Loomi」时会重新扫描近 30 天内的旧原件。不会影响其他来源。",
    ].join("\n\n"),
    buttons: ["取消", "允许重新读取"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  if (answer.response !== 1) return { reset: false };
  check(!win.isDestroyed() && !rt.isQuitting && rt.mainWindow === win, "窗口已改变");
  await stop();
  await client.call("resetClear", source, revision);
  if (store) clearLiteScope(store, binding, true);
  return { reset: true };
}
