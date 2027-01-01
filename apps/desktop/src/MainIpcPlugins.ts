import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { toUnpackedAsarPath } from "@veloom/shared/AsarPath.js";
import { assertAllowedCliProvider, isBlockedApiBaseUrl } from "@veloom/shared/BlockedProviders.js";
import type {
  CliPluginCreateInput,
  MarketplacePluginItem,
  MarketplaceSourceKind,
  McpServerConfig,
  McpTestResult,
  PersonalSkillReviewDecision,
  PluginAuthProbeResult,
  PluginManifest,
  SavePersonalSkillInput,
} from "@veloom/shared/Types.js";
import { dialog, nativeImage, shell } from "electron";
import { z } from "zod";
import { syncProviderAfterLifecycleChange } from "./AcpProviderLaunchSync.js";
import { classifyBrowserHostScope } from "./BrowserBridgePolicy.js";
import {
  getCliPluginSearchDirs,
  installOfficialLibreOfficeCli,
  LIBREOFFICE_PLUGIN_ID,
  syncLibreOfficePluginPreference,
} from "./LibreOfficeRuntime.js";
import { registerComputerUseIpc } from "./MainIpcComputerUse.js";
import {
  type PluginAuthProbeInput,
  probePluginAuthStateForRuntime,
  resolveOfficialPluginCli,
  runOfficialPluginAction,
} from "./MainIpcPluginAuth.js";
import { registerPluginConnectorAuthIpc } from "./MainIpcPluginConnectors.js";
import {
  buildCliSpawnEnv,
  closeAllLiveSessions,
  electronFetch,
  type MainRuntime,
  probeLocalCliCommand,
  revokeExtensionConnections,
  sendEvent,
} from "./MainRuntime.js";
import { withTerminalLoginCommand } from "./ManagedConnectorCli.js";
import { cliPluginArgument, MarketplaceActionIndex, registerMarketplaceMcp } from "./MarketplaceActions.js";
import { PluginAuthWindowManager } from "./PluginAuthWindow.js";
import { executePluginCliBrowserLogin } from "./PluginBrowserAuthHelpers.js";
import {
  aggregateMarketplaceCatalog,
  loadMoreOfficialMcpRegistry,
  normalizeMarketplaceSourceName,
  resolveMarketplaceLocalDirectory,
} from "./PluginMarketplace.js";
import { isDiscoveredHostSkillPath } from "./PluginMarketplaceCodex.js";
import type { OfficialBenchmarkSnapshot } from "./PluginMarketplaceOfficialSources.js";
import { probeInstalledMcp } from "./PluginMcpProbe.js";
import { installManagedNpmCliPackageForRuntime } from "./PluginRuntimePrerequisites.js";
import { createScopedIpcRegistrar } from "./SecureIpc.js";
import { invalidateComputerUseMcpPools, isComputerUseMcpServer } from "./SessionMcpPool.js";

export function registerPluginsIpc(rt: MainRuntime): void {
  registerComputerUseIpc(rt);
  const handle = createScopedIpcRegistrar(rt, "main-only");
  const idArg = z.tuple([z.string().min(1)]);
  const idAndBoolArgs = z.tuple([z.string().min(1), z.boolean()]);
  const marketIndex = new MarketplaceActionIndex();
  const lastDiscoveredHostSignatures = new Map<string, string>();
  const pages = new Map<
    string,
    { sourceId: string; query: string; cursor: string; benchmark: OfficialBenchmarkSnapshot }
  >();
  function rememberPage(
    sourceId: string,
    query: string,
    cursor: string,
    benchmark: OfficialBenchmarkSnapshot
  ) {
    // Two refreshes can return the same upstream cursor with different admission lists.
    const token = randomUUID();
    pages.set(token, { sourceId, query, cursor, benchmark });
    if (pages.size > 128) pages.delete(pages.keys().next().value!);
    return token;
  }

  handle("veloom:ext:listMcp", () => rt.configStore.listMcpServers());

  async function updateMcpRegistration(
    id: string,
    update: Promise<McpServerConfig[]>,
    revoke = true
  ): Promise<McpServerConfig[]> {
    const list = await update;
    await rt.loomCore?.sourceChanged?.("plugin");
    marketIndex.registrationChanged("installedMcpId", id);
    if (revoke) await revokeExtensionConnections(rt);
    else await closeAllLiveSessions(rt, { preserveActiveTurns: true });
    return list;
  }

  handle("veloom:ext:upsertMcp", (_e, srv: Omit<McpServerConfig, "source">) =>
    updateMcpRegistration(srv.id, rt.configStore.upsertMcpServer(srv))
  );
  handle(
    "veloom:ext:deleteMcp",
    (_e, id: string) => updateMcpRegistration(id, rt.configStore.deleteMcpServer(id)),
    { argsSchema: idArg }
  );
  handle(
    "veloom:ext:toggleMcp",
    (_e, id: string, enabled: boolean) =>
      updateMcpRegistration(id, rt.configStore.toggleMcpServer(id, enabled), !enabled),
    { argsSchema: idAndBoolArgs }
  );
  handle(
    "veloom:ext:testMcp",
    async (_e, id: string): Promise<McpTestResult> => {
      const servers = await rt.configStore.listMcpServersWithAuth();
      const target = servers.find((s) => s.id === id);
      if (!target) {
        return { ok: false, latencyMs: 0, tools: [], error: "未找到该 MCP 服务配置" };
      }
      return probeInstalledMcp(target, electronFetch);
    },
    { argsSchema: idArg }
  );

  const decoratePlugins = (list: PluginManifest[]) =>
    list.map((plugin) => withTerminalLoginCommand(plugin, rt.dataDir));

  handle("veloom:ext:listPlugins", async () => decoratePlugins(await rt.configStore.listPlugins()));
  handle(
    "veloom:ext:togglePlugin",
    async (_e, id: string, enabled: boolean) => {
      const updated = await rt.configStore.togglePlugin(id, enabled);
      if (id === LIBREOFFICE_PLUGIN_ID) syncLibreOfficePluginPreference(updated.find((p) => p.id === id));
      if (["veloom.connector.mail", "veloom.connector.calendar"].includes(id))
        await rt.loomCore.settingsChanged();
      else await rt.loomCore?.sourceChanged?.("plugin");
      marketIndex.registrationChanged("installedPluginId", id);
      if (enabled) await closeAllLiveSessions(rt, { preserveActiveTurns: true });
      else await revokeExtensionConnections(rt);
      return decoratePlugins(updated);
    },
    { argsSchema: idAndBoolArgs }
  );
  handle(
    "veloom:ext:updatePluginSetting",
    async (_e, id: string, key: string, value: string) => {
      if (key === "cliCommand" && value.trim()) {
        const cleanCmd = value.trim();
        const resolvedCmd = await realpath(cleanCmd).catch(() => cleanCmd);
        assertAllowedCliProvider({ command: cleanCmd, resolvedPath: resolvedCmd });
      }
      const updated = await rt.configStore.updatePluginSetting(id, key, value);
      if (id === LIBREOFFICE_PLUGIN_ID) syncLibreOfficePluginPreference(updated.find((p) => p.id === id));
      if (isComputerUseMcpServer({ id, name: "" })) invalidateComputerUseMcpPools(0);
      await rt.loomCore?.sourceChanged?.("plugin");
      await closeAllLiveSessions(rt, { preserveActiveTurns: true });
      return decoratePlugins(updated);
    },
    { argsSchema: z.tuple([z.string().min(1), z.string().min(1), z.string()]) }
  );
  handle("veloom:ext:importSmartPlugin", async () => {
    const result = await dialog.showOpenDialog({
      title: "选择本地插件目录（支持 plugin.json 或 SKILL.md 技能文件夹/技能集群）",
      properties: ["openDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { ok: false };
    }
    try {
      const imported = await rt.configStore.importSmartPluginFromDir(result.filePaths[0]);
      await rt.loomCore?.sourceChanged?.("plugin");
      await closeAllLiveSessions(rt, { preserveActiveTurns: true });
      return { ok: true, kind: imported.kind, plugins: decoratePlugins(imported.plugins) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
  handle("veloom:ext:createCliPlugin", async (_e, input: CliPluginCreateInput) => {
    try {
      const plugins = decoratePlugins(await rt.configStore.createOrUpdateCliPlugin(input));
      await rt.loomCore?.sourceChanged?.("plugin");
      await closeAllLiveSessions(rt, { preserveActiveTurns: true });
      return { ok: true, plugins };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
  handle(
    "veloom:ext:deletePlugin",
    async (_e, id: string) => {
      try {
        const plugins = decoratePlugins(await rt.configStore.deleteUserPlugin(id));
        if (id === LIBREOFFICE_PLUGIN_ID) syncLibreOfficePluginPreference(undefined);
        marketIndex.registrationChanged("installedPluginId", id);
        await rt.loomCore?.sourceChanged?.("plugin");
        await revokeExtensionConnections(rt);
        return { ok: true, plugins };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    { argsSchema: idArg }
  );
  handle(
    "veloom:ext:probeCli",
    async (_e, command: string, versionArgs?: string[], autoPluginId?: string) => {
      const searchDirs = rt.cliAgentInstaller.getSearchDirs();
      if (autoPluginId !== undefined) {
        const plugin = (await rt.configStore.listPlugins()).find((item) => item.id === autoPluginId);
        if (!plugin?.enabled || !plugin.cli?.command) throw new Error("插件已停用");
        if (autoPluginId === LIBREOFFICE_PLUGIN_ID) syncLibreOfficePluginPreference(plugin);
        const effectiveCmd = plugin.settings?.cliCommand?.trim() || plugin.cli.command;
        const resolvedEffective = await realpath(effectiveCmd).catch(() => effectiveCmd);
        assertAllowedCliProvider({
          command: effectiveCmd,
          args: plugin.cli.versionArgs,
          resolvedPath: resolvedEffective,
        });
        return probeLocalCliCommand(
          effectiveCmd,
          plugin.cli.versionArgs,
          getCliPluginSearchDirs(effectiveCmd, searchDirs)
        );
      }
      const cleanCmd = (command ?? "").trim();
      const resolvedCmd = cleanCmd ? await realpath(cleanCmd).catch(() => cleanCmd) : cleanCmd;
      assertAllowedCliProvider({ command: cleanCmd, args: versionArgs, resolvedPath: resolvedCmd });
      return probeLocalCliCommand(command, versionArgs, getCliPluginSearchDirs(command, searchDirs));
    }
  );
  handle(
    "veloom:ext:revealExtensionPath",
    async (_e, targetPath: string) => {
      const candidatePath = toUnpackedAsarPath(resolve(targetPath));
      const resolved = await realpath(candidatePath).catch(() => candidatePath);
      const home = homedir();
      const allowedRoots = await Promise.all(
        [
          resolve(rt.bundledPluginsDir),
          resolve(rt.dataDir),
          resolve(join(home, ".agents", "skills")),
          resolve(join(home, ".codex", "skills")),
          resolve(join(home, ".gemini", "skills")),
          resolve(join(home, ".codex", "plugins")),
          resolve(join(home, ".codex", ".tmp", "bundled-marketplaces")),
          resolve(join(home, ".cache", "codex-runtimes")),
          resolve(join(home, ".gemini", "config", "plugins")),
          ...rt.db.listProjects().map((p) => resolve(p.path)),
        ].map((root) => realpath(root).catch(() => root))
      );
      const allowed = allowedRoots.some((root) => {
        const rel = relative(root, resolved);
        return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
      });
      if (!allowed && !(await isDiscoveredHostSkillPath(resolved)))
        throw new Error("目标路径不在已授权插件或项目目录范围内");
      shell.showItemInFolder(toUnpackedAsarPath(resolved));
      return { ok: true };
    },
    { argsSchema: idArg }
  );
  handle("veloom:ext:listSkills", (_e, projectPath?: string) => rt.configStore.listSkills(projectPath));
  handle("veloom:ext:listPersonalSkills", () => rt.configStore.listManagedPersonalSkills());
  handle(
    "veloom:ext:readPersonalSkill",
    async (_e, id: string) => {
      try {
        return { ok: true, data: await rt.configStore.readPersonalSkill(id) };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    { argsSchema: idArg }
  );
  handle("veloom:ext:savePersonalSkill", async (_e, input: SavePersonalSkillInput) => {
    try {
      const skill = await rt.configStore.savePersonalSkill(input);
      await rt.loomCore?.sourceChanged?.("plugin");
      if (skill.kind !== "replication") await closeAllLiveSessions(rt, { preserveActiveTurns: true });
      return { ok: true, skill };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
  createScopedIpcRegistrar(rt, "main-or-loomi")(
    "veloom:ext:resolvePersonalSkillReview",
    async (_e, requestId: string, decision: PersonalSkillReviewDecision) => {
      const { resolvePendingPersonalSkillReview } = await import("./PersonalSkillTool.js");
      return resolvePendingPersonalSkillReview(rt, requestId, decision, _e.sender);
    }
  );
  handle(
    "veloom:ext:togglePersonalSkill",
    async (_e, id: string, enabled: boolean) => {
      try {
        const skills = await rt.configStore.togglePersonalSkill(id, enabled);
        await rt.loomCore?.sourceChanged?.("plugin");
        await closeAllLiveSessions(rt, { preserveActiveTurns: true });
        return { ok: true, skills };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    { argsSchema: idAndBoolArgs }
  );
  handle(
    "veloom:ext:approveRestoredPersonalSkill",
    async (_e, id: string) => {
      try {
        const skills = await rt.configStore.approveRestoredPersonalSkill(id);
        await rt.loomCore?.sourceChanged?.("plugin");
        await closeAllLiveSessions(rt, { preserveActiveTurns: true });
        return { ok: true, skills };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    { argsSchema: idArg }
  );
  handle(
    "veloom:ext:removePersonalSkill",
    async (_e, id: string) => {
      try {
        const skills = await rt.configStore.removePersonalSkill(id);
        await rt.loomCore?.sourceChanged?.("plugin");
        await closeAllLiveSessions(rt, { preserveActiveTurns: true });
        return { ok: true, skills };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    { argsSchema: idArg }
  );
  handle("veloom:ext:importSkill", async () => {
    const result = await dialog.showOpenDialog({
      title: "选择包含 SKILL.md 的本地技能目录",
      properties: ["openDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { ok: false };
    }
    try {
      await rt.configStore.importSkillFromDir(result.filePaths[0]);
      await rt.loomCore?.sourceChanged?.("plugin");
      await closeAllLiveSessions(rt, { preserveActiveTurns: true });
      const skills = await rt.configStore.listSkills();
      return { ok: true, skills };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
  const officialPluginCli = (id: "codex" | "antigravity") => resolveOfficialPluginCli(rt, id);
  const probePluginAuthState = (input: PluginAuthProbeInput): Promise<PluginAuthProbeResult> =>
    probePluginAuthStateForRuntime(rt, input);

  rt.pluginAuthManager = new PluginAuthWindowManager({
    getParentWindow: () => rt.mainWindow,
    fetchImpl: electronFetch,
    configureAuthSession: (authSession) => authSession.setProxy({ mode: "system" }),
    saveMcpToken: async (mcpServerId, grant, binding) => {
      await rt.configStore.setMcpOAuthGrant(mcpServerId, grant, binding);
      await revokeExtensionConnections(rt);
    },
    probeAuth: (input) => probePluginAuthState(input),
    onAuthChanged: (result) => sendEvent(rt, { type: "plugin_auth_changed", result }),
    runCliLogin: (input, signal, emitProgress) =>
      executePluginCliBrowserLogin(
        {
          dataDir: rt.dataDir,
          listPlugins: () => rt.configStore.listPlugins(),
          probeLocalCli: (command, versionArgs, extraDirs) =>
            probeLocalCliCommand(command, versionArgs, extraDirs ?? rt.cliAgentInstaller.getSearchDirs()),
          getSearchDirs: () => rt.cliAgentInstaller.getSearchDirs(),
          buildSpawnEnv: (extraDirs) => ({
            ...process.env,
            ...buildCliSpawnEnv(null, extraDirs ?? rt.cliAgentInstaller.getSearchDirs()),
          }),
          resolveHostCli: (id) => officialPluginCli(id),
          startHostProviderAuth: (id) => rt.cliAgentAuth.startAuth(id),
          cancelHostProviderAuth: (sessionId) => rt.cliAgentAuth.cancelAuth(sessionId),
          probeAuth: (req) => probePluginAuthState(req),
        },
        input,
        signal,
        emitProgress
      ),
  });

  handle("veloom:ext:listMarketplace", async (_e, opts?: { forceRefresh?: boolean; query?: string }) => {
    const query = opts?.query?.trim() ?? "";
    if (opts?.forceRefresh === true) {
      rt.pluginIconCache.clearNegativeCache();
    }
    const request = marketIndex.begin(
      JSON.stringify(["catalog", query]),
      !query && opts?.forceRefresh === true
    );
    const [sources, installedPlugins, installedMcpServers] = await Promise.all([
      rt.configStore.listMarketplaceSources(),
      rt.configStore.listPlugins(),
      rt.configStore.listMcpServersForMarketplace(),
    ]);
    const [codex, agy] = await Promise.all([
      officialPluginCli("codex").catch(() => null),
      officialPluginCli("antigravity").catch(() => null),
    ]);
    const resizeIconPng = (buf: Buffer): Buffer | null => {
      try {
        const img = nativeImage.createFromBuffer(buf);
        if (img.isEmpty()) return null;
        const size = img.getSize();
        if (size.width <= 128 && size.height <= 128) return null;
        const resized = img.resize({ width: 128, height: 128, quality: "best" });
        return resized.isEmpty() ? null : resized.toPNG();
      } catch {
        return null;
      }
    };
    const catalog = await aggregateMarketplaceCatalog({
      configDir: rt.dataDir,
      sources,
      installedPlugins,
      installedMcpServers,
      codexCommand: codex?.command,
      agyCommand: agy?.command,
      cliEnv: codex?.env,
      agyCliEnv: agy?.env,
      discoverHostClis: true,
      resizeIconPng,
      fetchImpl: electronFetch,
      forceRefresh: Boolean(opts?.forceRefresh),
      wrapRegistryCursor: (id, cursor, benchmark) => rememberPage(id, query, cursor, benchmark),
      query: opts?.query,
    });
    const complete = query
      ? []
      : catalog.sources
          .filter(
            (source) =>
              source.enabled && source.available && !source.hasMore && !source.error && !source.fromCache
          )
          .map((source) => source.id);
    marketIndex.remember(request, [...catalog.items, ...catalog.discoveredInstalled], complete);
    if (!query) {
      rt.pluginIconCache.warm([...catalog.items, ...catalog.discoveredInstalled], 32, 4);
      const hostBuckets = new Map<string, string[]>();
      for (const providerKey of ["codex", "antigravity"]) {
        const failed = catalog.sources.some(
          (source) => source.kind === providerKey && (!source.available || Boolean(source.error))
        );
        if (!failed) {
          hostBuckets.set(providerKey, []);
        }
      }
      for (const item of catalog.discoveredInstalled) {
        if (hostBuckets.has(item.sourceKind)) {
          hostBuckets
            .get(item.sourceKind)!
            .push(
              `${item.id}|${item.enabled !== false ? "1" : "0"}|${item.version ?? ""}|${item.installPath ?? ""}`
            );
        }
      }
      for (const [providerKey, entries] of hostBuckets.entries()) {
        entries.sort();
        const sig = entries.join("\n");
        const prev = lastDiscoveredHostSignatures.get(providerKey);
        lastDiscoveredHostSignatures.set(providerKey, sig);
        if (prev !== undefined && prev !== sig) {
          syncProviderAfterLifecycleChange(rt, providerKey);
        }
      }
    }
    return catalog;
  });

  handle(
    "veloom:ext:loadMoreMarketplace",
    async (_e, input: { sourceId: string; cursor: string; query?: string }) => {
      const request = marketIndex.begin(
        JSON.stringify(["page", input.sourceId, input.query?.trim() ?? "", input.cursor])
      );
      const source = (await rt.configStore.listMarketplaceSources()).find((s) => s.id === input.sourceId);
      if (
        !source?.enabled ||
        source.kind !== "mcp_registry" ||
        typeof input.cursor !== "string" ||
        !input.cursor.trim()
      ) {
        return {
          ok: false,
          items: [],
          nextCursor: null,
          hasMore: false,
          error: "市场源已停用或不支持该分页请求",
        };
      }
      const [installedPlugins, installedMcpServers] = await Promise.all([
        rt.configStore.listPlugins(),
        rt.configStore.listMcpServersForMarketplace(),
      ]);
      const continuation = pages.get(input.cursor);
      if (
        !continuation ||
        continuation.sourceId !== source.id ||
        continuation.query !== (input.query?.trim() ?? "")
      ) {
        return { ok: false, items: [], nextCursor: null, hasMore: false, error: "分页已过期，请刷新市场" };
      }
      const page = await loadMoreOfficialMcpRegistry({
        benchmark: continuation.benchmark,
        cursor: continuation.cursor,
        query: input.query,
        installedPlugins,
        installedMcpServers,
        fetchImpl: electronFetch,
      });
      if (!marketIndex.remember(request, page.items)) {
        return { ok: false, items: [], nextCursor: null, hasMore: false, error: "市场设置已变更，请刷新" };
      }
      if (page.nextCursor) {
        page.nextCursor =
          page.nextCursor === continuation.cursor
            ? input.cursor
            : rememberPage(source.id, continuation.query, page.nextCursor, continuation.benchmark);
      }
      if (page.items.length > 0) {
        rt.pluginIconCache.warm(page.items, 16, 4);
      }
      return page;
    }
  );

  handle("veloom:ext:listMarketplaceSources", () => rt.configStore.listMarketplaceSources());

  handle("veloom:ext:addMarketplaceSource", async (_e, input: { name?: string; url: string }) => {
    try {
      const rawUrl = (input.url ?? "").trim();
      let parsed: URL;
      try {
        parsed = new URL(rawUrl);
      } catch {
        return { ok: false, error: "仅支持添加有效的 HTTPS 公网插件市场地址，禁止直接导入本地路径" };
      }
      if (parsed.protocol !== "https:") {
        return { ok: false, error: "仅支持添加 HTTPS 远端插件市场地址，禁止明文 HTTP 或本地路径" };
      }
      if (parsed.username || parsed.password) {
        return { ok: false, error: "插件市场地址不得包含内嵌凭据" };
      }
      if (classifyBrowserHostScope(parsed.href).scope !== "public") {
        return { ok: false, error: "插件市场地址必须为公网域名，禁止添加内网、回环或元数据地址" };
      }
      if (isBlockedApiBaseUrl(parsed.href)) {
        return { ok: false, error: "该插件市场地址在禁止列表中，无法添加" };
      }
      const name = normalizeMarketplaceSourceName(parsed.href, input.name);
      const sources = await rt.configStore.addMarketplaceSource({ name, url: parsed.href });
      return { ok: true, sources };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  handle(
    "veloom:ext:toggleMarketplaceSource",
    async (_e, id: string, enabled: boolean) => {
      const sources = await rt.configStore.toggleMarketplaceSource(id, enabled);
      marketIndex.invalidate(id);
      return sources;
    },
    { argsSchema: idAndBoolArgs }
  );

  handle(
    "veloom:ext:removeMarketplaceSource",
    async (_e, id: string) => {
      const sources = await rt.configStore.removeMarketplaceSource(id);
      marketIndex.invalidate(id);
      return sources;
    },
    { argsSchema: idArg }
  );

  const officialPluginAction = (
    id: "codex" | "antigravity",
    verb: string,
    value: string,
    confirm: () => Promise<void>
  ) => runOfficialPluginAction(rt, id, verb, value, confirm);

  handle("veloom:ext:installAntigravityPlugin", async (_e, raw: string) => {
    try {
      const confirm = async () => {
        const sources = await rt.configStore.listMarketplaceSources();
        if (!sources.some((s) => s.id === "antigravity" && s.kind === "antigravity" && s.enabled)) {
          throw new Error("请先启用 Antigravity 市场");
        }
      };
      await confirm();
      const target = cliPluginArgument(typeof raw === "string" ? raw.trim() : "");
      await officialPluginAction("antigravity", "install", target, confirm);
      marketIndex.invalidate("antigravity");
      await closeAllLiveSessions(rt, { preserveActiveTurns: true });
      syncProviderAfterLifecycleChange(rt, "antigravity", { closeIdleSessions: false, warm: true });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  const installManagedNpmCliPackage = (npmPackage: string) =>
    installManagedNpmCliPackageForRuntime(rt, npmPackage);

  handle(
    "veloom:ext:installMarketplaceItem",
    async (_e, request: Pick<MarketplacePluginItem, "id" | "sourceId">) => {
      try {
        const { item, source } = marketIndex.installItem(
          request,
          await rt.configStore.listMarketplaceSources()
        );
        const confirm = async () =>
          marketIndex.confirmInstall(item, source, await rt.configStore.listMarketplaceSources());
        const spec = item.installSpec;
        if (spec.kind === "mcp_http" || spec.kind === "mcp_stdio") {
          const { server, created } = await registerMarketplaceMcp(
            spec,
            item.displayName,
            rt.configStore,
            confirm
          );
          marketIndex.itemChanged(item);
          await rt.loomCore?.sourceChanged?.("plugin");
          if (created) await closeAllLiveSessions(rt, { preserveActiveTurns: true });
          const missing =
            spec.kind === "mcp_stdio" ? spec.envKeys?.filter((key) => !server.env?.[key]) : undefined;
          const authProbe: PluginAuthProbeResult = !server.enabled
            ? { pluginKey: item.id, state: "disabled", detail: "已登记该 MCP 服务，保留已有停用设置" }
            : missing?.length
              ? {
                  pluginKey: item.id,
                  state: "needs_config",
                  detail: `需要填写环境变量：${missing.join("、")}`,
                  missingConfigKeys: missing,
                }
              : await probePluginAuthState({
                  pluginKey: item.id,
                  targetKind: "mcp_oauth",
                  mcpServerId: server.id,
                  authOptional: spec.kind === "mcp_http" && spec.authRequired === false,
                }).catch(
                  (error): PluginAuthProbeResult => ({
                    pluginKey: item.id,
                    state: "error",
                    detail: String(error),
                  })
                );
          return { ok: true, installedMcpId: server.id, authProbe };
        }
        if (spec.kind === "cli_connector") {
          await confirm();
          const installed = await rt.configStore.installConnectorTemplate(spec.templateName, spec.pluginId);
          marketIndex.itemChanged(item);
          if (installed.created) await closeAllLiveSessions(rt, { preserveActiveTurns: true });
          const searchDirs = rt.cliAgentInstaller.getSearchDirs();
          let cliInstallError: string | undefined;
          if (spec.npmPackage) {
            const initialProbe = await probeLocalCliCommand(
              spec.command,
              spec.versionArgs,
              getCliPluginSearchDirs(spec.command, searchDirs)
            );
            if (!initialProbe.installed) {
              const npmRes = await installManagedNpmCliPackage(spec.npmPackage);
              if (!npmRes.ok) cliInstallError = npmRes.error;
            }
          } else if (spec.pluginId === LIBREOFFICE_PLUGIN_ID) {
            const loRes = await installOfficialLibreOfficeCli(searchDirs, electronFetch);
            if (!loRes.ok) cliInstallError = loRes.error;
          }
          await rt.loomCore?.sourceChanged?.("plugin");
          const pluginKey = `veloom:${installed.installedPluginId}`;
          const authProbe = await probePluginAuthState({ pluginKey, targetKind: "cli" }).catch(
            (error): PluginAuthProbeResult => ({ pluginKey, state: "needs_config", detail: String(error) })
          );
          if (cliInstallError && authProbe.state === "needs_config") {
            authProbe.detail = `${authProbe.detail ?? `本机未找到 ${spec.command}`}（自动安装失败：${cliInstallError}）`;
          }
          return { ok: true, installedPluginId: installed.installedPluginId, authProbe };
        }
        if (spec.kind === "codex_plugin" || spec.kind === "agy_plugin") {
          const codex = spec.kind === "codex_plugin";
          await officialPluginAction(
            codex ? "codex" : "antigravity",
            codex ? "add" : "install",
            codex ? spec.pluginId : spec.target,
            confirm
          );
          marketIndex.itemChanged(item);
          await rt.loomCore?.sourceChanged?.("plugin");
          await closeAllLiveSessions(rt, { preserveActiveTurns: true });
          syncProviderAfterLifecycleChange(rt, codex ? "codex" : "antigravity", {
            closeIdleSessions: false,
            warm: true,
          });
          const authProbe = await probePluginAuthState({
            pluginKey: item.id,
            targetKind: codex ? "codex_plugin" : "agy_plugin",
          }).catch(
            (error): PluginAuthProbeResult => ({ pluginKey: item.id, state: "error", detail: String(error) })
          );
          return { ok: true, authProbe };
        }
        if (spec.kind === "local_dir" && source.kind === "custom_json" && source.url) {
          const directory = await resolveMarketplaceLocalDirectory(source.url, spec.dirPath);
          await confirm();
          const imported = await rt.configStore.importSmartPluginFromDir(directory, directory);
          marketIndex.itemChanged(item);
          await rt.loomCore?.sourceChanged?.("plugin");
          await closeAllLiveSessions(rt, { preserveActiveTurns: true });
          return {
            ok: true,
            installedPluginId: imported.importedPluginId,
            authProbe: { pluginKey: item.id, state: "ready", detail: "已导入并启用" },
          };
        }
        if (spec.kind === "repo_plugin") {
          await confirm();
          const installed = await rt.configStore.installRepoPlugin(spec, electronFetch);
          marketIndex.itemChanged(item);
          if (installed.created || installed.enabledChanged) {
            await closeAllLiveSessions(rt, { preserveActiveTurns: true });
          }
          await rt.loomCore?.sourceChanged?.("plugin");
          const pluginKey = `veloom:${installed.installedPluginId}`;
          const authProbe = await probePluginAuthState({ pluginKey, targetKind: "cli" }).catch(
            (e): PluginAuthProbeResult => ({ pluginKey, state: "error", detail: String(e) })
          );
          return { ok: true, installedPluginId: installed.installedPluginId, authProbe };
        }
        if (spec.kind === "speech_runtime") {
          const res = await rt.speechService.install();
          return { ok: res.ok, error: res.error };
        }
        return { ok: false, error: spec.kind === "manual" ? spec.reason : "不支持此安装方式" };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  );

  handle(
    "veloom:ext:uninstallExternalPlugin",
    async (
      _e,
      input: {
        sourceKind: MarketplaceSourceKind;
        pluginId: string;
        installedMcpId?: string;
        installedPluginId?: string;
      }
    ) => {
      try {
        if (input.installedMcpId) {
          const found = (await rt.configStore.listMcpServers()).some(
            (server) => server.id === input.installedMcpId && server.source === "user"
          );
          if (!found) throw new Error("不存在此用户登记的 MCP 服务");
          await rt.configStore.deleteMcpServer(input.installedMcpId);
          marketIndex.registrationChanged("installedMcpId", input.installedMcpId);
        } else if (input.installedPluginId) {
          await rt.configStore.deleteUserPlugin(input.installedPluginId);
          marketIndex.registrationChanged("installedPluginId", input.installedPluginId);
        } else {
          const item = marketIndex.externalPlugin(input.sourceKind, input.pluginId);
          const codex = input.sourceKind === "codex";
          await officialPluginAction(
            codex ? "codex" : "antigravity",
            codex ? "remove" : "uninstall",
            input.pluginId,
            async () => {
              marketIndex.externalPlugin(input.sourceKind, input.pluginId);
            }
          );
          marketIndex.itemChanged(item);
          await rt.loomCore?.sourceChanged?.("plugin");
          await revokeExtensionConnections(rt);
          syncProviderAfterLifecycleChange(rt, codex ? "codex" : "antigravity", {
            closeIdleSessions: false,
            warm: true,
          });
          return { ok: true };
        }
        await rt.loomCore?.sourceChanged?.("plugin");
        await revokeExtensionConnections(rt);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  );

  handle(
    "veloom:ext:toggleExternalPlugin",
    async (_e, input: { sourceKind: "codex" | "antigravity"; pluginId: string; enabled: boolean }) => {
      try {
        if (input.sourceKind !== "antigravity")
          return { ok: false, error: "Codex CLI 暂不支持单独停用，请通过卸载或安装管理" };
        const item = marketIndex.externalPlugin(input.sourceKind, input.pluginId);
        await officialPluginAction(
          input.sourceKind,
          input.enabled ? "enable" : "disable",
          input.pluginId,
          async () => {
            marketIndex.externalPlugin(input.sourceKind, input.pluginId);
          }
        );
        marketIndex.itemChanged(item);
        await rt.loomCore?.sourceChanged?.("plugin");
        if (input.enabled) await closeAllLiveSessions(rt, { preserveActiveTurns: true });
        else await revokeExtensionConnections(rt);
        syncProviderAfterLifecycleChange(rt, input.sourceKind, { closeIdleSessions: false, warm: true });
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  );

  registerPluginConnectorAuthIpc(rt, handle, idArg, probePluginAuthState);
}
