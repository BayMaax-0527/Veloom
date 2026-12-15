import type { z } from "zod";
import {
  hasSameMailCredentialBinding,
  normalizeMailConnection,
} from "../../../packages/shared/src/OfficeConnectorTypes.js";
import type {
  CalendarFeedUpsertInput,
  MailAccountUpsertInput,
  PluginAuthProbeResult,
  PluginAuthWindowOpenInput,
} from "../../../packages/shared/src/Types.js";
import { testMailConnection } from "./MailClient.js";
import { type MainRuntime, revokeExtensionConnections } from "./MainRuntime.js";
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
      if (!rt.pluginAuthManager) throw new Error("登录窗口管理器尚未就绪");
      const res =
        input.targetKind !== "mcp_oauth"
          ? await rt.pluginAuthManager.openLoginAndMonitor(input)
          : await (async () => {
              if (!input.mcpServerId) throw new Error("请先登记需要授权的 HTTP MCP 服务");
              const binding = await rt.configStore.getMcpAuthBinding(input.mcpServerId);
              return rt.pluginAuthManager!.openLoginAndMonitor({ ...input, mcpUrl: binding.url }, binding);
            })();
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
}
