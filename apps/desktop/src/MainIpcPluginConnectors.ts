import { dialog } from "electron";
import type { z } from "zod";
import {
  hasSameMailCredentialBinding,
  normalizeMailConnection,
} from "@veloom/shared/OfficeConnectorTypes.js";
import type {
  CalendarFeedUpsertInput,
  MailAccountUpsertInput,
  PluginAuthProbeResult,
  PluginAuthWindowOpenInput,
} from "@veloom/shared";
import { calendarBinding, readCalendar } from "./CoreCalendar.js";
import { testMailConnection } from "./MailClient.js";
import { importLocalGithubCliTokenToMcp } from "./PluginBrowserAuthHelpers.js";
import {
  buildCliSpawnEnv,
  type MainRuntime,
  probeLocalCliCommand,
  revokeExtensionConnections,
  sendEvent,
} from "./MainRuntime.js";
import type { createScopedIpcRegistrar } from "./SecureIpc.js";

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
    try {
      const pluginKey = `mcp:${mcpServerId}`;
      const res = await importLocalGithubCliTokenToMcp({
        mcpServerId,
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
  handle("veloom:ext:upsertMailAccount", (_e, input: MailAccountUpsertInput) =>
    rt.configStore.upsertMailAccount(input).then(async (result) => {
      await rt.loomCore.mailAccountChanged(result.id);
      return result;
    })
  );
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
    let password = input.password?.trim() || "";
    if (!password && input.id) {
      const stored = await rt.configStore.listMailAccountsWithSecrets();
      password =
        stored.find((item) => item.id === input.id && hasSameMailCredentialBinding(item, input))?.password ??
        "";
    }
    if (!password) {
      return {
        ok: false,
        imapOk: false,
        smtpOk: false,
        error: "请为当前邮箱账号和服务器填写应用专用密码或授权码",
      };
    }
    return testMailConnection({
      id: input.id || "test",
      name: input.name || input.email,
      preset: input.preset,
      ...normalizeMailConnection(input),
      password,
      hasPassword: Boolean(password),
      enabled: input.enabled,
    });
  });

  handle("veloom:ext:listCalendarFeeds", () => rt.configStore.listCalendarFeeds());
  handle("veloom:ext:upsertCalendarFeed", (_e, input: CalendarFeedUpsertInput) =>
    rt.configStore.upsertCalendarFeed(input).then(async (item) => {
      await rt.loomCore.sourceChanged("calendar", item.id);
      return item;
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
      const feed = {
        id: input.id?.trim() || "cal-test",
        name: input.name.trim() || "日程测试",
        sourceKind: input.sourceKind,
        location: input.location.trim(),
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
      return { ok: true, eventCount, sampleTitles };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });
}
