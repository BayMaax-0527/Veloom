import { BUILTIN_CALENDAR_PLUGIN_ID, BUILTIN_MAIL_PLUGIN_ID, type PluginEngineScope } from "@veloom/shared";
import type { ConnectorReadGrant, ConnectorReadOption } from "@veloom/shared/ConnectorReadTypes";
import { t as translate } from "@veloom/shared/I18n.js";
import type { CoreOptions, CoreSelection } from "@veloom/shared/LoomCoreTypes";
import {
  ArrowUpRight,
  CalendarDays,
  ChevronDown,
  ChevronRight,
  Compass,
  Loader2,
  Mail,
  Plug,
  Plus,
  Sparkles,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { chooseAccountGrants, grantIdentity } from "./CoreSettingsScope.js";
import { cleanConnectorLabel, inspectedGrants } from "./CoreSettingsSources.js";
import type { InstalledPluginEntry } from "./PluginsSidebar.js";
import styles from "./LoomiScope.module.css";

const ENGINE_SHORT_NAMES: Record<Exclude<PluginEngineScope, "all">, string> = {
  codex: "Codex",
  gemini: "Gemini",
  antigravity: "Antigravity",
};

export function describeLoomiModelMode(options: CoreOptions): {
  isApi: boolean;
  providerId: string;
  modeLabel: string;
} {
  const providerId = options.provider || "";
  const matched = options.engines?.find((e) => e.id === providerId)?.label;
  if (!providerId || providerId.startsWith("api:")) {
    return {
      isApi: true,
      providerId,
      modeLabel: matched
        ? translate("lc.add.apiDirectNamed", { label: matched })
        : translate("lc.add.apiDirect"),
    };
  }
  const cleanCli =
    matched ?? ENGINE_SHORT_NAMES[providerId as Exclude<PluginEngineScope, "all">] ?? providerId;
  return {
    isApi: false,
    providerId,
    modeLabel: `${cleanCli} CLI`,
  };
}

export function describeInstalledPluginScope(
  entry: InstalledPluginEntry,
  inspectedCli = false
): {
  invocationBadge: string;
  invocationCardBadge: string;
  invocationTip: string;
  canEnterLoomiScope: boolean;
  isMemoryInternal: boolean;
  isSkillDrivenRead: boolean;
} {
  const isMemoryInternal = entry.manifest?.category === "memory";
  const isBuiltinSource =
    entry.manifest?.id === BUILTIN_MAIL_PLUGIN_ID || entry.manifest?.id === BUILTIN_CALENDAR_PLUGIN_ID;
  const hasDeclarativeSense = (entry.manifest?.senseSources?.length ?? 0) > 0;
  // Only advertise CLI plugins that actually have declarative senseSources or verified connector read
  // inspection — never advertise unsupported Volcengine / custom CLI plugins as Loomi-readable.
  const hasCliSkills = Boolean(entry.manifest?.cli && !hasDeclarativeSense && inspectedCli);
  const isWorkspaceUtilityOnly = entry.manifest?.category === "workspace" && !hasDeclarativeSense;
  const hasMcp = !isWorkspaceUtilityOnly && (Boolean(entry.mcpServer) || entry.capabilities.includes("mcp"));
  const hasLoomiReadMechanism =
    isBuiltinSource || hasMcp || Boolean(entry.manifest?.cli && (hasDeclarativeSense || hasCliSkills));

  if (entry.engineScope !== "all") {
    const cliName = ENGINE_SHORT_NAMES[entry.engineScope] ?? entry.engineScope;
    return {
      invocationBadge: translate("lc.add.cliOnlyBadge", { cli: cliName }),
      invocationCardBadge: translate("lc.add.cliOnlyCardBadge", { cli: cliName }),
      invocationTip: translate("lc.add.cliOnlyTip", { cli: cliName }),
      canEnterLoomiScope: false,
      isMemoryInternal,
      isSkillDrivenRead: hasCliSkills,
    };
  }

  if (!hasLoomiReadMechanism) {
    return {
      invocationBadge: translate("lc.add.chatOnlyBadge"),
      invocationCardBadge: entry.manifest?.cli
        ? translate("lc.add.chatToolBadge")
        : translate("lc.add.chatSkillBadge"),
      invocationTip: translate("lc.add.chatOnlyTip"),
      canEnterLoomiScope: false,
      isMemoryInternal,
      isSkillDrivenRead: false,
    };
  }

  if (hasCliSkills) {
    return {
      invocationBadge: translate("lc.add.skillReadBadge"),
      invocationCardBadge: translate("lc.add.universalCardBadge"),
      invocationTip: translate("lc.add.skillReadTip"),
      canEnterLoomiScope: entry.enabled,
      isMemoryInternal,
      isSkillDrivenRead: true,
    };
  }

  return {
    invocationBadge: translate("lc.general"),
    invocationCardBadge: translate("lc.add.universalCardBadge"),
    invocationTip: translate("lc.add.universalTip"),
    canEnterLoomiScope: entry.enabled,
    isMemoryInternal,
    isSkillDrivenRead: false,
  };
}

function connectorPluginKey(base: ConnectorReadOption): string {
  if (base.pluginKey) return base.pluginKey;
  // Older catalogs have just the registration ID in the label.
  const idx = base.label.lastIndexOf(" · ");
  const id = idx > 0 ? base.label.slice(idx + 3).trim() : base.label;
  return (base.kind === "mcp" ? "mcp:" : "veloom:") + id;
}

export function matchInstalledEntry(
  base: ConnectorReadOption,
  installedPlugins?: readonly InstalledPluginEntry[]
): InstalledPluginEntry | undefined {
  if (!installedPlugins?.length) return undefined;
  const key = connectorPluginKey(base);
  return installedPlugins.find((entry) => entry.key === key);
}

function isWriteOnlyToolIssue(message: string): boolean {
  return (
    /(?:没有可核实的只读工具|没有可用的只读工具|未提供足够的只读保证)/.test(message) &&
    !/(?:未授权|登录|凭据|过期|环境变量|配置|密码)/.test(message)
  );
}

export interface AddableConnectorSummary {
  addableCount: number;
  restrictedCount: number;
}

export function summarizeAddableSources(
  options: CoreOptions,
  installedPlugins?: readonly InstalledPluginEntry[],
  writeOnlyInstances?: ReadonlySet<string>
): AddableConnectorSummary {
  const form = options.selection;
  const groups = new Map<string, ConnectorReadOption[]>();
  for (const row of options.connectors ?? []) {
    const list = groups.get(row.instance) ?? [];
    list.push(row);
    groups.set(row.instance, list);
  }

  let addableCount = 0;
  let restrictedCount = 0;
  const matchedKeys = new Set<string>();

  const mailEntry = installedPlugins?.find((e) => e.manifest?.id === BUILTIN_MAIL_PLUGIN_ID);
  if (mailEntry) matchedKeys.add(mailEntry.key);
  if (options.mail.length === 0 && (!installedPlugins || mailEntry?.enabled !== false)) {
    addableCount += 1;
  }

  const calEntry = installedPlugins?.find((e) => e.manifest?.id === BUILTIN_CALENDAR_PLUGIN_ID);
  if (calEntry) matchedKeys.add(calEntry.key);
  if ((options.calendars?.length ?? 0) === 0 && (!installedPlugins || calEntry?.enabled !== false)) {
    addableCount += 1;
  }

  const grantedSet = new Set((form.connectors ?? []).map(grantIdentity));
  for (const rows of groups.values()) {
    const base = rows[0]!;
    const entry = matchInstalledEntry(base, installedPlugins);
    if (entry) matchedKeys.add(entry.key);
    const alreadyAuthorized = Boolean(form.connectors?.some((g) => g.instance === base.instance));
    const hasKnownUngranted = rows.some(
      (r) => r.grant && !r.unavailable && !grantedSet.has(grantIdentity(r.grant))
    );
    const supportsMultiSelect = Boolean(
      entry?.manifest?.settingsSchema?.some((f) => f.kind === "multi_select") ||
        form.connectors?.some((g) => g.instance === base.instance && g.tool.includes("::"))
    );
    if (alreadyAuthorized && !hasKnownUngranted && !supportsMultiSelect) continue;
    if (writeOnlyInstances?.has(base.instance)) {
      restrictedCount += 1;
      continue;
    }
    if (entry && entry.engineScope !== "all") {
      restrictedCount += 1;
      continue;
    }
    addableCount += 1;
  }

  for (const entry of installedPlugins ?? []) {
    if (matchedKeys.has(entry.key)) continue;
    const meta = describeInstalledPluginScope(entry);
    if (meta.isMemoryInternal) continue;
    restrictedCount += 1;
  }

  return { addableCount, restrictedCount };
}

interface DrawerProps {
  options: CoreOptions;
  locked: boolean;
  open?: boolean;
  installedPlugins?: readonly InstalledPluginEntry[];
  writeOnlyInstances: ReadonlySet<string>;
  onMarkWriteOnly: (instance: string) => void;
  onPatch: (patch: Partial<CoreSelection>) => void;
  onOpenPluginDetail?: (itemKey: string) => void;
  onOpenMarketplace: () => void;
}

export function LoomiScopeAddDrawer({
  options,
  locked,
  open = true,
  installedPlugins,
  writeOnlyInstances,
  onMarkWriteOnly,
  onPatch,
  onOpenPluginDetail,
  onOpenMarketplace,
}: DrawerProps) {
  const { t } = useT();
  const form = options.selection;
  const selectionRef = useRef<CoreSelection>(options.selection);
  selectionRef.current = options.selection;
  const lockedRef = useRef(locked);
  lockedRef.current = locked;
  const openRef = useRef(open);
  openRef.current = open;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const modelMode = describeLoomiModelMode(options);
  const [probing, setProbing] = useState<string | null>(null);
  const [probeIssues, setProbeIssues] = useState<Record<string, string>>({});
  const [multiAccounts, setMultiAccounts] = useState<
    Record<string, Array<{ key: string; label: string; grants: ConnectorReadGrant[] }>>
  >({});
  const [showRestricted, setShowRestricted] = useState(false);

  const groups = new Map<string, ConnectorReadOption[]>();
  for (const row of options.connectors ?? []) {
    const list = groups.get(row.instance) ?? [];
    list.push(row);
    groups.set(row.instance, list);
  }
  const connectorBases = [...groups.values()].map((rows) => rows[0]!);

  function jumpToDetail(itemKey?: string) {
    if (itemKey && onOpenPluginDetail) onOpenPluginDetail(itemKey);
    else onOpenMarketplace();
  }

  async function handleQuickAddConnector(base: ConnectorReadOption) {
    if (probing || lockedRef.current || !openRef.current) return;
    setProbing(base.instance);
    setProbeIssues((prev) => {
      if (!prev[base.instance]) return prev;
      const next = { ...prev };
      delete next[base.instance];
      return next;
    });
    try {
      const checked = inspectedGrants(
        base,
        await getVeloomClient().loom2.core.inspectConnector(base.instance)
      );
      if (!mountedRef.current || !openRef.current) return;
      const latestForm = selectionRef.current;
      const grantedSet = new Set((latestForm.connectors ?? []).map(grantIdentity));
      const byAccount = new Map<string, Array<{ grant: ConnectorReadGrant; label: string }>>();
      for (const row of checked) {
        if (row.grant && !row.unavailable && !grantedSet.has(grantIdentity(row.grant))) {
          const list = byAccount.get(row.grant.account) ?? [];
          const stripped =
            row.label && row.label.startsWith(base.label + " · ")
              ? row.label.slice(base.label.length + 3).trim()
              : `${row.grant.account} · ${row.grant.tool}`;
          list.push({ grant: row.grant, label: stripped || row.grant.tool });
          byAccount.set(row.grant.account, list);
        }
      }
      const accounts = [...byAccount.entries()].map(([account, items]) => ({
        account,
        items,
        grants: items.map((i) => i.grant),
      }));
      if (accounts.length === 1) {
        const only = accounts[0]!;
        const hasMultipleDistinctGroups =
          only.items.length > 1 && only.items.some((i) => i.grant.tool.includes("::"));
        if (hasMultipleDistinctGroups) {
          setMultiAccounts((prev) => ({
            ...prev,
            [base.instance]: only.items.map((item) => ({
              key: grantIdentity(item.grant),
              label: item.label,
              grants: [item.grant],
            })),
          }));
          return;
        }
        setMultiAccounts((prev) => {
          const next = { ...prev };
          delete next[base.instance];
          return next;
        });
        if (!lockedRef.current) {
          onPatch(chooseAccountGrants(latestForm, only.grants, true));
        }
        return;
      }
      if (accounts.length > 1) {
        setMultiAccounts((prev) => ({
          ...prev,
          [base.instance]: accounts.map((acc) => ({
            key: acc.account,
            label: acc.account,
            grants: acc.grants,
          })),
        }));
        return;
      }
      const hadExisting = Boolean(latestForm.connectors?.some((g) => g.instance === base.instance));
      const firstIssue =
        checked.find((r) => r.unavailable)?.unavailable ||
        (hadExisting ? t("lc.add.allAuthorizedHint") : t("lc.add.noReadonlyFound"));
      if (isWriteOnlyToolIssue(firstIssue)) {
        onMarkWriteOnly(base.instance);
        setShowRestricted(true);
      } else {
        setProbeIssues((prev) => ({ ...prev, [base.instance]: firstIssue }));
      }
    } catch (err) {
      if (!mountedRef.current || !openRef.current) return;
      const msg = formatIpcError(err, t("lc.add.connectFailed"));
      if (isWriteOnlyToolIssue(msg)) {
        onMarkWriteOnly(base.instance);
        setShowRestricted(true);
      } else {
        setProbeIssues((prev) => ({ ...prev, [base.instance]: msg }));
      }
    } finally {
      if (mountedRef.current) setProbing(null);
    }
  }

  const matchedKeys = new Set<string>();
  const mailEntry = installedPlugins?.find((e) => e.manifest?.id === BUILTIN_MAIL_PLUGIN_ID);
  if (mailEntry) matchedKeys.add(mailEntry.key);
  const calEntry = installedPlugins?.find((e) => e.manifest?.id === BUILTIN_CALENDAR_PLUGIN_ID);
  if (calEntry) matchedKeys.add(calEntry.key);

  type AddableRow = {
    id: string;
    icon: "mail" | "calendar" | "plug";
    title: string;
    scopeBadge: string;
    scopeTip: string;
    issue?: string;
    needsConfig: boolean;
    detailKey?: string;
    connector?: ConnectorReadOption;
  };

  type RestrictedRow = {
    id: string;
    title: string;
    badge: string;
    reason: string;
    detailKey?: string;
    disabled?: boolean;
  };

  const addableRows: AddableRow[] = [];
  const restrictedRows: RestrictedRow[] = [];

  if (options.mail.length === 0 && (!installedPlugins || mailEntry?.enabled !== false)) {
    addableRows.push({
      id: "builtin-mail",
      icon: "mail",
      title: t("lc.mail"),
      scopeBadge: t("lc.general"),
      scopeTip: t("lc.add.mailTip"),
      needsConfig: true,
      detailKey: `veloom:${BUILTIN_MAIL_PLUGIN_ID}`,
    });
  }

  if ((options.calendars?.length ?? 0) === 0 && (!installedPlugins || calEntry?.enabled !== false)) {
    addableRows.push({
      id: "builtin-calendar",
      icon: "calendar",
      title: t("lc.calendar"),
      scopeBadge: t("lc.general"),
      scopeTip: t("lc.add.calendarTip"),
      needsConfig: true,
      detailKey: `veloom:${BUILTIN_CALENDAR_PLUGIN_ID}`,
    });
  }

  const drawerGrantedSet = new Set((form.connectors ?? []).map(grantIdentity));
  for (const base of connectorBases) {
    const rows = groups.get(base.instance) ?? [];
    const entry = matchInstalledEntry(base, installedPlugins);
    if (entry) matchedKeys.add(entry.key);
    const cleanName = cleanConnectorLabel(base.label);
    const ambiguous = connectorBases.some(
      (other) => other !== base && cleanConnectorLabel(other.label) === cleanName
    );
    const title = cleanName + (ambiguous ? " · " + base.instance.slice(-4) : "");
    const alreadyAuthorized = Boolean(form.connectors?.some((g) => g.instance === base.instance));
    const hasKnownUngranted = rows.some(
      (r) => r.grant && !r.unavailable && !drawerGrantedSet.has(grantIdentity(r.grant))
    );
    const supportsMultiSelect = Boolean(
      entry?.manifest?.settingsSchema?.some((f) => f.kind === "multi_select") ||
        form.connectors?.some((g) => g.instance === base.instance && g.tool.includes("::"))
    );
    if (
      alreadyAuthorized &&
      !multiAccounts[base.instance]?.length &&
      !hasKnownUngranted &&
      !supportsMultiSelect
    ) {
      continue;
    }

    if (writeOnlyInstances.has(base.instance)) {
      restrictedRows.push({
        id: base.instance,
        title,
        badge: t("lc.add.chatOnlyBadge"),
        reason: t("lc.add.writeOnlyReason"),
        detailKey: entry?.key,
      });
      continue;
    }

    if (entry && entry.engineScope !== "all") {
      const meta = describeInstalledPluginScope(entry);
      restrictedRows.push({
        id: base.instance,
        title,
        badge: meta.invocationBadge,
        reason: meta.invocationTip,
        detailKey: entry.key,
      });
      continue;
    }

    const scopeMeta = entry ? describeInstalledPluginScope(entry, base.kind === "cli" && base.inspect) : null;
    const issue = probeIssues[base.instance] || base.unavailable;
    const authNeedsSetup =
      entry?.authState === "needs_login" || entry?.authState === "needs_config" || Boolean(base.unavailable);
    addableRows.push({
      id: base.instance,
      icon: "plug",
      title,
      scopeBadge: scopeMeta?.invocationBadge ?? t("lc.general"),
      scopeTip: scopeMeta?.invocationTip ?? t("lc.add.hostSafeTip"),
      issue,
      needsConfig: authNeedsSetup || Boolean(probeIssues[base.instance]),
      detailKey: connectorPluginKey(base),
      connector: base,
    });
  }

  for (const entry of installedPlugins ?? []) {
    if (matchedKeys.has(entry.key)) continue;
    const meta = describeInstalledPluginScope(entry);
    if (meta.isMemoryInternal) continue;
    if (!entry.enabled) {
      restrictedRows.push({
        id: entry.key,
        title: entry.displayName,
        badge: t("common.disabled"),
        reason: t("lc.add.disabledReason"),
        detailKey: entry.key,
        disabled: true,
      });
    } else if (entry.engineScope !== "all") {
      restrictedRows.push({
        id: entry.key,
        title: entry.displayName,
        badge: meta.invocationBadge,
        reason: meta.invocationTip,
        detailKey: entry.key,
      });
    } else {
      restrictedRows.push({
        id: entry.key,
        title: entry.displayName,
        badge: meta.invocationBadge,
        reason: t("lc.add.chatDemandReason"),
        detailKey: entry.key,
      });
    }
  }

  return (
    <div className={styles.addDrawer} role="region" aria-label={t("lc.add.drawerTitle")}>
      <div className={styles.drawerHead}>
        <span>{t("lc.add.drawerTitle")}</span>
        <span className={styles.enginePill} title={t("lc.add.enginePillTitle")}>
          {modelMode.modeLabel}
        </span>
      </div>

      {addableRows.length === 0 ? (
        <div className={styles.drawerEmpty}>{t("lc.add.allAdded")}</div>
      ) : (
        <div className={styles.cardGroup}>
          {addableRows.map((item) => {
            const isProbing = probing === item.id;
            const accounts = item.connector ? multiAccounts[item.connector.instance] : undefined;
            return (
              <div key={item.id} className={styles.addRowWrap}>
                <div className={styles.row}>
                  <div className={styles.rowLead} title={item.scopeTip}>
                    {item.icon === "mail" ? (
                      <Mail size={15} className={styles.rowIcon} aria-hidden />
                    ) : item.icon === "calendar" ? (
                      <CalendarDays size={15} className={styles.rowIcon} aria-hidden />
                    ) : (
                      <Plug size={15} className={styles.rowIcon} aria-hidden />
                    )}
                    <span className={styles.rowTitle}>{item.title}</span>
                  </div>
                  <div className={styles.rowTrail}>
                    <span className={styles.scopeChip} title={item.scopeTip}>
                      {item.scopeBadge}
                    </span>
                    {item.connector && !item.needsConfig ? (
                      <button
                        type="button"
                        className={styles.plusBtn}
                        disabled={locked || Boolean(probing)}
                        aria-label={t("lc.add.addAria", { title: item.title })}
                        data-tooltip={t("lc.add.probeTooltip")}
                        onClick={() => void handleQuickAddConnector(item.connector!)}
                      >
                        {isProbing ? (
                          <Loader2 size={13} className={styles.spinIcon} aria-hidden />
                        ) : (
                          <Plus size={14} aria-hidden />
                        )}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className={styles.configLinkBtn}
                        disabled={locked}
                        aria-label={t("lc.add.configAria", { title: item.title })}
                        onClick={() => jumpToDetail(item.detailKey)}
                      >
                        <span>{t("lc.add.goConfig")}</span>
                        <ArrowUpRight size={11} aria-hidden />
                      </button>
                    )}
                  </div>
                </div>

                {item.issue && (
                  <div className={styles.addRowHint}>
                    <span>{item.issue}</span>
                    {item.connector && (
                      <button
                        type="button"
                        className={styles.retryInlineBtn}
                        disabled={locked || Boolean(probing)}
                        onClick={() => void handleQuickAddConnector(item.connector!)}
                      >
                        {t("lc.retry")}
                      </button>
                    )}
                  </div>
                )}

                {accounts && accounts.length > 0 && (
                  <div className={styles.subAccounts}>
                    {accounts.map((acc) => (
                      <div key={acc.key} className={styles.subAccountRow}>
                        <span>{acc.label}</span>
                        <button
                          type="button"
                          className={styles.plusBtn}
                          disabled={locked}
                          aria-label={t("lc.add.addAccountAria", { title: item.title, account: acc.label })}
                          onClick={() => {
                            onPatch(chooseAccountGrants(selectionRef.current, acc.grants, true));
                            setMultiAccounts((prev) => {
                              const rem = (prev[item.id] ?? []).filter((a) => a.key !== acc.key);
                              const next = { ...prev };
                              if (rem.length) next[item.id] = rem;
                              else delete next[item.id];
                              return next;
                            });
                          }}
                        >
                          <Plus size={13} aria-hidden />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {restrictedRows.length > 0 && (
        <div className={styles.restrictedBlock}>
          <button
            type="button"
            className={styles.restrictedToggle}
            aria-expanded={showRestricted}
            onClick={() => setShowRestricted((v) => !v)}
          >
            {showRestricted ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
            <span>{t("lc.add.restrictedToggle", { count: restrictedRows.length })}</span>
          </button>

          {showRestricted && (
            <div className={styles.restrictedList}>
              {restrictedRows.map((r) => (
                <div key={r.id} className={styles.restrictedRow} title={r.reason}>
                  <div className={styles.restrictedMain}>
                    <Sparkles size={13} className={styles.rowIcon} aria-hidden />
                    <span className={styles.restrictedTitle}>{r.title}</span>
                    <span className={styles.scopeChip} data-muted="true">
                      {r.badge}
                    </span>
                  </div>
                  <div className={styles.restrictedSub}>
                    <span>{r.reason}</span>
                    {r.disabled && r.detailKey && (
                      <button
                        type="button"
                        className={styles.retryInlineBtn}
                        onClick={() => jumpToDetail(r.detailKey)}
                      >
                        {t("lc.add.goEnable")}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <button type="button" className={styles.marketLink} onClick={onOpenMarketplace}>
        <Compass size={13} aria-hidden />
        <span>{t("lc.add.openMarket")}</span>
        <ArrowUpRight size={12} aria-hidden />
      </button>
    </div>
  );
}
