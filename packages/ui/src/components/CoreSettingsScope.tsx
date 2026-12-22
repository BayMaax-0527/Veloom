import type { ConnectorReadGrant } from "../../../shared/src/ConnectorReadTypes.js";
import type {
  CoreAutomation,
  CoreOptions,
  CoreSelection,
  LoomDomain,
  ReadingEngine,
  SourceOption,
} from "../../../shared/src/LoomCoreTypes.js";
import { useT } from "../app/UseLocale.js";

export interface ScopeProps {
  form: CoreSelection;
  options: CoreOptions;
  patch(value: Partial<CoreSelection>): void;
}

export const manualOnly: CoreAutomation = {
  cadence: "manual",
  events: false,
  independent: false,
  notifications: false,
};

export function selectId(values: string[] = [], id: string, included: boolean) {
  return included ? [...new Set([...values, id])] : values.filter((x) => x !== id);
}

export function chooseProject(form: CoreSelection, id: string, included: boolean) {
  return {
    projectIds: selectId(form.projectIds, id, included),
    personalProjectIds: included ? form.personalProjectIds : selectId(form.personalProjectIds, id, false),
    officeProjectIds: included ? form.officeProjectIds : selectId(form.officeProjectIds, id, false),
  };
}

export function chooseCalendar(form: CoreSelection, id: string, included: boolean, busyOnly: boolean) {
  return {
    calendarIds: selectId(form.calendarIds, id, included),
    busyCalendarIds: selectId(form.busyCalendarIds, id, included && busyOnly),
  };
}

export function chooseChat(form: CoreSelection, id: string, included: boolean) {
  return {
    chatIds: selectId(form.chatIds, id, included),
    personalChatIds: included ? form.personalChatIds : selectId(form.personalChatIds, id, false),
  };
}

export function grantIdentity(item: ConnectorReadGrant) {
  return JSON.stringify([item.kind, item.instance, item.account, item.tool]);
}
export function chooseAutoProjectChats(_form: CoreSelection, enabled: boolean): Partial<CoreSelection> {
  return { autoProjectChats: enabled || undefined };
}

export function chooseGrant(
  form: CoreSelection,
  grant: ConnectorReadGrant,
  included: boolean,
  domain = grant.domain
) {
  const others = (form.connectors ?? []).filter((g) => grantIdentity(g) !== grantIdentity(grant));
  if (included) others.push({ ...grant, domain });
  return { connectors: others };
}

export function chooseAccountGrants(
  form: CoreSelection,
  grants: readonly ConnectorReadGrant[],
  included: boolean,
  domain?: LoomDomain
): Partial<CoreSelection> {
  const targetIds = new Set(grants.map(grantIdentity));
  const others = (form.connectors ?? []).filter((g) => !targetIds.has(grantIdentity(g)));
  if (included) {
    for (const g of grants) others.push({ ...g, domain: domain ?? g.domain });
  }
  return { connectors: others };
}

function grantMatches(grant: ConnectorReadGrant, item: SourceOption) {
  return (
    grant.kind === item.category &&
    grant.instance === item.selectionId &&
    grant.tool === item.tool &&
    grant.account === item.account
  );
}
export function isMail(item: SourceOption) {
  return item.category === "mail" || item.category === "sent";
}

export function sourceGroups(items: SourceOption[] = []) {
  const byGroup = new Map<string, SourceOption[]>();
  for (const item of items) {
    const id = isMail(item) && item.selectionId ? "box:" + item.selectionId : item.source;
    const list = byGroup.get(id) ?? [];
    list.push(item);
    byGroup.set(id, list);
  }
  return [...byGroup.values()];
}

export function included(form: CoreSelection, item: SourceOption) {
  const id = item.selectionId;
  if (item.category === "capture") return form.captures;
  if (!id) return true; // Older hosts can withhold a mapping. Do not guess it from a display label.
  if (isMail(item)) return form.mailIds.includes(id);
  if (item.category === "workspace") return form.projectIds.includes(id);
  if (item.category === "chat") return !!form.chatIds?.includes(id);
  if (item.category === "calendar") return !!form.calendarIds?.includes(id);
  return !!form.connectors?.some((g) => grantMatches(g, item));
}

export function toggleSource(
  form: CoreSelection,
  item: SourceOption,
  saved: CoreSelection
): Partial<CoreSelection> {
  const id = item.selectionId;
  const restore = !included(form, item);
  if (item.category === "capture") return { captures: restore, captureAttachments: undefined };
  if (!id) return {};
  if (isMail(item)) return { mailIds: selectId(form.mailIds, id, restore) };
  if (item.category === "workspace")
    return {
      projectIds: selectId(form.projectIds, id, restore),
      officeProjectIds: selectId(
        form.officeProjectIds,
        id,
        restore && !!saved.officeProjectIds?.includes(id)
      ),
      personalProjectIds: selectId(
        form.personalProjectIds,
        id,
        restore && !!saved.personalProjectIds?.includes(id)
      ),
    };
  if (item.category === "calendar")
    return chooseCalendar(form, id, restore, !!saved.busyCalendarIds?.includes(id));
  if (item.category === "chat")
    return {
      chatIds: selectId(form.chatIds, id, restore),
      personalChatIds: selectId(form.personalChatIds, id, restore && !!saved.personalChatIds?.includes(id)),
    };
  const grant = saved.connectors?.find((g) => grantMatches(g, item));
  return grant ? chooseGrant(form, grant, restore) : {};
}

export function pauseGroup(form: CoreSelection, group: SourceOption[], pause: boolean) {
  return { paused: group.reduce((all, s) => selectId(all, s.source, pause), form.paused ?? []) };
}
export function selectReader(
  form: CoreSelection,
  source: string,
  choice?: Pick<ReadingEngine, "provider" | "model">
) {
  const readers = (form.readers ?? []).filter((r) => r.source !== source);
  const old = form.readers?.find((r) => r.source === source);
  if (choice)
    readers.push(
      old && old.provider === choice.provider && old.model === choice.model ? old : { source, ...choice }
    );
  return { readers };
}

export function busyOnly(form: CoreSelection, source: SourceOption) {
  return (
    source.category === "calendar" &&
    (source.selectionId ? !!form.busyCalendarIds?.includes(source.selectionId) : !!source.localOnly)
  );
}

export function autoChatCovered(form: CoreSelection, options: CoreOptions, item: SourceOption) {
  return Boolean(
    form.autoProjectChats &&
      item.category === "chat" &&
      item.selectionId &&
      options.chats?.some((c) => c.id === item.selectionId && form.projectIds.includes(c.projectId))
  );
}

/** Removing a source removes subordinate settings only on save. Undo before save is lossless. */
export function settingsForSave(form: CoreSelection, options: CoreOptions) {
  const projectIds = form.projectIds.filter((id) => options.projects.some((p) => p.id === id));
  const mailIds = form.mailIds.filter((id) => options.mail.some((m) => m.id === id && !m.unavailable));
  const calendarIds = form.calendarIds?.filter((id) => options.calendars?.some((c) => c.id === id));
  const chatIds = form.chatIds?.filter((id) => options.chats?.some((c) => c.id === id));
  const next = {
    ...form,
    projectIds,
    mailIds,
    calendarIds,
    chatIds,
    personalProjectIds: form.personalProjectIds?.filter((id) => projectIds.includes(id)),
    officeProjectIds: form.officeProjectIds?.filter((id) => projectIds.includes(id)),
    personalChatIds: form.personalChatIds?.filter((id) => chatIds?.includes(id)),
    busyCalendarIds: form.busyCalendarIds?.filter((id) => calendarIds?.includes(id)),
  };
  const retained = (source: string) =>
    options.sources?.find(
      (s) => s.source === source && (included(next, s) || autoChatCovered(next, options, s))
    );
  if (options.sources) next.paused = next.paused?.filter((id) => retained(id));
  if (options.sources)
    next.readers = next.readers?.filter((r) => {
      const item = retained(r.source);
      return item && !busyOnly(next, item) && !item.localOnly;
    });
  const lost =
    projectIds.length !== form.projectIds.length ||
    mailIds.length !== form.mailIds.length ||
    calendarIds?.length !== form.calendarIds?.length ||
    chatIds?.length !== form.chatIds?.length;
  return { next, lost };
}

/** Compare the permission set, independent of toggling order or absent optional arrays. */
export function sameScope(a: CoreSelection, b: CoreSelection) {
  const ordered = (form: CoreSelection) =>
    JSON.stringify({
      name: form.name,
      role: form.role,
      rules: form.rules,
      blockOutbound: !!form.blockOutbound,
      autoProjectChats: !!form.autoProjectChats,
      captures: form.captures,
      captureAttachments: form.captures ? form.captureAttachments : undefined,
      automation: { ...manualOnly, ...form.automation },
      sets: [
        form.projectIds,
        form.personalProjectIds,
        form.officeProjectIds,
        form.mailIds,
        form.calendarIds,
        form.busyCalendarIds,
        form.chatIds,
        form.personalChatIds,
        form.paused,
      ].map((v) => [...(v ?? [])].sort()),
      grants: (form.connectors ?? [])
        .map((g) => JSON.stringify([grantIdentity(g), g.revision, g.domain, g.readEffects]))
        .sort(),
      readers: (form.readers ?? [])
        .map((r) => JSON.stringify([r.source, r.provider, r.model, r.thoughtLevel]))
        .sort(),
    });
  return ordered(a) === ordered(b);
}

export function DomainPicker({
  label,
  domain,
  change,
}: {
  label: string;
  domain: LoomDomain;
  change(domain: LoomDomain): void;
}) {
  const { t } = useT();
  return (
    <select
      className="vl-settings-select lc-domain"
      aria-label={t("lt.scope.domainAria", { label })}
      value={domain}
      onChange={(e) => change(e.target.value === "personal" ? "personal" : "work")}
    >
      <option value="work">{t("lt.common.work")}</option>
      <option value="personal">{t("lt.common.personal")}</option>
    </select>
  );
}
