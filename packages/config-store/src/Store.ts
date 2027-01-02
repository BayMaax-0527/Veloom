import { join, resolve } from "node:path";
import type {
  ApiProviderProfile,
  AppPreferences,
  AppPreferencesPatch,
  CalendarFeedConfig,
  CalendarFeedUpsertInput,
  CliOverrideConfig,
  CliPluginCreateInput,
  MailAccountConfig,
  MailAccountUpsertInput,
  ManagedPersonalSkill,
  MarketplaceSourceConfig,
  McpServerConfig,
  PermissionPolicy,
  PluginManifest,
  ReadPersonalSkillResult,
  SavePersonalSkillInput,
  SkillInfo,
} from "@veloom/shared";
import {
  deleteCalendarFeedOp,
  deleteMailAccountOp,
  listCalendarFeedsOp,
  listMailAccountsOp,
  maskCalendarFeedForIpc,
  type StoreConnectorsContext,
  updateCalendarFeedStatusOp,
  updateMailAccountStatusOp,
  updateMailOAuthTokensOp,
  upsertCalendarFeedOp,
  upsertMailAccountOp,
} from "./StoreConnectors.js";
import {
  DEFAULT_APP_PREFERENCES,
  dirExists,
  MASKED_SECRET,
  type McpAuthBinding,
  type McpOAuthGrant,
  type SecretCodec,
} from "./StoreHelpers.js";
import {
  deleteMcpServerOp,
  getMcpAuthBindingOp,
  invalidateMcpGrants,
  listMcpServersWithAuthOp,
  type McpReadFilter,
  type McpReadServer,
  readRegisteredMcpServersOp,
  renewMcpServerForReadOp,
  type StoreMcpContext,
  setMcpOAuthGrantOp,
  toggleMcpServerOp,
  writeMcpServerOp,
} from "./StoreMcp.js";
import {
  approveRestoredPersonalSkillOp,
  listManagedPersonalSkillsOp,
  readPersonalSkillOp,
  readPersonalSkillShard,
  removePersonalSkillOp,
  savePersonalSkillOp,
  togglePersonalSkillOp,
} from "./StorePersonalSkills.js";
import {
  importPluginFromDirOp,
  importSkillFromDirOp,
  importSmartPluginFromDirOp,
} from "./StorePluginImports.js";
import {
  createOrUpdateCliPluginOp,
  listPluginsOp,
  listSkillsOp,
  readPluginState,
  type StorePluginContext,
  togglePluginOp,
  writePluginSettingOp,
} from "./StorePlugins.js";
import {
  deleteUserPluginOp,
  installConnectorTemplateOp,
  installRepoPluginOp,
  type RepoPluginInstallInput,
} from "./StorePluginTemplates.js";
import {
  addMarketplaceSourceOp,
  deleteApiProfileOp,
  getAppPreferencesOp,
  getPermissionPolicyOp,
  maskApiProfileForIpc,
  maskAppPreferencesForIpc,
  type PreparePreferencesWrite,
  quarantineCorruptPreferencesOp,
  readApiProfilesOp,
  readMarketplaceSourcesOp,
  removeMarketplaceSourceOp,
  setAppPreferencesOp,
  setHiddenCliProviderOp,
  setPermissionPolicyOp,
  toggleApiProfileOp,
  toggleMarketplaceSourceOp,
  upsertApiProfileOp,
} from "./StoreProfiles.js";
import { readWebSearchConfigOp, toPublicWebSearchConfig, updateWebSearchConfigOp } from "./StoreWebSearch.js";

export {
  DEFAULT_APP_PREFERENCES,
  MASKED_SECRET,
  type McpAuthBinding,
  type McpOAuthGrant,
  maskApiProfileForIpc,
  maskAppPreferencesForIpc,
  maskCalendarFeedForIpc,
  readPersonalSkillShard,
  type SecretCodec,
};

const configWrites = new Map<string, Promise<unknown>>();

export class ConfigStore {
  private readonly configDir: string;
  private readonly bundledPluginsDir: string;
  private readonly mcpFilePath: string;
  private readonly pluginStatePath: string;
  private readonly permissionPolicyPath: string;
  private readonly preferencesPath: string;
  private readonly apiProvidersPath: string;
  private readonly mcpTokensPath: string;
  private readonly marketplacesPath: string;
  private readonly mailAccountsPath: string;
  private readonly calendarFeedsPath: string;
  private readonly webSearchPath: string;
  private readonly secretCodec?: SecretCodec;

  constructor(
    configDir: string,
    bundledPluginsDir: string,
    secretCodec?: SecretCodec,
    private readonly refreshMcpGrant?: (grant: McpOAuthGrant, signal?: AbortSignal) => Promise<McpOAuthGrant>
  ) {
    this.configDir = resolve(configDir);
    this.bundledPluginsDir = bundledPluginsDir;
    this.secretCodec = secretCodec;
    this.mcpFilePath = join(configDir, "mcp.json");
    this.pluginStatePath = join(configDir, "plugins.state.json");
    this.permissionPolicyPath = join(configDir, "permission-policy.json");
    this.preferencesPath = join(configDir, "preferences.json");
    this.apiProvidersPath = join(configDir, "api-providers.json");
    this.mcpTokensPath = join(configDir, "mcp-tokens.json");
    this.marketplacesPath = join(configDir, "plugin-marketplaces.json");
    this.mailAccountsPath = join(configDir, "mail-accounts.json");
    this.calendarFeedsPath = join(configDir, "calendar-feeds.json");
    this.webSearchPath = join(configDir, "web-search.json");
  }

  isKeychainEncryptionActive(): boolean {
    return Boolean(this.secretCodec?.isAvailable());
  }

  getSecretCodec(): SecretCodec | undefined {
    return this.secretCodec;
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const previous = configWrites.get(this.configDir) ?? Promise.resolve();
    const result = previous.catch(() => {}).then(operation);
    configWrites.set(this.configDir, result);
    return result.finally(() => {
      if (configWrites.get(this.configDir) === result) configWrites.delete(this.configDir);
    });
  }

  withBackupLock<T>(operation: () => Promise<T>): Promise<T> {
    return this.serialize(operation);
  }

  private mcpContext(): StoreMcpContext {
    return {
      configDir: this.configDir,
      mcpFilePath: this.mcpFilePath,
      mcpTokensPath: this.mcpTokensPath,
      secretCodec: this.secretCodec,
      refreshMcpGrant: this.refreshMcpGrant,
      serialize: (op) => this.serialize(op),
      listPlugins: (includeMcpSecrets) => this.listPlugins(includeMcpSecrets),
    };
  }

  private pluginContext(): StorePluginContext {
    return {
      configDir: this.configDir,
      bundledPluginsDir: this.bundledPluginsDir,
      pluginStatePath: this.pluginStatePath,
      mcpFilePath: this.mcpFilePath,
      mcpTokensPath: this.mcpTokensPath,
      serialize: (op) => this.serialize(op),
      listPlugins: (includeMcpSecrets) => this.listPlugins(includeMcpSecrets),
    };
  }

  getMcpAuthBinding(id: string): Promise<McpAuthBinding> {
    return getMcpAuthBindingOp(this.mcpContext(), id);
  }

  setMcpOAuthGrant(id: string, grant: McpOAuthGrant, binding: McpAuthBinding): Promise<void> {
    return setMcpOAuthGrantOp(this.mcpContext(), id, grant, binding);
  }

  async setMcpAuthToken(id: string, token: string): Promise<void> {
    const binding = await this.getMcpAuthBinding(id);
    await this.setMcpOAuthGrant(id, { accessToken: token.trim() }, binding);
  }

  clearMcpAuthToken(id: string): Promise<void> {
    return this.serialize(() => invalidateMcpGrants(this.mcpTokensPath, [id]));
  }

  listMcpServers(providerId?: string): Promise<McpServerConfig[]> {
    return this.serialize(() =>
      readRegisteredMcpServersOp(this.mcpContext(), "public", undefined, providerId)
    );
  }

  /** Main-process install matching needs configured header values but must not refresh or attach an OAuth grant. */
  listMcpServersForMarketplace(): Promise<McpServerConfig[]> {
    return this.serialize(() => readRegisteredMcpServersOp(this.mcpContext(), "marketplace"));
  }

  /** Read stored credentials only. Inspecting a source must never start a fleet-wide refresh. */
  listMcpServersForRead(select?: McpReadFilter, providerId?: string): Promise<McpReadServer[]> {
    return this.serialize(() => readRegisteredMcpServersOp(this.mcpContext(), "read", select, providerId));
  }

  /** The identity must come from this instance's local snapshot. No interactive login. */
  renewMcpServerForRead(id: string, identity: string, signal: AbortSignal) {
    return renewMcpServerForReadOp(this.mcpContext(), id, identity, signal);
  }

  listMcpServersWithAuth(providerId?: string): Promise<McpServerConfig[]> {
    return listMcpServersWithAuthOp(this.mcpContext(), providerId);
  }

  upsertMcpServer(server: Omit<McpServerConfig, "source">): Promise<McpServerConfig[]> {
    return writeMcpServerOp(this.mcpContext(), server, false);
  }

  createMcpServerIfAbsent(server: Omit<McpServerConfig, "source">): Promise<McpServerConfig[]> {
    return writeMcpServerOp(this.mcpContext(), server, true);
  }

  deleteMcpServer(id: string): Promise<McpServerConfig[]> {
    return deleteMcpServerOp(this.mcpContext(), id);
  }

  toggleMcpServer(id: string, enabled: boolean): Promise<McpServerConfig[]> {
    return toggleMcpServerOp(this.mcpContext(), id, enabled);
  }

  async loomSwitches() {
    const [state, prefs] = await Promise.all([
      readPluginState(this.pluginStatePath),
      this.getAppPreferences(),
    ]);
    const excluded = state.settings["veloom.context-loom"]?.loomDir;
    const enabled =
      typeof prefs.loomEnabled === "boolean"
        ? prefs.loomEnabled
        : state.enabled["veloom.context-loom"] === true;
    return {
      enabled,
      // One-way exclusion only. Never resolve old data, expose the path in a manifest or import a registry.
      excludedRoot: typeof excluded === "string" ? excluded.trim() : "",
      calendarEnabled: state.enabled["veloom.connector.calendar"] !== false,
      mailEnabled: state.enabled["veloom.connector.mail"] !== false,
    };
  }

  setLoomEnabled(enabled: boolean): Promise<AppPreferences> {
    return this.setAppPreferences({ loomEnabled: enabled });
  }

  listPlugins(includeMcpSecrets = false): Promise<PluginManifest[]> {
    return listPluginsOp(this.pluginContext(), includeMcpSecrets);
  }

  togglePlugin(id: string, enabled: boolean): Promise<PluginManifest[]> {
    return togglePluginOp(this.pluginContext(), id, enabled);
  }

  async updatePluginSetting(id: string, key: string, value: string): Promise<PluginManifest[]> {
    if (key === "marketplaceDirectory") throw new Error("安装来源由导入流程记录");
    await this.serialize(() => writePluginSettingOp(this.pluginStatePath, id, key, value));
    return this.listPlugins();
  }

  listSkills(projectPath?: string, providerId?: string): Promise<SkillInfo[]> {
    return listSkillsOp(this.pluginContext(), projectPath, providerId);
  }

  getPermissionPolicy(): Promise<PermissionPolicy> {
    return getPermissionPolicyOp(this.permissionPolicyPath);
  }

  setPermissionPolicy(policy: Partial<PermissionPolicy>): Promise<PermissionPolicy> {
    return setPermissionPolicyOp(this.permissionPolicyPath, (op) => this.serialize(op), policy);
  }

  getAppPreferences(): Promise<AppPreferences> {
    return this.serialize(() => getAppPreferencesOp(this.preferencesPath, false, this.secretCodec));
  }

  getAppPreferencesPublic(): Promise<AppPreferences> {
    return this.getAppPreferences().then(maskAppPreferencesForIpc);
  }

  quarantineCorruptPreferences(): Promise<{ quarantined: boolean; backupPath: string | null }> {
    return this.serialize(() => quarantineCorruptPreferencesOp(this.preferencesPath));
  }

  setAppPreferences(patch: AppPreferencesPatch, prepare?: PreparePreferencesWrite): Promise<AppPreferences> {
    return setAppPreferencesOp(
      this.preferencesPath,
      (op) => this.serialize(op),
      patch,
      prepare,
      this.secretCodec
    );
  }

  setHiddenCliProvider(
    providerId: string,
    hidden: boolean,
    overridePatch?: CliOverrideConfig
  ): Promise<AppPreferences> {
    return setHiddenCliProviderOp(
      this.preferencesPath,
      (op) => this.serialize(op),
      providerId,
      hidden,
      overridePatch,
      this.secretCodec
    );
  }

  importPluginFromDir(sourceDir: string): Promise<PluginManifest[]> {
    return importPluginFromDirOp(this.pluginContext(), sourceDir);
  }

  importSkillFromDir(sourceDir: string, projectPath?: string): Promise<SkillInfo[]> {
    return this.serialize(() => importSkillFromDirOp(this.pluginContext(), sourceDir, projectPath));
  }

  listManagedPersonalSkills(): Promise<ManagedPersonalSkill[]> {
    return listManagedPersonalSkillsOp(this.configDir);
  }

  readPersonalSkill(id: string): Promise<ReadPersonalSkillResult> {
    return readPersonalSkillOp(this.configDir, id);
  }

  readPersonalSkillShard(
    id: string,
    shard: string,
    verifiedCatalog?: ManagedPersonalSkill["shards"]
  ): Promise<string> {
    return readPersonalSkillShard(this.configDir, id, shard, verifiedCatalog);
  }

  savePersonalSkill(input: SavePersonalSkillInput): Promise<ManagedPersonalSkill> {
    return savePersonalSkillOp({ configDir: this.configDir, serialize: (op) => this.serialize(op) }, input);
  }

  togglePersonalSkill(id: string, enabled: boolean): Promise<ManagedPersonalSkill[]> {
    return togglePersonalSkillOp(
      { configDir: this.configDir, serialize: (op) => this.serialize(op) },
      id,
      enabled
    );
  }

  approveRestoredPersonalSkill(id: string): Promise<ManagedPersonalSkill[]> {
    return approveRestoredPersonalSkillOp(
      { configDir: this.configDir, serialize: (op) => this.serialize(op) },
      id
    );
  }

  removePersonalSkill(id: string): Promise<ManagedPersonalSkill[]> {
    return removePersonalSkillOp({ configDir: this.configDir, serialize: (op) => this.serialize(op) }, id);
  }

  /**
   * Smart unified import: supports (1) standard plugin.json bundle, (2) single SKILL.md folder,
   * or (3) a directory containing multiple SKILL.md subfolders (Skill pack), wrapping them
   * into a unified local plugin under `<configDir>/plugins/`.
   */
  importSmartPluginFromDir(
    sourceDir: string,
    marketplaceDirectory?: string
  ): Promise<{
    kind: "plugin" | "skill-pack";
    importedPluginId: string;
    plugins: PluginManifest[];
  }> {
    return importSmartPluginFromDirOp(this.pluginContext(), sourceDir, marketplaceDirectory);
  }

  createOrUpdateCliPlugin(input: CliPluginCreateInput): Promise<PluginManifest[]> {
    return createOrUpdateCliPluginOp(this.pluginContext(), input);
  }

  installConnectorTemplate(
    templateName: string,
    expectedPluginId?: string
  ): Promise<{ installedPluginId: string; created: boolean; plugins: PluginManifest[] }> {
    return installConnectorTemplateOp(this.pluginContext(), templateName, expectedPluginId);
  }

  installRepoPlugin(
    spec: RepoPluginInstallInput,
    fetchImpl?: typeof fetch
  ): Promise<{
    installedPluginId: string;
    created: boolean;
    enabledChanged?: boolean;
    source: "remote" | "template_fallback" | "existing";
    plugins: PluginManifest[];
  }> {
    return installRepoPluginOp(this.pluginContext(), spec, fetchImpl);
  }

  deleteUserPlugin(id: string): Promise<PluginManifest[]> {
    return deleteUserPluginOp(this.pluginContext(), id);
  }

  listApiProfiles(): Promise<ApiProviderProfile[]> {
    return this.serialize(() => readApiProfilesOp(this.apiProvidersPath, this.secretCodec));
  }

  listApiProfilesPublic(): Promise<ApiProviderProfile[]> {
    return this.listApiProfiles().then((list) => list.map(maskApiProfileForIpc));
  }

  upsertApiProfile(input: ApiProviderProfile): Promise<ApiProviderProfile[]> {
    return upsertApiProfileOp(this.apiProvidersPath, this.secretCodec, (op) => this.serialize(op), input);
  }

  deleteApiProfile(id: string): Promise<ApiProviderProfile[]> {
    return deleteApiProfileOp(this.apiProvidersPath, this.secretCodec, (op) => this.serialize(op), id);
  }

  toggleApiProfile(id: string, enabled: boolean): Promise<ApiProviderProfile[]> {
    return toggleApiProfileOp(
      this.apiProvidersPath,
      this.secretCodec,
      (op) => this.serialize(op),
      id,
      enabled
    );
  }

  listMarketplaceSources(): Promise<MarketplaceSourceConfig[]> {
    return this.serialize(() => readMarketplaceSourcesOp(this.configDir, this.marketplacesPath));
  }

  addMarketplaceSource(input: { name: string; url: string }): Promise<MarketplaceSourceConfig[]> {
    return addMarketplaceSourceOp(this.configDir, this.marketplacesPath, (op) => this.serialize(op), input);
  }

  toggleMarketplaceSource(id: string, enabled: boolean): Promise<MarketplaceSourceConfig[]> {
    return toggleMarketplaceSourceOp(
      this.configDir,
      this.marketplacesPath,
      (op) => this.serialize(op),
      id,
      enabled
    );
  }

  removeMarketplaceSource(id: string): Promise<MarketplaceSourceConfig[]> {
    return removeMarketplaceSourceOp(this.configDir, this.marketplacesPath, (op) => this.serialize(op), id);
  }

  private connectorsContext(): StoreConnectorsContext {
    return {
      mailAccountsPath: this.mailAccountsPath,
      calendarFeedsPath: this.calendarFeedsPath,
      secretCodec: this.secretCodec,
      serialize: (op) => this.serialize(op),
    };
  }

  listMailAccounts(): Promise<MailAccountConfig[]> {
    return this.serialize(() => listMailAccountsOp(this.connectorsContext(), false));
  }

  listMailAccountsWithSecrets(): Promise<MailAccountConfig[]> {
    return this.serialize(() => listMailAccountsOp(this.connectorsContext(), true));
  }

  upsertMailAccount(input: MailAccountUpsertInput): Promise<MailAccountConfig> {
    return upsertMailAccountOp(this.connectorsContext(), input);
  }

  updateMailOAuthTokens(
    id: string,
    patch: {
      oauthAccessToken?: string | null;
      oauthRefreshToken?: string | null;
      oauthExpiresAt?: string | null;
      oauthScopes?: string[];
      oauthNeedsReauth?: boolean;
      capabilities?: MailAccountConfig["capabilities"];
      lastError?: string | null;
    }
  ): Promise<MailAccountConfig | null> {
    return updateMailOAuthTokensOp(this.connectorsContext(), id, patch);
  }

  updateMailAccountStatus(
    id: string,
    patch: {
      lastSyncAt?: string | null;
      lastError?: string | null;
      enabled?: boolean;
      capabilities?: MailAccountConfig["capabilities"];
      oauthNeedsReauth?: boolean;
    }
  ): Promise<void> {
    return updateMailAccountStatusOp(this.connectorsContext(), id, patch);
  }

  deleteMailAccount(id: string): Promise<void> {
    return deleteMailAccountOp(this.connectorsContext(), id);
  }

  listCalendarFeeds(): Promise<CalendarFeedConfig[]> {
    return this.serialize(() => listCalendarFeedsOp(this.connectorsContext(), true));
  }

  listCalendarFeedsPublic(): Promise<CalendarFeedConfig[]> {
    return this.serialize(() => listCalendarFeedsOp(this.connectorsContext(), false));
  }

  upsertCalendarFeed(input: CalendarFeedUpsertInput): Promise<CalendarFeedConfig> {
    return upsertCalendarFeedOp(this.connectorsContext(), input);
  }

  updateCalendarFeedStatus(
    id: string,
    patch: {
      lastSyncAt?: string | null;
      lastError?: string | null;
      calendarIdentifier?: string;
      sourceTitle?: string;
      sourceIdentifier?: string;
      allowsWrite?: boolean;
    }
  ): Promise<void> {
    return updateCalendarFeedStatusOp(this.connectorsContext(), id, patch);
  }

  deleteCalendarFeed(id: string): Promise<void> {
    return deleteCalendarFeedOp(this.connectorsContext(), id);
  }

  getWebSearchConfig(): Promise<import("@veloom/shared/WebSearchTypes.js").WebSearchPublicConfig> {
    return this.serialize(async () =>
      toPublicWebSearchConfig(await readWebSearchConfigOp(this.webSearchPath, this.secretCodec))
    );
  }

  getWebSearchConfigWithSecrets(): Promise<import("@veloom/shared/WebSearchTypes.js").WebSearchStoredConfig> {
    return this.serialize(() => readWebSearchConfigOp(this.webSearchPath, this.secretCodec));
  }

  setWebSearchConfig(
    patch: import("@veloom/shared/WebSearchTypes.js").WebSearchConfigPatch
  ): Promise<import("@veloom/shared/WebSearchTypes.js").WebSearchPublicConfig> {
    return updateWebSearchConfigOp(this.webSearchPath, this.secretCodec, (op) => this.serialize(op), patch);
  }

  dirExists(p: string): Promise<boolean> {
    return dirExists(p);
  }
}
