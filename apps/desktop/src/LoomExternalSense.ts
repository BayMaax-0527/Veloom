import { dirname } from "node:path";
import { ExternalMcpBridge } from "../../../packages/acp-gateway/src/Index.js";
import type { ConfigStore } from "../../../packages/config-store/src/Store.js";
import {
  aggregateThreadedSenseSlices,
  appendUnifiedSenseChunks,
  filterReadOnlyToolNames,
  isLowSignalNoiseSlice,
  listExternalSources,
  sha256Hex,
  type LoomKernel,
} from "../../../packages/context-loom/src/Index.js";
import type {
  LoomDomainScope,
  LoomExternalSourceConfig,
  LoomIngestCursor,
  LoomSenseDeltaItem,
  LoomSourceCheckpoint,
  McpServerConfig,
  PluginManifest,
} from "../../../packages/shared/src/Types.js";
import {
  BUILTIN_CALENDAR_PLUGIN_ID,
  BUILTIN_MAIL_PLUGIN_ID,
} from "../../../packages/shared/src/OfficeConnectorTypes.js";
import {
  runAgenticReadOnlySensor,
  type AgenticSenseCompute,
  type ReadOnlySenseTool,
} from "./AgenticReadOnlySensor.js";
import { collectCalendarFeedEvents } from "./CalendarSense.js";
import { collectDeclarativeCliPluginSense } from "./DeclarativeCliSense.js";
import { fetchRecentInboxMessages } from "./MailClient.js";
import { managedConnectorSearchDirs } from "./ManagedConnectorCli.js";

/**
 * Any enabled CLI plugin that declares standard `senseSources` in `plugin.json`
 * automatically becomes a first-class Loom source — zero vendor TypeScript in host code!
 */
export function isLoomCliSource(plugin: PluginManifest): boolean {
  return (
    plugin.enabled &&
    Boolean(plugin.cli) &&
    Array.isArray(plugin.senseSources) &&
    plugin.senseSources.length > 0
  );
}

export function isLoomPluginSource(plugin: PluginManifest): boolean {
  return (
    isLoomCliSource(plugin) ||
    (plugin.enabled && (plugin.id === BUILTIN_MAIL_PLUGIN_ID || plugin.id === BUILTIN_CALENDAR_PLUGIN_ID))
  );
}

export function listEffectiveLoomSources(
  kernel: LoomKernel,
  plugins: PluginManifest[],
  mcpServers: McpServerConfig[]
): LoomExternalSourceConfig[] {
  const saved = listExternalSources(kernel);
  const cliIds = new Set(plugins.filter(isLoomCliSource).map((plugin) => plugin.id));
  const explicitIds = new Set(saved.map((source) => source.sourceId));
  const availableIds = new Set(mcpServers.filter((server) => server.enabled && server.source === "plugin").map((server) => server.id));
  return saved.flatMap((source) => {
    if (source.sourceType === "cli" && !cliIds.has(source.pluginId)) return [];
    if (source.sourceType !== "mcp" || source.sourceId !== `plugin:${source.pluginId}`) return [source];
    const owner = plugins.find((plugin) => plugin.enabled && plugin.id === source.pluginId);
    // An explicit switch on the individual service supersedes older plugin-wide settings.
    return (owner?.mcpServers ?? [])
      .filter((server) => server.enabled && availableIds.has(server.id) && !explicitIds.has(`mcp:${server.id}`))
      .map((server) => ({ ...source, sourceId: `mcp:${server.id}`, pluginId: server.id, displayName: server.name }));
  });
}

function changedCheckpoint(
  kernel: LoomKernel,
  sourceKey: string,
  content: string,
  atReadStart?: LoomIngestCursor | null
): LoomSourceCheckpoint | null {
  const cursorValue = sha256Hex(content);
  const previous = kernel.getIngestCursor(sourceKey);
  if (
    atReadStart !== undefined &&
    (previous?.cursorValue !== atReadStart?.cursorValue || previous?.contentHash !== atReadStart?.contentHash)
  ) {
    return null;
  }
  if (previous?.cursorValue === cursorValue) return null;
  const contentHash = sha256Hex(JSON.stringify([sourceKey, previous?.contentHash ?? previous?.cursorValue, cursorValue]));
  return { sourceKey, cursorValue, contentHash, previousCursorValue: previous?.cursorValue ?? null };
}

function hasRequiredInputFields(schema: Record<string, unknown> | undefined): boolean {
  if (!schema || typeof schema !== "object") return false;
  const req = schema.required;
  return Array.isArray(req) && req.length > 0;
}

const REPLY_OR_FWD_SUBJECT_RE = /^\s*(?:re|fwd|fw|回复|转发|答复)\s*[:：]/i;

function normalizeMailThreadKey(subject: string): string {
  const cleaned = subject
    .replace(/^(?:\s*(?:re|fwd|fw|回复|转发|答复)\s*[:：]\s*)+/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return cleaned.length >= 2 ? cleaned.slice(0, 80) : "";
}

/**
 * Universal strictly READ-ONLY inbound collector across ALL opted-in sources:
 * 1. Declarative CLI plugins (`plugin.senseSources` in `plugin.json`) — 0-Token, zero vendor code
 * 2. MCP servers — zero-arg tools run deterministically at 0-Token; parameterized read-only tools or
 *    natural-language `scopeInstruction` automatically run through the universal Agentic Read-Only Sensor
 * 3. Standard open protocols — IMAP Mail (with unified noise filter, owner detection, thread aggregation) & ICS/macOS Calendar
 * 4. Unified source health persistence (`last_sync_at` / `last_error`) + activity log reporting
 */
export async function collectOptedInExternalSources(params: {
  kernel: LoomKernel;
  configStore: ConfigStore;
  fetchImpl: typeof fetch;
  senseCompute?: AgenticSenseCompute | null;
  onProgress?: (label: string) => void;
  signal?: AbortSignal;
}): Promise<LoomSenseDeltaItem[]> {
  const { kernel, configStore, fetchImpl, signal } = params;
  const [plugins, mcpServers, mailAccounts, calendarFeeds] = await Promise.all([
    configStore.listPlugins(),
    configStore.listMcpServersWithAuth(),
    configStore.listMailAccountsWithSecrets(),
    configStore.listCalendarFeeds(),
  ]);
  const ownerIdSet = new Set<string>();
  for (const acc of mailAccounts) {
    if (acc.email?.trim()) ownerIdSet.add(acc.email.trim());
    if (acc.name?.trim() && acc.name.trim().length >= 2) ownerIdSet.add(acc.name.trim());
  }
  const getOwnerIdentifiers = () => [...ownerIdSet];
  const allConfiguredSources = listEffectiveLoomSources(kernel, plugins, mcpServers);
  const enabledSources = allConfiguredSources.filter((s) => s.enabled);
  const out: LoomSenseDeltaItem[] = [];

  for (const source of enabledSources) {
    signal?.throwIfAborted();
    if (source.sourceType === "workspace" || source.sourceType === "builtin") continue;
    const sourceDomain: LoomDomainScope = source.domainScope === "personal" ? "personal" : "work";
    const domainTag = `[归属域：${sourceDomain === "personal" ? "个人" : "工作"}]`;
    params.onProgress?.(`正在巡检信息源「${source.displayName}」…`);
    try {
      if (source.sourceType === "mcp") {
        const server = mcpServers.find(
          (m) => m.enabled && (m.id === source.pluginId || m.name === source.displayName || `mcp:${m.id}` === source.sourceId)
        );
        if (!server) continue;
        const bridge = new ExternalMcpBridge(fetchImpl);
        try {
          const connected = await bridge.connectServers([server], 10_000, signal);
          if (connected.tools.length === 0 && connected.warnings.length > 0) {
            throw new Error(connected.warnings.join("；"));
          }
          const allNames = connected.tools.map((t) => t.name);
          const readOnlyNames = new Set(filterReadOnlyToolNames(allNames));
          const allowedOverride = source.allowedReadTools.length > 0 ? new Set(source.allowedReadTools) : null;

          const safeReadTools = connected.tools.filter((t) => {
            if (!readOnlyNames.has(t.name)) return false;
            const desc = bridge.describeTool(t.name);
            if (!desc?.originalToolName) return false;
            // Honor explicit MCP annotations: NEVER admit tools marked non-read-only or destructive
            if (desc.readOnlyHint === false || desc.destructiveHint === true) return false;
            if (!filterReadOnlyToolNames([desc.originalToolName]).length) return false;
            const legacyName = t.name.split("__").slice(1).join("__");
            if (allowedOverride && ![t.name, desc.originalToolName, legacyName].some((n) => allowedOverride.has(n))) {
              return false;
            }
            return true;
          });

          const zeroArgTools = safeReadTools.filter((t) => !hasRequiredInputFields(t.inputSchema)).slice(0, 4);
          const parameterizedTools = safeReadTools.filter((t) => hasRequiredInputFields(t.inputSchema)).slice(0, 8);

          // Deterministic 0-Token pass for zero-arg read tools
          const nowIso = new Date().toISOString();
          for (const tool of zeroArgTools) {
            signal?.throwIfAborted();
            const shortName = bridge.describeTool(tool.name)!.originalToolName;
            const sourceKey = `ext:${source.sourceId}:${shortName}`;
            const previous = kernel.getIngestCursor(sourceKey);
            const res = await bridge.callTool(tool.name, {}, signal);
            if (res.isError || !res.outputText.trim()) continue;
            if (isLowSignalNoiseSlice({ title: shortName, body: res.outputText }).noisy) continue;
            const excerpt = [
              domainTag,
              source.scopeInstruction ? `[巡检范围：${source.scopeInstruction}]` : "",
              `[${server.name} · ${shortName}]\n${res.outputText.trim()}`,
            ]
              .filter(Boolean)
              .join("\n");
            const checkpoint = changedCheckpoint(kernel, sourceKey, excerpt, previous);
            if (!checkpoint) continue;
            appendUnifiedSenseChunks(
              out,
              {
                sourceKey,
                sourceKind: "external_plugin",
                sourceLocator: `mcp://${server.name}/${shortName}`,
                channelId: source.sourceId,
                isolationKey: `mcp:${server.name}:${shortName}`,
                eventAt: nowIso,
                excerpt,
                metadata: {
                  serverName: server.name,
                  toolName: shortName,
                  scopeInstruction: source.scopeInstruction,
                  domainScope: sourceDomain,
                  observedAt: nowIso,
                },
              },
              [checkpoint],
              { kernel, ownerIdentifiers: getOwnerIdentifiers() }
            );
          }

          // Universal Agentic Read-Only Sensor for parameterized MCP tools (previously skipped!)
          if (parameterizedTools.length > 0 && params.senseCompute) {
            const wrappedTools: ReadOnlySenseTool[] = parameterizedTools.map((t) => ({
              name: t.name,
              description: t.description || `Read-only tool ${t.name}`,
              inputSchema: t.inputSchema ?? { type: "object", properties: {} },
              execute: (args) => bridge.callTool(t.name, args, signal),
            }));
            const agenticSlices = await runAgenticReadOnlySensor({
              kernel,
              source,
              readOnlyTools: wrappedTools,
              compute: params.senseCompute,
              ownerIdentifiers: getOwnerIdentifiers(),
              nowIso,
              signal,
            });
            out.push(...agenticSlices);
          }
          kernel.recordExternalSourceHealth(source.sourceId, { ok: true, nowIso });
        } finally {
          await bridge.dispose();
        }
      } else if (source.sourceType === "cli") {
        const plugin = plugins.find((p) => p.enabled && p.id === source.pluginId);
        if (!plugin || !Array.isArray(plugin.senseSources) || plugin.senseSources.length === 0) continue;
        const dataDir = dirname(dirname(kernel.paths.spaceDir));
        const collected = await collectDeclarativeCliPluginSense({
          kernel,
          source,
          plugin,
          extraSearchDirs: managedConnectorSearchDirs(dataDir),
          ownerIdentifiers: getOwnerIdentifiers(),
          onOwnerHints: (hints) => {
            for (const h of hints) ownerIdSet.add(h);
          },
          signal,
        });
        out.push(...collected);
        kernel.recordExternalSourceHealth(source.sourceId, { ok: true });
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      kernel.recordExternalSourceHealth(source.sourceId, { ok: false, error: msg });
      kernel.recordActivity({
        triggerSource: "sense",
        kind: "source_error",
        title: `信息源「${source.displayName}」巡检失败`,
        detail: msg,
      });
      console.warn(`外部只读源「${source.displayName}」巡检跳过：`, msg);
    }
  }

  // Built-in open-protocol Mail (IMAP) — unified noise filter, owner detection, thread aggregation & 16K budget
  const mailPlugin = plugins.find((p) => p.id === BUILTIN_MAIL_PLUGIN_ID);
  const mailLoomSource = allConfiguredSources.find(
    (s) => s.sourceId === `builtin:${BUILTIN_MAIL_PLUGIN_ID}` || s.pluginId === BUILTIN_MAIL_PLUGIN_ID
  );
  const mailEnabled = (mailPlugin ? mailPlugin.enabled : true) && (mailLoomSource ? mailLoomSource.enabled : true);

  if (mailEnabled) {
    for (const acc of mailAccounts.filter((a) => a.enabled && a.imapHost && a.password)) {
      signal?.throwIfAborted();
      params.onProgress?.(`正在巡检邮箱「${acc.name || acc.email}」…`);
      const cursorKey = `mail:${acc.id}`;
      const accDomain: LoomDomainScope = acc.domainScope === "personal" ? "personal" : "work";
      const savedMailCursor = kernel.getIngestCursor(cursorKey)?.cursorValue ?? null;
      const prevUid = Number(savedMailCursor) || 0;
      try {
        const fetched = await fetchRecentInboxMessages(acc, { sinceUid: prevUid, limit: 10, signal });
        signal?.throwIfAborted();
        const nowIso = new Date().toISOString();
        const accountSlices: LoomSenseDeltaItem[] = [];
        let batchMaxUid = prevUid;

        // Only thread-aggregate subjects that have an explicit reply/forward participant in this batch
        const activeReplyThreads = new Set<string>();
        for (const msg of fetched.messages) {
          if (msg.uid > batchMaxUid) batchMaxUid = msg.uid;
          if (REPLY_OR_FWD_SUBJECT_RE.test(msg.subject)) {
            const k = normalizeMailThreadKey(msg.subject);
            if (k) activeReplyThreads.add(k);
          }
        }

        for (const msg of fetched.messages) {
          const noise = isLowSignalNoiseSlice({
            title: msg.subject,
            actorPrincipal: msg.from,
            body: msg.textBody,
          });
          if (noise.noisy) {
            continue;
          }
          const normSubject = normalizeMailThreadKey(msg.subject);
          const threadKey = normSubject && activeReplyThreads.has(normSubject) ? normSubject : "";
          const excerpt = [
            `[归属域：${accDomain === "personal" ? "个人" : "工作"}][邮件 · ${acc.name || acc.email}]`,
            mailLoomSource?.scopeInstruction ? `[巡检范围：${mailLoomSource.scopeInstruction}]` : "",
            `发件人：${msg.from}`,
            `收件人：${msg.to}`,
            `主题：${msg.subject}`,
            `日期：${msg.date}`,
            "",
            msg.textBody,
          ]
            .filter((line, idx) => idx !== 1 || Boolean(line))
            .join("\n");

          // Do not attach per-message sequential mail cursor checkpoints prior to thread aggregation,
          // because aggregation reorders non-threaded before threaded slices and would break optimistic chaining.
          appendUnifiedSenseChunks(
            accountSlices,
            {
              sourceKey: `${cursorKey}:uid:${msg.uid}`,
              sourceKind: "external_plugin",
              sourceLocator: `mail://${acc.email}/INBOX#${msg.uid}`,
              channelId: cursorKey,
              isolationKey: `${cursorKey}:${msg.messageId}`,
              actorPrincipal: msg.from,
              threadKey: threadKey || null,
              eventAt: Number.isNaN(Date.parse(msg.date)) ? nowIso : new Date(msg.date).toISOString(),
              excerpt,
              metadata: {
                mailAccountId: acc.id,
                domainScope: accDomain,
                messageId: msg.messageId,
                from: msg.from,
                subject: msg.subject,
                contentRevision: sha256Hex(JSON.stringify([cursorKey, msg.uid])),
              },
            },
            [],
            { kernel, ownerIdentifiers: getOwnerIdentifiers() }
          );
        }

        if (accountSlices.length > 0) {
          const aggregated = aggregateThreadedSenseSlices(accountSlices);
          if (batchMaxUid > prevUid) {
            const last = aggregated.at(-1)!;
            last.sourceCheckpoints = [
              ...(last.sourceCheckpoints ?? []),
              { sourceKey: cursorKey, cursorValue: String(batchMaxUid), previousCursorValue: savedMailCursor },
            ];
          }
          out.push(...aggregated);
        } else if (batchMaxUid > prevUid) {
          signal?.throwIfAborted();
          // Advance IMAP cursor past skipped machine noise so spam isn't re-fetched every cycle
          kernel.setIngestCursor(cursorKey, String(batchMaxUid));
        }

        await configStore.updateMailAccountStatus(acc.id, { lastSyncAt: nowIso, lastError: null });
        if (mailLoomSource) kernel.recordExternalSourceHealth(mailLoomSource.sourceId, { ok: true, nowIso });
      } catch (err) {
        if (signal?.aborted) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        await configStore.updateMailAccountStatus(acc.id, { lastError: msg }).catch(() => {});
        if (mailLoomSource) kernel.recordExternalSourceHealth(mailLoomSource.sourceId, { ok: false, error: msg });
        kernel.recordActivity({
          triggerSource: "sense",
          kind: "source_error",
          title: `邮箱「${acc.email}」巡检失败`,
          detail: msg,
        });
        console.warn(`通用邮箱「${acc.email}」巡检跳过：`, msg);
      }
    }
  }

  // Built-in open-protocol Calendar (.ics / macOS)
  const calPlugin = plugins.find((p) => p.id === BUILTIN_CALENDAR_PLUGIN_ID);
  const calLoomSource = allConfiguredSources.find(
    (s) => s.sourceId === `builtin:${BUILTIN_CALENDAR_PLUGIN_ID}` || s.pluginId === BUILTIN_CALENDAR_PLUGIN_ID
  );
  const calEnabled = (calPlugin ? calPlugin.enabled : true) && (calLoomSource ? calLoomSource.enabled : true);

  if (calEnabled) {
    for (const feed of calendarFeeds.filter((f) => f.enabled)) {
      signal?.throwIfAborted();
      params.onProgress?.(`正在巡检日程「${feed.name}」…`);
      const cursorKey = `calendar:${feed.id}`;
      const feedDomain: LoomDomainScope = feed.domainScope === "personal" ? "personal" : "work";
      try {
        const previous = kernel.getIngestCursor(cursorKey);
        const events = await collectCalendarFeedEvents(feed, fetchImpl, signal);
        const nowIso = new Date().toISOString();
        const checkpoint = changedCheckpoint(kernel, cursorKey, JSON.stringify([feed.name, feedDomain, events]), previous);
        if ((events.length || previous) && checkpoint) {
          const digest = events
            .map((ev) =>
              [
                `- ${ev.startIso}${ev.endIso ? ` ～ ${ev.endIso}` : ""} | ${ev.summary}`,
                ev.location ? `地点：${ev.location}` : "",
                ev.attendees.length ? `参会人：${ev.attendees.join(", ")}` : "",
                ev.description ? `备注：${ev.description}` : "",
              ]
                .filter(Boolean)
                .join(" · ")
            )
            .join("\n");
          appendUnifiedSenseChunks(
            out,
            {
              sourceKey: `${cursorKey}:window`,
              sourceKind: "external_plugin",
              sourceLocator: `calendar://${feed.id}`,
              channelId: cursorKey,
              isolationKey: `${cursorKey}:upcoming`,
              eventAt: nowIso,
              excerpt: `[归属域：${feedDomain === "personal" ? "个人" : "工作"}][日历会议上下文 · ${feed.name}]\n近期与未来 72 小时日程（共 ${events.length} 场）：\n${digest}`,
              metadata: { calendarFeedId: feed.id, domainScope: feedDomain, eventCount: events.length, observedAt: nowIso },
            },
            [checkpoint],
            { kernel, ownerIdentifiers: getOwnerIdentifiers() }
          );
        }
        await configStore.updateCalendarFeedStatus(feed.id, { lastSyncAt: nowIso, lastError: null });
        if (calLoomSource) kernel.recordExternalSourceHealth(calLoomSource.sourceId, { ok: true, nowIso });
      } catch (err) {
        if (signal?.aborted) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        await configStore.updateCalendarFeedStatus(feed.id, { lastError: msg }).catch(() => {});
        if (calLoomSource) kernel.recordExternalSourceHealth(calLoomSource.sourceId, { ok: false, error: msg });
        kernel.recordActivity({
          triggerSource: "sense",
          kind: "source_error",
          title: `日程源「${feed.name}」巡检失败`,
          detail: msg,
        });
        console.warn(`日程源「${feed.name}」巡检跳过：`, msg);
      }
    }
  }

  return out;
}
