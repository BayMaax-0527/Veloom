import { createHash } from "node:crypto";
import {
  calendarEventOutputHash,
  canonicalCalendarTimezone,
} from "@veloom/context-loom/core/DeliveryPrimitives.js";
import type {
  SurfaceActionResult,
  SurfaceRequest,
  SurfaceRecord,
  SurfaceTargets,
} from "@veloom/shared/surface/SurfaceStorage.js";
import { calendarBinding } from "./CoreCalendar.js";
import { submitMacCalendarWrite } from "./CoreCalendarWriteMac.js";
import { mailBinding } from "./CoreMail.js";
import { mailRoute, submitStandaloneMail, verifyMailResult } from "./CoreDeliveryMail.js";
import type { MainRuntime } from "./MainRuntime.js";
import { isTrustedIpcEvent, registerTypedIpc } from "./SecureIpc.js";
import {
  assertDetachedWindowSurfaceScope,
  confirmSurfaceAction,
  isSurfaceCalendarAuthorized,
  isSurfaceMailAuthorized,
  resolveSurfacePolicyContext,
  type SurfacePolicyContext,
  verifySurfaceDeliveryDisclosure,
} from "./SurfaceGovernance.js";
import { prepareSurfaceApp } from "./SurfaceSandbox.js";

async function targets(
  rt: MainRuntime,
  request: SurfaceRequest,
  record: SurfaceRecord,
  policy: SurfacePolicyContext
): Promise<SurfaceTargets> {
  const enabled = await rt.configStore.loomSwitches();
  const canExternalWrite = record.canShare && !record.outboundBlocked && !policy.outboundBlocked;
  const [accounts, calendars] = await Promise.all([
    enabled.mailEnabled && canExternalWrite && request.targets !== "calendar"
      ? rt.configStore.listMailAccounts()
      : [],
    enabled.calendarEnabled && canExternalWrite && request.targets !== "mail"
      ? rt.configStore.listCalendarFeeds()
      : [],
  ]);
  return {
    accounts: accounts
      .filter((a) => isSurfaceMailAuthorized(request.owner, a, policy))
      .map(({ id, name, email }) => ({ id, name, email })),
    calendars: calendars
      .filter((f) => isSurfaceCalendarAuthorized(request.owner, f, policy))
      .map(({ id, name, sourceTitle }) => ({ id, name, sourceTitle })),
  };
}

async function verifySurfaceOwnerAccess(
  rt: MainRuntime,
  event: Electron.IpcMainInvokeEvent,
  source: SurfaceRequest,
  popupReply: WeakMap<Electron.WebContents, string>,
  requireExternalShare = false
): Promise<{ record: SurfaceRecord; policy: SurfacePolicyContext }> {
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
  if (isWorkbench) {
    assertDetachedWindowSurfaceScope(rt, event, owner, source.slot);
  }
  const policy = await resolveSurfacePolicyContext(rt, owner);
  const record =
    owner.kind === "chat"
      ? rt.db.surface(source, undefined, {
          outboundBlocked: policy.outboundBlocked,
          canShare: !policy.chatLocalOnly,
        })
      : await rt.loomCore.surface(source);
  if (requireExternalShare && !record.canShare) {
    throw Error("该交互卡片引用了仅本机内容，已阻止对外发送");
  }
  return { record, policy };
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
      if (isWorkbench) {
        assertDetachedWindowSurfaceScope(rt, event, owner, request.slot);
      }
      const policy = await resolveSurfacePolicyContext(rt, owner);
      const record =
        owner.kind === "chat"
          ? rt.db.surface(request, undefined, {
              outboundBlocked: policy.outboundBlocked,
              canShare: !policy.chatLocalOnly,
            })
          : await rt.loomCore.surface(request);
      if (!request.targets) return record;
      const effectiveRecord =
        record.canShare && !record.outboundBlocked && !policy.outboundBlocked
          ? record
          : { ...record, outboundBlocked: true };
      return {
        ...record,
        outboundBlocked: effectiveRecord.outboundBlocked,
        targets: await targets(rt, request, effectiveRecord, policy),
      };
    },
    { scope: "all-windows" }
  );

  // Project tabs can request a manual task, but must never receive the private agent journal.
  registerTypedIpc(
    rt,
    "veloom:surface:promote",
    async (event, input) => {
      const { title, domain, ...source } = input;
      const isWorkbench = isTrustedIpcEvent(rt, event, "workbench-only");
      if (isWorkbench) {
        assertDetachedWindowSurfaceScope(rt, event, source.owner, source.slot);
      }
      if (source.owner.kind === "chat") {
        if (!rt.db.surface(source).canShare) throw Error("回复已失效");
      } else {
        const record = await rt.loomCore.surface(source);
        if (!record.canShare) throw Error("回复已失效");
      }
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
    submit: (
      id: string,
      permit: () => Promise<void>,
      policy: SurfacePolicyContext,
      record: SurfaceRecord
    ) => Promise<SurfaceActionResult>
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
    const isExternalAction = key.startsWith("mail:") || key.startsWith("cal:");
    const check = async () => {
      const { record, policy } = await verifySurfaceOwnerAccess(
        rt,
        event,
        source,
        popupReply,
        isExternalAction
      );
      if (isExternalAction && (record.outboundBlocked || policy.outboundBlocked)) {
        throw Error("已禁止对外发送消息、邮件或写入云端日历");
      }
      return { record, policy };
    };
    let reserved = false;
    try {
      const { record, policy } = await check();
      const prior = record.receipts?.[key];
      if (prior) return prior;
      const result = await submit(
        id,
        async () => {
          await check();
          // A disconnect after SMTP DATA or EventKit save is not evidence that the operation failed.
          await store({ ok: false, status: "unknown" });
          reserved = true;
        },
        policy,
        record
      );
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
        async (id, permit, policy, record) => {
          if (!(await rt.configStore.loomSwitches()).mailEnabled)
            return { ok: false, error: "邮箱连接器已停用" };
          const accounts = await rt.configStore.listMailAccountsWithSecrets();
          const raw = accounts.find((a) => a.id === accountId && isSurfaceMailAuthorized(owner, a, policy));
          if (!raw || (from && from !== raw.email)) return { ok: false, error: "发件邮箱已变化，请重新核对" };
          const warning = verifySurfaceDeliveryDisclosure("mail", policy.rules, {
            target: to,
            subject,
            body,
            extra: cc?.join(", "),
          });
          const approved = await confirmSurfaceAction(rt, event, {
            kind: "mail",
            target: `${raw.email} → ${to}${cc?.length ? ` (抄送: ${cc.join(", ")})` : ""}`,
            subject,
            summaryLines: [
              body.length > 600 ? body.slice(0, 600) + "…" : body,
              ...(followUpExpectation?.expectsReply ? ["提交后将登记跟进回复提醒"] : []),
            ],
            warning,
          });
          if (!approved) return { ok: false, error: "已取消发送" };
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
          if (status === "verified" || status === "accepted") {
            try {
              rt.loomCore.recordSurfaceDeliveryAudit({
                id,
                domain: owner.kind === "loomi" ? owner.domain : (raw.domainScope ?? "work"),
                title: "本人卡片发信回执",
                detail: `已通过交互卡片发送邮件「${subject}」给 ${to}（发件：${account.email}，状态：${status}）。`,
                localOnly: !record.canShare,
              });
            } catch {
              /* Audit write must not flip a committed send result. */
            }
          }
          if ((status === "verified" || status === "accepted") && followUpExpectation?.expectsReply) {
            try {
              const tracked = await rt.loomCore.trackSentMail({
                id,
                account,
                to,
                subject,
                followUpExpectation,
              });
              if (!tracked.tracked) {
                result.error =
                  tracked.reason === "loomi_disabled"
                    ? "邮件已发送，但 Loomi 未开启，跟进未登记"
                    : "邮件已发送，但跟进未登记";
              } else if (status === "accepted") {
                result.error = "邮件已提交（待核验），已登记跟进提醒";
              }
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
        async (id, permit, policy, record) => {
          if (!(await rt.configStore.loomSwitches()).calendarEnabled)
            return { ok: false, error: "日历连接器已停用" };
          const feed = (await rt.configStore.listCalendarFeeds()).find(
            (f) => f.id === calendarId && isSurfaceCalendarAuthorized(owner, f, policy)
          );
          if (!feed) return { ok: false, error: "目标日历不可写，请重新核对" };
          const warning = verifySurfaceDeliveryDisclosure("calendar", policy.rules, {
            target: feed.name,
            subject: title,
            body: notes ?? "",
            extra: location,
          });
          const approved = await confirmSurfaceAction(rt, event, {
            kind: "calendar",
            target: [feed.sourceTitle, feed.name].filter(Boolean).join(" · "),
            subject: title,
            summaryLines: [
              `时间：${startIso} – ${endIso}${allDay ? "（全天）" : ""}`,
              location ? `地点：${location}` : "",
              notes ? (notes.length > 400 ? notes.slice(0, 400) + "…" : notes) : "",
            ],
            warning,
          });
          if (!approved) return { ok: false, error: "已取消写入" };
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
          if (outcome.status === "verified" || outcome.status === "accepted") {
            try {
              rt.loomCore.recordSurfaceDeliveryAudit({
                id,
                domain: owner.kind === "loomi" ? owner.domain : (feed.domainScope ?? "work"),
                title: "本人卡片日历回执",
                detail: `已通过交互卡片写入系统日历「${feed.name}」：${title}（${startIso} – ${endIso}，状态：${outcome.status}）。`,
                localOnly: !record.canShare,
              });
            } catch {
              /* Audit write must not flip a committed calendar write result. */
            }
          }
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
