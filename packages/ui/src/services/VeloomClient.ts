import {
  type AppPreferences,
  type BudgetStatusSnapshot,
  DEFAULT_LOOMI_APPEARANCE,
  normalizeLoomiAppearance,
  type PermissionPolicy,
  type RuntimeEnvProbeResult,
  type StorageBreakdownResult,
  type UsageRange,
  type UsageStatsSummary,
  type VeloomApi,
} from "@veloom/shared";
import { t } from "@veloom/shared/I18n.js";
import type { CoreState } from "@veloom/shared/LoomCoreTypes";
import React, { createContext, useContext } from "react";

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

function makeNamespaceProxy<T extends object>(defaults: Partial<T>, overrides?: Partial<T>): T {
  const merged = { ...defaults, ...(overrides ?? {}) } as Record<string, unknown>;
  return new Proxy(merged, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && prop in target) {
        return Reflect.get(target, prop, receiver);
      }
      if (typeof prop === "symbol") {
        return Reflect.get(target, prop, receiver);
      }
      const key = String(prop);
      if (key.startsWith("on")) {
        return () => () => {};
      }
      if (key.startsWith("list")) {
        return async () => [];
      }
      return async () => ({ ok: true });
    },
  }) as T;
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
  let currentPrefs: AppPreferences = { ...MOCK_DEFAULT_PREFERENCES };
  let currentPolicy: PermissionPolicy = { ...MOCK_DEFAULT_PERMISSION_POLICY };

  const coreBridge = makeNamespaceProxy<VeloomApi["loom2"]["core"]>(
    {
      overview: async () => createEmptyCoreState(),
      lite: async () => ({ turns: [], cards: [], work: [], gaps: [] }),
      history: async () => [],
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
        listApiProfiles: async () => [],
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
        remove: async () => ({ ok: true }),
      },
      overrides.projects
    ),
    files: makeNamespaceProxy<VeloomApi["files"]>(
      {
        list: async () => [],
        listProjectFiles: async () => [],
        listDrafts: async () => [],
        pickExternalPaths: async () => [],
        pickLocalAttachments: async () => ({ attachments: [], warnings: [] }),
        inspectLocalPaths: async () => ({ attachments: [], warnings: [] }),
        resolveDroppedFiles: async () => ({ attachments: [], warnings: [] }),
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
      },
      overrides.surface
    ),
    sessions: makeNamespaceProxy<VeloomApi["sessions"]>(
      {
        list: async () => [],
        getMessages: async () => [],
        getOrganization: async () => ({ grouped: true, order: "updated", archive: "hide", groups: [] }),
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
        cancel: async () => ({ ok: true }),
        respondPermission: async () => ({ ok: true }),
        respondElicitation: async () => ({ ok: true }),
        onEvent: () => () => {},
      },
      overrides.chat
    ),
    agent: makeNamespaceProxy<VeloomApi["agent"]>(
      {
        steer: async (_sessionId, text) => ({
          ok: true,
          item: { id: "mock-steer", kind: "steer", text, createdAt: Date.now() },
          snapshot: { nextStep: [], nextTurn: [] },
        }),
        queueFollowup: async (_sessionId, text) => ({
          ok: true,
          item: { id: "mock-followup", kind: "followup", text, createdAt: Date.now() },
          snapshot: { nextStep: [], nextTurn: [] },
        }),
        removeQueued: async () => ({ ok: true, removed: false, snapshot: { nextStep: [], nextTurn: [] } }),
        clearQueue: async () => ({ ok: true, snapshot: { nextStep: [], nextTurn: [] } }),
        getQueue: async () => ({ nextStep: [], nextTurn: [] }),
        listInterrupted: async () => [],
        resumeInterrupted: async () => ({ ok: true }),
        dismissInterrupted: async () => ({ ok: true, dismissed: false }),
        onInboxUpdated: () => () => {},
        onRecoveryUpdated: () => () => {},
        getWorkflowState: async (sessionId) => ({
          sessionId,
          planMode: false,
          todos: [],
          pendingQuestion: null,
          pendingPlanReview: null,
          actionCards: [],
          presentedFiles: [],
          status: { sessionId, tone: "idle", kind: "idle", updatedAt: Date.now() },
        }),
        listSessionStatuses: async () => ({}),
        markSessionSeen: async (sessionId) => ({
          ok: true,
          status: { sessionId, tone: "idle", kind: "idle", updatedAt: Date.now() },
        }),
        answerQuestion: async (sessionId) => ({
          ok: true,
          deliveredMode: "direct",
          snapshot: {
            sessionId,
            planMode: false,
            todos: [],
            pendingQuestion: null,
            pendingPlanReview: null,
            actionCards: [],
            presentedFiles: [],
            status: { sessionId, tone: "idle", kind: "idle", updatedAt: Date.now() },
          },
        }),
        setPlanMode: async (sessionId, enabled) => ({
          ok: true,
          planMode: enabled,
          snapshot: {
            sessionId,
            planMode: enabled,
            todos: [],
            pendingQuestion: null,
            pendingPlanReview: null,
            actionCards: [],
            presentedFiles: [],
            status: { sessionId, tone: "idle", kind: "idle", updatedAt: Date.now() },
          },
        }),
        resolvePlanReview: async (sessionId, decision) => ({
          ok: true,
          planMode: decision.action !== "approve",
          snapshot: {
            sessionId,
            planMode: decision.action !== "approve",
            todos: [],
            pendingQuestion: null,
            pendingPlanReview: null,
            actionCards: [],
            presentedFiles: [],
            status: { sessionId, tone: "idle", kind: "idle", updatedAt: Date.now() },
          },
        }),
        resolveActionCard: async (sessionId) => ({
          ok: true,
          snapshot: {
            sessionId,
            planMode: false,
            todos: [],
            pendingQuestion: null,
            pendingPlanReview: null,
            actionCards: [],
            presentedFiles: [],
            status: { sessionId, tone: "idle", kind: "idle", updatedAt: Date.now() },
          },
        }),
        onWorkflowUpdated: () => () => {},
        onSessionStatusesUpdated: () => () => {},
        listJobs: async () => [],
        getJobOutput: async () => null,
        killJob: async () => ({ ok: true }),
        onJobsUpdated: () => () => {},
        createSidechat: async (input) => ({
          ok: true,
          thread: {
            id: "mock-sidechat",
            parentSessionId: input.parentSessionId,
            title: input.title ?? "Sidechat",
            quoteText: input.quoteText,
            sourceMessageId: input.sourceMessageId,
            running: false,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            messages: [],
          },
        }),
        sendSidechatMessage: async () => ({ ok: true }),
        stopSidechat: async () => ({ ok: true, stopped: false }),
        listSidechats: async () => [],
        closeSidechat: async () => ({ ok: true, closed: false }),
        onSidechatEvent: () => () => {},
        getTrajectory: async (sessionId) => ({
          sessionId,
          turns: [],
          stats: {
            sessionId,
            totalTurns: 0,
            totalToolCalls: 0,
            totalErrors: 0,
            totalDurationMs: 0,
            avgTurnMs: 0,
            totalInputTokens: 0,
            totalOutputTokens: 0,
            totalThoughtTokens: 0,
            totalCachedTokens: 0,
            totalTokens: 0,
            costsByCurrency: {},
          },
          generatedAt: Date.now(),
        }),
      },
      overrides.agent
    ),
    webSearch: makeNamespaceProxy<VeloomApi["webSearch"]>(
      {
        getConfig: async () => ({
          preferredChannel: "auto",
          preferredHostProvider: "brave",
          allowControlledFallback: false,
          providers: {
            brave: { enabled: false, hasApiKey: false, credentialsUnavailable: false },
            tavily: { enabled: false, hasApiKey: false, credentialsUnavailable: false },
            exa: { enabled: false, hasApiKey: false, credentialsUnavailable: false },
            searxng: { enabled: false, hasApiKey: false, credentialsUnavailable: false, baseUrl: "" },
            duckduckgo: { enabled: false, hasApiKey: false, credentialsUnavailable: false },
            google_cse: {
              enabled: false,
              hasApiKey: false,
              credentialsUnavailable: false,
              searchEngineId: "",
            },
          },
        }),
        setConfig: async () => ({
          preferredChannel: "auto",
          preferredHostProvider: "brave",
          allowControlledFallback: false,
          providers: {
            brave: { enabled: false, hasApiKey: false, credentialsUnavailable: false },
            tavily: { enabled: false, hasApiKey: false, credentialsUnavailable: false },
            exa: { enabled: false, hasApiKey: false, credentialsUnavailable: false },
            searxng: { enabled: false, hasApiKey: false, credentialsUnavailable: false, baseUrl: "" },
            duckduckgo: { enabled: false, hasApiKey: false, credentialsUnavailable: false },
            google_cse: {
              enabled: false,
              hasApiKey: false,
              credentialsUnavailable: false,
              searchEngineId: "",
            },
          },
        }),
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
          preferredChannel: "auto",
          allowControlledFallback: false,
          services: [],
          activeService: null,
          sessionGrant: null,
        }),
        grantSession: async () => ({ ok: true }),
        revokeSession: async () => ({ ok: true, revokedCount: 0 }),
      },
      overrides.webSearch
    ),
    extensions: makeNamespaceProxy<VeloomApi["extensions"]>(
      {
        listMcpServers: async () => [],
        listPlugins: async () => [],
        listSkills: async () => [],
        listMarketplaceSources: async () => [],
        listMailAccounts: async () => [],
        startMailOAuthLogin: async () => ({ ok: false, error: "mock" }),
        revokeMailOAuth: async () => ({ ok: true }),
        probePluginSettingOptions: async () => ({ ok: true, items: [] }),
        listCalendarFeeds: async () => [],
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
          currentPrefs = {
            ...currentPrefs,
            ...patch,
            notifications: { ...currentPrefs.notifications, ...(patch.notifications ?? {}) },
            loomiAppearance: patch.loomiAppearance
              ? normalizeLoomiAppearance(
                  patch.loomiAppearance,
                  normalizeLoomiAppearance(currentPrefs.loomiAppearance)
                )
              : currentPrefs.loomiAppearance,
          } as AppPreferences;
          return currentPrefs;
        },
        getPermissionPolicy: async () => currentPolicy,
        setPermissionPolicy: async (patch) => {
          currentPolicy = { ...currentPolicy, ...patch };
          return currentPolicy;
        },
        setThemeSource: async (theme) => ({
          ok: true,
          resolvedTheme: theme === "dark" ? "dark" : "light",
        }),
        getRuntimeEnvCheck: async () => createDefaultRuntimeEnv(),
        getStorageBreakdown: async () => DEFAULT_STORAGE_BREAKDOWN,
        getBudgetStatus: async () => DEFAULT_BUDGET_STATUS,
        pickDirectory: async () => null,
        pickCliExecutable: async () => null,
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
    computerUse: makeNamespaceProxy<VeloomApi["computerUse"]>(
      {
        getStatus: async () => ({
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
        }),
        openPermissionSettings: async () => ({ ok: true }),
        revealHelper: async () => ({ ok: false }),
        installRuntime: async () => ({
          ok: false,
          status: {
            pluginId: "veloom.tool.computer-use",
            installed: false,
            enabled: false,
            backendId: "dsh-cua-mcp",
            backendLabel: "@deepseek-ai/dsh (dsh --profile cua-mcp · MIT)",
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
        revokeSessionGrant: async () => ({ ok: true }),
        setOverlayVisible: async () => ({ ok: true }),
        dismissMonitor: async () => ({ ok: true }),
        onMonitorSnapshot: () => () => {},
      },
      overrides.computerUse
    ),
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
