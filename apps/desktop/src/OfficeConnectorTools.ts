/**
 * Dual-mode (Direct API + ACP) read-only tools for Veloom's built-in Mail & Calendar connectors.
 *
 * Reuses the exact same configured accounts/feeds (`configStore.listMailAccountsWithSecrets`,
 * `configStore.listCalendarFeeds`), OAuth token refresh (`MailOAuthCredentialManager`),
 * IMAP reader (`CoreMail.readMailbox` — strictly read-only, never marks read), and calendar
 * reader (`CoreCalendar.readCalendar`) that Loomi uses.
 *
 * Outbound mail sending and macOS EventKit calendar writing are NEVER executed silently
 * inside a tool call — models present a shared `veloom-ui` Surface `LoomiDraft` or `LoomiEvent`
 * card and the host executes only after explicit user confirmation via `SurfaceIpc`.
 */
import type { ApiToolDefinition, ApiToolExecResult } from "@veloom/acp-gateway";
import type { Original } from "@veloom/context-loom/core/Contracts.js";
import type { CalendarFeedConfig, MailAccountConfig } from "@veloom/shared/OfficeConnectorTypes.js";
import { calendarBinding, readCalendar } from "./CoreCalendar.js";
import { mailBinding, readMailbox } from "./CoreMail.js";
import type { MainRuntime } from "./MainRuntime.js";

export const MAIL_LIST_ACCOUNTS_TOOL_NAME = "veloom_mail_list_accounts";
export const MAIL_SEARCH_TOOL_NAME = "veloom_mail_search";
export const MAIL_READ_TOOL_NAME = "veloom_mail_read";
export const CALENDAR_LIST_SOURCES_TOOL_NAME = "veloom_calendar_list_sources";
export const CALENDAR_LIST_EVENTS_TOOL_NAME = "veloom_calendar_list_events";

export const OFFICE_CONNECTOR_TOOL_NAMES = [
  MAIL_LIST_ACCOUNTS_TOOL_NAME,
  MAIL_SEARCH_TOOL_NAME,
  MAIL_READ_TOOL_NAME,
  CALENDAR_LIST_SOURCES_TOOL_NAME,
  CALENDAR_LIST_EVENTS_TOOL_NAME,
] as const;

export const OFFICE_CONNECTOR_TOOL_DEFINITIONS: ApiToolDefinition[] = [
  {
    name: MAIL_LIST_ACCOUNTS_TOOL_NAME,
    kind: "read",
    concurrencySafe: true,
    description:
      "List enabled Veloom built-in email accounts and their read/send capabilities (never exposes credentials). Use before searching or reading mail.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: MAIL_SEARCH_TOOL_NAME,
    kind: "read",
    concurrencySafe: true,
    description:
      "Read-only search over inbox or sent messages in an enabled Veloom email account (never changes read/unread flags). Filter by sender, keyword, folder, and recent days.",
    inputSchema: {
      type: "object",
      properties: {
        account: {
          type: "string",
          description:
            "Optional account id, email address, or display name (defaults to first enabled account)",
        },
        folder: {
          type: "string",
          enum: ["inbox", "sent"],
          description: "Mailbox folder to inspect (default: inbox)",
        },
        query: { type: "string", description: "Optional keyword to match subject, sender, or body preview" },
        sender: { type: "string", description: "Optional sender/recipient address substring filter" },
        days: { type: "number", description: "Lookback window in days (1..30, default 14)" },
        limit: { type: "number", description: "Max matching messages to return (1..30, default 15)" },
      },
    },
  },
  {
    name: MAIL_READ_TOOL_NAME,
    kind: "read",
    concurrencySafe: true,
    description:
      "Read-only fetch of a specific email's full subject, headers (From/Reply-To/To/Cc/Message-ID), and body text by objectId (returned from veloom_mail_search). Never changes unread flags.",
    inputSchema: {
      type: "object",
      properties: {
        account: { type: "string", description: "Account id, email address, or display name" },
        folder: { type: "string", enum: ["inbox", "sent"], description: "Mailbox folder (default: inbox)" },
        objectId: {
          type: "string",
          description:
            "Pass the exact objectId from veloom_mail_search, including its account and folder. For legacy UIDs specify the account and folder.",
        },
      },
      required: ["objectId"],
    },
  },
  {
    name: CALENDAR_LIST_SOURCES_TOOL_NAME,
    kind: "read",
    concurrencySafe: true,
    description:
      "List enabled Veloom built-in calendar sources (macOS Calendar, .ics file, HTTPS ICS subscription) and whether each source supports creating personal events.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: CALENDAR_LIST_EVENTS_TOOL_NAME,
    kind: "read",
    concurrencySafe: true,
    description:
      "Read-only query of upcoming and recent events across enabled Veloom calendar sources within a time window.",
    inputSchema: {
      type: "object",
      properties: {
        calendar: {
          type: "string",
          description: "Optional calendar id or name (omit to read all enabled calendars)",
        },
        daysAhead: { type: "number", description: "Days ahead from now (1..30, default 7)" },
        daysBack: { type: "number", description: "Days back from now (0..30, default 2)" },
        query: { type: "string", description: "Optional keyword filter on title/location/description" },
        limit: { type: "number", description: "Max events to return (1..50, default 30)" },
      },
    },
  },
];

export type OfficeConnectorToolRuntime = Pick<MainRuntime, "configStore" | "mailOAuth"> & {
  scope?: { domain: "work" | "personal"; busyCalendarIds: readonly string[] };
};

export async function resolveTurnOfficeConnectorScope(
  rt: Partial<Pick<MainRuntime, "loomCore" | "cachedPreferences" | "configStore">>,
  options?: { domain?: "work" | "personal"; sessionKey?: string; projectId?: string }
): Promise<{ domain: "work" | "personal"; busyCalendarIds: string[] }> {
  let inferredDomain = options?.domain;
  if (!inferredDomain) {
    const hay = `${options?.sessionKey ?? ""} ${options?.projectId ?? ""}`;
    if (/:personal(?::|$)/.test(hay)) inferredDomain = "personal";
    else if (/:work(?::|$)/.test(hay)) inferredDomain = "work";
  }
  const overview = await rt.loomCore?.overview?.().catch(() => null);
  const personalProjIds = new Set(overview?.options?.selection?.personalProjectIds ?? []);
  if (!inferredDomain && options?.projectId && personalProjIds.has(options.projectId)) {
    inferredDomain = "personal";
  }
  const domain = inferredDomain ?? rt.cachedPreferences?.agent?.defaultTodoDomain ?? ("work" as const);
  const busyFromOverview = (overview?.options?.sources ?? [])
    .filter((s) => s.category === "calendar" && s.localOnly)
    .map((s) => s.account);
  const feeds = (await rt.configStore?.listCalendarFeeds?.().catch(() => [])) ?? [];
  const busyFromFeeds = feeds
    .filter(
      (f) =>
        (f as { privacyMode?: string; busyOnly?: boolean }).privacyMode === "busy_only" ||
        (f as { busyOnly?: boolean }).busyOnly === true
    )
    .map((f) => f.id);
  const busyCalendarIds = Array.from(new Set([...busyFromOverview, ...busyFromFeeds]));
  return { domain, busyCalendarIds };
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function selectMailAccount(
  accounts: readonly MailAccountConfig[],
  selector?: string
): MailAccountConfig | null {
  const enabled = accounts.filter((a) => a.enabled);
  if (enabled.length === 0) return null;
  const q = (selector ?? "").trim().toLowerCase();
  if (!q) return enabled[0]!;
  return (
    enabled.find(
      (a) => a.id.toLowerCase() === q || a.email.toLowerCase() === q || a.name.trim().toLowerCase() === q
    ) ?? null
  );
}

async function resolveFreshMailAccount(
  rt: OfficeConnectorToolRuntime,
  account: MailAccountConfig
): Promise<MailAccountConfig> {
  if (account.authType === "xoauth2" && rt.mailOAuth) {
    return await rt.mailOAuth.ensureFreshAccount(account);
  }
  return account;
}

// IMAP UIDVALIDITY/UID pairs are local to one mailbox.
function mailReference(accountId: string, folder: string, object: string) {
  return [
    "mail",
    Buffer.from(accountId).toString("base64url"),
    folder === "sent" ? "sent" : "inbox",
    object,
  ].join(":");
}

function formatMailSummary(item: Original, objectId: string) {
  return {
    objectId,
    replyTo: item.mail?.replyAddresses ?? [],
    cc: item.mail?.headerCc ?? [],
    uid: item.object.split("/").pop() ?? item.object,
    subject: item.title,
    from: item.actor,
    to: item.mail?.recipient ?? "",
    date: item.when,
    messageId: item.mail?.message ?? "",
    inReplyTo: item.mail?.replyTo ?? "",
    preview: item.text.slice(0, 320),
  };
}

function formatMailFull(item: Original, objectId: string) {
  const ext = item.mail;
  return {
    objectId,
    replyTo: item.mail?.replyAddresses ?? [],
    subject: item.title,
    from: ext?.senderName ? `${ext.senderName} <${item.actor}>` : item.actor,
    fromAddress: item.actor,
    to: item.mail?.recipient ?? "",
    cc: ext?.headerCc ?? [],
    date: item.when,
    messageId: item.mail?.message ?? "",
    inReplyTo: item.mail?.replyTo ?? "",
    body: item.text.slice(0, 24_000),
    truncated: item.text.length > 24_000,
  };
}

function selectCalendarFeeds(feeds: readonly CalendarFeedConfig[], selector?: string): CalendarFeedConfig[] {
  const enabled = feeds.filter((f) => f.enabled);
  const q = (selector ?? "").trim().toLowerCase();
  if (!q) return enabled;
  return enabled.filter((f) => f.id.toLowerCase() === q || f.name.trim().toLowerCase() === q);
}

export function isOfficeConnectorTool(name: string): boolean {
  return (OFFICE_CONNECTOR_TOOL_NAMES as readonly string[]).includes(name);
}

export async function executeOfficeConnectorTool(
  rt: OfficeConnectorToolRuntime,
  name: string,
  args: Record<string, unknown>,
  signal: AbortSignal
): Promise<ApiToolExecResult> {
  // Foreground work uses enabled connectors in this domain, independently of background indexing.
  const visibleInTurn = (source: { enabled: boolean; domainScope?: "work" | "personal" }) =>
    source.enabled && (!rt.scope || (source.domainScope ?? "work") === rt.scope.domain);
  const calendarVisible = (feed: CalendarFeedConfig) =>
    visibleInTurn(feed) && !rt.scope?.busyCalendarIds.includes(feed.id);
  const switches = await rt.configStore.loomSwitches().catch(() => ({
    mailEnabled: true,
    calendarEnabled: true,
  }));

  if (
    name === MAIL_LIST_ACCOUNTS_TOOL_NAME ||
    name === MAIL_SEARCH_TOOL_NAME ||
    name === MAIL_READ_TOOL_NAME
  ) {
    if (!switches.mailEnabled) {
      return {
        isError: true,
        outputText: "内置「邮箱」连接器当前已停用，请在「插件 → 邮箱」中启用后再试。",
      };
    }
  }

  if (name === CALENDAR_LIST_SOURCES_TOOL_NAME || name === CALENDAR_LIST_EVENTS_TOOL_NAME) {
    if (!switches.calendarEnabled) {
      return {
        isError: true,
        outputText: "内置「日历」连接器当前已停用，请在「插件 → 日历」中启用后再试。",
      };
    }
  }

  if (name === MAIL_LIST_ACCOUNTS_TOOL_NAME) {
    const visible = (await rt.configStore.listMailAccounts()).filter(visibleInTurn).map((a) => ({
      id: a.id,
      name: a.name || a.email,
      email: a.email,
      enabled: a.enabled,
      domainScope: a.domainScope ?? "work",
      canRead: Boolean(a.enabled && (a.hasPassword || a.authType === "xoauth2") && !a.oauthNeedsReauth),
      canSend: Boolean(
        a.enabled &&
          (a.hasPassword || a.authType === "xoauth2") &&
          !a.oauthNeedsReauth &&
          a.capabilities?.smtp !== false &&
          a.smtpHost
      ),
      needsReauth: Boolean(a.oauthNeedsReauth),
    }));
    return {
      outputText: JSON.stringify(
        {
          accounts: visible,
          hint:
            visible.length === 0
              ? "尚未配置邮箱账号。请引导用户在「插件 → 邮箱」添加邮箱账号后直接读取或起草发信。"
              : "如需发信或回复，请直接输出 veloom-ui 的 LoomiDraft 卡片（含 to、title、body，及可选 cc/account/inReplyTo，明确要对方回复时可附 followUpExpectation，含 expectsReply:true 和可选截止时刻 expectedByMs），由用户在卡片上亲手点「确认发送」。",
        },
        null,
        2
      ),
    };
  }

  if (name === MAIL_SEARCH_TOOL_NAME || name === MAIL_READ_TOOL_NAME) {
    const ref = name === MAIL_READ_TOOL_NAME && typeof args.objectId === "string" ? args.objectId.trim() : "";
    const scoped = /^mail:([\w-]+):(sent|inbox):(.+)$/.exec(ref);
    const folder = (scoped?.[2] ?? args.folder) === "sent" ? "sent" : "mail";
    const accounts = (await rt.configStore.listMailAccountsWithSecrets()).filter(visibleInTurn);
    const selector = typeof args.account === "string" ? args.account : undefined;
    const rawAccount = scoped
      ? accounts.find((a) => Buffer.from(a.id).toString("base64url") === scoped[1])
      : selectMailAccount(accounts, selector);
    if (
      scoped &&
      ((selector && selectMailAccount(accounts, selector)?.id !== rawAccount?.id) ||
        (args.folder && args.folder !== scoped[2]))
    ) {
      return { isError: true, outputText: "邮箱或文件夹与邮件标识不一致，请核对搜索结果。" };
    }
    if (!rawAccount) {
      return {
        isError: true,
        outputText: "未找到已启用的匹配邮箱账号。可先调用 veloom_mail_list_accounts 查看可用账号。",
      };
    }
    const account = await resolveFreshMailAccount(rt, rawAccount);
    const binding = mailBinding(account, folder);
    const nowIso = new Date().toISOString();

    if (name === MAIL_SEARCH_TOOL_NAME) {
      const days = clampInt(args.days, 14, 1, 30);
      const limit = clampInt(args.limit, 15, 1, 30);
      const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
      const sender = typeof args.sender === "string" ? args.sender.trim().toLowerCase() : "";
      const cutoffMs = Date.now() - days * 86_400_000;
      const matched: ReturnType<typeof formatMailSummary>[] = [];
      const gaps: string[] = [];

      for await (const page of readMailbox(account, binding, nowIso, signal)) {
        gaps.push(...page.gaps);
        for (const item of page.items) {
          const itemMs = Date.parse(item.when);
          if (Number.isFinite(itemMs) && itemMs < cutoffMs) continue;
          const addrHay = [item.actor, item.mail?.recipient, ...(item.mail?.headerCc ?? [])]
            .join(" ")
            .toLowerCase();
          if (sender) {
            if (!addrHay.includes(sender)) continue;
          }
          if (query) {
            const hay = `${item.title}\n${addrHay}\n${item.text}`.toLowerCase();
            if (!hay.includes(query)) continue;
          }
          matched.push(formatMailSummary(item, mailReference(account.id, folder, item.object)));
          if (matched.length >= limit) break;
        }
        if (matched.length >= limit) break;
      }

      return {
        outputText: JSON.stringify(
          {
            account: { id: account.id, name: account.name || account.email, email: account.email },
            folder: folder === "sent" ? "sent" : "inbox",
            count: matched.length,
            messages: matched,
            ...(gaps.length > 0 ? { gaps: gaps.slice(0, 6) } : {}),
          },
          null,
          2
        ),
      };
    }

    const targetObjectId = scoped?.[3] ?? ref;
    if (!targetObjectId) {
      return { isError: true, outputText: "veloom_mail_read 需要提供 objectId。" };
    }
    for await (const page of readMailbox(account, binding, nowIso, signal)) {
      for (const item of page.items) {
        const uidTail = item.object.split("/").pop() ?? "";
        if (item.object === targetObjectId || uidTail === targetObjectId) {
          return {
            outputText: JSON.stringify(
              {
                account: { id: account.id, name: account.name || account.email, email: account.email },
                folder: folder === "sent" ? "sent" : "inbox",
                message: formatMailFull(item, mailReference(account.id, folder, item.object)),
              },
              null,
              2
            ),
          };
        }
      }
    }
    return {
      isError: true,
      outputText: `未在最近邮件中找到 objectId「${targetObjectId}」，请先调用 veloom_mail_search 确认最新标识。`,
    };
  }

  if (name === CALENDAR_LIST_SOURCES_TOOL_NAME) {
    const feeds = (await rt.configStore.listCalendarFeeds()).filter(calendarVisible);
    const visible = feeds.map((f) => ({
      id: f.id,
      name: f.name,
      sourceKind: f.sourceKind,
      enabled: f.enabled,
      domainScope: f.domainScope ?? "work",
      writable: Boolean(
        f.enabled &&
          f.sourceKind === "macos_calendar" &&
          f.allowsWrite === true &&
          Boolean(f.calendarIdentifier?.trim())
      ),
    }));
    return {
      outputText: JSON.stringify(
        {
          calendars: visible,
          hint:
            visible.length === 0
              ? "尚未配置日历源。请引导用户在「插件 → 日历」添加系统日历或 ICS 订阅。"
              : "如需新建个人日程，请直接输出 veloom-ui 的 LoomiEvent 卡片（附 title、time、startIso、endIso 及可选 location/calendarId），由用户在卡片上亲手点「确认创建日程」。",
        },
        null,
        2
      ),
    };
  }

  if (name === CALENDAR_LIST_EVENTS_TOOL_NAME) {
    const allFeeds = (await rt.configStore.listCalendarFeeds()).filter(calendarVisible);
    const feeds = selectCalendarFeeds(
      allFeeds,
      typeof args.calendar === "string" ? args.calendar : undefined
    );
    if (feeds.length === 0) {
      return {
        isError: true,
        outputText: "未找到已启用的日历源。可先调用 veloom_calendar_list_sources 查看配置。",
      };
    }
    const daysAhead = clampInt(args.daysAhead, 7, 1, 30);
    const daysBack = clampInt(args.daysBack, 2, 0, 30);
    const limit = clampInt(args.limit, 30, 1, 50);
    const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
    const now = Date.now();
    const minMs = now - daysBack * 86_400_000;
    const maxMs = now + daysAhead * 86_400_000;
    const untilIso = new Date(now).toISOString();

    const events: Array<{
      calendarId: string;
      calendarName: string;
      title: string;
      start: string;
      end: string;
      allDay: boolean;
      location?: string;
      summary: string;
    }> = [];
    const errors: string[] = [];

    for (const feed of feeds) {
      try {
        const binding = calendarBinding(feed, "details");
        for await (const page of readCalendar(feed, binding, untilIso, signal, [], "full", {
          from: minMs,
          until: maxMs,
        })) {
          if (!page.next) errors.push(...page.gaps.map((gap) => feed.name + ": " + gap));
          for (const item of page.items) {
            const cal = item.calendar;
            if (!cal) continue;
            const startMs = Date.parse(cal.start);
            if ((startMs < minMs && !(Date.parse(cal.end) > minMs)) || startMs > maxMs) continue;
            if (query) {
              const hay = `${item.title}\n${item.text}`.toLowerCase();
              if (!hay.includes(query)) continue;
            }
            events.push({
              calendarId: feed.id,
              calendarName: feed.name,
              title: item.title,
              start: cal.start,
              end: cal.end,
              allDay: Boolean(cal.allDay),
              summary: item.text.slice(0, 400),
            });
          }
        }
      } catch (err) {
        errors.push(`${feed.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    events.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
    if (events.length > limit) events.length = limit;
    return {
      outputText: JSON.stringify(
        {
          count: events.length,
          events,
          ...(errors.length > 0 ? { errors } : {}),
        },
        null,
        2
      ),
    };
  }

  return { isError: true, outputText: `未知内置办公连接器工具：${name}` };
}
