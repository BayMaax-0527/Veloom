import { join } from "node:path";
import { MASKED_SECRET, maskCalendarFeedForIpc } from "@veloom/config-store";
import { app, BrowserWindow, dialog, shell } from "electron";
import type { z } from "zod";
import { buildCalendarIcs } from "@veloom/shared/CalendarIcsBuilder.js";
import {
  hasSameMailCredentialBinding,
  normalizeMailConnection,
  type MailOAuthLoginInput,
} from "@veloom/shared/OfficeConnectorTypes.js";
import type {
  CalendarFeedUpsertInput,
  MailAccountUpsertInput,
  PluginAuthProbeResult,
  PluginAuthWindowOpenInput,
} from "@veloom/shared";
import { calendarBinding, readCalendar } from "./CoreCalendar.js";
import { listMacCalendars } from "./CoreCalendarMac.js";
import { exportFolder, writeExportBinary } from "./CoreExportFiles.js";
import { testMailConnection } from "./MailClient.js";
import { runMailBrowserOAuthFlow } from "./MailOAuth.js";
import { importLocalGithubCliTokenToMcp } from "./PluginBrowserAuthHelpers.js";
import { probePluginSettingOptions } from "./PluginOptionProbe.js";
import {
  buildCliSpawnEnv,
  electronFetch,
  type MainRuntime,
  probeLocalCliCommand,
  revokeExtensionConnections,
  sendEvent,
} from "./MainRuntime.js";
import type { createScopedIpcRegistrar } from "./SecureIpc.js";
import { withLoomiPopupModalGuard } from "./SurfaceGovernance.js";

export function registerPluginConnectorAuthIpc(
  rt: MainRuntime,
  handle: ReturnType<typeof createScopedIpcRegistrar>,
  idArg: z.ZodTuple<[z.ZodString], null>,
  probePluginAuthState: (input: {
    pluginKey: string;
    targetKind: "mcp_oauth" | "codex_plugin" | "agy_plugin" | "cli";
    mcpServerId?: string;
    mcpUrl?: string;
    authOptional?: boolean;
    cliCommand?: string;
    cliVersionArgs?: string[];
    cliProfile?: string;
  }) => Promise<PluginAuthProbeResult>
): void {
  const fallbackAuthFlows = new Map<string, AbortController>();
  app?.once?.("before-quit", () => {
    for (const flow of [...fallbackAuthFlows.values()]) {
      try {
        flow.abort(new Error("应用正在退出"));
      } catch {
        // ignore
      }
    }
    fallbackAuthFlows.clear();
  });

  const acquireSingleFlightFlow = (
    flowKey: string,
    replaceReason: string
  ): {
    flow: AbortController;
    release: () => void;
  } => {
    if (rt.pluginAuthManager) {
      const flow = rt.pluginAuthManager.beginExternalFlow(flowKey, replaceReason);
      return {
        flow,
        release: () => rt.pluginAuthManager?.endExternalFlow(flowKey, flow),
      };
    }
    const prior = fallbackAuthFlows.get(flowKey);
    if (prior) {
      fallbackAuthFlows.delete(flowKey);
      try {
        prior.abort(new Error(replaceReason));
      } catch {
        // ignore
      }
    }
    const flow = new AbortController();
    fallbackAuthFlows.set(flowKey, flow);
    return {
      flow,
      release: () => {
        if (fallbackAuthFlows.get(flowKey) === flow) fallbackAuthFlows.delete(flowKey);
        if (!flow.signal.aborted) flow.abort(new Error("登录流程已结束"));
      },
    };
  };

  handle(
    "veloom:ext:probePluginAuth",
    (
      _e,
      input: {
        pluginKey: string;
        targetKind: "mcp_oauth" | "codex_plugin" | "agy_plugin" | "cli";
        mcpServerId?: string;
        mcpUrl?: string;
        cliCommand?: string;
        cliVersionArgs?: string[];
        cliProfile?: string;
      }
    ) => probePluginAuthState(input)
  );

  handle("veloom:ext:openPluginAuthWindow", async (_e, input: PluginAuthWindowOpenInput) => {
    try {
      if (!rt.pluginAuthManager) throw new Error("登录授权管理器尚未就绪");
      const browserInput: PluginAuthWindowOpenInput = {
        ...input,
        openExternal: input.openExternal ?? true,
      };
      const res =
        browserInput.targetKind !== "mcp_oauth"
          ? await rt.pluginAuthManager.openLoginAndMonitor(browserInput)
          : await (async () => {
              if (!browserInput.mcpServerId) throw new Error("请先登记需要授权的 HTTP MCP 服务");
              const binding = await rt.configStore.getMcpAuthBinding(browserInput.mcpServerId);
              return rt.pluginAuthManager!.openLoginAndMonitor(
                { ...browserInput, mcpUrl: binding.url },
                binding
              );
            })();
      await rt.loomCore?.sourceChanged?.("plugin");
      return res;
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  handle("veloom:ext:importLocalCliTokenToMcp", async (_e, mcpServerId: string) => {
    const { flow, release } = acquireSingleFlightFlow(
      `gh-cli:${mcpServerId}`,
      "已重新发起 GitHub CLI 登录导入"
    );
    try {
      const pluginKey = `mcp:${mcpServerId}`;
      const res = await importLocalGithubCliTokenToMcp({
        mcpServerId,
        signal: flow.signal,
        listMcpServersWithAuth: () => rt.configStore.listMcpServersWithAuth(),
        upsertMcpServer: (srv) => rt.configStore.upsertMcpServer(srv),
        probeLocalCli: (cmd, verArgs, dirs) =>
          probeLocalCliCommand(cmd, verArgs, dirs ?? rt.cliAgentInstaller.getSearchDirs()),
        getSearchDirs: () => rt.cliAgentInstaller.getSearchDirs(),
        buildSpawnEnv: (dirs) => ({
          ...process.env,
          ...buildCliSpawnEnv(null, dirs ?? rt.cliAgentInstaller.getSearchDirs()),
        }),
        probeMcpAuth: (id) =>
          probePluginAuthState({
            pluginKey: `mcp:${id}`,
            targetKind: "mcp_oauth",
            mcpServerId: id,
          }),
        onRevokeConnections: () => revokeExtensionConnections(rt),
        onDeviceCode: (code, url) => {
          sendEvent(rt, {
            type: "plugin_auth_changed",
            result: {
              pluginKey,
              state: "needs_login",
              deviceCode: code,
              authUrl: url,
              detail: `已在默认浏览器打开 GitHub 授权页，请输入设备校验码：${code}`,
            },
          });
        },
      });
      if (res.authProbe) {
        sendEvent(rt, { type: "plugin_auth_changed", result: res.authProbe });
      }
      await rt.loomCore?.sourceChanged?.("plugin");
      return res;
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      release();
    }
  });

  handle(
    "veloom:ext:clearMcpAuthToken",
    async (_e, mcpServerId: string) => {
      await rt.configStore.clearMcpAuthToken(mcpServerId);
      await rt.loomCore?.sourceChanged?.("plugin");
      await revokeExtensionConnections(rt);
      return { ok: true };
    },
    { argsSchema: idArg }
  );

  handle("veloom:ext:listMailAccounts", () => rt.configStore.listMailAccounts());
  handle("veloom:ext:upsertMailAccount", (_e, input: MailAccountUpsertInput) => {
    // Strip main-process-owned OAuth token & capability fields from renderer requests.
    const {
      oauthAccessToken: _at,
      oauthRefreshToken: _rt,
      oauthExpiresAt: _exp,
      oauthScopes: _sc,
      oauthNeedsReauth: _re,
      capabilities: _cap,
      ...safeInput
    } = input;
    return rt.configStore.upsertMailAccount(safeInput).then(async (result) => {
      await rt.loomCore.mailAccountChanged(result.id);
      return result;
    });
  });
  handle(
    "veloom:ext:deleteMailAccount",
    async (_e, id: string) => {
      await rt.configStore.deleteMailAccount(id);
      await rt.loomCore.mailAccountChanged(id);
      return { ok: true };
    },
    { argsSchema: idArg }
  );
  handle("veloom:ext:testMailAccount", async (_e, input: MailAccountUpsertInput) => {
    const stored = input.id ? await rt.configStore.listMailAccountsWithSecrets() : [];
    const matchedStored = input.id
      ? stored.find((item) => item.id === input.id && hasSameMailCredentialBinding(item, input))
      : undefined;
    const isOAuth =
      input.authType === "xoauth2" || (input.authType === undefined && matchedStored?.authType === "xoauth2");

    if (isOAuth) {
      try {
        let oauthAccount = matchedStored
          ? await rt.mailOAuth.ensureFreshAccount(matchedStored)
          : {
              id: input.id || "test",
              name: input.name || input.email,
              preset: input.preset,
              ...normalizeMailConnection(input),
              authType: "xoauth2" as const,
              oauthAccessToken: input.oauthAccessToken?.trim() || "",
              oauthProvider: input.oauthProvider,
              oauthClientId: input.oauthClientId,
              password: "",
              hasPassword: Boolean(input.oauthAccessToken?.trim()),
              enabled: input.enabled,
            };
        if (input.oauthAccessToken?.trim()) {
          oauthAccount = { ...oauthAccount, oauthAccessToken: input.oauthAccessToken.trim() };
        }
        if (!oauthAccount.oauthAccessToken?.trim()) {
          return {
            ok: false,
            imapOk: false,
            sentOk: false,
            smtpOk: false,
            authMode: "xoauth2" as const,
            error: "当前 OAuth 邮箱缺少有效访问令牌，请重新通过浏览器登录授权",
          };
        }
        const res = await testMailConnection(oauthAccount);
        if (matchedStored) {
          await rt.configStore.updateMailAccountStatus(matchedStored.id, {
            capabilities: res.capabilities,
            lastError: res.ok ? null : (res.error ?? null),
          });
        }
        return res;
      } catch (err) {
        return {
          ok: false,
          imapOk: false,
          sentOk: false,
          smtpOk: false,
          authMode: "xoauth2" as const,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    const password = input.password?.trim() || matchedStored?.password || "";
    if (!password) {
      return {
        ok: false,
        imapOk: false,
        sentOk: false,
        smtpOk: false,
        authMode: "password" as const,
        error: "请为当前邮箱账号和服务器填写应用专用密码或授权码",
      };
    }
    const res = await testMailConnection({
      id: input.id || "test",
      name: input.name || input.email,
      preset: input.preset,
      ...normalizeMailConnection(input),
      authType: "password",
      password,
      hasPassword: Boolean(password),
      enabled: input.enabled,
    });
    if (matchedStored) {
      await rt.configStore.updateMailAccountStatus(matchedStored.id, {
        capabilities: res.capabilities,
        lastError: res.ok ? null : (res.error ?? null),
      });
    }
    return res;
  });

  handle("veloom:ext:startMailOAuthLogin", async (_e, input: MailOAuthLoginInput) => {
    const { flow: authFlow, release } = acquireSingleFlightFlow(
      `mail-oauth:${input.preset}`,
      "已重新发起邮箱浏览器授权登录"
    );
    try {
      const flow = await runMailBrowserOAuthFlow({
        input,
        openExternal: (url) => shell.openExternal(url),
        fetchImpl: electronFetch,
        signal: authFlow.signal,
      });
      const existingAccounts = await rt.configStore.listMailAccounts();
      const matchedExistingId =
        input.accountId?.trim() ||
        existingAccounts.find(
          (a) =>
            a.preset === flow.spec.preset &&
            a.email.trim().toLowerCase() === flow.tokens.email.trim().toLowerCase()
        )?.id;
      const readOnlyRequested = input.includeSmtp === false;
      const candidate = {
        id: matchedExistingId || "oauth-probe",
        name: input.name?.trim() || flow.tokens.email,
        preset: flow.spec.preset,
        email: flow.tokens.email,
        username: flow.tokens.email,
        imapHost: flow.spec.imapHost,
        imapPort: flow.spec.imapPort,
        imapTls: flow.spec.imapTls,
        smtpHost: readOnlyRequested ? "" : flow.spec.smtpHost,
        smtpPort: flow.spec.smtpPort,
        smtpTls: flow.spec.smtpTls,
        authType: "xoauth2" as const,
        oauthProvider: flow.provider,
        oauthClientId: flow.clientId,
        oauthScopes: flow.tokens.scopes,
        oauthExpiresAt: flow.tokens.expiresAt,
        oauthAccessToken: flow.tokens.accessToken,
        oauthRefreshToken: flow.tokens.refreshToken,
        password: "",
        hasPassword: true,
        enabled: true,
        domainScope: input.domainScope === "personal" ? ("personal" as const) : ("work" as const),
      };
      const rawTestResult = await testMailConnection(candidate);
      const testResult = readOnlyRequested
        ? {
            ...rawTestResult,
            smtpOk: false,
            smtpRestrictedReason: "已按设置仅申请收发箱只读权限",
            capabilities: {
              inbox: rawTestResult.imapOk,
              sent: Boolean(rawTestResult.sentOk),
              smtp: false,
              smtpRestrictedReason: "已按设置仅申请收发箱只读权限",
            },
          }
        : rawTestResult;
      if (!testResult.imapOk) {
        return {
          ok: false,
          testResult,
          error:
            testResult.error ||
            "浏览器授权已返回，但 IMAP 收件箱核验未通过，未保存该账号授权。请检查邮箱是否开启 IMAP 服务。",
        };
      }
      const saved = await rt.configStore.upsertMailAccount({
        id: matchedExistingId,
        name: candidate.name,
        preset: candidate.preset,
        email: candidate.email,
        username: candidate.username,
        imapHost: candidate.imapHost,
        imapPort: candidate.imapPort,
        imapTls: candidate.imapTls,
        smtpHost: flow.spec.smtpHost,
        smtpPort: candidate.smtpPort,
        smtpTls: candidate.smtpTls,
        authType: "xoauth2",
        oauthProvider: candidate.oauthProvider,
        oauthClientId: candidate.oauthClientId,
        oauthScopes: candidate.oauthScopes,
        oauthExpiresAt: candidate.oauthExpiresAt,
        oauthAccessToken: candidate.oauthAccessToken,
        oauthRefreshToken: candidate.oauthRefreshToken,
        oauthNeedsReauth: false,
        capabilities: testResult.capabilities,
        enabled: true,
        domainScope: candidate.domainScope,
      });
      await rt.loomCore.mailAccountChanged(saved.id);
      return { ok: true, account: saved, testResult };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      release();
    }
  });

  handle(
    "veloom:ext:revokeMailOAuth",
    async (_e, id: string) => {
      await rt.configStore.updateMailOAuthTokens(id, {
        oauthAccessToken: null,
        oauthRefreshToken: null,
        oauthExpiresAt: null,
        oauthNeedsReauth: true,
        lastError: "已撤回邮箱浏览器授权，请重新登录",
      });
      await rt.loomCore.mailAccountChanged(id);
      return { ok: true };
    },
    { argsSchema: idArg }
  );

  handle("veloom:ext:listCalendarFeeds", () => rt.configStore.listCalendarFeedsPublic());
  handle("veloom:ext:upsertCalendarFeed", (_e, input: CalendarFeedUpsertInput) =>
    rt.configStore.upsertCalendarFeed(input).then(async (item) => {
      await rt.loomCore.sourceChanged("calendar", item.id);
      return maskCalendarFeedForIpc(item);
    })
  );
  handle(
    "veloom:ext:deleteCalendarFeed",
    async (_e, id: string) => {
      await rt.configStore.deleteCalendarFeed(id);
      await rt.loomCore.sourceChanged("calendar", id);
      return { ok: true };
    },
    { argsSchema: idArg }
  );
  handle("veloom:ext:pickCalendarIcsFile", async () => {
    const parent = rt.mainWindow && !rt.mainWindow.isDestroyed() ? rt.mainWindow : undefined;
    const dialogOpts: Electron.OpenDialogOptions = {
      title: "选择本地日历 (.ics) 文件",
      properties: ["openFile"],
      filters: [{ name: "iCalendar (.ics)", extensions: ["ics"] }],
    };
    const result = parent
      ? await dialog.showOpenDialog(parent, dialogOpts)
      : await dialog.showOpenDialog(dialogOpts);
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0] ?? null;
  });
  handle("veloom:ext:testCalendarFeed", async (_e, input: CalendarFeedUpsertInput) => {
    try {
      let resolvedLocation = input.location.trim();
      if (input.sourceKind === "ics_url" && resolvedLocation === MASKED_SECRET) {
        const saved = input.id?.trim()
          ? (await rt.configStore.listCalendarFeeds()).find(
              (item) => item.id === input.id!.trim() && item.sourceKind === "ics_url"
            )
          : undefined;
        if (!saved?.location) {
          throw new Error("私有日历订阅地址凭据不可用，请重新填写");
        }
        resolvedLocation = saved.location;
      }
      const feed = {
        id: input.id?.trim() || "cal-test",
        name: input.name.trim() || "日程测试",
        sourceKind: input.sourceKind,
        location: resolvedLocation,
        ...(input.calendarIdentifier?.trim() ? { calendarIdentifier: input.calendarIdentifier.trim() } : {}),
        ...(input.sourceTitle?.trim() ? { sourceTitle: input.sourceTitle.trim() } : {}),
        ...(input.sourceIdentifier?.trim() ? { sourceIdentifier: input.sourceIdentifier.trim() } : {}),
        ...(input.allowsWrite !== undefined ? { allowsWrite: input.allowsWrite } : {}),
        enabled: true,
        domainScope: input.domainScope === "personal" ? ("personal" as const) : ("work" as const),
      };
      const binding = calendarBinding(feed, "details");
      const signal = AbortSignal.timeout(12_000);
      let eventCount = 0;
      const sampleTitles: string[] = [];
      for await (const page of readCalendar(feed, binding, new Date().toISOString(), signal, [])) {
        eventCount += page.items.length;
        for (const item of page.items) {
          if (sampleTitles.length < 3 && item.title && item.title !== "日程已取消") {
            sampleTitles.push(item.title);
          }
        }
        if (!page.next || eventCount >= 64) break;
      }
      let migratedCalendarIdentifier: string | undefined;
      let sourceTitle: string | undefined = feed.sourceTitle;
      let sourceIdentifier: string | undefined = feed.sourceIdentifier;
      let allowsWrite: boolean | undefined = feed.allowsWrite;
      if (feed.sourceKind === "macos_calendar" && !feed.calendarIdentifier && process.platform === "darwin") {
        const listed = await listMacCalendars(AbortSignal.timeout(8_000));
        if (listed.ok) {
          const matches = listed.calendars.filter(
            (c) =>
              c.title === feed.location &&
              (!feed.sourceIdentifier || c.sourceIdentifier === feed.sourceIdentifier) &&
              (!feed.sourceTitle || c.sourceTitle === feed.sourceTitle)
          );
          if (matches.length === 1) {
            migratedCalendarIdentifier = matches[0].calendarIdentifier;
            sourceTitle = matches[0].sourceTitle;
            sourceIdentifier = matches[0].sourceIdentifier;
            allowsWrite = matches[0].allowsContentModifications;
            if (input.id?.trim()) {
              await rt.configStore
                .updateCalendarFeedStatus(input.id.trim(), {
                  calendarIdentifier: migratedCalendarIdentifier,
                  sourceTitle,
                  sourceIdentifier,
                  allowsWrite,
                  lastError: null,
                })
                .catch(() => {});
            }
          }
        }
      }
      return {
        ok: true,
        eventCount,
        sampleTitles,
        ...(migratedCalendarIdentifier ? { migratedCalendarIdentifier } : {}),
        ...(sourceTitle ? { sourceTitle } : {}),
        ...(sourceIdentifier ? { sourceIdentifier } : {}),
        ...(allowsWrite !== undefined ? { allowsWrite } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  handle("veloom:ext:listMacCalendars", async () => listMacCalendars(AbortSignal.timeout(10_000)));

  handle(
    "veloom:ext:probePluginSettingOptions",
    async (
      _e,
      request: import("@veloom/shared/PluginMarketplaceTypes.js").PluginSettingOptionProbeRequest
    ) => {
      const plugins = await rt.configStore.listPlugins();
      const plugin = plugins.find((p) => p.id === request.pluginId);
      if (!plugin) {
        return { ok: false, items: [], manualFallbackRecommended: true, error: "未找到指定的已安装插件" };
      }
      return probePluginSettingOptions({
        host: {
          dataDir: rt.dataDir,
          bundledPluginsDir: rt.bundledPluginsDir,
          cachedPreferences: rt.cachedPreferences,
          configStore: rt.configStore,
        },
        plugin,
        request,
        signal: rt.extensionConnections.signal,
      });
    }
  );

  handle(
    "veloom:ext:exportCalendarIcs",
    async (event, input: import("@veloom/shared/CalendarIcsBuilder.js").CalendarIcsEventInput) => {
      try {
        const built = buildCalendarIcs(input);
        const parent = BrowserWindow.fromWebContents(event.sender) ?? undefined;
        const dialogOpts: Electron.OpenDialogOptions = {
          title: "选择保存日程 (.ics) 的文件夹",
          properties: ["openDirectory", "createDirectory"],
        };
        const picked = await withLoomiPopupModalGuard(rt, event.sender, () =>
          parent ? dialog.showOpenDialog(parent, dialogOpts) : dialog.showOpenDialog(dialogOpts)
        );
        if (picked.canceled || picked.filePaths.length === 0) {
          return { ok: false, canceled: true };
        }
        const dir = await exportFolder(picked.filePaths[0]);
        const res = await writeExportBinary(
          dir,
          {
            title: input.title || "日程",
            ext: ".ics",
            bytes: Buffer.from(built.ics, "utf8"),
            includePrefix: false,
          },
          () => !rt.isQuitting,
          async (origin) => {
            await rt.loomCore?.recordExportOrigin?.(origin);
          }
        );
        if (res.status !== "written") {
          return { ok: false, error: `导出日程文件失败（${res.issue}），请核对目标目录权限` };
        }
        return {
          ok: true,
          path: join(dir.folder, res.file),
          fileName: res.file,
          uid: built.uid,
          bytes: res.bytes,
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    { scope: "all-windows" }
  );
}
