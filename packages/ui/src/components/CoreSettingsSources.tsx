import { CalendarDays, Folder, Inbox, Mail, MessagesSquare, Plug } from "lucide-react";
import { useRef, useState } from "react";
import {
  type ConnectorReadGrant,
  type ConnectorReadOption,
  connectorReadGrantSchema,
} from "../../../shared/src/ConnectorReadTypes.js";
import { formatIpcError } from "../app/ErrorMessages.js";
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
  return (
    <>
      {(!category || category === "workspace") && (
        <CoreSettingsSection title="工作区" icon={Folder}>
          <p className="lc-settings-hint">读取 Markdown、纯文本和表格文本。跳过链接、隐藏目录和备份。</p>
          {!options.projects.length && <small>还没有可选的工作区，请先在空间中打开一个文件夹。</small>}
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
                        aria-label={p.name + "读取 Office 和 PDF 正文"}
                        checked={office}
                        onChange={(e) =>
                          patch({ officeProjectIds: selectId(form.officeProjectIds, p.id, e.target.checked) })
                        }
                      />
                      <span>
                        也读取 Word、Excel、PPT 和 PDF 正文
                        {office && <small>仅提取可读文字。图片、公式和复杂版式可能不完整。</small>}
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
        <CoreSettingsSection title="邮箱" icon={Mail}>
          <p className="lc-settings-hint">
            只读收件箱和已发送。邮件可能包含附件，仅归纳正文，不改变已读状态。
          </p>
          {!options.mail.length && <small>可在插件的邮箱设置里添加账户。</small>}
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
        <CoreSettingsSection title={`${loomiName} 记录`} icon={Inbox}>
          <div className="lc-check">
            <label>
              <input
                type="checkbox"
                checked={form.captures}
                onChange={(e) => patch({ captures: e.target.checked, captureAttachments: undefined })}
              />
              工作和个人速记
            </label>
            {form.captures && (
              <select
                className="vl-settings-select"
                aria-label={`${loomiName} 记录读取范围`}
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
                <option value="text">仅文字</option>
                <option value="local">本机提取附件文字</option>
                <option value="vision">必要时允许模型识图</option>
              </select>
            )}
          </div>
          {form.captures && actions?.("captures")}
          {form.captures && (
            <p className="lc-settings-hint">超过 30 天的未归纳速记会分批补入记忆，保留记录原时间。</p>
          )}
          {form.captures && form.captureAttachments && (
            <p className="lc-settings-hint">
              速记和附件提取的文字会交给所选模型归纳。
              {form.captureAttachments === "vision"
                ? "本机读不清时，允许将图片或扫描页发送给该来源的初筛模型。"
                : "原图和扫描页仅在本机读取。"}
            </p>
          )}
        </CoreSettingsSection>
      )}
    </>
  );
}

function CalendarSources({ form, options, patch, actions }: SourceProps) {
  const calendars = options.calendars ?? [];
  const kind = (name: string) =>
    name === "macos_calendar" ? "系统日历" : name === "ics_file" ? "日历文件" : "订阅日历";
  return (
    <CoreSettingsSection title="日历" icon={CalendarDays}>
      {calendars.length ? (
        <p className="lc-settings-hint">查看最近 30 天和未来 7 天的日程。仅比对忙闲时，时段留在本机。</p>
      ) : (
        <small>可在插件的日历设置中添加文件、订阅或已授权的系统日历。</small>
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
                    {c.domain === "personal" ? "个人" : "工作"} · {kind(c.kind)}
                  </small>
                </span>
              </label>
              {checked && (
                <select
                  className="vl-settings-select"
                  aria-label={c.name + "读取方式"}
                  value={busy ? "busy" : "detail"}
                  onChange={(e) => patch(chooseCalendar(form, c.id, true, e.target.value === "busy"))}
                >
                  <option value="busy">只在本机比对忙闲</option>
                  <option value="detail">交给模型整理详情</option>
                </select>
              )}
            </div>
            {checked && actions?.(c.id)}
            {checked && !busy && c.domain === "personal" && (
              <p className="lc-warn lc-child-choice">此个人日历的标题、地点和描述等内容会交给所选模型。</p>
            )}
          </div>
        );
      })}
      {calendars.some((c) => c.kind === "macos_calendar") && (
        <small>系统日历须已有读取权限，且完整名称仅对应一本日历。</small>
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
    <CoreSettingsSection title="对话" icon={MessagesSquare}>
      <p className="lc-settings-hint">
        仅列出开启了 {loomiName} 引用的对话。只读取你输入的文字，排除模型回复和附件。
      </p>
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
                自动纳入已授权项目的对话
                <small>已授权项目内开启 {loomiName} 引用的新旧对话自动生效，沿用项目归属</small>
              </span>
            </label>
          </div>
        </div>
      )}
      {chats.length > 8 && (
        <input
          type="search"
          aria-label="查找对话"
          placeholder="按对话或工作区名称查找"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      )}
      {!visible.length && <small>{needle ? "没有匹配的对话。" : "当前没有符合条件的对话。"}</small>}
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
                  {c.name || "未命名对话"}
                  {project && (
                    <small>{autoCovered ? project.name + " · 已跟随项目自动纳入" : project.name}</small>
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
  if (matching.length !== rows.length) throw new Error("插件实例已变化，请重新打开设置核对。");
  const ids = matching.flatMap((row) => (row.grant ? [grantIdentity(row.grant)] : []));
  if (new Set(ids).size !== ids.length) throw new Error("同一账户的工具版本不唯一，请重新检查。");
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
      if (!checked.length) setError("没有可用的只读工具，请核对插件设置和登录状态。");
    } catch (e) {
      setResults([]);
      setError(formatIpcError(e, "未能检查这项连接"));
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
        issue: pending || error ? undefined : results ? "本次未能核实，仍可移除" : prior?.unavailable,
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
            {base.events ? " · 支持变化检查" : ""}
          </small>
        </span>
        {defaults.some((row) => row.inspect || row.grant) && (
          <button
            type="button"
            className="vl-modal-pill-btn"
            onClick={inspect}
            disabled={pending}
            aria-label={"检查 " + title + " 的账户与工具"}
          >
            {pending ? "检查中…" : results ? "重新检查" : "检查账户与工具"}
          </button>
        )}
      </div>
      {!pending && !error && notes.map((note) => <small key={note}>{note}</small>)}
      {error && (
        <small role="alert" className="lc-warn">
          {error}
          {!!granted.length && " 已有授权仍可移除。"}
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
                    {changed && <small>工具版本已变化，请撤销授权，重新检查后再授权。</small>}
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
                        ? "允许此工具将消息标为已读，可能发出已读回执"
                        : "允许此工具留下他人可能看见的访问记录"}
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
                    aria-label={"授权账户 " + account + " 的全部只读能力"}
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
                        ? `已启用 ${chosenGrants.length}/${entries.length} 项只读能力`
                        : `一键启用 ${healthyGrants.length} 项只读能力`}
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
                <summary>查看 {entries.length} 项工具明细</summary>
                {entries.map(renderToolRow)}
              </details>
            </div>
          );
        });
      })()}
    </div>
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
        <CoreSettingsSection title="插件和 MCP" icon={Plug}>
          {choices.length ? (
            <p className="lc-settings-hint">点击检查后才会连接插件。按账户和工具授权，确认后才允许读取。</p>
          ) : (
            <small>没有可选的 CLI 或 MCP 只读连接。</small>
          )}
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
        </CoreSettingsSection>
      )}
    </>
  );
}
