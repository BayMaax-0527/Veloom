import type { Authorization } from "@veloom/context-loom/core/Contracts.js";
import { hiddenDeliveryChars } from "@veloom/context-loom/core/DeliveryPrimitives.js";
import { disclosure, principalProhibitsChannel } from "@veloom/context-loom/core/Disclosure.js";
import type { CoreSelection } from "@veloom/shared/LoomCoreTypes.js";
import type { CalendarFeedConfig, MailAccountConfig } from "@veloom/shared/OfficeConnectorTypes.js";
import type { SurfaceOwner } from "@veloom/shared/surface/SurfaceStorage.js";
import { isDetachedWorkbenchWindowId } from "@veloom/shared/WorkbenchWindowTypes.js";
import * as electron from "electron";
import { calendarBinding } from "./CoreCalendar.js";
import { mailBinding } from "./CoreMail.js";
import type { MainRuntime } from "./MainRuntime.js";
import { assertDetachedWindowSessionScope, resolveIpcSenderWindowId } from "./SecureIpc.js";

export interface SurfacePolicyContext {
  loomiEnabled: boolean;
  outboundBlocked: boolean;
  rules: string;
  auth?: Authorization;
  selection?: CoreSelection;
  chatLocalOnly: boolean;
}

const BIDI_CONTROL_RE = /[\u0000\u202a-\u202e\u2066-\u2069]/u;

export async function resolveSurfacePolicyContext(
  rt: MainRuntime,
  owner: SurfaceOwner
): Promise<SurfacePolicyContext> {
  const loomCore = rt.loomCore as
    | {
        surfacePolicy?: () => Promise<Omit<SurfacePolicyContext, "chatLocalOnly">>;
        getSettings?: () => Promise<{
          enabled?: boolean;
          loomiEnabled?: boolean;
          blockOutbound?: boolean;
          outboundBlocked?: boolean;
          rules?: string;
        } | null>;
      }
    | undefined;
  const base: Omit<SurfacePolicyContext, "chatLocalOnly"> =
    typeof loomCore?.surfacePolicy === "function"
      ? await loomCore.surfacePolicy()
      : await (async () => {
          const settings =
            typeof loomCore?.getSettings === "function"
              ? await loomCore.getSettings().catch(() => null)
              : null;
          const prefs = rt.cachedPreferences as { loomEnabled?: boolean } | undefined;
          return {
            loomiEnabled: Boolean(settings?.loomiEnabled ?? settings?.enabled ?? prefs?.loomEnabled ?? true),
            outboundBlocked: true,
            rules: typeof settings?.rules === "string" ? settings.rules : "",
          };
        })();
  let chatLocalOnly = false;
  if (owner.kind === "chat") {
    const sess = rt.db?.getSession?.(owner.sessionId);
    const projectId = sess?.projectId ?? null;
    if (projectId && base.auth?.bindings) {
      chatLocalOnly = base.auth.bindings.some(
        (b) => b.category === "workspace" && b.account === projectId && b.localOnly
      );
    }
  }
  return {
    ...base,
    chatLocalOnly,
  };
}

export function isSurfaceMailAuthorized(
  owner: SurfaceOwner,
  account: MailAccountConfig,
  policy: SurfacePolicyContext
): boolean {
  if (!account.enabled) return false;
  if (policy.outboundBlocked) return false;
  const canSmtp =
    Boolean(account.smtpHost) &&
    account.capabilities?.smtp !== false &&
    !account.oauthNeedsReauth &&
    !account.credentialsUnavailable &&
    (account.hasPassword || Boolean(account.password) || account.authType === "xoauth2");
  if (!canSmtp) return false;

  if (owner.kind === "chat") {
    return !policy.chatLocalOnly;
  }

  if ((account.domainScope ?? "work") !== owner.domain) return false;
  const sel = policy.selection;
  if (!sel || !sel.mailIds.includes(account.id)) return false;
  const source = mailBinding(account, "mail").source;
  if (sel.paused?.includes(source)) return false;
  const binding = policy.auth?.bindings.find((b) => b.source === source);
  if (binding?.localOnly) return false;
  return true;
}

export function isSurfaceCalendarAuthorized(
  owner: SurfaceOwner,
  feed: CalendarFeedConfig,
  policy: SurfacePolicyContext
): boolean {
  if (!feed.enabled) return false;
  if (policy.outboundBlocked) return false;
  if (feed.sourceKind !== "macos_calendar" || feed.allowsWrite !== true || !feed.calendarIdentifier?.trim()) {
    return false;
  }

  if (owner.kind === "chat") {
    return !policy.chatLocalOnly;
  }

  if ((feed.domainScope ?? "work") !== owner.domain) return false;
  const sel = policy.selection;
  if (!sel || !sel.calendarIds?.includes(feed.id)) return false;
  const source = calendarBinding(feed, "details").source;
  if (sel.paused?.includes(source)) return false;
  const binding = policy.auth?.bindings.find((b) => b.source === source);
  if (binding?.localOnly) return false;
  return true;
}

export function assertDetachedWindowLoomiSurfaceAccess(
  rt: MainRuntime,
  event: Electron.IpcMainInvokeEvent,
  owner: Extract<SurfaceOwner, { kind: "loomi" }>,
  slot?: number
): void {
  const senderWindowId = resolveIpcSenderWindowId(rt, event);
  if (senderWindowId === "main") return;
  if (!senderWindowId) {
    throw new Error("未授权窗口无权访问回复面板");
  }
  if (!isDetachedWorkbenchWindowId(senderWindowId)) return;
  const tabs = rt.workbenchHub?.getState(senderWindowId)?.group?.tabs ?? [];
  const hasBoundTab = tabs.some(
    (tab) =>
      tab.kind === "artifact" &&
      tab.location?.owner.kind === "loomi" &&
      tab.location.owner.turnId === owner.turnId &&
      tab.location.owner.domain === owner.domain &&
      (slot === undefined || tab.location.slot === slot)
  );
  if (!hasBoundTab) {
    throw new Error("独立工作台窗口无权跨边界访问其他 Loomi 回复面板");
  }
}

export function assertDetachedWindowSurfaceScope(
  rt: MainRuntime,
  event: Electron.IpcMainInvokeEvent,
  owner: SurfaceOwner,
  slot?: number
): void {
  if (owner.kind === "chat") {
    assertDetachedWindowSessionScope(rt, event, owner.sessionId);
    return;
  }
  assertDetachedWindowLoomiSurfaceAccess(rt, event, owner, slot);
}

export function verifySurfaceDeliveryDisclosure(
  kind: "mail" | "calendar",
  rules: string,
  params: { target: string; subject: string; body: string; extra?: string }
): string {
  const combined = [params.target, params.subject, params.body, params.extra ?? ""].join("\n");
  if (hiddenDeliveryChars.test(combined) || BIDI_CONTROL_RE.test(combined)) {
    throw new Error("待发内容包含不可见控制符，请先修订后再提交");
  }
  if (
    principalProhibitsChannel(rules, params.target, params.subject, params.body, {
      productAliases: ["loomi"],
    })
  ) {
    throw new Error("当前规则已禁止通过该渠道对外发送此内容");
  }
  const warning = disclosure(
    [params.subject, params.body, params.extra ?? ""].filter(Boolean).join("\n"),
    rules,
    kind === "mail"
  );
  return warning;
}

const loomiModalDepthByRuntime = new WeakMap<MainRuntime, number>();

export async function withLoomiPopupModalGuard<T>(
  rt: MainRuntime,
  senderOrWindow: Electron.WebContents | Electron.BrowserWindow | null | undefined,
  fn: () => Promise<T>
): Promise<T> {
  const popupWin = rt.loomiPopup;
  const isPopup = Boolean(
    popupWin &&
      !popupWin.isDestroyed() &&
      senderOrWindow &&
      (senderOrWindow === popupWin || senderOrWindow === popupWin.webContents)
  );
  if (!isPopup) return fn();
  const nextDepth = (loomiModalDepthByRuntime.get(rt) ?? 0) + 1;
  loomiModalDepthByRuntime.set(rt, nextDepth);
  rt.pickingLoomiFile = true;
  try {
    return await fn();
  } finally {
    const rem = Math.max(0, (loomiModalDepthByRuntime.get(rt) ?? 1) - 1);
    loomiModalDepthByRuntime.set(rt, rem);
    rt.pickingLoomiFile = rem > 0;
  }
}

export async function confirmSurfaceAction(
  rt: MainRuntime,
  event: electron.IpcMainInvokeEvent,
  params: {
    kind: "mail" | "calendar";
    target: string;
    subject: string;
    summaryLines: string[];
    warning?: string;
  }
): Promise<boolean> {
  if (rt.isQuitting) return false;
  const dialog = (electron as { dialog?: typeof Electron.dialog }).dialog;
  const BrowserWindow = (electron as { BrowserWindow?: typeof Electron.BrowserWindow }).BrowserWindow;
  const senderWin = BrowserWindow?.fromWebContents?.(event.sender);
  const host =
    senderWin && !senderWin.isDestroyed()
      ? senderWin
      : rt.loomiPopup &&
          event.sender &&
          rt.loomiPopup.webContents === event.sender &&
          !rt.loomiPopup.isDestroyed()
        ? rt.loomiPopup
        : rt.mainWindow;
  if (!dialog?.showMessageBox || !host || host.isDestroyed() || !host.isVisible()) {
    throw new Error("请回到 Veloom 窗口核对后确认执行");
  }
  const actionLabel = params.kind === "mail" ? "发送邮件" : "写入系统日历";
  const detail = [
    `目标：${params.target}`,
    `主题：${params.subject}`,
    ...params.summaryLines.filter(Boolean),
    ...(params.warning ? ["", `提醒：${params.warning}`] : []),
  ]
    .join("\n")
    .trim();
  if (BIDI_CONTROL_RE.test(detail)) {
    throw new Error("待审内容包含不可见控制符，请先修订");
  }
  const answer = await withLoomiPopupModalGuard(rt, event.sender, () =>
    dialog.showMessageBox(host, {
      type: "warning",
      message: `确认${actionLabel}？`,
      detail,
      buttons: ["取消", `确认${actionLabel}`],
      cancelId: 0,
      defaultId: 0,
      noLink: true,
      normalizeAccessKeys: false,
    })
  );
  return answer.response === 1 && !host.isDestroyed() && !rt.isQuitting;
}
