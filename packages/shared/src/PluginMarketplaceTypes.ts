export interface McpTestResult {
  connected?: boolean;
  lastSuccessfulCallAt?: number;
  ok: boolean;
  latencyMs: number;
  tools: Array<{ name: string; description?: string }>;
  error?: string;
}

export function mcpProbeSummary(result: McpTestResult) {
  if (!result.ok || !result.tools.length)
    return result.error ?? "服务已连接，但没有返回任何工具。请检查授权或配置。";
  const last = result.lastSuccessfulCallAt;
  return (
    "已连接，发现 " +
    result.tools.length +
    " 个工具（" +
    result.latencyMs +
    "ms）" +
    (last ? "，最近一次调用成功于 " + new Date(last).toLocaleString() : "，尚未验证实际调用")
  );
}

export function distinguishMcpInstances(servers: McpServerConfig[]) {
  const counts = new Map<string, number>();
  for (const s of servers) {
    const key = s.name.trim().toLowerCase();
    if (s.enabled) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return servers.map((s) =>
    (counts.get(s.name.trim().toLowerCase()) ?? 0) > 1 ? { ...s, name: s.name + " · " + s.id } : s
  );
}

export interface McpLazyToolDef {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  readTrustKey?: string;
}

export interface McpServerConfig {
  id: string;
  name: string;
  transport: "stdio" | "http";
  httpMode?: "streamable" | "sse";
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  oauthClientId?: string;
  oauthClientSecret?: string;
  oauthScopes?: string;
  oauthCallbackPort?: number | null;
  hasOAuthClientSecret?: boolean;
  hasAuthToken?: boolean;
  hasOAuthToken?: boolean;
  credentialsUnavailable?: boolean;
  env?: Record<string, string>;
  enabled: boolean;
  source: "user" | "plugin";
  connectTimeoutMs?: number;
  toolTimeoutMs?: number;
  sessionScopedLazy?: boolean;
  lazyToolDefs?: McpLazyToolDef[];
}

export const TENCENT_LOCATION_MCP_URL = "https://mcp.map.qq.com/sse";
export const DEFAULT_STATIC_OAUTH_CALLBACK_PORT = 38472;
export const PLUGIN_ICON_PROXY_ORIGIN = "veloom-media://plugin-icon";
export const SPEECH_MARKETPLACE_ITEM_ID = "runtime:speech";
export const BUILTIN_SURFACE_PLUGIN_ID = "veloom.tool.surface";
export const VELOOM_CHARTS_PLUGIN_ID = "veloom.tool.charts";
export const VELOOM_CHARTS_MARKETPLACE_ITEM_ID = "plugin:veloom-charts";
export const RECOMMENDED_MARKETPLACE_CATEGORY_ID = "__recommended__";
export const RECOMMENDED_MARKETPLACE_CATEGORY_TITLE = "精品推荐";

export function buildCachedPluginIconUrl(urls: ReadonlyArray<string | undefined>): string | null {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of urls) {
    const trimmed = raw?.trim();
    if (!trimmed || trimmed.length > 1024 || seen.has(trimmed)) continue;
    if (!/^https:\/\//i.test(trimmed)) continue;
    seen.add(trimmed);
    unique.push(trimmed);
    if (unique.length >= 4) break;
  }
  if (unique.length === 0) return null;
  const params = new URLSearchParams();
  params.set("u", unique[0]);
  for (let i = 1; i < unique.length; i += 1) {
    params.append("fb", unique[i]);
  }
  return `${PLUGIN_ICON_PROXY_ORIGIN}/?${params.toString()}`;
}

export function normalizeOAuthCallbackPort(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1024 || num > 65535) return undefined;
  return num;
}

export function buildStaticOAuthCallbackUrl(port?: number): string {
  const effectivePort = normalizeOAuthCallbackPort(port) ?? DEFAULT_STATIC_OAUTH_CALLBACK_PORT;
  return `http://127.0.0.1:${effectivePort}/oauth/callback`;
}

export function tencentLocationEndpoint(url?: string): URL | null {
  const endpoint = URL.parse(url ?? "");
  return endpoint && endpoint.origin + endpoint.pathname === TENCENT_LOCATION_MCP_URL ? endpoint : null;
}

export function resolvedMcpHttpMode(server: Pick<McpServerConfig, "httpMode" | "url">): "streamable" | "sse" {
  // Existing installations of the catalog card were saved before the protocol was stored.
  return server.httpMode ?? (tencentLocationEndpoint(server.url) ? "sse" : "streamable");
}

export interface PersonalSkillMetadata {
  kind?: "general" | "replication";
  targetFormat?: "xlsx" | "xlsm" | "pptx" | "docx";
}

export interface PersonalSkillShard {
  name: string;
  title?: string;
  sizeBytes: number;
  sha256: string;
}

export interface PersonalSkillShardInput {
  name: string;
  title?: string;
  contentMarkdown: string;
}

export interface PersonalSkillReviewDraft extends SavePersonalSkillInput {
  risks: string[];
  changedShards?: string[];
  bodyChanged?: boolean;
}

export interface PersonalSkillReviewDecision {
  approved: boolean;
  name?: string;
  description?: string;
  body?: string;
  shards?: PersonalSkillShardInput[];
  removeShards?: string[];
}

export interface SkillInfo extends PersonalSkillMetadata {
  contentSha256?: string;
  shards?: PersonalSkillShard[];
  engineScope?: PluginEngineScope;
  name: string;
  description: string;
  path: string;
  scope: "global" | "project" | "plugin";
  sourceName?: string;
  managedPersonalId?: string;
  enabled?: boolean;
  externallyModified?: boolean;
  pendingRestoreApproval?: boolean;
}

export interface ManagedPersonalSkill extends PersonalSkillMetadata {
  shards?: PersonalSkillShard[];
  id: string;
  slug: string;
  name: string;
  description: string;
  path: string;
  enabled: boolean;
  contentSha256: string;
  externallyModified: boolean;
  pendingRestoreApproval: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SavePersonalSkillInput extends PersonalSkillMetadata {
  shards?: PersonalSkillShardInput[];
  removeShards?: string[];
  name: string;
  description: string;
  body: string;
  overwriteManagedId?: string;
}

export interface ReadPersonalSkillResult {
  changedShards?: string[];
  bodyChanged?: boolean;
  shards?: PersonalSkillShardInput[];
  skill: ManagedPersonalSkill;
  body: string;
  rawMarkdown: string;
}

export type PluginCapability = "skill" | "mcp" | "cli";
export const PLUGIN_ENGINE_SCOPES = ["all", "antigravity", "codex", "gemini"] as const;
export type PluginEngineScope = (typeof PLUGIN_ENGINE_SCOPES)[number];
export function isPluginEngineScope(value: unknown): value is PluginEngineScope {
  return PLUGIN_ENGINE_SCOPES.some((scope) => scope === value);
}
/** Omit the engine for inventory only. All execution paths pass the active provider. */
export function isPluginCompatibleWithEngine(
  scope: PluginEngineScope | undefined,
  providerId?: string | null
) {
  return !providerId || scope === undefined || scope === "all" || scope === providerId;
}
export type PluginAuthState = "ready" | "needs_login" | "needs_config" | "disabled" | "checking" | "error";
export type MarketplaceSourceKind =
  "mcp_registry" | "codex" | "dingtalk" | "antigravity" | "gemini" | "custom_json";

export interface MarketplaceSourceConfig {
  id: string;
  name: string;
  kind: MarketplaceSourceKind;
  url?: string;
  enabled: boolean;
  builtin: boolean;
}

export interface MarketplaceSourceStatus {
  id: string;
  name: string;
  kind: MarketplaceSourceKind;
  available: boolean;
  enabled: boolean;
  count: number;
  hasMore?: boolean;
  nextCursor?: string | null;
  fetchedAt: string | null;
  error?: string;
  fromCache?: boolean;
  url?: string;
  builtin?: boolean;
}

export type MarketplaceInstallSpec =
  | { kind: "manual"; reason: string }
  | {
      kind: "mcp_http";
      url: string;
      httpMode?: "streamable" | "sse";
      headers?: Record<string, string>;
      authRequired?: boolean;
      serverName?: string;
    }
  | {
      kind: "mcp_stdio";
      command: string;
      args: string[];
      envKeys?: string[];
      serverName?: string;
    }
  | {
      kind: "codex_plugin";
      pluginId: string;
      marketplaceName?: string;
    }
  | {
      kind: "agy_plugin";
      target: string;
    }
  | {
      kind: "dws_skill";
      skillId: string;
      name: string;
    }
  | {
      kind: "local_dir";
      dirPath: string;
    }
  | {
      kind: "cli_connector";
      pluginId: string;
      templateName: string;
      command: string;
      versionArgs?: string[];
      npmPackage?: string;
      installCommandPreview?: string;
      loginCommandPreview?: string;
    }
  | {
      kind: "builtin";
      pluginId: string;
    }
  | {
      kind: "repo_plugin";
      pluginId: string;
      templateName: string;
      repoUrl: string;
      repoBranch: string;
      repoSubdir: string;
      files: string[];
      fileSha256?: Record<string, string>;
    }
  | {
      kind: "speech_runtime";
    };

export interface MarketplacePluginItem {
  id: string;
  name: string;
  displayName: string;
  shortDescription: string;
  longDescription?: string;
  version?: string;
  developer?: string;
  category: string;
  sourceId: string;
  sourceName: string;
  sourceKind: MarketplaceSourceKind;
  engineScope: PluginEngineScope;
  capabilities: PluginCapability[];
  capabilityLabels?: string[];
  installed: boolean;
  enabled?: boolean;
  installedPluginId?: string;
  installedMcpId?: string;
  authState?: PluginAuthState;
  authHint?: string;
  authUrl?: string;
  logoUrl?: string;
  logoFallbacks?: string[];
  brandColor?: string;
  homepageUrl?: string;
  defaultPrompts?: string[];
  skills?: Array<{ name: string; description: string; path?: string }>;
  installSpec: MarketplaceInstallSpec;
  featured?: boolean;
  recommendedRank?: number;
  popularityScore?: number;
  installPath?: string;
}

export interface MarketplaceCatalogResponse {
  sources: MarketplaceSourceStatus[];
  items: MarketplacePluginItem[];
  discoveredInstalled: MarketplacePluginItem[];
  fetchedAt: string;
}

export interface PluginAuthProbeResult {
  pluginKey: string;
  state: PluginAuthState;
  detail?: string;
  accountLabel?: string;
  authUrl?: string;
  canOpenLoginWindow?: boolean;
  requiresOAuthClientConfig?: boolean;
  oauthScopesSupported?: string[];
  missingConfigKeys?: string[];
  deviceCode?: string;
  profiles?: Array<{ id: string; label: string }>;
  activeProfile?: string | null;
}

export interface PluginAuthWindowOpenInput {
  pluginKey: string;
  title: string;
  targetKind: "mcp_oauth" | "cli" | "codex_plugin" | "agy_plugin" | "web_url";
  mcpServerId?: string;
  mcpUrl?: string;
  authUrl?: string;
  cliCommand?: string;
  cliProfile?: string;
  openExternal?: boolean;
}

/**
 * Declarative CLI authentication & account-profile probe declared in `plugin.json`.
 * Replaces any vendor-specific probe code so every CLI plugin uses one unified auth lifecycle.
 */
export interface PluginCliAuthProbeSpec {
  /** Argv to query auth status (supports {{setting.<key>}} and {{profile}}). */
  statusArgs: string[];
  /** Dot-path in JSON stdout that must be truthy when authenticated (e.g. "data.authenticated"). */
  authenticatedPath?: string;
  /** Optional argv to list selectable profiles/workspaces. */
  profileListArgs?: string[];
  profileItemsPath?: string;
  profileIdPath?: string;
  profileLabelPaths?: string[];
  profileCurrentPath?: string;
  /** Setting key that stores the selected profile (e.g. "defaultProfile"). */
  profileSettingKey?: string;
  /** Optional web login URL when CLI login requires browser auth. */
  loginUrl?: string;
}

export interface PluginSettingOptionProbeSpec {
  /** Argv executed via execFile (NO shell). Supports {{profile}}, {{cursor}}. */
  argsTemplate: string[];
  /** Optional search argv when query is non-empty. Supports {{profile}}, {{query}}, {{cursor}}. */
  searchArgsTemplate?: string[];
  itemsPath?: string;
  valuePath: string;
  labelPath: string;
  subtitlePath?: string;
  orgPath?: string;
  identityKindPath?: string;
  cursorPath?: string;
  cursorArg?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  maxItems?: number;
}

export interface PluginSettingOptionItem {
  value: string;
  label: string;
  subtitle?: string;
  org?: string;
  identityKind?: "user" | "bot" | "unknown";
}

export interface PluginSettingOptionProbeRequest {
  pluginId: string;
  settingKey: string;
  profile?: string;
  query?: string;
  cursor?: string;
}

export interface PluginSettingOptionProbeResult {
  ok: boolean;
  items: PluginSettingOptionItem[];
  nextCursor?: string | null;
  accountLabel?: string;
  truncated?: boolean;
  manualFallbackRecommended?: boolean;
  error?: string;
}

export interface SelectedPluginOptionEntry {
  id: string;
  label?: string;
  subtitle?: string;
  org?: string;
  account?: string;
  identityKind?: "user" | "bot" | "unknown";
}

export const MAX_CONNECTOR_GROUPS_PER_ACCOUNT = 10;

export function formatMultiGroupSenseId(baseSenseId: string, groupId: string): string {
  return `${baseSenseId}::${groupId}`;
}

export function parseMultiGroupSenseId(toolId: string): { baseSenseId: string; groupId: string } | null {
  const idx = toolId.indexOf("::");
  if (idx <= 0 || idx + 2 >= toolId.length) return null;
  return { baseSenseId: toolId.slice(0, idx), groupId: toolId.slice(idx + 2) };
}

export function parseMultiSelectSetting(
  raw: string | undefined,
  options?: { account?: string; maxItems?: number }
): SelectedPluginOptionEntry[] {
  const text = raw?.trim();
  if (!text) return [];
  const cap = options?.maxItems ?? MAX_CONNECTOR_GROUPS_PER_ACCOUNT;
  const seen = new Set<string>();
  const out: SelectedPluginOptionEntry[] = [];
  const push = (entry: SelectedPluginOptionEntry) => {
    const id = entry.id.trim();
    if (!id || id.length > 256 || /[\r\n\0]/.test(id) || /^[-@]/.test(id)) return;
    if (options?.account && entry.account && entry.account !== options.account) return;
    const dedupeKey = options?.account ? id : `${entry.account?.trim() ?? ""}|${id}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    const identityKind =
      entry.identityKind === "user" || entry.identityKind === "bot" || entry.identityKind === "unknown"
        ? entry.identityKind
        : undefined;
    out.push({
      id,
      ...(entry.label?.trim() ? { label: entry.label.trim().slice(0, 120) } : {}),
      ...(entry.subtitle?.trim() ? { subtitle: entry.subtitle.trim().slice(0, 160) } : {}),
      ...(entry.org?.trim() ? { org: entry.org.trim().slice(0, 120) } : {}),
      ...(entry.account?.trim() ? { account: entry.account.trim().slice(0, 120) } : {}),
      ...(identityKind ? { identityKind } : {}),
    });
  };
  if (text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (out.length >= cap) break;
          if (typeof item === "string") {
            push({ id: item });
          } else if (item && typeof item === "object") {
            const rec = item as Record<string, unknown>;
            if (typeof rec.id === "string") {
              const rawIdentity =
                rec.identityKind === "user" || rec.identityKind === "bot" || rec.identityKind === "unknown"
                  ? rec.identityKind
                  : undefined;
              push({
                id: rec.id,
                label: typeof rec.label === "string" ? rec.label : undefined,
                subtitle: typeof rec.subtitle === "string" ? rec.subtitle : undefined,
                org: typeof rec.org === "string" ? rec.org : undefined,
                account: typeof rec.account === "string" ? rec.account : undefined,
                identityKind: rawIdentity,
              });
            }
          }
        }
        return out;
      }
    } catch {
      // fall through to newline/comma parsing
    }
  }
  for (const token of text.split(/[\r\n,]+/)) {
    if (out.length >= cap) break;
    push({ id: token });
  }
  return out;
}

export function serializeMultiSelectSetting(
  entries: readonly SelectedPluginOptionEntry[],
  maxItems = MAX_CONNECTOR_GROUPS_PER_ACCOUNT
): string {
  const clean = parseMultiSelectSetting(JSON.stringify(entries), { maxItems });
  return clean.length > 0 ? JSON.stringify(clean) : "";
}

export interface PluginSettingFieldSpec {
  key: string;
  label: string;
  placeholder?: string;
  description?: string;
  kind?: "text" | "profile_select" | "multi_select";
  maxSelections?: number;
  manualEntryFallback?: boolean;
  optionProbe?: PluginSettingOptionProbeSpec;
}

export interface PluginCliConfig {
  command: string;
  versionArgs?: string[];
  hint?: string;
  installCommand?: string;
  loginCommand?: string;
  /** Non-shell argv to trigger official CLI browser login directly from Veloom (e.g. ["login"] or ["auth", "login"]). */
  loginArgs?: string[];
  /** Optional read-only argv to query current user identity (e.g. ["whoami", "--json"]) when authProbe lacks user details. */
  identityArgs?: string[];
  /** Optional safe env overrides applied when a CLI fails due to unavailable OS keychain/keyring. */
  keychainFallbackEnv?: Record<string, string>;
  /** Optional safe custom env var prefixes allowed for this CLI (e.g. ["GH_", "MYCLI_"]). */
  allowedEnvPrefixes?: string[];
  /** Optional skill-name prefixes associated with this CLI beyond pluginId / commandBase auto-derivation. */
  skillPrefixes?: string[];
  authProbe?: PluginCliAuthProbeSpec;
}

export interface CliProbeResult {
  command: string;
  installed: boolean;
  cliPath: string | null;
  version: string | null;
  error?: string;
}

export interface CliPluginCreateInput {
  id?: string;
  name: string;
  description: string;
  command: string;
  versionArgs?: string[];
  instructions?: string;
}

export interface PluginDispatchParamSpec {
  name: string;
  type: "string" | "number" | "boolean";
  required?: boolean;
  pattern?: string;
  maxLength?: number;
  label?: string;
}

export interface PluginDispatchActionSpec {
  actionName: string;
  label: string;
  description?: string;
  params: PluginDispatchParamSpec[];
  argsTemplate: string[];
  /** Declared parameter carrying the final text after review. */
  draftParam?: string;
  receiptPath: string;
  reconcileArgsTemplate?: string[];
}

/**
 * Declarative read-only inbound sense source declared in `plugin.json` (symmetric with `dispatchActions`).
 * Allows any CLI plugin to feed Context Loom deterministically with zero vendor TypeScript in host code.
 */
export interface PluginSenseSourceSpec {
  readEffects?: ("accessLog" | "markRead")[];
  senseId: string;
  label: string;
  description?: string;
  /** Argv executed via execFile (NO shell interpolation). Supports {{fromIso}}, {{untilIso}}, {{cursor}}, {{setting.<key>}}. */
  argsTemplate: string[];
  /** Read-only metadata probe. Object, version and occurrence time only. */
  metadataArgsTemplate?: string[];
  /** Optional plugin setting keys required to run this sense command (skipped cleanly when unset). */
  requiredSettings?: string[];
  /** Multi-select setting key (e.g. "selectedGroups") expanded into independent per-target grants & cursors (B2-03). */
  multiSettingKey?: string;
  /** Setting placeholder key filled by each selected multi-target item (e.g. "defaultGroupId" / "defaultChatId"). */
  multiTargetSettingKey?: string;
  /** Dot-path to the items array inside JSON stdout (omit for root array or plain text / NDJSON). */
  itemsPath?: string;
  /** Standard field dot-paths to normalize each item into a LoomSenseEnvelope. */
  idPath?: string;
  timePath?: string;
  actorPath?: string;
  titlePath?: string;
  textPath?: string;
  threadPath?: string;
  /** Optional pagination token path, numbered page flag (e.g. "--page"), and page cap (default 5). */
  nextCursorPath?: string;
  numberedPageArg?: string;
  maxPages?: number;
  /** Optional detail fetch template run per unseen item ({{itemId}}, {{setting.*}}) to enrich summary/body. */
  detailArgsTemplate?: string[];
  detailTextPath?: string;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  description: string;
  bundled: boolean;
  enabled: boolean;
  category: "memory" | "connector" | "workspace" | "external";
  path: string;
  settings?: Record<string, string>;
  settingsSchema?: PluginSettingFieldSpec[];
  skillsCount: number;
  mcpServersCount: number;
  capabilities?: PluginCapability[];
  engineScope?: PluginEngineScope;
  cli?: PluginCliConfig;
  dispatchActions?: PluginDispatchActionSpec[];
  senseSources?: PluginSenseSourceSpec[];
  skills?: SkillInfo[];
  mcpServers?: McpServerConfig[];
  removable?: boolean;
}
