import { z } from "zod";

const nonEmptyStr = z.string().min(1);
const nullableStr = z.string().nullish();
const looseObj = z.looseObject({});
const optionalLooseObj = looseObj.nullish();

/**
 * Canonical Zod runtime argument schemas for parameterized desktop IPC channels.
 * Wired automatically by SecureIpc.ts whenever a channel does not supply an inline argsSchema.
 */
export const DEFAULT_IPC_ARGS_SCHEMAS: Readonly<Record<string, z.ZodTypeAny>> = {
  // --- CoreLoomIpc (all 21 parameterized veloom:core:* channels + veloom:core:manual) ---
  "veloom:core:configure": z.tuple([
    z.looseObject({
      name: z.string(),
      role: z.string(),
      rules: z.string(),
      projectIds: z.array(z.string()),
    }),
    z.number().finite(),
  ]),
  "veloom:core:retry": z.tuple([z.array(nonEmptyStr)]),
  "veloom:core:recheck": z.tuple([z.looseObject({ id: nonEmptyStr })]),
  "veloom:core:inspectConnector": z.tuple([nonEmptyStr]),
  "veloom:core:remember": z.tuple([looseObj]),
  "veloom:core:planWork": z.tuple([looseObj]),
  "veloom:core:exportDocuments": z.tuple([looseObj]),
  "veloom:core:arrange": z.tuple([looseObj]),
  "veloom:core:clearSource": z.tuple([nonEmptyStr, z.number().finite()]),
  "veloom:core:deliveryIssue": z.tuple([looseObj]),
  "veloom:core:deliveryBatch": z.tuple([looseObj]),
  "veloom:core:deliveryVerify": z.tuple([nonEmptyStr]),
  "veloom:core:deliveryRevoke": z.tuple([nonEmptyStr]),
  "veloom:core:deliveryReview": z.tuple([looseObj]),
  "veloom:core:history": z.tuple([nonEmptyStr]),
  "veloom:core:inspect": z.tuple([nonEmptyStr, nonEmptyStr]),
  "veloom:core:edit": z.tuple([
    z.looseObject({
      requestId: nonEmptyStr,
      id: nonEmptyStr,
      revision: z.number().finite(),
      title: z.string(),
      body: z.string(),
    }),
  ]),
  "veloom:core:decide": z.tuple([
    z.looseObject({
      requestId: nonEmptyStr,
      id: nonEmptyStr,
      revision: z.number().finite(),
      proposal: nonEmptyStr,
      choice: z.number().finite(),
    }),
  ]),
  "veloom:core:editPreview": z.tuple([
    z.looseObject({
      requestId: nonEmptyStr,
      id: nonEmptyStr,
      revision: z.number().finite(),
      proposal: nonEmptyStr,
    }),
  ]),
  "veloom:core:checkPreview": z.tuple([nonEmptyStr, z.number().finite(), nonEmptyStr]),
  "veloom:core:manual": z.tuple([looseObj]),

  // --- MainIpcCore ---
  "veloom:providers:testCli": z.tuple([nonEmptyStr, nullableStr]),
  "veloom:providers:getConfig": z.tuple([nonEmptyStr, nullableStr, nullableStr]),
  "veloom:providers:listMentionContext": z.tuple([nonEmptyStr, nullableStr]),
  "veloom:providers:upsertApiProfile": z.tuple([
    z.looseObject({
      id: z.string().optional(),
      name: z.string().optional(),
      protocol: nonEmptyStr,
      baseUrl: z.string(),
    }),
  ]),
  "veloom:providers:testApiProfile": z.tuple([
    z.looseObject({
      protocol: nonEmptyStr,
      baseUrl: z.string(),
    }),
  ]),
  "veloom:providers:fetchApiModels": z.tuple([
    z.looseObject({
      protocol: nonEmptyStr,
      baseUrl: z.string(),
    }),
  ]),
  "veloom:sessions:create": z.tuple([
    nonEmptyStr,
    nonEmptyStr,
    z.string().optional(),
    z.enum(["fresh"]).optional(),
  ]),
  "veloom:sessions:updateOrg": z.tuple([nonEmptyStr, looseObj]),
  "veloom:sessions:updateConfig": z.tuple([nonEmptyStr, looseObj]),
  "veloom:sessions:exportMarkdown": z.tuple([
    z.looseObject({
      sessionId: nonEmptyStr,
      messageId: z.string().optional(),
      saveToSpace: z.boolean().optional(),
    }),
  ]),
  "veloom:chat:send": z.tuple([nonEmptyStr, z.string(), z.array(looseObj).nullish(), optionalLooseObj]),
  "veloom:chat:retryFromMessage": z.tuple([nonEmptyStr, nonEmptyStr, z.string().nullish(), optionalLooseObj]),
  "veloom:chat:respondElicitation": z.tuple([nonEmptyStr, looseObj, z.string().optional()]),
  "veloom:settings:setPermissionPolicy": z.tuple([looseObj]),
  "veloom:settings:setPreferences": z.tuple([looseObj]),
  "veloom:usage:getStats": z.tuple([nonEmptyStr, nullableStr]),
  "veloom:search:global": z.tuple([nullableStr, z.string()]),

  // --- MainIpcPlugins ---
  "veloom:ext:upsertMcp": z.tuple([looseObj]),
  "veloom:ext:createCliPlugin": z.tuple([looseObj]),
  "veloom:ext:probeCli": z.tuple([z.string(), z.array(z.string()).optional(), z.string().optional()]),
  "veloom:ext:listSkills": z.tuple([nullableStr]),
  "veloom:ext:listMarketplace": z.tuple([optionalLooseObj]),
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
  "veloom:ext:openPluginAuthWindow": z.tuple([looseObj]),
  "veloom:ext:upsertMailAccount": z.tuple([looseObj]),
  "veloom:ext:testMailAccount": z.tuple([looseObj]),
  "veloom:ext:upsertCalendarFeed": z.tuple([looseObj]),

  // --- MainIpcWorkspace ---
  "veloom:files:list": z.tuple([z.string(), nonEmptyStr, z.boolean().optional()]),
  "veloom:files:readImageDataUrl": z.tuple([nonEmptyStr, nullableStr]),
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
      html: z.string(),
    }),
  ]),
  "veloom:files:readSpreadsheet": z.tuple([nonEmptyStr, nonEmptyStr, optionalLooseObj]),
  "veloom:files:setActiveCanvas": z.tuple([nonEmptyStr, optionalLooseObj]),
  "veloom:files:resolveDraft": z.tuple([
    z.looseObject({
      draftId: nonEmptyStr,
      projectRoot: nonEmptyStr,
      status: z.enum(["applied", "rejected"]),
    }),
  ]),
  "veloom:files:pickLocalAttachments": z.tuple([nullableStr]),
  "veloom:files:inspectLocalPaths": z.tuple([z.array(z.string()), nullableStr]),
  "veloom:files:searchContent": z.tuple([nonEmptyStr, z.string(), optionalLooseObj]),
  "veloom:files:generateOffice": z.tuple([looseObj]),

  // --- MainIpcUsability ---
  "veloom:sessions:exportDocx": z.tuple([
    z.looseObject({
      sessionId: nonEmptyStr,
      messageId: z.string().optional(),
      saveToSpace: z.boolean().optional(),
    }),
  ]),
  "veloom:quickInbox:openWindow": z.tuple([nullableStr]),
  "veloom:quickInbox:getContext": z.tuple([nullableStr]),
  "veloom:quickInbox:submit": z.tuple([looseObj]),
  "veloom:quickInbox:listDays": z.tuple([nullableStr]),
  "veloom:quickInbox:revealLocalPath": z.tuple([z.string(), nonEmptyStr, z.string().optional()]),
  "veloom:quickInbox:promoteDayToProject": z.tuple([nonEmptyStr, nonEmptyStr]),

  // --- MainIpcCliAgents ---
  "veloom:providers:getCliCatalog": z.tuple([z.boolean().optional()]),
  "veloom:providers:installCli": z.tuple([looseObj]),

  // --- MainIpcLoomSchedules ---
  "veloom:schedules:upsert": z.tuple([looseObj]),

  // --- SpeechIpc ---
  "veloom:speech:install": z.tuple([z.string().nullish()]),
  "veloom:speech:checkMicPermission": z.tuple([z.boolean().optional()]),
  "veloom:speech:startSession": z.tuple([optionalLooseObj]),

  // --- Diagnostics / Renderer Error Telemetry ---
  "veloom:diagnostics:reportRendererError": z.tuple([
    z.object({
      source: z.enum(["error-boundary", "window-error", "unhandled-rejection"]),
      message: z.string().min(1).max(2000),
      stack: z.string().max(4000).optional(),
      componentStack: z.string().max(4000).optional(),
    }),
  ]),
};
