import { join, resolve } from "node:path";
import type {
  ApiProviderProfile,
  AppPreferences,
  AppPreferencesPatch,
  CalendarFeedConfig,
  CalendarFeedUpsertInput,
  CliOverrideConfig,
  CliPluginCreateInput,
  LoomProfile,
  LoomRegistryState,
  MailAccountConfig,
  MailAccountUpsertInput,
  MarketplaceSourceConfig,
  McpServerConfig,
  PermissionPolicy,
  PluginManifest,
  SkillInfo,
} from "../../shared/src/Types.js";
import {
  deleteCalendarFeedOp,
  deleteMailAccountOp,
  listCalendarFeedsOp,
  listMailAccountsOp,
  updateCalendarFeedStatusOp,
  updateMailAccountStatusOp,
  upsertCalendarFeedOp,
  upsertMailAccountOp,
  type StoreConnectorsContext,
} from "./StoreConnectors.js";
import {
  DEFAULT_APP_PREFERENCES,
  dirExists,
  type McpAuthBinding,
  type McpOAuthGrant,
  type SecretCodec,
} from "./StoreHelpers.js";
import {
  deleteMcpServerOp,
  getMcpAuthBindingOp,
  invalidateMcpGrants,
  listMcpServersWithAuthOp,
  readRegisteredMcpServersOp,
  setMcpOAuthGrantOp,
  toggleMcpServerOp,
  writeMcpServerOp,
  type StoreMcpContext,
} from "./StoreMcp.js";
import {
  createOrUpdateCliPluginOp,
  deleteUserPluginOp,
  importPluginFromDirOp,
  importSkillFromDirOp,
  importSmartPluginFromDirOp,
  installConnectorTemplateOp,
  listPluginsOp,
  listSkillsOp,
  togglePluginOp,
  writePluginSettingOp,
  type StorePluginContext,
} from "./StorePlugins.js";
import {
  addMarketplaceSourceOp,
  createLoomProfileOp,
  deleteApiProfileOp,
  getAppPreferencesOp,
  getPermissionPolicyOp,
  readApiProfilesOp,
  readLoomRegistryOp,
  readMarketplaceSourcesOp,
  removeLoomProfileOp,
  removeMarketplaceSourceOp,
  selectActiveLoomOp,
  setAppPreferencesOp,
  setHiddenCliProviderOp,
  type PreparePreferencesWrite,
  setPermissionPolicyOp,
  toggleApiProfileOp,
  toggleMarketplaceSourceOp,
  updateLoomProfileOp,
  upsertApiProfileOp,
  type StoreLoomContext,
} from "./StoreProfiles.js";

export { DEFAULT_APP_PREFERENCES, type McpAuthBinding, type McpOAuthGrant, type SecretCodec };

const configWrites = new Map<string, Promise<unknown>>();

export class ConfigStore {
  private readonly configDir: string;
  private readonly bundledPluginsDir: string;
  private readonly mcpFilePath: string;
  private readonly pluginStatePath: string;
  private readonly loomRegistryPath: string;
  private readonly permissionPolicyPath: string;
  private readonly preferencesPath: string;
  private readonly apiProvidersPath: string;
  private readonly mcpTokensPath: string;
  private readonly marketplacesPath: string;
  private readonly mailAccountsPath: string;
  private readonly calendarFeedsPath: string;
  private readonly secretCodec?: SecretCodec;

  constructor(
    configDir: string,
    bundledPluginsDir: string,
    secretCodec?: SecretCodec,
    private readonly refreshMcpGrant?: (grant: McpOAuthGrant) => Promise<McpOAuthGrant>
  ) {
    this.configDir = resolve(configDir);
    this.bundledPluginsDir = bundledPluginsDir;
    this.secretCodec = secretCodec;
    this.mcpFilePath = join(configDir, "mcp.json");
    this.pluginStatePath = join(configDir, "plugins.state.json");
    this.loomRegistryPath = join(configDir, "looms.json");
    this.permissionPolicyPath = join(configDir, "permission-policy.json");
    this.preferencesPath = join(configDir, "preferences.json");
    this.apiProvidersPath = join(configDir, "api-providers.json");
    this.mcpTokensPath = join(configDir, "mcp-tokens.json");
    this.marketplacesPath = join(configDir, "plugin-marketplaces.json");
    this.mailAccountsPath = join(configDir, "mail-accounts.json");
    this.calendarFeedsPath = join(configDir, "calendar-feeds.json");
  }

  isKeychainEncryptionActive(): boolean {
    return Boolean(this.secretCodec?.isAvailable());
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

  private loomContext(): StoreLoomContext {
    return {
      loomRegistryPath: this.loomRegistryPath,
      serialize: (op) => this.serialize(op),
      listPlugins: (includeMcpSecrets) => this.listPlugins(includeMcpSecrets),
      writePluginSetting: (id, key, value) => writePluginSettingOp(this.pluginStatePath, id, key, value),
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

  listMcpServers(): Promise<McpServerConfig[]> {
    return this.serialize(() => readRegisteredMcpServersOp(this.mcpContext(), "public"));
  }

  /** Main-process install matching needs configured header values but must not refresh or attach an OAuth grant. */
  listMcpServersForMarketplace(): Promise<McpServerConfig[]> {
    return this.serialize(() => readRegisteredMcpServersOp(this.mcpContext(), "marketplace"));
  }

  listMcpServersWithAuth(): Promise<McpServerConfig[]> {
    return listMcpServersWithAuthOp(this.mcpContext());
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

  listSkills(projectPath?: string): Promise<SkillInfo[]> {
    return listSkillsOp(this.pluginContext(), projectPath);
  }

  getLoomRegistry(defaultDir = "~/Documents/VeloomLoom"): Promise<LoomRegistryState> {
    return this.serialize(() => readLoomRegistryOp(this.loomContext(), defaultDir));
  }

  createLoomProfile(input: { name: string; description?: string; dir: string }): Promise<{
    profile: LoomProfile;
    registry: LoomRegistryState;
  }> {
    return createLoomProfileOp(this.loomContext(), input);
  }

  selectActiveLoom(loomId: string): Promise<LoomRegistryState> {
    return selectActiveLoomOp(this.loomContext(), loomId);
  }

  updateLoomProfile(
    loomId: string,
    patch: Partial<Pick<LoomProfile, "name" | "description" | "dir">>
  ): Promise<LoomRegistryState> {
    return updateLoomProfileOp(this.loomContext(), loomId, patch);
  }

  removeLoomProfile(loomId: string): Promise<LoomRegistryState> {
    return removeLoomProfileOp(this.loomContext(), loomId);
  }

  getPermissionPolicy(): Promise<PermissionPolicy> {
    return getPermissionPolicyOp(this.permissionPolicyPath);
  }

  setPermissionPolicy(policy: Partial<PermissionPolicy>): Promise<PermissionPolicy> {
    return setPermissionPolicyOp(this.permissionPolicyPath, (op) => this.serialize(op), policy);
  }

  getAppPreferences(): Promise<AppPreferences> {
    return getAppPreferencesOp(this.preferencesPath);
  }

  setAppPreferences(patch: AppPreferencesPatch, prepare?: PreparePreferencesWrite): Promise<AppPreferences> {
    return setAppPreferencesOp(this.preferencesPath, (op) => this.serialize(op), patch, prepare);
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
      overridePatch
    );
  }

  importPluginFromDir(sourceDir: string): Promise<PluginManifest[]> {
    return importPluginFromDirOp(this.pluginContext(), sourceDir);
  }

  importSkillFromDir(sourceDir: string, projectPath?: string): Promise<SkillInfo[]> {
    return this.serialize(() => importSkillFromDirOp(this.pluginContext(), sourceDir, projectPath));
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

  deleteUserPlugin(id: string): Promise<PluginManifest[]> {
    return deleteUserPluginOp(this.pluginContext(), id);
  }

  listApiProfiles(): Promise<ApiProviderProfile[]> {
    return this.serialize(() => readApiProfilesOp(this.apiProvidersPath, this.secretCodec));
  }

  upsertApiProfile(input: ApiProviderProfile): Promise<ApiProviderProfile[]> {
    return upsertApiProfileOp(this.apiProvidersPath, this.secretCodec, (op) => this.serialize(op), input);
  }

  deleteApiProfile(id: string): Promise<ApiProviderProfile[]> {
    return deleteApiProfileOp(this.apiProvidersPath, this.secretCodec, (op) => this.serialize(op), id);
  }

  toggleApiProfile(id: string, enabled: boolean): Promise<ApiProviderProfile[]> {
    return toggleApiProfileOp(this.apiProvidersPath, this.secretCodec, (op) => this.serialize(op), id, enabled);
  }

  listMarketplaceSources(): Promise<MarketplaceSourceConfig[]> {
    return this.serialize(() => readMarketplaceSourcesOp(this.configDir, this.marketplacesPath));
  }

  addMarketplaceSource(input: { name: string; url: string }): Promise<MarketplaceSourceConfig[]> {
    return addMarketplaceSourceOp(this.configDir, this.marketplacesPath, (op) => this.serialize(op), input);
  }

  toggleMarketplaceSource(id: string, enabled: boolean): Promise<MarketplaceSourceConfig[]> {
    return toggleMarketplaceSourceOp(this.configDir, this.marketplacesPath, (op) => this.serialize(op), id, enabled);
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

  updateMailAccountStatus(
    id: string,
    patch: { lastSyncAt?: string | null; lastError?: string | null; enabled?: boolean }
  ): Promise<void> {
    return updateMailAccountStatusOp(this.connectorsContext(), id, patch);
  }

  deleteMailAccount(id: string): Promise<void> {
    return deleteMailAccountOp(this.connectorsContext(), id);
  }

  listCalendarFeeds(): Promise<CalendarFeedConfig[]> {
    return this.serialize(() => listCalendarFeedsOp(this.connectorsContext()));
  }

  upsertCalendarFeed(input: CalendarFeedUpsertInput): Promise<CalendarFeedConfig> {
    return upsertCalendarFeedOp(this.connectorsContext(), input);
  }

  updateCalendarFeedStatus(id: string, patch: { lastSyncAt?: string | null; lastError?: string | null }): Promise<void> {
    return updateCalendarFeedStatusOp(this.connectorsContext(), id, patch);
  }

  deleteCalendarFeed(id: string): Promise<void> {
    return deleteCalendarFeedOp(this.connectorsContext(), id);
  }

  dirExists(p: string): Promise<boolean> {
    return dirExists(p);
  }
}
