import { t as translate } from "@veloom/shared/I18n.js";
import { CalendarDays, Folder, Inbox, Mail, MessagesSquare, Plug } from "lucide-react";
import { useRef, useState } from "react";
import {
  type ConnectorReadGrant,
  type ConnectorReadOption,
  connectorReadGrantSchema,
} from "../../../shared/src/ConnectorReadTypes.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import {
  chooseAccountGrants,
  chooseAutoProjectChats,
  chooseCalendar,
  chooseChat,
  chooseGrant,
  chooseProject,
  DomainPicker,
  grantIdentity,
  type ScopeProps,
  selectId,
} from "./CoreSettingsScope.js";
import { CoreSettingsSection } from "./CoreSettingsSection.js";

export type ScopeCategory = "workspace" | "mail" | "capture" | "calendar" | "chat" | "plugins";
interface SourceProps extends ScopeProps {
  loomiName?: string;
  category?: ScopeCategory;
  hideAutoChatToggle?: boolean;
  actions?(id: string, grant?: ConnectorReadGrant): React.ReactNode;
}

function WorkspaceSources({ loomiName = "Loomi", form, options, patch, category, actions }: SourceProps) {
  const { t } = useT();
  return (
    <>
      {(!category || category === "workspace") && (
        <CoreSettingsSection title={t("lt.sources.workspaceTitle")} icon={Folder}>
          <p className="lc-settings-hint">{t("lt.sources.workspaceHint")}</p>
          {!options.projects.length && <small>{t("lt.sources.workspaceEmpty")}</small>}
          {options.projects.map((p) => {
            const checked = form.projectIds.includes(p.id);
            const office = !!form.officeProjectIds?.includes(p.id);
            return (
              <div key={p.id} className="lc-source-choice">
                <div className="lc-check">
                  <label title={p.path}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) => patch(chooseProject(form, p.id, e.target.checked))}
                    />
                    <span>
                      {p.name}
                      <small>{p.path}</small>
                    </span>
                  </label>
                  {checked && (
                    <DomainPicker
                      label={p.name}
                      domain={form.personalProjectIds?.includes(p.id) ? "personal" : "work"}
                      change={(d) =>
                        patch({
                          personalProjectIds: selectId(form.personalProjectIds, p.id, d === "personal"),
                        })
                      }
                    />
                  )}
                </div>
                {checked && (
                  <div className="lc-check lc-child-choice">
                    <label>
                      <input
                        type="checkbox"
                        aria-label={t("lt.sources.readOfficeAria", { name: p.name })}
                        checked={office}
                        onChange={(e) =>
                          patch({ officeProjectIds: selectId(form.officeProjectIds, p.id, e.target.checked) })
                        }
                      />
                      <span>
                        {t("lt.sources.readOfficeLabel")}
                        {office && <small>{t("lt.sources.readOfficeHint")}</small>}
                      </span>
                    </label>
                  </div>
                )}
                {checked && actions?.(p.id)}
              </div>
            );
          })}
        </CoreSettingsSection>
      )}
      {(!category || category === "mail") && (
        <CoreSettingsSection title={t("lt.sources.mailTitle")} icon={Mail}>
          <p className="lc-settings-hint">{t("lt.sources.mailHint")}</p>
          {!options.mail.length && <small>{t("lt.sources.mailEmpty")}</small>}
          {options.mail.map((m) => (
            <div className="lc-source-choice" key={m.id}>
              <div className="lc-check">
                <label>
                  <input
                    type="checkbox"
                    disabled={!!m.unavailable}
                    checked={!m.unavailable && form.mailIds.includes(m.id)}
                    onChange={(e) => patch({ mailIds: selectId(form.mailIds, m.id, e.target.checked) })}
                  />
                  <span>
                    {m.name} · {m.email}
                    {m.unavailable && <small>{m.unavailable}</small>}
                  </span>
                </label>
              </div>
              {form.mailIds.includes(m.id) && actions?.(m.id)}
            </div>
          ))}
        </CoreSettingsSection>
      )}
      {(!category || category === "capture") && (
        <CoreSettingsSection title={t("lt.sources.captureTitle", { loomiName })} icon={Inbox}>
          <div className="lc-check">
            <label>
              <input
                type="checkbox"
                checked={form.captures}
                onChange={(e) => patch({ captures: e.target.checked, captureAttachments: undefined })}
              />
              {t("lt.sources.captureLabel")}
            </label>
            {form.captures && (
              <select
                className="vl-settings-select"
                aria-label={t("lt.sources.captureScopeAria", { loomiName })}
                value={form.captureAttachments ?? "text"}
                onChange={(e) =>
                  patch({
                    captureAttachments:
                      e.target.value === "vision"
                        ? "vision"
                        : e.target.value === "local"
                          ? "local"
                          : undefined,
                  })
                }
              >
                <option value="text">{t("lt.sources.captureTextOnly")}</option>
                <option value="local">{t("lt.sources.captureLocal")}</option>
                <option value="vision">{t("lt.sources.captureVision")}</option>
              </select>
            )}
          </div>
          {form.captures && actions?.("captures")}
          {form.captures && <p className="lc-settings-hint">{t("lt.sources.captureBackfillHint")}</p>}
          {form.captures && form.captureAttachments && (
            <p className="lc-settings-hint">
              {form.captureAttachments === "vision"
                ? t("lt.sources.captureAttachHintVision")
                : t("lt.sources.captureAttachHintLocal")}
            </p>
          )}
        </CoreSettingsSection>
      )}
    </>
  );
}

function CalendarSources({ form, options, patch, actions }: SourceProps) {
  const { t } = useT();
  const calendars = options.calendars ?? [];
  const kind = (name: string) =>
    name === "macos_calendar"
      ? t("lt.sources.calendarKindMacos")
      : name === "ics_file"
        ? t("lt.sources.calendarKindIcs")
        : t("lt.sources.calendarKindSub");
  return (
    <CoreSettingsSection title={t("lt.sources.calendarTitle")} icon={CalendarDays}>
      {calendars.length ? (
        <p className="lc-settings-hint">{t("lt.sources.calendarHint")}</p>
      ) : (
        <small>{t("lt.sources.calendarEmpty")}</small>
      )}
      {calendars.map((c) => {
        const checked = !!form.calendarIds?.includes(c.id);
        const busy = !!form.busyCalendarIds?.includes(c.id);
        return (
          <div className="lc-source-choice" key={c.id}>
            <div className="lc-check">
              <label>
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={(e) =>
                    patch(chooseCalendar(form, c.id, e.target.checked, c.domain === "personal"))
                  }
                />
                <span>
                  {c.name}
                  <small>
                    {c.domain === "personal" ? t("lt.common.personal") : t("lt.common.work")} · {kind(c.kind)}
                  </small>
                </span>
              </label>
              {checked && (
                <select
                  className="vl-settings-select"
                  aria-label={t("lt.sources.calendarModeAria", { name: c.name })}
                  value={busy ? "busy" : "detail"}
                  onChange={(e) => patch(chooseCalendar(form, c.id, true, e.target.value === "busy"))}
                >
                  <option value="busy">{t("lt.sources.calendarModeBusy")}</option>
                  <option value="detail">{t("lt.sources.calendarModeDetail")}</option>
                </select>
              )}
            </div>
            {checked && actions?.(c.id)}
            {checked && !busy && c.domain === "personal" && (
              <p className="lc-warn lc-child-choice">{t("lt.sources.calendarPersonalWarn")}</p>
            )}
          </div>
        );
      })}
      {calendars.some((c) => c.kind === "macos_calendar") && (
        <small>{t("lt.sources.calendarMacosNote")}</small>
      )}
    </CoreSettingsSection>
  );
}

function ConversationSources({
  loomiName = "Loomi",
  form,
  options,
  patch,
  hideAutoChatToggle,
  actions,
}: SourceProps) {
  const { t } = useT();
  const [search, setSearch] = useState("");
  const chats = options.chats ?? [];
  const needle = search.trim().toLocaleLowerCase();
  const visible = chats.filter(
    (c) =>
      !needle ||
      (c.name + " " + (options.projects.find((p) => p.id === c.projectId)?.name ?? ""))
        .toLocaleLowerCase()
        .includes(needle)
  );
  return (
    <CoreSettingsSection title={t("lt.sources.chatTitle")} icon={MessagesSquare}>
      <p className="lc-settings-hint">{t("lt.sources.chatHint", { loomiName })}</p>
      {!hideAutoChatToggle && (
        <div className="lc-source-choice">
          <div className="lc-check">
            <label>
              <input
                type="checkbox"
                checked={!!form.autoProjectChats}
                onChange={(e) => patch(chooseAutoProjectChats(form, e.target.checked))}
              />
              <span>
                {t("lt.sources.autoProjectChats")}
                <small>{t("lt.sources.autoProjectChatsDesc", { loomiName })}</small>
              </span>
            </label>
          </div>
        </div>
      )}
      {chats.length > 8 && (
        <input
          type="search"
          aria-label={t("lt.sources.searchChatAria")}
          placeholder={t("lt.sources.searchChatPlaceholder")}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      )}
      {!visible.length && (
        <small>{needle ? t("lt.sources.noMatchingChats") : t("lt.sources.noEligibleChats")}</small>
      )}
      {visible.map((c) => {
        const autoCovered = !!form.autoProjectChats && form.projectIds.includes(c.projectId);
        const explicitChosen = !!form.chatIds?.includes(c.id);
        const chosen = autoCovered || explicitChosen;
        const project = options.projects.find((p) => p.id === c.projectId);
        const effectiveDomain = autoCovered
          ? form.personalProjectIds?.includes(c.projectId)
            ? "personal"
            : "work"
          : form.personalChatIds?.includes(c.id)
            ? "personal"
            : "work";
        return (
          <div key={c.id} className="lc-source-choice">
            <div className="lc-check">
              <label>
                <input
                  type="checkbox"
                  checked={chosen}
                  disabled={autoCovered}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    const value = chooseChat(form, c.id, checked);
                    if (checked && form.personalProjectIds?.includes(c.projectId))
                      value.personalChatIds = selectId(value.personalChatIds, c.id, true);
                    patch(value);
                  }}
                />
                <span>
                  {c.name || t("lt.sources.untitledChat")}
                  {project && (
                    <small>
                      {autoCovered
                        ? t("lt.sources.autoIncludedWithProject", { name: project.name })
                        : project.name}
                    </small>
                  )}
                </span>
              </label>
              {explicitChosen && !autoCovered && (
                <DomainPicker
                  label={c.name}
                  domain={effectiveDomain}
                  change={(d) =>
                    patch({ personalChatIds: selectId(form.personalChatIds, c.id, d === "personal") })
                  }
                />
              )}
            </div>
            {chosen && actions?.(c.id)}
          </div>
        );
      })}
    </CoreSettingsSection>
  );
}

export function cleanConnectorLabel(raw: string): string {
  return raw.replace(/\s*·\s*(?:mcp-[0-9a-f]{8,}|[a-z0-9_]+(?:\.[a-z0-9_-]+){2,})$/i, "");
}

export function inspectedGrants(base: ConnectorReadOption, rows: ConnectorReadOption[]) {
  const matching = rows.filter(
    (row) =>
      row.instance === base.instance &&
      row.kind === base.kind &&
      (!row.grant ||
        (connectorReadGrantSchema.safeParse(row.grant).success &&
          row.grant.instance === base.instance &&
          row.grant.kind === base.kind))
  );
  if (matching.length !== rows.length) throw new Error(translate("lt.sources.pluginInstanceChanged"));
  const ids = matching.flatMap((row) => (row.grant ? [grantIdentity(row.grant)] : []));
  if (new Set(ids).size !== ids.length) throw new Error(translate("lt.sources.duplicateToolVersion"));
  return matching;
}

function Connector({
  base,
  defaults,
  form,
  patch,
  ambiguous,
  actions,
}: SourceProps & {
  base: ConnectorReadOption;
  defaults: ConnectorReadOption[];
  ambiguous: boolean;
}) {
  const { t } = useT();
  // Discovery is an explicit foreground action. It can populate choices but can never grant a read.
  const [results, setResults] = useState<ConnectorReadOption[]>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const inspect = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setError("");
    try {
      const checked = inspectedGrants(
        base,
        await getVeloomClient().loom2.core.inspectConnector(base.instance)
      );
      setResults(checked);
      if (!checked.length) setError(t("lt.sources.noReadOnlyTools"));
    } catch (e) {
      setResults([]);
      setError(formatIpcError(e, t("lt.sources.inspectFailed")));
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  };

  const granted = form.connectors?.filter((g) => g.instance === base.instance) ?? [];
  const catalog = new Map<string, { grant: ConnectorReadGrant; issue?: string; rowLabel?: string }>();
  for (const row of results ?? []) {
    if (row.grant)
      catalog.set(grantIdentity(row.grant), {
        grant: row.grant,
        issue: row.unavailable,
        rowLabel: row.label,
      });
  }
  for (const old of granted)
    if (!catalog.has(grantIdentity(old))) {
      const prior = defaults.find((r) => r.grant && grantIdentity(r.grant) === grantIdentity(old));
      catalog.set(grantIdentity(old), {
        grant: old,
        issue: pending || error ? undefined : results ? t("lt.sources.unverifiedGrant") : prior?.unavailable,
        rowLabel: prior?.label,
      });
    }
  const cleanBase = cleanConnectorLabel(base.label);
  const title = cleanBase + (ambiguous ? " · " + base.instance.slice(-6) : "");
  const notes = [
    ...new Set((results ?? defaults).filter((r) => !r.grant && r.unavailable).map((r) => r.unavailable)),
  ];
  return (
    <div className="lc-source-choice">
      <div className="lc-bar">
        <span>
          {title}{" "}
          <small>
            {base.kind.toUpperCase()}
            {base.events ? t("lt.sources.supportsEvents") : ""}
          </small>
        </span>
        {defaults.some((row) => row.inspect || row.grant) && (
          <button
            type="button"
            className="vl-modal-pill-btn"
            onClick={inspect}
            disabled={pending}
            aria-label={t("lt.sources.inspectConnectorAria", { title })}
          >
            {pending
              ? t("lt.sources.inspecting")
              : results
                ? t("lt.sources.reinspect")
                : t("lt.sources.inspectAccountsTools")}
          </button>
        )}
      </div>
      {!pending && !error && notes.map((note) => <small key={note}>{note}</small>)}
      {error && (
        <small role="alert" className="lc-warn">
          {error}
          {!!granted.length && ` ${t("lt.sources.existingGrantRemovable")}`}
        </small>
      )}
      {(() => {
        const byAccount = new Map<
          string,
          Array<[string, { grant: ConnectorReadGrant; issue?: string; rowLabel?: string }]>
        >();
        for (const entry of catalog) {
          const acc = entry[1].grant.account;
          const list = byAccount.get(acc) ?? [];
          list.push(entry);
          byAccount.set(acc, list);
        }
        const renderToolRow = ([id, { grant, issue, rowLabel }]: [
          string,
          { grant: ConnectorReadGrant; issue?: string; rowLabel?: string },
        ]) => {
          const chosen = granted.find((g) => grantIdentity(g) === id);
          const changed = chosen && chosen.revision !== grant.revision;
          const strippedRowLabel =
            rowLabel && rowLabel.startsWith(base.label + " · ")
              ? rowLabel.slice(base.label.length + 3).trim()
              : undefined;
          const label = strippedRowLabel || grant.account + " · " + grant.tool;
          return (
            <div key={id} className="lc-source-choice">
              <div className="lc-check lc-child-choice">
                <label>
                  <input
                    type="checkbox"
                    checked={!!chosen}
                    disabled={!chosen && (pending || !!error || !!issue)}
                    onChange={(e) => patch(chooseGrant(form, grant, e.target.checked))}
                  />
                  <span>
                    {label}
                    {!pending && !error && issue && <small>{issue}</small>}
                    {changed && <small>{t("lt.sources.toolRevisionChanged")}</small>}
                  </span>
                </label>
                {chosen && (
                  <DomainPicker
                    label={title + " " + label}
                    domain={chosen.domain}
                    change={(domain) => patch(chooseGrant(form, chosen, true, domain))}
                  />
                )}
              </div>
              {chosen &&
                !changed &&
                [
                  ...new Set([
                    ...(chosen.readEffects ?? []),
                    ...[...(results ?? []), ...defaults].flatMap((row) =>
                      row.grant && grantIdentity(row.grant) === id && row.grant.revision === chosen.revision
                        ? (row.effects ?? [])
                        : []
                    ),
                  ]),
                ].map((effect) => (
                  <label className="lc-check lc-child-choice" key={effect}>
                    <input
                      type="checkbox"
                      checked={!!chosen.readEffects?.includes(effect)}
                      disabled={(pending || !!error) && !chosen.readEffects?.includes(effect)}
                      onChange={(e) => {
                        const others = chosen.readEffects?.filter((v) => v !== effect) ?? [];
                        const readEffects = e.target.checked ? [...others, effect] : others;
                        patch(
                          chooseGrant(
                            form,
                            { ...chosen, readEffects: readEffects.length ? readEffects : undefined },
                            true
                          )
                        );
                      }}
                    />
                    <span>
                      {effect === "markRead"
                        ? t("lt.sources.effectMarkRead")
                        : t("lt.sources.effectLeaveTrace")}
                    </span>
                  </label>
                ))}
              {chosen && actions?.(base.instance, chosen)}
            </div>
          );
        };
        return [...byAccount.entries()].map(([account, entries]) => {
          if (entries.length <= 1) return entries.map(renderToolRow);
          const healthyGrants = entries.filter(([, v]) => !v.issue).map(([, v]) => v.grant);
          const chosenGrants = entries
            .map(([id]) => granted.find((g) => grantIdentity(g) === id))
            .filter((g): g is ConnectorReadGrant => Boolean(g));
          const allHealthyChosen =
            healthyGrants.length > 0 &&
            healthyGrants.every((g) => chosenGrants.some((c) => grantIdentity(c) === grantIdentity(g)));
          const accountChecked = allHealthyChosen || (healthyGrants.length === 0 && chosenGrants.length > 0);
          const accountDomain: "work" | "personal" = chosenGrants.every((g) => g.domain === "personal")
            ? "personal"
            : "work";
          return (
            <div key={account} className="lc-source-choice">
              <div className="lc-check lc-child-choice">
                <label>
                  <input
                    type="checkbox"
                    aria-label={t("lt.sources.authorizeAccountAllAria", { account })}
                    checked={accountChecked}
                    disabled={
                      ((pending || !!error) && !accountChecked) ||
                      (!healthyGrants.length && !chosenGrants.length)
                    }
                    onChange={(e) =>
                      patch(
                        chooseAccountGrants(
                          form,
                          e.target.checked ? healthyGrants : chosenGrants,
                          e.target.checked,
                          chosenGrants[0]?.domain
                        )
                      )
                    }
                  />
                  <span>
                    {account}
                    <small>
                      {chosenGrants.length
                        ? t("lt.sources.accountEnabledCount", {
                            enabled: chosenGrants.length,
                            total: entries.length,
                          })
                        : t("lt.sources.accountEnableAllCount", { count: healthyGrants.length })}
                    </small>
                  </span>
                </label>
                {chosenGrants.length > 0 && (
                  <DomainPicker
                    label={title + " " + account}
                    domain={accountDomain}
                    change={(domain) => patch(chooseAccountGrants(form, chosenGrants, true, domain))}
                  />
                )}
              </div>
              <details className="lc-child-choice">
                <summary>{t("lt.sources.viewToolDetails", { count: entries.length })}</summary>
                {entries.map(renderToolRow)}
              </details>
            </div>
          );
        });
      })()}
    </div>
  );
}

function PluginsSection({ hasChoices, children }: { hasChoices: boolean; children: React.ReactNode }) {
  const { t } = useT();
  return (
    <CoreSettingsSection title={t("lt.sources.pluginsTitle")} icon={Plug}>
      {hasChoices ? (
        <p className="lc-settings-hint">{t("lt.sources.pluginsHint")}</p>
      ) : (
        <small>{t("lt.sources.pluginsEmpty")}</small>
      )}
      {children}
    </CoreSettingsSection>
  );
}

export function CoreSettingsSources(props: SourceProps) {
  const { category } = props;
  const groups = new Map<string, ConnectorReadOption[]>();
  for (const row of props.options.connectors ?? []) {
    const list = groups.get(row.instance) ?? [];
    list.push(row);
    groups.set(row.instance, list);
  }
  const choices = [...groups.values()];
  return (
    <>
      <WorkspaceSources {...props} />
      {(!category || category === "calendar") && <CalendarSources {...props} />}
      {(!category || category === "chat") && <ConversationSources {...props} />}
      {(!category || category === "plugins") && (
        <PluginsSection hasChoices={choices.length > 0}>
          {choices.map((rows) => (
            <Connector
              {...props}
              key={rows[0].instance}
              base={rows[0]}
              defaults={rows}
              ambiguous={choices.some(
                (other) =>
                  other !== rows && cleanConnectorLabel(other[0].label) === cleanConnectorLabel(rows[0].label)
              )}
            />
          ))}
        </PluginsSection>
      )}
    </>
  );
}
