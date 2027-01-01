import { createHash } from "node:crypto";
import {
  calendarEventOutputHash,
  canonicalCalendarTimezone,
} from "@veloom/context-loom/core/DeliveryPrimitives.js";
import type { CalendarFeedConfig, MailAccountConfig } from "@veloom/shared/OfficeConnectorTypes.js";
import type {
  SurfaceActionResult,
  SurfaceOwner,
  SurfaceRequest,
  SurfaceRecord,
  SurfaceTargets,
} from "@veloom/shared/surface/SurfaceStorage.js";
import { calendarBinding } from "./CoreCalendar.js";
import { submitMacCalendarWrite } from "./CoreCalendarWriteMac.js";
import { mailBinding } from "./CoreMail.js";
import { mailRoute, submitStandaloneMail, verifyMailResult } from "./CoreDeliveryMail.js";
import type { MainRuntime } from "./MainRuntime.js";
import { assertDetachedWindowSessionScope, isTrustedIpcEvent, registerTypedIpc } from "./SecureIpc.js";
import { prepareSurfaceApp } from "./SurfaceSandbox.js";

function inScope(owner: SurfaceOwner, target: { enabled: boolean; domainScope?: "work" | "personal" }) {
  return target.enabled && (owner.kind === "chat" || (target.domainScope ?? "work") === owner.domain);
}

function writableCalendar(owner: SurfaceOwner, feed: CalendarFeedConfig) {
  return (
    inScope(owner, feed) &&
    feed.sourceKind === "macos_calendar" &&
    feed.allowsWrite === true &&
    !!feed.calendarIdentifier?.trim()
  );
}

function canSend(owner: SurfaceOwner, a: MailAccountConfig) {
  return (
    inScope(owner, a) &&
    !!a.smtpHost &&
    a.capabilities?.smtp !== false &&
    !a.oauthNeedsReauth &&
    !a.credentialsUnavailable &&
    (a.hasPassword || !!a.password || a.authType === "xoauth2")
  );
}

async function targets(
  rt: MainRuntime,
  request: SurfaceRequest,
  record: SurfaceRecord
): Promise<SurfaceTargets> {
  const enabled = await rt.configStore.loomSwitches();
  const [accounts, calendars] = await Promise.all([
    enabled.mailEnabled && !record.outboundBlocked && request.targets !== "calendar"
      ? rt.configStore.listMailAccounts()
      : [],
    enabled.calendarEnabled && request.targets !== "mail" ? rt.configStore.listCalendarFeeds() : [],
  ]);
  return {
    accounts: accounts
      .filter((a) => canSend(request.owner, a))
      .map(({ id, name, email }) => ({ id, name, email })),
    calendars: calendars
      .filter((f) => writableCalendar(request.owner, f))
      .map(({ id, name, sourceTitle }) => ({ id, name, sourceTitle })),
  };
}

async function verifySurfaceOwnerAccess(
  rt: MainRuntime,
  event: Electron.IpcMainInvokeEvent,
  source: SurfaceRequest,
  popupReply: WeakMap<Electron.WebContents, string>,
  requireExternalShare = false
): Promise<SurfaceRecord> {
  const { owner } = source;
  const isMain = isTrustedIpcEvent(rt, event, "main-only");
  const isWorkbench = isTrustedIpcEvent(rt, event, "workbench-only");
  const isPopupOwnReply =
    owner.kind === "loomi" &&
    isTrustedIpcEvent(rt, event, "loomi-only") &&
    popupReply.get(event.sender) === owner.turnId;
  if (!isMain && !isWorkbench && !isPopupOwnReply) {
    throw Error("仅可从当前受信任窗口确认执行");
  }
  if (owner.kind === "chat") {
    assertDetachedWindowSessionScope(rt, event, owner.sessionId);
  }
  const record = owner.kind === "chat" ? rt.db.surface(source) : await rt.loomCore.surface(source);
  if (requireExternalShare && !record.canShare) {
    throw Error("该交互卡片引用了仅本机内容，已阻止对外发送");
  }
  return record;
}

export function registerSurfaceIpc(rt: MainRuntime) {
  const popupReply = new WeakMap<Electron.WebContents, string>();
  const inflightActions = new Set<string>();

  registerTypedIpc(
    rt,
    "veloom:surface:app",
    (event, html, options) => prepareSurfaceApp(event.sender.id, html, options),
    { scope: "all-windows" }
  );
  registerTypedIpc(
    rt,
    "veloom:surface:state",
    async (event, request) => {
      const owner = request.owner;
      const isMain = isTrustedIpcEvent(rt, event, "main-only");
      const isWorkbench = isTrustedIpcEvent(rt, event, "workbench-only");
      const isPopupOwnReply =
        owner.kind === "loomi" &&
        isTrustedIpcEvent(rt, event, "loomi-only") &&
        popupReply.get(event.sender) === owner.turnId;
      if (!isMain && !isWorkbench && !isPopupOwnReply) {
        throw Error("仅可访问本窗口当前回复");
      }
      if (isWorkbench && owner.kind === "chat") {
        assertDetachedWindowSessionScope(rt, event, owner.sessionId);
      }
      const record = owner.kind === "chat" ? rt.db.surface(request) : await rt.loomCore.surface(request);
      if (!request.targets) return record;
      const effectiveRecord = record.canShare ? record : { ...record, outboundBlocked: true };
      return { ...record, targets: await targets(rt, request, effectiveRecord) };
    },
    { scope: "all-windows" }
  );

  // Project tabs can request a manual task, but must never receive the private agent journal.
  registerTypedIpc(
    rt,
    "veloom:surface:promote",
    async (event, input) => {
      const { title, domain, ...source } = input;
      if (source.owner.kind !== "chat") throw Error("回复已失效");
      assertDetachedWindowSessionScope(rt, event, source.owner.sessionId);
      if (!rt.db.surface(source).canShare) throw Error("回复已失效");
      const requestId = "surface:" + createHash("sha256").update(JSON.stringify(input)).digest("hex");
      const result = await rt.loomCore.lite({ op: "create", title, domain, requestId });
      return "workId" in result && typeof result.workId === "string";
    },
    { scope: "main-or-workbench" }
  );

  // A panel can contain several cards. A confirmation belongs to one element, regardless of which
  // window submitted it. Reserve it before the first await and keep its receipt in surface_states.
  async function confirm(
    event: Electron.IpcMainInvokeEvent,
    source: SurfaceRequest,
    key: string,
    submit: (id: string, permit: () => Promise<void>) => Promise<SurfaceActionResult>
  ): Promise<SurfaceActionResult> {
    const id = createHash("sha256")
      .update(JSON.stringify([source.owner, source.slot, source.digest, key]))
      .digest("hex");
    if (inflightActions.has(id)) return { ok: false, error: "正在处理这张卡片，请稍候" };
    inflightActions.add(id);
    const store = async (result: SurfaceActionResult | null) => {
      const receipt = { key, result };
      if (source.owner.kind === "chat") rt.db.surface(source, receipt);
      else await rt.loomCore.surface(source, receipt);
    };
    const check = async () => {
      const isExternalMail = key.startsWith("mail:");
      const record = await verifySurfaceOwnerAccess(rt, event, source, popupReply, isExternalMail);
      if (isExternalMail && record.outboundBlocked) throw Error("已禁止对外发送消息和邮件");
      return record;
    };
    let reserved = false;
    try {
      const prior = (await check()).receipts?.[key];
      if (prior) return prior;
      const result = await submit(id, async () => {
        await check();
        // A disconnect after SMTP DATA or EventKit save is not evidence that the operation failed.
        await store({ ok: false, status: "unknown" });
        reserved = true;
      });
      if (result.ok || result.status === "unknown") await store(result);
      else if (reserved) await store(null);
      return result;
    } catch (error) {
      return {
        ok: false,
        ...(reserved ? { status: "unknown" as const } : {}),
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      inflightActions.delete(id);
    }
  }

  registerTypedIpc(
    rt,
    "veloom:surface:sendMail",
    async (event, input) => {
      const { owner, slot, digest, ...mail } = input;
      const { accountId, from, to, cc, subject, body, inReplyTo, followUpExpectation } = mail;
      return confirm(
        event,
        { owner, slot, digest },
        "mail:" + (mail.elementId ?? "default"),
        async (id, permit) => {
          if (!(await rt.configStore.loomSwitches()).mailEnabled)
            return { ok: false, error: "邮箱连接器已停用" };
          const accounts = await rt.configStore.listMailAccountsWithSecrets();
          const raw = accounts.find((a) => a.id === accountId && canSend(owner, a));
          if (!raw || (from && from !== raw.email)) return { ok: false, error: "发件邮箱已变化，请重新核对" };
          const account =
            raw.authType === "xoauth2" && rt.mailOAuth ? await rt.mailOAuth.ensureFreshAccount(raw) : raw;
          const ticket = id.slice(0, 24);
          const binding = mailBinding(account, "mail");
          const route = mailRoute(account, binding);
          const outcome = await submitStandaloneMail(
            account,
            { from: account.email, to: [to], cc, subject, body, inReplyTo },
            ticket,
            permit,
            AbortSignal.timeout(45_000)
          );
          if (outcome.status === "rejected")
            return { ok: false, error: "未能发送，请检查邮箱连接、发件权限或收件人地址" };
          let status = outcome.status;
          if (status !== "verified") {
            const saved = await verifyMailResult(
              account,
              binding,
              { ticket, route },
              AbortSignal.timeout(10_000)
            ).catch(() => undefined);
            if (saved && saved === outcome.result) status = "verified";
          }
          const result: SurfaceActionResult = {
            ok: status !== "unknown",
            status,
            detail: account.email,
            mail,
          };
          if (status === "verified" && followUpExpectation?.expectsReply) {
            try {
              await rt.loomCore.trackSentMail({ id, account, to, subject, followUpExpectation });
            } catch {
              result.error = "邮件已发送，但跟进未登记";
            }
          }
          return result;
        }
      );
    },
    { scope: "all-windows" }
  );

  registerTypedIpc(
    rt,
    "veloom:surface:createCalendarEvent",
    async (event, input) => {
      const { owner, slot, digest, ...calendar } = input;
      const { calendarId, title, startIso, endIso, location, notes, allDay } = calendar;
      return confirm(
        event,
        { owner, slot, digest },
        "cal:" + (calendar.elementId ?? "default"),
        async (id, permit) => {
          if (!(await rt.configStore.loomSwitches()).calendarEnabled)
            return { ok: false, error: "日历连接器已停用" };
          const feed = (await rt.configStore.listCalendarFeeds()).find(
            (f) => f.id === calendarId && writableCalendar(owner, f)
          );
          if (!feed) return { ok: false, error: "目标日历不可写，请重新核对" };
          const binding = calendarBinding(feed, "details");
          const timezone = canonicalCalendarTimezone(
            Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
          );
          const target = {
            feedId: feed.id,
            calendarIdentifier: feed.calendarIdentifier!.trim(),
            calendarTitle: feed.name,
            sourceTitle: feed.sourceTitle ?? "",
            title,
            startIso,
            endIso,
            allDay: Boolean(allDay),
            timezone,
            location,
            notes,
          };
          const expectedOutput = calendarEventOutputHash(
            binding.source,
            title,
            new Date(startIso).toISOString(),
            new Date(endIso).toISOString(),
            target.allDay,
            timezone,
            location ?? ""
          );
          let conflictTitle: string | undefined;
          const outcome = await submitMacCalendarWrite({
            feed,
            binding,
            target,
            ticket: id.slice(0, 24),
            expectedOutput,
            permit,
            signal: AbortSignal.timeout(20_000),
            onPreflight: (result) => {
              conflictTitle = result.conflictTitle;
            },
          });
          if (outcome.status === "rejected") return { ok: false, error: "未能写入，请检查系统日历权限" };
          return {
            ok: outcome.status !== "unknown",
            status: outcome.status,
            detail: feed.name,
            conflictTitle,
            event: calendar,
          };
        }
      );
    },
    { scope: "all-windows" }
  );

  return (sender: Electron.WebContents, id: string) => {
    popupReply.set(sender, id);
  };
}
