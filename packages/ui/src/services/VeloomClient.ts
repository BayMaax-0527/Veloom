import {
  type ApiProviderProfile,
  type AppPreferences,
  type BudgetStatusSnapshot,
  type CalendarFeedConfig,
  type ComputerUseStatusSnapshot,
  DEFAULT_LOOMI_APPEARANCE,
  type MailAccountConfig,
  type MarketplaceSourceConfig,
  type McpServerConfig,
  type PermissionPolicy,
  type PluginManifest,
  type RuntimeEnvProbeResult,
  type StorageBreakdownResult,
  type UsageRange,
  type UsageStatsSummary,
  type VeloomApi,
  type WebSearchPublicConfig,
} from "@veloom/shared";
import { t } from "@veloom/shared/I18n.js";
import type { CoreState } from "@veloom/shared/LoomCoreTypes";
import React, { createContext, useContext } from "react";
import {
  applyMockWebSearchPatch,
  createDefaultMockWebSearchConfig,
  createMockAgentBridge,
  createMockWorkbenchBridge,
  makeNamespaceProxy,
  mergeMockPreferences,
} from "./VeloomClientAgent.js";

export { createMockAgentBridge, createMockWorkbenchBridge } from "./VeloomClientAgent.js";

let injectedClient: VeloomApi | null = null;

function readGlobalBridge(): VeloomApi | null {
  if (typeof window === "undefined") return null;
  const candidate = (window as { veloom?: VeloomApi }).veloom;
  return candidate ?? null;
}

export function tryGetVeloomClient(): VeloomApi | null {
  return injectedClient ?? readGlobalBridge();
}

export function getVeloomClient(): VeloomApi {
  const client = tryGetVeloomClient();
  if (!client) {
    throw new Error(t("ah.client.bridgeMissing"));
  }
  return client;
}

export function setVeloomClient(client: VeloomApi | null): void {
  injectedClient = client;
}

export function resetVeloomClient(): void {
  injectedClient = null;
}

const VeloomClientContext = createContext<VeloomApi | null>(null);

export interface VeloomClientProviderProps {
  client?: VeloomApi | null;
  children: React.ReactNode;
}

export function VeloomClientProvider({ client, children }: VeloomClientProviderProps) {
  const resolved = client ?? tryGetVeloomClient();
  return React.createElement(VeloomClientContext.Provider, { value: resolved }, children);
}

export function useVeloomClient(): VeloomApi {
  const fromContext = useContext(VeloomClientContext);
  if (fromContext) return fromContext;
  return getVeloomClient();
}

export function useOptionalVeloomClient(): VeloomApi | null {
  const fromContext = useContext(VeloomClientContext);
  return fromContext ?? tryGetVeloomClient();
}

export type VeloomClientOverrides = {
  [K in keyof VeloomApi]?: K extends "loom2"
    ? Partial<Omit<VeloomApi["loom2"], "core">> & { core?: Partial<VeloomApi["loom2"]["core"]> }
    : Partial<VeloomApi[K]>;
};

export const MOCK_DEFAULT_PREFERENCES: AppPreferences = {
  theme: "light",
  contentFontSize: 14,
  codeFontSize: 12,
  enterKeyMode: "enter",
  defaultProviderId: null,
  defaultModelId: null,
  defaultThoughtLevel: null,
  cliOverrides: {},
  hiddenCliProviders: [],
  cliInstallDir: null,
  closeBehavior: "tray",
  openAtLogin: false,
  notifications: {
    chatCompletedInBackground: true,
    scheduleCompleted: true,
    permissionNeededInBackground: true,
  },
  loomiAppearance: { ...DEFAULT_LOOMI_APPEARANCE },
};

export const MOCK_DEFAULT_PERMISSION_POLICY: PermissionPolicy = {
  autoApproveProjectReads: true,
  autoApproveProjectWrites: false,
  requireConfirmForShell: true,
  requireConfirmForExternalWrites: true,
  rememberSessionApprovals: true,
  shellAllowPatterns: [],
  shellDenyPatterns: [],
  protectedFilePatterns: [],
};

export function createEmptyUsageSummary(
  range: UsageRange = "7d",
  projectId: string | null = null
): UsageStatsSummary {
  const zeroRollup = {
    reportedTokenTurns: 0,
    costsByCurrency: {},
    costAmount: null,
    costCurrency: null,
  };
  return {
    range,
    projectId,
    totals: {
      ...zeroRollup,
      turns: 0,
      chatTurns: 0,
      loomTurns: 0,
      scheduleRuns: 0,
      inputTokens: 0,
      outputTokens: 0,
      thoughtTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      maxContextUsed: 0,
      maxContextSize: 0,
      avgDurationMs: 0,
    },
    cliOnlyTotals: {
      ...zeroRollup,
      turns: 0,
      totalTokens: 0,
    },
    localActivity: {
      totalSessions: 0,
      totalMessages: 0,
      assistantMessages: 0,
      totalScheduledRuns: 0,
      succeededScheduledRuns: 0,
      failedScheduledRuns: 0,
    },
    byProvider: [],
    byModel: [],
    daily: [],
    recentEvents: [],
  };
}

export function createEmptyCoreState(): CoreState {
  return {
    options: {
      enabled: false,
      revision: 0,
      provider: "",
      model: "",
      projects: [],
      mail: [],
      selection: {
        name: "",
        role: "",
        projectIds: [],
        mailIds: [],
        calendarIds: [],
        chatIds: [],
        captures: false,
        rules: "",
      },
    },
    documents: [],
    actions: [],
    coverage: [],
  };
}

function createDefaultRuntimeEnv(): RuntimeEnvProbeResult {
  return {
    appVersion: "0.1.0-mock",
    platform: "darwin",
    arch: "arm64",
    electronVersion: "44.0.0",
    nodeVersion: "v24.0.0",
    proxySummary: t("ah.client.mockProxySystem"),
    tools: [],
  };
}

const DEFAULT_STORAGE_BREAKDOWN: StorageBreakdownResult & { lastBackupPartial?: boolean } = {
  dataDir: "/tmp/veloom-mock",
  databaseBytes: 0,
  loomBytes: 0,
  cacheAndDraftsBytes: 0,
  backupsBytes: 0,
  totalBytes: 0,
  sessionCount: 0,
  scheduledRunCount: 0,
  autoBackupCount: 0,
  lastBackupPartial: false,
  lastAutoBackupAt: null,
};

const DEFAULT_BUDGET_STATUS: BudgetStatusSnapshot = {
  todayUsd: 0,
  monthUsd: 0,
  dailyLimitUsd: null,
  monthlyLimitUsd: null,
  dailyExceeded: false,
  monthlyExceeded: false,
  pauseBackgroundOnLimit: false,
};

/**
 * Builds a complete, type-safe mock VeloomApi so React UI components, hooks,
 * Vitest suites, and visual baselines can execute detached from Electron.
 */
export function createMockVeloomClient(overrides: VeloomClientOverrides = {}): VeloomApi {
  let currentPrefs: AppPreferences = {
    ...MOCK_DEFAULT_PREFERENCES,
    notifications: { ...MOCK_DEFAULT_PREFERENCES.notifications },
    cliOverrides: { ...MOCK_DEFAULT_PREFERENCES.cliOverrides },
    hiddenCliProviders: [...MOCK_DEFAULT_PREFERENCES.hiddenCliProviders],
    loomiAppearance: MOCK_DEFAULT_PREFERENCES.loomiAppearance
      ? { ...MOCK_DEFAULT_PREFERENCES.loomiAppearance }
      : undefined,
  };
  let currentPolicy: PermissionPolicy = { ...MOCK_DEFAULT_PERMISSION_POLICY };
  let currentWebSearch: WebSearchPublicConfig = createDefaultMockWebSearchConfig();
  let apiProfiles: ApiProviderProfile[] = [];
  let mcpServers: McpServerConfig[] = [];
  let plugins: PluginManifest[] = [];
  let marketplaceSources: MarketplaceSourceConfig[] = [];
  let mailAccounts: MailAccountConfig[] = [];
  let calendarFeeds: CalendarFeedConfig[] = [];
  let cuaStatus: ComputerUseStatusSnapshot = {
    pluginId: "veloom.tool.computer-use",
    installed: false,
    enabled: false,
    backendId: "dsh-cua-mcp",
    backendLabel: "DeepSeek Harness (dsh --profile cua-mcp)",
    minVersion: "0.3.0-rc.3",
    cliPath: null,
    cliVersion: null,
    versionOk: false,
    helperAppPath: null,
    dataDirRoot: "",
    platform: "darwin",
    accessibility: "unknown",
    screenRecording: "unknown",
    routePolicy: "auto",
    appRules: [],
    activeKillSwitch: false,
    officialDownloadUrl: "https://github.com/deepseek-ai/deepseek-harness",
  };

  const coreBridge = makeNamespaceProxy<VeloomApi["loom2"]["core"]>(
    {
      overview: async () => createEmptyCoreState(),
      lite: async () => ({ turns: [], cards: [], work: [], gaps: [] }),
      deliveryList: async () => [],
      saveQuote: async (input) => ({
        ok: true,
        target: input.target,
        domain: input.domain,
        id: `mock-quote-${input.requestId}`,
        title: input.quote.text.slice(0, 32),
      }),
      previewBriefExport: async () => ({
        ok: false,
        error: t("ah.client.mockNoExportable"),
        reason: "empty",
      }),
      exportBrief: async (input) => ({
        status: "canceled",
        format: input.format,
        isCompiledDaily: input.scope.mode === "compiled_daily",
        writtenFiles: [],
        failedItems: [],
        unverifiedItems: [],
      }),
    },
    overrides.loom2?.core
  );

  return {
    providers: makeNamespaceProxy<VeloomApi["providers"]>(
      {
        list: async () => [],
        listApiProfiles: async () => [...apiProfiles],
        upsertApiProfile: async (profile) => {
          const idx = apiProfiles.findIndex((item) => item.id === profile.id);
          apiProfiles =
            idx >= 0
              ? apiProfiles.map((item, i) => (i === idx ? { ...profile } : item))
              : [...apiProfiles, { ...profile }];
          return [...apiProfiles];
        },
        deleteApiProfile: async (id) => {
          apiProfiles = apiProfiles.filter((item) => item.id !== id);
          return [...apiProfiles];
        },
        toggleApiProfile: async (id, enabled) => {
          apiProfiles = apiProfiles.map((item) => (item.id === id ? { ...item, enabled } : item));
          return [...apiProfiles];
        },
        setCliHidden: async (providerId, hidden) => {
          const nextHidden = new Set(currentPrefs.hiddenCliProviders ?? []);
          if (hidden) nextHidden.add(providerId);
          else nextHidden.delete(providerId);
          currentPrefs = { ...currentPrefs, hiddenCliProviders: [...nextHidden] };
          return currentPrefs;
        },
        pickCliInstallDir: async () => null,
        fetchApiModels: async () => ({ ok: true, models: [] }),
        testApiProfile: async () => ({ ok: true, latencyMs: 12 }),
        testCli: async (providerId) => ({
          ok: true,
          providerId,
          cliPath: null,
          launchCommand: null,
          version: null,
          latencyMs: 12,
        }),
        listMentionContext: async (providerId) => ({ providerId, rules: [], plugins: [] }),
        getConfig: async (providerId) => ({
          providerId,
          modelConfigId: null,
          currentModelId: null,
          models: [],
          thoughtConfigId: null,
          currentThoughtLevel: null,
          thoughtLevels: [],
        }),
        getSecurityStatus: async () => ({ keychainEncrypted: true }),
        getCliCatalog: async () => ({
          items: [],
          registryStatus: "cache",
          registryUpdatedAt: null,
          registryAgentCount: 0,
          defaultCustomInstallDir: "/tmp/veloom-cli",
          currentInstallDir: null,
        }),
        onCliInstallEvent: () => () => {},
        onCliAuthEvent: () => () => {},
      },
      overrides.providers
    ),
    projects: makeNamespaceProxy<VeloomApi["projects"]>(
      {
        list: async () => [],
        pickAndOpen: async () => null,
        createShowcase: async () => null,
        ensureDefault: async () => null,
        remove: async () => ({ ok: true }),
        rebindPath: async () => ({ ok: false, canceled: true }),
      },
      overrides.projects
    ),
    files: makeNamespaceProxy<VeloomApi["files"]>(
      {
        list: async () => [],
        listProjectFiles: async () => [],
        inspectProjectFile: async () => "missing",
        readText: async () => ({ content: "", size: 0, revision: "mock-rev" }),
        writeText: async () => ({ ok: true, revision: "mock-rev" }),
        moveItems: async () => ({ moved: [] }),
        importFiles: async () => ({ imported: [] }),
        renameItem: async (_oldPath, newName) => ({ ok: true, newPath: newName }),
        duplicateItem: async (sourcePath) => ({ ok: true, newPath: sourcePath }),
        serveHtmlPreview: async () => ({ url: "" }),
        searchContent: async (_root, query) => ({
          query,
          files: [],
          totalMatches: 0,
          truncated: false,
          engine: "node",
        }),
        listDrafts: async () => [],
        pickExternalPaths: async () => [],
        pickLocalAttachments: async () => ({ attachments: [], warnings: [] }),
        inspectLocalPaths: async () => ({ attachments: [], warnings: [] }),
        resolveDroppedFiles: async () => ({ attachments: [], warnings: [] }),
        inspectPdf: async () => ({
          ok: true,
          pageCount: 0,
          metadata: { title: null, author: null, subject: null },
          formFields: [],
          annotations: [],
        }),
        editPdf: async () => ({ ok: true }),
        editOffice: async () => ({ ok: true, appliedOps: 0 }),
      },
      overrides.files
    ),
    git: makeNamespaceProxy<VeloomApi["git"]>(
      {
        status: async () => ({ isRepo: false, branch: "", ahead: 0, behind: 0, files: [] }),
      },
      overrides.git
    ),
    terminal: makeNamespaceProxy<VeloomApi["terminal"]>(
      {
        attach: async (id) => ({ ok: true, id, bufferedOutput: "", alive: true }),
        onEvent: () => () => {},
      },
      overrides.terminal
    ),
    schedules: makeNamespaceProxy<VeloomApi["schedules"]>(
      {
        list: async () => [],
        listRuns: async () => [],
        listProjectRuns: async () => [],
        previewCron: async () => ({ valid: true, nextRunAt: null }),
      },
      overrides.schedules
    ),
    surface: makeNamespaceProxy<VeloomApi["surface"]>(
      {
        state: async (r) => ({
          revision: r.save ? r.save.revision + 1 : 0,
          changes: r.save?.changes ?? {},
          canShare: true,
        }),
        sendMail: async () => ({ ok: true, status: "accepted" }),
        createCalendarEvent: async () => ({ ok: true, status: "verified" }),
      },
      overrides.surface
    ),
    sessions: makeNamespaceProxy<VeloomApi["sessions"]>(
      {
        list: async () => [],
        getMessages: async () => [],
        reorder: async () => [],
        compact: async () => ({ ok: true, compactedCount: 0 }),
        getOrganization: async () => ({ grouped: true, order: "updated", archive: "hide", groups: [] }),
        updateOrganization: async (_projectId, patch) => ({
          grouped: true,
          order: "updated",
          archive: "hide",
          groups: [],
          ...patch,
        }),
        createGroup: async () => ({ grouped: true, order: "updated", archive: "hide", groups: [] }),
        renameGroup: async () => ({ grouped: true, order: "updated", archive: "hide", groups: [] }),
        removeGroup: async () => ({ grouped: true, order: "updated", archive: "hide", groups: [] }),
        listBranches: async () => [],
      },
      overrides.sessions
    ),
    chat: makeNamespaceProxy<VeloomApi["chat"]>(
      {
        send: async () => ({ ok: true }),
        previewModelRetry: async () => ({
          ok: true,
          historyMessageCount: 1,
          attachmentCount: 0,
          imageAttachmentCount: 0,
          hasLocalOnlyMaterial: false,
          subsequentTurnsCount: 0,
          sourceProviderLabel: "Mock",
          sourceModelId: "mock-1",
          targetProviderLabel: "Mock",
          targetModelId: "mock-2",
          targetKind: "api",
          disclosureWarnings: [],
        }),
        retryWithModel: async () => ({ ok: true, mode: "new_branch" }),
        rewindFiles: async () => ({ ok: true, restored: [], trashed: [], skipped: [] }),
        createContinuationSession: async () => ({ ok: true }),
        cancel: async () => ({ ok: true }),
        respondPermission: async () => ({ ok: true }),
        respondElicitation: async () => ({ ok: true }),
        onEvent: () => () => {},
      },
      overrides.chat
    ),
    agent: createMockAgentBridge(overrides.agent),
    webSearch: makeNamespaceProxy<VeloomApi["webSearch"]>(
      {
        getConfig: async () => currentWebSearch,
        setConfig: async (patch) => {
          currentWebSearch = applyMockWebSearchPatch(currentWebSearch, patch);
          return currentWebSearch;
        },
        testProvider: async (input) => ({
          ok: true,
          provider: input.providerId,
          query: "IETF RFC 9110 HTTP Semantics",
          endpointLabel: input.providerId,
          latencyMs: 12,
          resultCount: 1,
          sampleTitles: ["RFC 9110: HTTP Semantics"],
          timeRangeSupported: true,
        }),
        getStatus: async () => ({
          isAcpEngine: false,
          canControlSearch: true,
          offNotice: t("ah.client.mockWebSearchOff"),
          localOnlyMaterial: false,
          preferredChannel: currentWebSearch.preferredChannel,
          allowControlledFallback: currentWebSearch.allowControlledFallback,
          services: [],
          activeService: null,
          sessionGrant: null,
        }),
      },
      overrides.webSearch
    ),
    extensions: makeNamespaceProxy<VeloomApi["extensions"]>(
      {
        listMcpServers: async () => [...mcpServers],
        upsertMcpServer: async (server) => {
          const full: McpServerConfig = { ...server, source: "user" };
          const idx = mcpServers.findIndex((item) => item.id === full.id);
          mcpServers =
            idx >= 0 ? mcpServers.map((item, i) => (i === idx ? full : item)) : [...mcpServers, full];
          return [...mcpServers];
        },
        deleteMcpServer: async (id) => {
          mcpServers = mcpServers.filter((item) => item.id !== id);
          return [...mcpServers];
        },
        toggleMcpServer: async (id, enabled) => {
          mcpServers = mcpServers.map((item) => (item.id === id ? { ...item, enabled } : item));
          return [...mcpServers];
        },
        testMcpServer: async () => ({ ok: true, latencyMs: 10, tools: [] }),
        listPlugins: async () => [...plugins],
        togglePlugin: async (id, enabled) => {
          plugins = plugins.map((item) => (item.id === id ? { ...item, enabled } : item));
          return [...plugins];
        },
        updatePluginSetting: async (id, key, value) => {
          plugins = plugins.map((item) =>
            item.id === id ? { ...item, settings: { ...(item.settings ?? {}), [key]: value } } : item
          );
          return [...plugins];
        },
        probeCli: async (command) => ({ command, installed: false, cliPath: null, version: null }),
        probePluginAuth: async (input) => ({ pluginKey: input.pluginKey, state: "ready" }),
        listSkills: async () => [],
        listMarketplaceSources: async () => [...marketplaceSources],
        addMarketplaceSource: async (input) => {
          const item: MarketplaceSourceConfig = {
            id: `custom-${marketplaceSources.length + 1}`,
            name: input.name || input.url,
            kind: "custom_json",
            url: input.url,
            enabled: true,
            builtin: false,
          };
          marketplaceSources = [...marketplaceSources, item];
          return { ok: true, sources: [...marketplaceSources] };
        },
        toggleMarketplaceSource: async (id, enabled) => {
          marketplaceSources = marketplaceSources.map((item) =>
            item.id === id ? { ...item, enabled } : item
          );
          return [...marketplaceSources];
        },
        removeMarketplaceSource: async (id) => {
          marketplaceSources = marketplaceSources.filter((item) => item.id !== id);
          return [...marketplaceSources];
        },
        loadMoreMarketplace: async () => ({ ok: true, items: [], nextCursor: null, hasMore: false }),
        listMailAccounts: async () => [...mailAccounts],
        upsertMailAccount: async (input) => {
          const saved: MailAccountConfig = {
            ...input,
            id: input.id || `mail-${mailAccounts.length + 1}`,
            hasPassword: Boolean(input.password),
          };
          const idx = mailAccounts.findIndex((item) => item.id === saved.id);
          mailAccounts =
            idx >= 0 ? mailAccounts.map((item, i) => (i === idx ? saved : item)) : [...mailAccounts, saved];
          return saved;
        },
        startMailOAuthLogin: async () => ({ ok: false, error: "mock" }),
        revokeMailOAuth: async () => ({ ok: true }),
        probePluginSettingOptions: async () => ({ ok: true, items: [] }),
        listCalendarFeeds: async () => [...calendarFeeds],
        upsertCalendarFeed: async (input) => {
          const saved: CalendarFeedConfig = {
            ...input,
            id: input.id || `cal-${calendarFeeds.length + 1}`,
          };
          const idx = calendarFeeds.findIndex((item) => item.id === saved.id);
          calendarFeeds =
            idx >= 0 ? calendarFeeds.map((item, i) => (i === idx ? saved : item)) : [...calendarFeeds, saved];
          return saved;
        },
        testCalendarFeed: async () => ({ ok: true, eventCount: 0, sampleTitles: [] }),
        listMacCalendars: async () => ({ ok: false, unsupportedPlatform: true, calendars: [] }),
        exportCalendarIcs: async () => ({ ok: false, canceled: true }),
        pickCalendarIcsFile: async () => null,
        listMarketplace: async () => ({
          items: [],
          discoveredInstalled: [],
          sources: [],
          fetchedAt: new Date().toISOString(),
        }),
      },
      overrides.extensions
    ),
    settings: makeNamespaceProxy<VeloomApi["settings"]>(
      {
        getPreferences: async () => currentPrefs,
        setPreferences: async (patch) => {
          currentPrefs = mergeMockPreferences(currentPrefs, patch);
          return currentPrefs;
        },
        getPermissionPolicy: async () => currentPolicy,
        setPermissionPolicy: async (patch) => {
          currentPolicy = { ...currentPolicy, ...patch };
          return currentPolicy;
        },
        clearSessionApprovals: async () => ({ ok: true, clearedSessions: 0 }),
        cleanupStorage: async () => ({ ok: true, freedBytes: 0, prunedRuns: 0 }),
        runAutoBackupNow: async () => ({ ok: true, fileCount: 0, totalCopies: 0 }),
        openDataDir: async () => ({ ok: true, path: DEFAULT_STORAGE_BREAKDOWN.dataDir }),
        openBackupDir: async () => ({ ok: true, path: `${DEFAULT_STORAGE_BREAKDOWN.dataDir}/auto-backups` }),
        pickBackupDir: async () => ({ ok: false, canceled: true }),
        listBackups: async () => ({
          dir: `${DEFAULT_STORAGE_BREAKDOWN.dataDir}/auto-backups`,
          isCustom: false,
          insideAppData: true,
          items: [],
          projectItems: [],
        }),
        inspectBackup: async () => ({ ok: false, canceled: true }),
        setThemeSource: async (theme) => ({
          ok: true,
          resolvedTheme: theme === "dark" ? "dark" : "light",
        }),
        getRuntimeEnvCheck: async () => createDefaultRuntimeEnv(),
        getStorageBreakdown: async () => DEFAULT_STORAGE_BREAKDOWN,
        getBudgetStatus: async () => DEFAULT_BUDGET_STATUS,
        pickDirectory: async () => null,
        pickCliExecutable: async () => null,
        getUpdaterStatus: async () => ({ state: "idle", currentVersion: "0.0.0" }),
        checkForUpdates: async () => ({ state: "up_to_date", currentVersion: "0.0.0" }),
        downloadUpdate: async () => ({ state: "idle", currentVersion: "0.0.0" }),
        onLocaleChanged: () => () => {},
      },
      overrides.settings
    ),
    usage: makeNamespaceProxy<VeloomApi["usage"]>(
      {
        getStats: async (range, projectId) => createEmptyUsageSummary(range, projectId ?? null),
        probeOfficialClis: async () => [],
      },
      overrides.usage
    ),
    search: makeNamespaceProxy<VeloomApi["search"]>(
      {
        global: async () => [],
      },
      overrides.search
    ),
    loom2: makeNamespaceProxy<VeloomApi["loom2"]>(
      {
        core: coreBridge,
        listAttachableFiles: async () => [],
        onUpdated: () => () => {},
        onProgress: () => () => {},
        onTrayNavigate: () => () => {},
      },
      overrides.loom2 ? { ...overrides.loom2, core: coreBridge } : undefined
    ),
    loomiPopup: makeNamespaceProxy<VeloomApi["loomiPopup"]>(
      {
        inspectReplication: async (paths) => ({
          attachments: paths.map((path) => ({ kind: "file", path, name: path.split("/").at(-1)!, id: path })),
          warnings: [],
        }),
        getReplication: async () => ({ sessionId: "", goal: null, pendingQuestion: null }),
        onReplicationChanged: () => () => {},
        controlReplication: async () => ({ ok: true }),
        respondPermission: async () => ({ ok: true }),
        respondElicitation: async () => ({ ok: true }),
        listProjectFiles: async () => [],
        onEvent: () => () => {},
        onExternalSelection: () => () => {},
        onLocaleChanged: () => () => {},
      },
      overrides.loomiPopup
    ),
    quickInbox: makeNamespaceProxy<VeloomApi["quickInbox"]>(
      {
        listDays: async () => [],
        readDay: async () => null,
        pickFiles: async () => [],
        getDroppedFilePaths: () => [],
      },
      overrides.quickInbox
    ),
    speech: makeNamespaceProxy<VeloomApi["speech"]>(
      {
        getStatus: async () => ({
          state: "not_installed",
          platformSupported: true,
          platformLabel: "macOS (arm64)",
          runtimeVersion: "1.0.0",
          modelVersion: "sensevoice-small",
          installedBytes: 0,
          expectedTotalBytes: 255 * 1024 * 1024,
          installDir: "/tmp/veloom-speech",
          activeSourceLabel: null,
          sources: [],
          progress: null,
          error: null,
          cloudProfiles: [],
          preferences: {
            engine: "local_sensevoice",
            downloadSource: "auto",
            language: "auto",
            inputDeviceId: null,
            cloudProfileId: null,
            cloudModel: "",
            injectLoomGlossary: true,
          },
        }),
        checkMicPermission: async () => ({ status: "granted", granted: true }),
        onInstallProgress: () => () => {},
        onSessionEvent: () => () => {},
      },
      overrides.speech
    ),
    portableRuntime: makeNamespaceProxy<VeloomApi["portableRuntime"]>(
      {
        getStatus: async () => ({
          state: "not_installed",
          platformSupported: true,
          platformLabel: "macOS (arm64)",
          uvVersion: "0.7.12",
          pythonVersion: "3.12",
          installDir: "/tmp/veloom-portable-py",
          installedBytes: 0,
          expectedTotalBytes: 165 * 1024 * 1024,
          activeSourceLabel: null,
          corePackages: [
            "duckdb",
            "pandas",
            "openpyxl",
            "xlrd",
            "numpy",
            "scipy",
            "pdfplumber",
            "pypdf",
            "python-docx",
            "python-pptx",
            "pillow",
            "matplotlib",
          ],
          installedPackages: [],
          progress: null,
          error: null,
        }),
        install: async () => ({ ok: true }),
        cancelInstall: async () => ({ ok: true }),
        uninstall: async () => ({ ok: true, freedBytes: 0 }),
        onInstallProgress: () => () => {},
      },
      overrides.portableRuntime
    ),
    browserBridge: makeNamespaceProxy<VeloomApi["browserBridge"]>(
      {
        getState: async () => ({
          phase: "idle",
          sessionId: null,
          tabWebContentsId: null,
          url: "",
          title: "",
          activeAction: null,
          reason: null,
          lastDownloadRelativePath: null,
          updatedAt: 0,
        }),
        pause: async () => ({
          phase: "paused_by_user",
          sessionId: null,
          tabWebContentsId: null,
          url: "",
          title: "",
          activeAction: null,
          reason: null,
          lastDownloadRelativePath: null,
          updatedAt: 0,
        }),
        resume: async () => ({
          phase: "controlling",
          sessionId: null,
          tabWebContentsId: null,
          url: "",
          title: "",
          activeAction: null,
          reason: null,
          lastDownloadRelativePath: null,
          updatedAt: 0,
        }),
        cancel: async () => ({
          phase: "idle",
          sessionId: null,
          tabWebContentsId: null,
          url: "",
          title: "",
          activeAction: null,
          reason: null,
          lastDownloadRelativePath: null,
          updatedAt: 0,
        }),
        onStateChange: () => () => {},
      },
      overrides.browserBridge
    ),
    computerUse: makeNamespaceProxy<VeloomApi["computerUse"]>(
      {
        getStatus: async () => ({ ...cuaStatus }),
        setRoutePolicy: async (routePolicy) => {
          cuaStatus = { ...cuaStatus, routePolicy };
          return { ...cuaStatus };
        },
        removeAppRule: async (appKey) => {
          cuaStatus = {
            ...cuaStatus,
            appRules: cuaStatus.appRules.filter((rule) => rule.appKey !== appKey),
          };
          return { ...cuaStatus };
        },
        openPermissionSettings: async () => ({ ok: true }),
        revealHelper: async () => ({ ok: false }),
        installRuntime: async () => ({
          ok: false,
          status: {
            ...cuaStatus,
            backendLabel: "@deepseek-ai/dsh (dsh --profile cua-mcp · MIT)",
          },
        }),
        emergencyStop: async () => ({ ok: true, abortedCount: 0 }),
        getMonitorSnapshot: async () => ({
          runId: 0,
          sessionId: null,
          phase: "idle",
          activeWindowId: null,
          activeAppName: null,
          activeLabel: "",
          windows: [],
          steps: [],
          pointerCue: null,
          keyCue: null,
          sessionGrants: [],
          pendingAuth: null,
          foregroundWindowId: null,
          updatedAt: 0,
        }),
        bringWindowToFront: async () => ({ ok: true }),
        setOverlayVisible: async () => ({ ok: true }),
        dismissMonitor: async () => ({ ok: true }),
        onMonitorSnapshot: () => () => {},
      },
      overrides.computerUse
    ),
    workbench: createMockWorkbenchBridge(overrides.workbench),
    diagnostics: {
      reportRendererError: async () => ({ ok: true }),
      ...(overrides.diagnostics ?? {}),
    },
  };
}

/**
 * Installs a mock VeloomApi into both VeloomClient and window.veloom (when present)
 * and returns a clean restore callback for test teardown.
 */
export function installMockVeloomClient(overrides: VeloomClientOverrides = {}): {
  client: VeloomApi;
  restore: () => void;
} {
  const client = createMockVeloomClient(overrides);
  const prevInjected = injectedClient;
  const hasWindow = typeof window !== "undefined";
  const prevDescriptor = hasWindow ? Object.getOwnPropertyDescriptor(window, "veloom") : undefined;

  setVeloomClient(client);
  if (hasWindow) {
    Object.defineProperty(window, "veloom", {
      configurable: true,
      writable: true,
      value: client,
    });
  }

  return {
    client,
    restore: () => {
      setVeloomClient(prevInjected);
      if (hasWindow) {
        if (prevDescriptor) {
          Object.defineProperty(window, "veloom", prevDescriptor);
        } else {
          delete (window as { veloom?: VeloomApi }).veloom;
        }
      }
    },
  };
}
