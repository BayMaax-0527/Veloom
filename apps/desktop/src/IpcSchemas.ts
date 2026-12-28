import { CANVAS_NODE_PATH_LIMIT, CANVAS_SELECTION_LIMIT } from "@veloom/shared/WorkspaceTypes.js";
import { retryAccessSchema, taskAccessSchema } from "@veloom/shared/TaskAccess.js";
import { surfaceRequest, surfacePromotion } from "@veloom/shared/surface/SurfaceStorage.js";
import { liteCommand, popupForegroundOptions } from "@veloom/context-loom/lite/LoomConversation";
import { LOOMI_ICON_STYLES, LOOMI_MOUTH_STYLES, LOOMI_PALETTE_IDS, LOOMI_SPECIES_IDS } from "@veloom/shared";
import { validCalendarSources } from "@veloom/shared/ScheduledCalendars.js";
import { editOfficeArgsSchema } from "./OfficeEditSchema.js";
import { z } from "zod";
import {
  loomBriefExportPreviewRequestSchema,
  loomBriefExportRequestSchema,
  promptTemplateItemSchema,
  selectionQuoteSaveRequestSchema,
} from "./IpcSchemasPhase1.js";
import { promptAttachmentSchema } from "./IpcAttachmentSchema.js";
import { PHASE2_IPC_SCHEMAS, webSearchTurnRequestSchema } from "./IpcSchemasPhase2.js";
import { PHASE3_IPC_SCHEMAS } from "./IpcSchemasPhase3.js";
import { PHASE4_IPC_SCHEMAS } from "./IpcSchemasPhase4.js";
import { AGENT_IPC_SCHEMAS, agentRuntimePreferencesSchema } from "./IpcAgentSchemas.js";
import { CUA_IPC_SCHEMAS } from "./IpcCuaSchemas.js";

function omitSchemas(
  source: Readonly<Record<string, z.ZodType>>,
  omittedKeys: readonly string[]
): Record<string, z.ZodType> {
  const drop = new Set(omittedKeys);
  const filtered: Record<string, z.ZodType> = {};
  for (const [key, schema] of Object.entries(source)) {
    if (!drop.has(key)) filtered[key] = schema;
  }
  return filtered;
}

const ACTIVE_CUA_IPC_SCHEMAS = omitSchemas(CUA_IPC_SCHEMAS, [
  "veloom:cua:setAppRule",
  "veloom:cua:revokeSessionGrant",
]);

const ACTIVE_PHASE2_IPC_SCHEMAS = omitSchemas(PHASE2_IPC_SCHEMAS, [
  "veloom:webSearch:grantSession",
  "veloom:webSearch:revokeSession",
]);

const nonEmptyStr = z.string().min(1);
const boundedId = z.string().min(1).max(512);
const nullableStr = z.string().nullish();
const finiteNum = z.number().finite();
const emptyTuple = z.tuple([]);
const domainScopeEnum = z.enum(["work", "personal"]);

const deliveryIssueSchema = z.looseObject({
  onlyIfPending: z.literal(true).optional(),
  reviewId: boundedId,
  notBefore: z.string().max(120).optional(),
  expiresAt: z.string().max(120).optional(),
});

const deliveryBatchSchema = z.looseObject({
  onlyIfPending: z.literal(true).optional(),
  reviewIds: z.array(boundedId).min(1).max(100),
  notBefore: z.string().max(120).optional(),
  expiresAt: z.string().max(120).optional(),
});

const deliverySelectionSchema = z.looseObject({
  id: boundedId,
  revision: finiteNum,
  proposal: boundedId,
});

const manualTaskCommandSchema = z.discriminatedUnion("op", [
  z.looseObject({
    op: z.literal("create"),
    title: z.string().trim().min(1).max(500),
    notes: z.string().max(120_000).optional(),
    domainScope: domainScopeEnum,
    dueAt: z.string().max(80).nullish(),
  }),
  z.looseObject({
    op: z.literal("update"),
    actionId: boundedId,
    title: z.string().trim().min(1).max(500),
    notes: z.string().max(120_000).optional(),
    domainScope: domainScopeEnum,
    dueAt: z.string().max(80).nullish(),
  }),
  z.looseObject({
    op: z.literal("domain"),
    actionId: boundedId,
    domainScope: domainScopeEnum,
  }),
  z.looseObject({
    op: z.literal("snooze"),
    actionId: boundedId,
    until: z.string().max(80).nullish(),
  }),
  z.looseObject({
    op: z.enum(["complete", "reopen", "delete", "dismiss", "undismiss", "pin", "unpin", "view"]),
    actionId: boundedId,
  }),
  z.looseObject({
    op: z.literal("dismissCloseHint"),
    actionId: boundedId,
    hint: z.string().max(600),
  }),
]);

const sessionOrgPatchSchema = z.looseObject({
  grouped: z.boolean().optional(),
  order: z.enum(["updated", "manual"]).optional(),
  archive: z.enum(["hide", "show", "only"]).optional(),
  groups: z
    .array(
      z.looseObject({
        id: nonEmptyStr,
        name: z.string(),
      })
    )
    .optional(),
});

const sessionConfigPatchSchema = z.looseObject({
  providerId: z.string().min(1).max(256).optional(),
  modelId: z.string().max(256).nullish(),
  thoughtLevel: z.string().max(64).nullish(),
  modeId: z.string().max(128).nullish(),
  loomReferenceEnabled: z.boolean().optional(),
  linkedActionId: z.string().max(512).nullish(),
});

const matterTurnTargetSchema = z
  .looseObject({
    projectId: z.string().max(256),
    providerId: z.string().max(256),
    modelId: z.string().max(256).nullable(),
    scopeRevision: finiteNum,
    instanceId: z.string().max(256).optional(),
  })
  .nullish();

const elicitationDecisionSchema = z.looseObject({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string()), z.null()]))
    .nullish(),
});

const permissionPolicyPatchSchema = z.looseObject({
  autoApproveProjectReads: z.boolean().optional(),
  autoApproveProjectWrites: z.boolean().optional(),
  requireConfirmForShell: z.boolean().optional(),
  rememberSessionApprovals: z.boolean().optional(),
  shellAllowPatterns: z.array(z.string().max(512)).max(200).optional(),
  shellDenyPatterns: z.array(z.string().max(512)).max(200).optional(),
  protectedFilePatterns: z.array(z.string().max(512)).max(200).optional(),
  autoApproveExternalMcpReads: z.boolean().optional(),
  requireConfirmForExternalWrites: z.boolean().optional(),
  trustedExternalReadDirs: z.array(z.string().max(4096)).max(100).optional(),
});

const cliOverridePatchEntrySchema = z
  .looseObject({
    cliPath: z.string().max(4096).optional(),
    installDir: z.string().max(4096).optional(),
    launchCommand: z.string().max(2048).optional(),
    launchArgs: z.array(z.string().max(1024)).max(64).optional(),
    addedByUser: z.boolean().optional(),
    label: z.string().max(256).optional(),
    vendor: z.string().max(256).optional(),
    protocol: z.enum(["acp-native", "acp-adapter"]).optional(),
    catalogSource: z.enum(["curated", "acp_registry"]).optional(),
    website: z.string().max(2048).optional(),
    iconUrl: z.string().max(2048).optional(),
    description: z.string().max(2000).optional(),
    binaryCmd: z.string().max(1024).optional(),
    npxPackage: z.string().max(512).optional(),
    uvxPackage: z.string().max(512).optional(),
  })
  .nullable();

const appPreferencesPatchSchema = z.looseObject({
  theme: z.enum(["light", "dark", "system"]).optional(),
  contentFontSize: z.number().min(10).max(32).optional(),
  codeFontSize: z.number().min(10).max(32).optional(),
  enterKeyMode: z.enum(["enter", "cmd_enter"]).optional(),
  defaultProviderId: z.string().max(256).nullish(),
  defaultModelId: z.string().max(256).nullish(),
  defaultThoughtLevel: z.string().max(64).nullish(),
  codexSessionIsolation: z.boolean().optional(),
  defaultModesByProvider: z.record(z.string(), z.string().nullable()).optional(),
  loomEnabled: z.boolean().optional(),
  defaultLoomReferenceEnabled: z.boolean().optional(),
  loomBackgroundDeferred: z.boolean().optional(),
  loomBackgroundProviderId: z.string().max(256).nullish(),
  loomBackgroundModelId: z.string().max(256).nullish(),
  loomBackgroundThoughtLevel: z.string().max(64).nullish(),
  loomLightProviderId: z.string().max(256).nullish(),
  loomLightModelId: z.string().max(256).nullish(),
  loomLightThoughtLevel: z.string().max(64).nullish(),
  summaryProviderId: z.string().max(256).nullish(),
  summaryModelId: z.string().max(256).nullish(),
  closeBehavior: z.enum(["tray", "quit"]).optional(),
  openAtLogin: z.boolean().optional(),
  hiddenCliProviders: z.array(z.string().max(256)).max(100).optional(),
  cliInstallDir: z.string().max(4096).nullish(),
  globalShortcut: z.string().max(128).nullish(),
  promptTemplates: z.array(promptTemplateItemSchema).max(100).optional(),
  promptTemplatesCustomized: z.boolean().optional(),
  egressPiiShield: z.boolean().optional(),
  projectReadOnlyMounts: z.record(z.string().max(256), z.array(z.string().max(4096)).max(32)).optional(),
  modelRouting: z
    .strictObject({
      lightProfileId: z.string().max(120).optional(),
      lightModelId: z.string().max(200).optional(),
      visionFallbackProfileId: z.string().max(120).optional(),
      visionFallbackModelId: z.string().max(200).optional(),
      fallbackChain: z
        .array(z.strictObject({ profileId: z.string().min(1).max(120), modelId: z.string().min(1).max(200) }))
        .max(8)
        .optional(),
    })
    .optional(),
  loomiImportExternalSelection: z.boolean().optional(),
  locale: z.enum(["system", "zh-CN", "en-US"]).optional(),
  onboardingCompleted: z.boolean().optional(),
  cliOverrides: z.record(z.string(), cliOverridePatchEntrySchema).optional(),
  notifications: z
    .looseObject({
      chatCompletedInBackground: z.boolean().optional(),
      scheduleCompleted: z.boolean().optional(),
      permissionNeededInBackground: z.boolean().optional(),
      todoDueReminder: z.boolean().optional(),
      loomDecisionReady: z.boolean().optional(),
    })
    .optional(),
  quietHours: z
    .looseObject({
      enabled: z.boolean().optional(),
      start: z.string().max(16).optional(),
      end: z.string().max(16).optional(),
    })
    .optional(),
  agent: z
    .looseObject({
      customInstructions: z.string().max(100_000).optional(),
      autoCompactEnabled: z.boolean().optional(),
      autoCompactThresholdPercent: z.number().min(10).max(100).optional(),
      autoCompactKeepRecentMessages: z.number().int().min(1).max(200).optional(),
      maxToolRounds: z.number().int().min(1).max(200).optional(),
      postChatAutoDistill: z.boolean().optional(),
      loomAutoCycleEnabled: z.boolean().optional(),
      defaultTodoDomain: domainScopeEnum.optional(),
    })
    .optional(),
  agentRuntime: agentRuntimePreferencesSchema,
  runtimeEnv: z
    .looseObject({
      customVars: z.record(z.string(), z.string().max(8192)).optional(),
      extraPathDirs: z.array(z.string().max(4096)).max(100).optional(),
    })
    .optional(),
  autoBackup: z
    .looseObject({
      enabled: z.boolean().optional(),
      intervalDays: z.union([z.literal(1), z.literal(7)]).optional(),
      maxCopies: z.number().int().min(1).max(50).optional(),
      lastBackupAt: z.string().max(128).nullish(),
      conversationScope: z.enum(["loom_only", "all", "none"]).optional(),
    })
    .optional(),
  budget: z
    .looseObject({
      dailyLimitUsd: z.number().nonnegative().nullish(),
      monthlyLimitUsd: z.number().nonnegative().nullish(),
      pauseBackgroundOnLimit: z.boolean().optional(),
      allowUnpricedBackground: z.boolean().optional(),
    })
    .optional(),
  loomCadence: z
    .looseObject({
      enabled: z.boolean().optional(),
      fastIntervalMinutes: z.number().int().positive().max(1440).optional(),
      slowIntervalHours: z.number().int().positive().max(720).optional(),
      respectQuietHours: z.boolean().optional(),
    })
    .optional(),
  speech: z
    .looseObject({
      engine: z.enum(["local_sensevoice", "cloud_api"]).optional(),
      modelTier: z.enum(["paraformer_zh_en", "sensevoice_small"]).optional(),
      downloadSource: z.enum(["auto", "official", "mirror"]).optional(),
      language: z.enum(["auto", "zh", "en", "yue", "ja", "ko"]).optional(),
      inputDeviceId: z.string().max(512).nullish(),
      cloudProfileId: z.string().max(256).nullish(),
      cloudModel: z.string().max(256).optional(),
      injectLoomGlossary: z.boolean().optional(),
    })
    .optional(),
  loomiAppearance: z
    .looseObject({
      species: z.enum(LOOMI_SPECIES_IDS).optional(),
      palette: z.enum(LOOMI_PALETTE_IDS).optional(),
      mouth: z.enum(LOOMI_MOUTH_STYLES).optional(),
      iconStyle: z.enum(LOOMI_ICON_STYLES).optional(),
      name: z.string().max(64).optional(),
    })
    .optional(),
});

const mcpServerUpsertSchema = z.looseObject({
  id: z.string().max(256).optional(),
  name: z.string().min(1).max(256),
  transport: z.enum(["stdio", "http"]),
  httpMode: z.enum(["streamable", "sse"]).optional(),
  command: z.string().max(2048).optional(),
  args: z.array(z.string().max(2048)).max(128).optional(),
  url: z.string().max(4096).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  oauthClientId: z.string().max(512).optional(),
  oauthClientSecret: z.string().max(2048).optional(),
  connectTimeoutMs: z.number().int().min(1000).max(600_000).optional(),
  toolTimeoutMs: z.number().int().min(1000).max(600_000).optional(),
  sessionScopedLazy: z.boolean().optional(),
  oauthScopes: z.string().max(2048).optional(),
  oauthCallbackPort: z.number().int().min(1024).max(65535).nullish(),
  env: z.record(z.string(), z.string()).optional(),
  enabled: z.boolean(),
});

const cliPluginCreateSchema = z.looseObject({
  id: z.string().max(256).optional(),
  name: z.string().min(1).max(256),
  description: z.string().max(4000),
  command: z.string().min(1).max(2048),
  versionArgs: z.array(z.string().max(256)).max(16).optional(),
  instructions: z.string().max(40_000).optional(),
});

const listMarketplaceOptsSchema = z
  .looseObject({
    forceRefresh: z.boolean().optional(),
    query: z.string().max(512).optional(),
  })
  .nullish();

const pluginAuthWindowOpenSchema = z.looseObject({
  pluginKey: boundedId,
  title: z.string().min(1).max(256),
  targetKind: z.enum(["mcp_oauth", "cli", "codex_plugin", "agy_plugin", "web_url"]),
  mcpServerId: z.string().max(256).optional(),
  mcpUrl: z.string().max(4096).optional(),
  authUrl: z.string().max(4096).optional(),
  cliCommand: z.string().max(2048).optional(),
  cliProfile: z.string().max(256).optional(),
  openExternal: z.boolean().optional(),
});

const mailAccountUpsertSchema = z.strictObject({
  id: z.string().max(256).optional(),
  name: z.string().max(256),
  preset: z.string().min(1).max(64),
  email: z.string().min(1).max(320),
  imapHost: z.string().max(512),
  imapPort: z.number().int().min(0).max(65535),
  imapTls: z.boolean(),
  smtpHost: z.string().max(512),
  smtpPort: z.number().int().min(0).max(65535),
  smtpTls: z.boolean(),
  username: z.string().max(320),
  password: z.string().max(4096).optional(),
  authType: z.enum(["password", "xoauth2"]).optional(),
  oauthProvider: z.enum(["google", "microsoft"]).optional(),
  oauthClientId: z.string().max(512).optional(),
  enabled: z.boolean(),
  domainScope: domainScopeEnum.optional(),
});

const calendarFeedUpsertSchema = z.strictObject({
  id: z.string().max(256).optional(),
  name: z.string().min(1).max(256),
  sourceKind: z.enum(["ics_url", "ics_file", "macos_calendar"]),
  location: z.string().min(1).max(4096),
  calendarIdentifier: z.string().max(1024).optional(),
  sourceTitle: z.string().max(512).optional(),
  sourceIdentifier: z.string().max(1024).optional(),
  allowsWrite: z.boolean().optional(),
  enabled: z.boolean(),
  domainScope: domainScopeEnum.optional(),
});

const spreadsheetTargetSchema = z
  .looseObject({
    kind: z.literal("spreadsheet").optional(),
    sheet: z.string().max(256).optional(),
    row: z.number().int().nonnegative().optional(),
    column: z.number().int().nonnegative().optional(),
    sheetName: z.string().max(256).optional(),
    rowIndex: z.number().int().nonnegative().optional(),
    colIndex: z.number().int().nonnegative().optional(),
    cellAddress: z.string().max(64).optional(),
  })
  .nullish();

const activeCanvasSchema = z
  .looseObject({
    filePath: nonEmptyStr,
    targetId: z.string().max(256).optional(),
    title: z.string().max(512),
    kind: z.enum(["markdown", "text", "mindmap", "spreadsheet", "pdf", "word", "ppt", "office", "other"]),
    selectedText: z.string().max(CANVAS_SELECTION_LIMIT).optional(),
    lineRange: z.tuple([finiteNum, finiteNum]).optional(),
    mindmapNodeId: z.string().max(256).optional(),
    mindmapNodePath: z.array(z.string().max(256)).max(CANVAS_NODE_PATH_LIMIT).optional(),
    sheetRange: z.string().max(128).optional(),
    pageNumber: z.number().int().positive().optional(),
    paragraphIndex: z.number().int().nonnegative().optional(),
    slideNumber: z.number().int().positive().optional(),
    slideBlockId: z.string().max(256).optional(),
    revision: z.string().max(256).optional(),
  })
  .nullish();

const contentSearchOptsSchema = z
  .looseObject({
    caseSensitive: z.boolean().optional(),
    regex: z.boolean().optional(),
    glob: z.string().max(1024).optional(),
    maxMatches: z.number().int().positive().max(5000).optional(),
    includeHidden: z.boolean().optional(),
    maxResults: z.number().int().positive().max(5000).optional(),
  })
  .nullish();

const generateOfficeSchema = z.looseObject({
  projectRoot: nonEmptyStr,
  format: z.enum(["docx", "xlsx", "pptx"]),
  relativePath: nonEmptyStr,
  title: z.string().max(512).optional(),
  markdown: z.string().max(500_000).optional(),
});

const quickInboxSubmitSchema = z.strictObject({
  projectId: z.string().max(256).optional(),
  domainScope: domainScopeEnum.optional(),
  text: z.string().max(100_000).optional(),
  images: z
    .array(
      z.strictObject({
        fileName: z.string().max(512).optional(),
        name: z.string().max(512).optional(),
        mimeType: z.string().max(128),
        dataBase64: z.string().max(21_000_000),
      })
    )
    .max(6)
    .optional(),
  files: z
    .array(
      z.strictObject({
        path: z.string().min(1).max(4096),
        copyToProject: z.boolean().optional(),
      })
    )
    .max(8)
    .optional(),
});

const cliInstallRequestSchema = z.looseObject({
  providerId: boundedId,
  installOptionId: z.string().max(256).optional(),
  scope: z.enum(["global", "custom"]),
  customDir: z.string().max(4096).nullish(),
});

const scheduledTaskInputSchema = z.looseObject({
  id: z.string().max(256).optional(),
  projectId: boundedId,
  name: z.string().min(1).max(256),
  cron: z.string().min(1).max(128),
  enabled: z.boolean(),
  providerId: boundedId,
  modelId: z.string().max(256).nullish(),
  thoughtLevel: z.string().max(64).nullish(),
  prompt: z.string().max(100_000),
  mindmapPath: z.string().max(4096).nullish(),
  docPaths: z.array(z.string().max(4096)).max(200).optional(),
  externalPaths: z.array(z.string().max(4096)).max(200).optional(),
  loomId: z.string().max(256).nullish(),
  loomCycleMode: z.enum(["fast", "slow"]).nullish(),
  permissions: z
    .looseObject({
      calendarSources: z.custom<string[]>(validCalendarSources).optional(),
      webSearch: z.boolean().optional(),
    })
    .optional(),
});

const speechStartSessionSchema = z
  .looseObject({
    engine: z.enum(["local_sensevoice", "cloud_api"]).optional(),
    language: z.enum(["auto", "zh", "en", "yue", "ja", "ko"]).optional(),
    projectId: z.string().max(256).nullish(),
    projectRoot: z.string().max(2048).nullish(),
    recordAudioPath: z.string().max(2048).nullish(),
  })
  .nullish();

/**
 * Canonical Zod runtime argument schemas for desktop IPC channels (both zero-arg and parameterized).
 * Zero hollow empty-object schemas are permitted; every object schema validates concrete fields.
 */
export const DEFAULT_IPC_ARGS_SCHEMAS: Readonly<Record<string, z.ZodType>> = {
  // --- CoreLoomIpc ---
  "veloom:core:lite": z.tuple([liteCommand]),
  "veloom:core:overview": emptyTuple,
  "veloom:core:setEnabled": z.tuple([z.boolean()]),
  "veloom:core:run": emptyTuple,
  "veloom:core:deliveryList": emptyTuple,
  "veloom:core:cancel": emptyTuple,
  "veloom:core:controlBackground": z.tuple([z.enum(["pause", "resume"])]),
  "veloom:core:configure": z.tuple([
    z.looseObject({
      name: z.string().max(256),
      role: z.string().max(256),
      rules: z.string().max(40_000),
      projectIds: z.array(z.string().max(256)).max(200),
    }),
    finiteNum,
    z.string().min(1).max(128).optional(),
  ]),
  "veloom:core:retry": z.tuple([z.array(z.string().min(1).max(512)).max(128)]),
  "veloom:core:inspectConnector": z.tuple([nonEmptyStr]),
  "veloom:core:clearSource": z.tuple([nonEmptyStr, finiteNum]),
  "veloom:core:resetSourceClear": z.tuple([nonEmptyStr, finiteNum]),
  "veloom:core:deliveryIssue": z.tuple([deliveryIssueSchema]),
  "veloom:core:deliveryBatch": z.tuple([deliveryBatchSchema]),
  "veloom:core:deliveryVerify": z.tuple([nonEmptyStr]),
  "veloom:core:deliveryRevoke": z.tuple([nonEmptyStr]),
  "veloom:core:deliveryReview": z.tuple([deliverySelectionSchema]),
  "veloom:core:saveQuote": z.tuple([selectionQuoteSaveRequestSchema]),
  "veloom:core:previewBriefExport": z.tuple([loomBriefExportPreviewRequestSchema]),
  "veloom:core:exportBrief": z.tuple([loomBriefExportRequestSchema]),
  "veloom:core:manual": z.tuple([manualTaskCommandSchema]),

  // --- MainIpcCore & MainIpcSearchUsage ---
  "veloom:providers:list": emptyTuple,
  "veloom:providers:listApiProfiles": emptyTuple,
  "veloom:providers:securityStatus": emptyTuple,
  "veloom:projects:list": emptyTuple,
  "veloom:projects:pick": emptyTuple,
  "veloom:projects:ensureDefault": emptyTuple,
  "veloom:settings:getPermissionPolicy": emptyTuple,
  "veloom:settings:clearSessionApprovals": emptyTuple,
  "veloom:settings:getPreferences": emptyTuple,
  "veloom:settings:pickCliExecutable": emptyTuple,
  "veloom:settings:openDataDir": emptyTuple,
  "veloom:settings:exportBackup": emptyTuple,
  "veloom:settings:restoreBackup": emptyTuple,
  "veloom:settings:exportDiagnostics": emptyTuple,
  "veloom:settings:getRuntimeEnvCheck": emptyTuple,
  "veloom:settings:getStorageBreakdown": emptyTuple,
  "veloom:settings:cleanupStorage": emptyTuple,
  "veloom:settings:runAutoBackupNow": emptyTuple,
  "veloom:settings:getBudgetStatus": emptyTuple,
  "veloom:usage:probeOfficialClis": emptyTuple,
  "veloom:providers:testCli": z.tuple([nonEmptyStr, nullableStr]),
  "veloom:providers:getConfig": z.tuple([nonEmptyStr, nullableStr, nullableStr]),
  "veloom:providers:listMentionContext": z.tuple([nonEmptyStr, nullableStr]),
  "veloom:providers:upsertApiProfile": z.tuple([
    z.looseObject({
      id: z.string(),
      name: z.string(),
      protocol: z.enum(["openai-compatible", "gemini"]),
      baseUrl: z.string(),
      apiKey: z.string(),
    }),
  ]),
  "veloom:providers:testApiProfile": z.tuple([
    z.looseObject({
      protocol: z.enum(["openai-compatible", "gemini"]),
      baseUrl: z.string(),
    }),
  ]),
  "veloom:providers:fetchApiModels": z.tuple([
    z.looseObject({
      protocol: z.enum(["openai-compatible", "gemini"]),
      baseUrl: z.string(),
    }),
  ]),
  "veloom:sessions:create": z.tuple([
    nonEmptyStr,
    nonEmptyStr,
    z.string().optional(),
    z.enum(["fresh"]).optional(),
  ]),
  "veloom:sessions:updateOrg": z.tuple([nonEmptyStr, sessionOrgPatchSchema]),
  "veloom:sessions:updateConfig": z.tuple([nonEmptyStr, sessionConfigPatchSchema]),
  "veloom:sessions:exportMarkdown": z.tuple([
    z.looseObject({
      sessionId: nonEmptyStr,
      messageId: z.string().optional(),
      saveToSpace: z.boolean().optional(),
    }),
  ]),
  "veloom:chat:send": z.tuple([
    nonEmptyStr,
    z.string(),
    z.array(promptAttachmentSchema).nullish(),
    matterTurnTargetSchema,
    webSearchTurnRequestSchema,
    taskAccessSchema.optional(),
  ]),
  "veloom:chat:retryFromMessage": z.tuple([
    nonEmptyStr,
    nonEmptyStr,
    z.string().nullish(),
    matterTurnTargetSchema,
    retryAccessSchema.optional(),
  ]),
  "veloom:chat:respondElicitation": z.tuple([nonEmptyStr, elicitationDecisionSchema, z.string().optional()]),
  "veloom:settings:setPermissionPolicy": z.tuple([permissionPolicyPatchSchema]),
  "veloom:settings:setPreferences": z.tuple([appPreferencesPatchSchema]),
  "veloom:usage:getStats": z.tuple([nonEmptyStr, nullableStr]),
  "veloom:search:cancelGlobal": emptyTuple,
  "veloom:search:global": z.tuple([nullableStr, z.string()]),

  // --- MainIpcPlugins & MainIpcPluginConnectors ---
  "veloom:ext:listMcp": emptyTuple,
  "veloom:ext:listPlugins": emptyTuple,
  "veloom:ext:importSmartPlugin": emptyTuple,
  "veloom:ext:importSkill": emptyTuple,
  "veloom:ext:listPersonalSkills": emptyTuple,
  "veloom:ext:readPersonalSkill": z.tuple([nonEmptyStr]),
  "veloom:ext:savePersonalSkill": z.tuple([
    z.strictObject({
      name: z.string().trim().min(1).max(64),
      description: z.string().trim().min(1).max(220),
      body: z.string().trim().min(1).max(32768),
      overwriteManagedId: nonEmptyStr.optional(),
    }),
  ]),
  "veloom:ext:togglePersonalSkill": z.tuple([nonEmptyStr, z.boolean()]),
  "veloom:ext:approveRestoredPersonalSkill": z.tuple([nonEmptyStr]),
  "veloom:ext:removePersonalSkill": z.tuple([nonEmptyStr]),
  "veloom:ext:listMarketplaceSources": emptyTuple,
  "veloom:ext:listMailAccounts": emptyTuple,
  "veloom:ext:listCalendarFeeds": emptyTuple,
  "veloom:ext:pickCalendarIcsFile": emptyTuple,
  "veloom:ext:upsertMcp": z.tuple([mcpServerUpsertSchema]),
  "veloom:ext:createCliPlugin": z.tuple([cliPluginCreateSchema]),
  "veloom:ext:probeCli": z.tuple([z.string(), z.array(z.string()).optional(), z.string().optional()]),
  "veloom:ext:listSkills": z.tuple([nullableStr]),
  "veloom:ext:listMarketplace": z.tuple([listMarketplaceOptsSchema]),
  "veloom:ext:loadMoreMarketplace": z.tuple([
    z.looseObject({
      sourceId: nonEmptyStr,
      cursor: z.string(),
      query: z.string().optional(),
    }),
  ]),
  "veloom:ext:addMarketplaceSource": z.tuple([
    z.looseObject({
      url: z.string(),
      name: z.string().optional(),
    }),
  ]),
  "veloom:ext:installAntigravityPlugin": z.tuple([z.string()]),
  "veloom:ext:installMarketplaceItem": z.tuple([
    z.looseObject({
      id: nonEmptyStr,
      sourceId: nonEmptyStr,
    }),
  ]),
  "veloom:ext:uninstallExternalPlugin": z.tuple([
    z.looseObject({
      sourceKind: nonEmptyStr,
      pluginId: nonEmptyStr,
    }),
  ]),
  "veloom:ext:toggleExternalPlugin": z.tuple([
    z.looseObject({
      sourceKind: z.enum(["codex", "antigravity"]),
      pluginId: nonEmptyStr,
      enabled: z.boolean(),
    }),
  ]),
  "veloom:ext:probePluginAuth": z.tuple([
    z.looseObject({
      pluginKey: nonEmptyStr,
      targetKind: z.enum(["mcp_oauth", "codex_plugin", "agy_plugin", "cli"]),
    }),
  ]),
  "veloom:ext:openPluginAuthWindow": z.tuple([pluginAuthWindowOpenSchema]),
  "veloom:ext:importLocalCliTokenToMcp": z.tuple([nonEmptyStr]),
  "veloom:ext:upsertMailAccount": z.tuple([mailAccountUpsertSchema]),
  "veloom:ext:testMailAccount": z.tuple([mailAccountUpsertSchema]),
  "veloom:ext:upsertCalendarFeed": z.tuple([calendarFeedUpsertSchema]),
  "veloom:ext:testCalendarFeed": z.tuple([calendarFeedUpsertSchema]),

  // --- MainIpcWorkspace ---
  "veloom:files:unwatchFile": z.array(nullableStr).max(2),
  "veloom:files:pickExternalPaths": emptyTuple,
  "veloom:files:list": z.tuple([z.string(), nonEmptyStr, z.boolean().optional()]),
  "veloom:files:readImageDataUrl": z.tuple([nonEmptyStr, nullableStr]),
  "veloom:files:fetchRemoteImageDataUrl": z.tuple([nonEmptyStr]),
  "veloom:files:promoteToolScreenshotToProject": z.tuple([
    z.looseObject({
      sourcePath: nonEmptyStr,
      projectRoot: nonEmptyStr,
      fileName: z.string().optional(),
    }),
  ]),
  "veloom:files:saveImageAsset": z.tuple([
    z.looseObject({
      projectRoot: nonEmptyStr,
      fileName: z.string(),
      mimeType: nonEmptyStr,
      dataBase64: z.string(),
      documentPath: nullableStr,
    }),
  ]),
  "veloom:files:saveExportFile": z.tuple([
    z.looseObject({
      defaultFileName: nonEmptyStr,
    }),
  ]),
  "veloom:files:exportHtmlToPdf": z.tuple([
    z.looseObject({
      defaultFileName: nonEmptyStr,
      html: z.string().max(12_000_000),
    }),
  ]),
  "veloom:files:exportHtmlToPng": z.tuple([
    z.strictObject({
      defaultFileName: nonEmptyStr,
      html: z.string().max(12_000_000),
      width: finiteNum.optional(),
    }),
  ]),
  "veloom:files:serveHtmlPreview": z.tuple([nonEmptyStr, nonEmptyStr]),
  "veloom:files:readSpreadsheet": z.tuple([nonEmptyStr, nonEmptyStr, spreadsheetTargetSchema]),
  "veloom:files:setActiveCanvas": z.tuple([nonEmptyStr, activeCanvasSchema]),
  "veloom:files:resolveDraft": z.tuple([
    z.looseObject({
      draftId: nonEmptyStr,
      projectRoot: nonEmptyStr,
      status: z.enum(["applied", "rejected"]),
    }),
  ]),
  "veloom:files:pickLocalAttachments": z.tuple([nullableStr]),
  "veloom:files:inspectLocalPaths": z.tuple([z.array(z.string().max(4096)).max(64), nullableStr]),
  "veloom:files:inspectNativeDrop": z.tuple([z.array(z.string().max(4096)).max(64), nullableStr]),
  "veloom:files:searchContent": z.tuple([nonEmptyStr, z.string(), contentSearchOptsSchema]),
  "veloom:files:generateOffice": z.tuple([generateOfficeSchema]),
  "veloom:files:inspectPdf": z.tuple([nonEmptyStr, nonEmptyStr]),
  "veloom:files:editOffice": editOfficeArgsSchema,
  "veloom:files:editPdf": z.tuple([
    z.strictObject({
      action: z.enum([
        "annotate",
        "update_annotation",
        "delete_annotation",
        "fill_form",
        "reorder_rotate_delete",
        "extract_pages",
        "merge",
        "watermark_header_footer",
      ]),
      filePath: nonEmptyStr.max(4096),
      projectRoot: nonEmptyStr.max(4096),
      expectedRevision: z.string().max(128).optional(),
      saveAsCopy: z.boolean().optional(),
      outputRelativePath: z.string().max(4096).optional(),
      annotation: z
        .strictObject({
          page: z.number().int().min(1).max(100_000),
          kind: z.enum(["highlight", "note"]),
          rect: z.strictObject({
            x: z.number().min(0).max(1),
            y: z.number().min(0).max(1),
            w: z.number().min(0).max(1),
            h: z.number().min(0).max(1),
          }),
          note: z.string().max(20_000).optional(),
          author: z.string().max(256).optional(),
        })
        .optional(),
      updateAnnotation: z
        .strictObject({
          page: z.number().int().min(1).max(100_000),
          indexOnPage: z.number().int().min(0).max(10_000),
          note: z.string().max(20_000),
        })
        .optional(),
      deleteAnnotation: z
        .strictObject({
          page: z.number().int().min(1).max(100_000),
          indexOnPage: z.number().int().min(0).max(10_000),
        })
        .optional(),
      fields: z
        .record(
          z.string().max(512),
          z.union([z.string().max(20_000), z.boolean(), z.array(z.string().max(2000))])
        )
        .optional(),
      flatten: z.boolean().optional(),
      order: z.array(z.number().int().min(1).max(100_000)).max(2000).optional(),
      deletePages: z.array(z.number().int().min(1).max(100_000)).max(2000).optional(),
      rotations: z.record(z.string().max(16), z.number().int().min(-360).max(360)).optional(),
      pages: z.array(z.number().int().min(1).max(100_000)).max(2000).optional(),
      mergePaths: z.array(nonEmptyStr.max(4096)).max(50).optional(),
      watermark: z.string().max(256).optional(),
      header: z.string().max(256).optional(),
      footer: z.string().max(256).optional(),
      pageNumbers: z.boolean().optional(),
      opacity: z.number().min(0.05).max(0.8).optional(),
    }),
  ]),

  // --- MainIpcUsability ---
  "veloom:loomi:hide": emptyTuple,
  "veloom:loomi:setPinned": z.tuple([z.boolean()]),
  "veloom:loomi:context": emptyTuple,
  "veloom:loomi:drop": z.tuple([z.array(z.string().min(1).max(4096))]),
  "veloom:loomi:stop": z.tuple([boundedId]),
  "veloom:surface:app": z.union([
    z.tuple([
      z
        .string()
        .min(1)
        .max(4 * 1024 * 1024),
    ]),
    z.tuple([
      z
        .string()
        .min(1)
        .max(4 * 1024 * 1024),
      z
        .strictObject({
          mode: z.enum(["app", "raw"]).optional(),
          inlineStage: z.boolean().optional(),
        })
        .optional(),
    ]),
  ]),
  "veloom:surface:promote": z.tuple([surfacePromotion]),
  "veloom:surface:state": z.tuple([surfaceRequest]),
  "veloom:loomi:chat": z.tuple([z.string().trim(), domainScopeEnum, popupForegroundOptions.optional()]),
  "veloom:loomi:createTodo": z.tuple([
    z.strictObject({
      requestId: boundedId,
      title: z.string().trim().min(1).max(500),
      domain: domainScopeEnum,
      paths: z.array(z.string().max(4096)).max(40).optional(),
    }),
  ]),
  "veloom:loomi:open": z.tuple([
    z
      .strictObject({
        cardId: boundedId.optional(),
        workId: boundedId.optional(),
        productId: boundedId.optional(),
        openScope: z.boolean().optional(),
      })
      .optional(),
  ]),
  "veloom:loomi:respondPermission": z.tuple([boundedId, z.string().nullable(), boundedId.optional()]),
  "veloom:loomi:respondElicitation": z.tuple([
    boundedId,
    z.looseObject({
      action: z.enum(["accept", "decline", "cancel"]),
      content: z.record(z.string(), z.unknown()).nullish(),
    }),
    boundedId.optional(),
  ]),
  "veloom:loomi:listProjectFiles": emptyTuple,
  ...ACTIVE_CUA_IPC_SCHEMAS,
  "veloom:quickInbox:pickFiles": emptyTuple,
  "veloom:sessions:exportDocx": z.tuple([
    z.looseObject({
      sessionId: nonEmptyStr,
      messageId: z.string().optional(),
      saveToSpace: z.boolean().optional(),
    }),
  ]),
  "veloom:quickInbox:submit": z.tuple([quickInboxSubmitSchema]),
  "veloom:quickInbox:listDays": z.tuple([nullableStr]),
  "veloom:quickInbox:revealLocalPath": z.tuple([z.string(), nonEmptyStr, z.string().optional()]),
  "veloom:quickInbox:promoteDayToProject": z.tuple([
    nonEmptyStr,
    nonEmptyStr,
    z.strictObject({ domain: z.enum(["work", "personal"]), revision: z.string().length(64) }),
  ]),

  // --- MainIpcCliAgents ---
  "veloom:providers:pickCliInstallDir": emptyTuple,
  "veloom:providers:getCliCatalog": z.tuple([z.boolean().optional()]),
  "veloom:providers:installCli": z.tuple([cliInstallRequestSchema]),

  // --- MainIpcLoomSchedules ---
  "veloom:schedules:upsert": z.tuple([scheduledTaskInputSchema]),

  // --- SpeechIpc ---
  "veloom:speech:getStatus": emptyTuple,
  "veloom:speech:cancelInstall": emptyTuple,
  "veloom:speech:uninstall": emptyTuple,
  "veloom:speech:openSettings": emptyTuple,
  "veloom:speech:install": z.tuple([
    z.enum(["auto", "official", "mirror"]).nullish(),
    z.enum(["paraformer_zh_en", "sensevoice_small"]).nullish(),
  ]),
  "veloom:speech:checkMicPermission": z.tuple([z.boolean().optional()]),
  "veloom:speech:startSession": z.tuple([speechStartSessionSchema]),

  // --- PortableRuntimeIpc ---
  "veloom:runtime:getStatus": emptyTuple,
  "veloom:runtime:install": z.tuple([z.enum(["auto", "official", "mirror"]).nullish()]),
  "veloom:runtime:cancelInstall": emptyTuple,
  "veloom:runtime:uninstall": emptyTuple,

  // --- BrowserBridgeIpc ---
  "veloom:browserBridge:getState": emptyTuple,
  "veloom:browserBridge:pause": emptyTuple,
  "veloom:browserBridge:resume": emptyTuple,
  "veloom:browserBridge:cancel": emptyTuple,

  // --- Diagnostics / Renderer Error Telemetry ---
  "veloom:diagnostics:reportRendererError": z.tuple([
    z.object({
      source: z.enum(["error-boundary", "window-error", "unhandled-rejection"]),
      message: z.string().min(1).max(2000),
      stack: z.string().max(4000).optional(),
      componentStack: z.string().max(4000).optional(),
    }),
  ]),
  ...ACTIVE_PHASE2_IPC_SCHEMAS,
  ...PHASE3_IPC_SCHEMAS,
  ...PHASE4_IPC_SCHEMAS,
  ...AGENT_IPC_SCHEMAS,
};
