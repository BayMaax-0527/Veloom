import { createHash } from "node:crypto";
import {
  calendarEventOutputHash,
  canonicalCalendarTimezone,
} from "@veloom/context-loom/core/DeliveryPrimitives.js";
import type { SurfaceActionResult } from "@veloom/shared/surface/SurfaceStorage.js";
import { calendarBinding } from "./CoreCalendar.js";
import { preflightMacCalendarWrite, submitMacCalendarWrite } from "./CoreCalendarWriteMac.js";
import { submitStandaloneMail } from "./CoreDeliveryMail.js";
import type { MainRuntime } from "./MainRuntime.js";
import { assertDetachedWindowSessionScope, isTrustedIpcEvent, registerTypedIpc } from "./SecureIpc.js";
import { prepareSurfaceApp } from "./SurfaceSandbox.js";

async function verifySurfaceOwnerAccess(
  rt: MainRuntime,
  event: Electron.IpcMainInvokeEvent,
  source: {
    owner:
      | { kind: "chat"; sessionId: string; messageId: string; blockId: string }
      | { kind: "loomi"; turnId: string; domain: "work" | "personal" };
    slot: number;
    digest: string;
  },
  popupReply: WeakMap<Electron.WebContents, string>
): Promise<void> {
  const { owner } = source;
  const isMain = isTrustedIpcEvent(rt, event, "main-only");
  const isWorkbenchChat = owner.kind === "chat" && isTrustedIpcEvent(rt, event, "workbench-only");
  const isPopupOwnReply =
    owner.kind === "loomi" &&
    isTrustedIpcEvent(rt, event, "loomi-only") &&
    popupReply.get(event.sender) === owner.turnId;
  if (!isMain && !isWorkbenchChat && !isPopupOwnReply) {
    throw Error("仅可从当前受信任窗口确认执行");
  }
  if (owner.kind === "chat") {
    assertDetachedWindowSessionScope(rt, event, owner.sessionId);
    if (!rt.db.surface(source).canShare) throw Error("当前交互卡片已失效，请重新生成");
  } else {
    if (!(await rt.loomCore.surface(source)).canShare) throw Error("当前交互卡片已失效，请重新生成");
  }
}

export function registerSurfaceIpc(rt: MainRuntime) {
  const popupReply = new WeakMap<Electron.WebContents, string>();
  const completedActions = new Map<string, SurfaceActionResult>();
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
      const isWorkbenchChat = owner.kind === "chat" && isTrustedIpcEvent(rt, event, "workbench-only");
      const isPopupOwnReply =
        owner.kind === "loomi" &&
        isTrustedIpcEvent(rt, event, "loomi-only") &&
        popupReply.get(event.sender) === owner.turnId;
      if (!isMain && !isWorkbenchChat && !isPopupOwnReply) {
        throw Error("仅可访问本窗口当前回复");
      }
      if (isWorkbenchChat && owner.kind === "chat") {
        assertDetachedWindowSessionScope(rt, event, owner.sessionId);
      }
      return owner.kind === "chat" ? rt.db.surface(request) : rt.loomCore.surface(request);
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

  // Shared Surface mail confirmation: executes existing CoreDeliveryMail SMTP path only on explicit user click.
  registerTypedIpc(
    rt,
    "veloom:surface:sendMail",
    async (event, input): Promise<SurfaceActionResult> => {
      const { accountId, to, cc, subject, body, inReplyTo, ...source } = input;
      await verifySurfaceOwnerAccess(rt, event, source, popupReply);
      const idempotencyKey =
        "mail:" +
        createHash("sha256")
          .update(
            JSON.stringify([source.owner, source.slot, source.digest, accountId ?? "", to, subject, body])
          )
          .digest("hex");
      const prior = completedActions.get(idempotencyKey);
      if (prior) return prior;
      if (inflightActions.has(idempotencyKey)) {
        return { ok: false, error: "该邮件正在发送中，请勿重复提交" };
      }

      const switches = await rt.configStore.loomSwitches().catch(() => ({ mailEnabled: true }));
      if (!switches.mailEnabled) {
        return { ok: false, error: "内置「邮箱」连接器已停用，请先在插件中启用" };
      }
      const accounts = await rt.configStore.listMailAccountsWithSecrets();
      const selector = (accountId ?? "").trim().toLowerCase();
      const rawAccount = accounts.find(
        (a) =>
          a.enabled &&
          (!selector ||
            a.id.toLowerCase() === selector ||
            a.email.toLowerCase() === selector ||
            a.name.trim().toLowerCase() === selector)
      );
      if (!rawAccount) {
        return { ok: false, error: "未找到可用的已启用发件邮箱，请先在「插件 → 邮箱」完成配置" };
      }
      if (rawAccount.capabilities?.smtp === false) {
        return {
          ok: false,
          error: rawAccount.capabilities.smtpRestrictedReason || "当前邮箱为只读模式，无法发信",
        };
      }
      inflightActions.add(idempotencyKey);
      try {
        const account =
          rawAccount.authType === "xoauth2" && rt.mailOAuth
            ? await rt.mailOAuth.ensureFreshAccount(rawAccount)
            : rawAccount;
        const ticket = idempotencyKey.slice(5, 29);
        const signal = AbortSignal.timeout(45_000);
        const outcome = await submitStandaloneMail(
          account,
          {
            from: account.email,
            to: [to.trim()],
            cc: cc?.map((addr) => addr.trim()).filter(Boolean),
            subject: subject.trim(),
            body,
            ...(inReplyTo?.trim() ? { inReplyTo: inReplyTo.trim() } : {}),
          },
          ticket,
          async () => {},
          signal
        );
        const res: SurfaceActionResult =
          outcome.status === "accepted" || outcome.status === "verified"
            ? { ok: true, status: outcome.status, detail: account.email }
            : {
                ok: false,
                status: outcome.status,
                error:
                  outcome.status === "unknown"
                    ? "发送连接中断，请前往已发箱核对是否已送达"
                    : "邮件未能发送，请检查邮箱连接、发件权限或收件人地址",
              };
        if (res.ok) completedActions.set(idempotencyKey, res);
        return res;
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      } finally {
        inflightActions.delete(idempotencyKey);
      }
    },
    { scope: "all-windows" }
  );

  // Shared Surface calendar confirmation: reuses CoreCalendarWriteMac EventKit preflight + write.
  registerTypedIpc(
    rt,
    "veloom:surface:createCalendarEvent",
    async (event, input): Promise<SurfaceActionResult> => {
      const { calendarId, title, startIso, endIso, location, notes, allDay, ...source } = input;
      await verifySurfaceOwnerAccess(rt, event, source, popupReply);
      const idempotencyKey =
        "cal:" +
        createHash("sha256")
          .update(
            JSON.stringify([
              source.owner,
              source.slot,
              source.digest,
              calendarId ?? "",
              title,
              startIso,
              endIso,
            ])
          )
          .digest("hex");
      const prior = completedActions.get(idempotencyKey);
      if (prior) return prior;
      if (inflightActions.has(idempotencyKey)) {
        return { ok: false, error: "正在创建该日程，请勿重复提交" };
      }
      const switches = await rt.configStore.loomSwitches().catch(() => ({ calendarEnabled: true }));
      if (!switches.calendarEnabled) {
        return { ok: false, error: "内置「日历」连接器已停用，请先在插件中启用" };
      }
      const feeds = await rt.configStore.listCalendarFeeds();
      const selector = (calendarId ?? "").trim().toLowerCase();
      const feed = feeds.find(
        (f) =>
          f.enabled &&
          f.sourceKind === "macos_calendar" &&
          f.allowsWrite === true &&
          Boolean(f.calendarIdentifier?.trim()) &&
          (!selector || f.id.toLowerCase() === selector || f.name.trim().toLowerCase() === selector)
      );
      if (!feed) {
        return {
          ok: false,
          error: "未找到可写入的 macOS 系统日历，请先在「插件 → 日历」授权可写日历",
        };
      }
      inflightActions.add(idempotencyKey);
      try {
        const binding = calendarBinding(feed, "details");
        const timezone = canonicalCalendarTimezone(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
        const target = {
          feedId: feed.id,
          calendarIdentifier: feed.calendarIdentifier!.trim(),
          calendarTitle: feed.name,
          sourceTitle: feed.sourceTitle ?? "",
          title: title.trim(),
          startIso,
          endIso,
          allDay: Boolean(allDay),
          timezone,
          ...(location?.trim() ? { location: location.trim() } : {}),
          ...(notes?.trim() ? { notes: notes.trim() } : {}),
        };
        const ticket = idempotencyKey.slice(4, 28);
        const expectedOutput = calendarEventOutputHash(
          binding.source,
          target.title,
          new Date(Date.parse(startIso)).toISOString(),
          new Date(Date.parse(endIso)).toISOString(),
          target.allDay,
          timezone,
          target.location ?? ""
        );
        const signal = AbortSignal.timeout(20_000);
        const preflight = await preflightMacCalendarWrite({ feed, binding, target, ticket, signal });
        const outcome = await submitMacCalendarWrite({
          feed,
          binding,
          target,
          ticket,
          expectedOutput,
          permit: async () => {},
          signal,
        });
        const res: SurfaceActionResult =
          outcome.status === "verified" || outcome.status === "accepted"
            ? {
                ok: true,
                status: outcome.status,
                detail: feed.name,
                ...(preflight.conflictTitle ? { conflictTitle: preflight.conflictTitle } : {}),
              }
            : { ok: false, status: outcome.status, error: "系统日历创建未能确认完成" };
        if (res.ok) completedActions.set(idempotencyKey, res);
        return res;
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      } finally {
        inflightActions.delete(idempotencyKey);
      }
    },
    { scope: "all-windows" }
  );

  return (sender: Electron.WebContents, id: string) => {
    popupReply.set(sender, id);
  };
}
