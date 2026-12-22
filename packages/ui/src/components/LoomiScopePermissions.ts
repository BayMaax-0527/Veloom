import { t } from "@veloom/shared/I18n.js";
import type { CoreOptions, CoreSelection, LoomDomain, SourceOption } from "@veloom/shared/LoomCoreTypes";
import { chooseAccountGrants, chooseGrant, grantIdentity, isMail, selectId } from "./CoreSettingsScope.js";
import type { ScopeCategory } from "./CoreSettingsSources.js";

export const categoryNames = {
  get workspace() {
    return t("lc.scope.cat.workspace");
  },
  get chat() {
    return t("lc.scope.cat.chat");
  },
  get capture() {
    return t("lc.scope.cat.capture");
  },
  get mail() {
    return t("lc.mail");
  },
  get calendar() {
    return t("lc.calendar");
  },
  get plugins() {
    return t("lc.scope.cat.plugins");
  },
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
    ? t("lc.scope.st.followProject")
    : !count
      ? disconnected
        ? t("lc.scope.st.disconnected")
        : t("lc.scope.st.unauthorized")
      : off
        ? t("loomi.statusPaused")
        : paused
          ? t("lc.scope.st.partialPaused")
          : items.some((s) => s.unavailable)
            ? t("lc.scope.st.needsCheck")
            : category === "capture"
              ? {
                  local: t("lc.scope.st.extractText"),
                  vision: t("lc.scope.st.allowVision"),
                  text: t("lc.textOnly"),
                }[f.captureAttachments ?? "text"]
              : category === "calendar" && f.calendarIds?.every((id) => f.busyCalendarIds?.includes(id))
                ? t("lc.scope.st.busyOnly")
                : t("lc.scope.st.authorizedCount", { count });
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
        ? t("lc.scope.rev.officeDetail")
        : project
          ? t("lc.scope.rev.projectDetail")
          : t("lc.scope.rev.projectDomain"),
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
      title: [c?.name || t("lc.scope.rev.untitledChat"), p?.name, chatId.slice(-6)]
        .filter(Boolean)
        .join(" · "),
      detail: chat ? t("lc.scope.rev.chatDetail") : t("lc.scope.rev.chatDomain"),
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
      detail: t("lc.scope.rev.mailDetail"),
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
      detail: localOnly ? t("lc.scope.rev.calBusyDetail") : t("lc.scope.rev.calFullDetail"),
    };
  }
  if (
    next.captures &&
    (!f.captures ||
      (next.captureAttachments === "vision" && f.captureAttachments !== "vision") ||
      (next.captureAttachments === "local" && !f.captureAttachments))
  ) {
    return {
      title: t("lc.scope.cat.capture"),
      detail:
        next.captureAttachments === "vision"
          ? t("lc.scope.rev.capVision")
          : next.captureAttachments === "local"
            ? t("lc.scope.rev.capLocal")
            : t("lc.scope.rev.capText"),
    };
  }
  if (next.autoProjectChats && !f.autoProjectChats) {
    return {
      title: t("lc.autoProjectChatsTitle"),
      detail: t("lc.scope.rev.autoChatsDetail"),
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
      title: [
        name,
        first.instance.slice(-6),
        first.account,
        t("lc.scope.rev.readonlyCount", { count: addedGrants.length }),
      ]
        .filter(Boolean)
        .join(" · "),
      detail: t("lc.scope.rev.connectorMulti", {
        tools: addedGrants.map((g) => g.tool).join(t("lc.listSep")),
      }),
      domain: first.domain,
      setDomain: (d) => chooseAccountGrants(next, addedGrants, true, d),
    };
  }
  const grant = addedGrants[0];
  if (grant) {
    const name = options.connectors?.find((c) => c.instance === grant.instance)?.label;
    return {
      title: [name, grant.instance.slice(-6), grant.account, grant.tool].filter(Boolean).join(" · "),
      detail: t("lc.scope.rev.connectorSingle"),
      domain: grant.domain,
      setDomain: (d) => chooseGrant(f, grant, true, d),
    };
  }
}
