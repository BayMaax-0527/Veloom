import { basename, resolve } from "node:path";
import type { ActionMaterial } from "../../../packages/context-loom/src/lite/ActionMaterial.js";
import type { CoreSelection } from "@veloom/shared/LoomCoreTypes.js";
import type { CalendarFeedConfig, MailAccountConfig } from "@veloom/shared/OfficeConnectorTypes.js";
import type {
  McpServerConfig,
  PluginDispatchActionSpec,
  PluginManifest,
} from "@veloom/shared/PluginMarketplaceTypes.js";
import type { SkillInfo } from "@veloom/shared/Types.js";
import type { McpReadServer } from "../../../packages/config-store/src/StoreMcp.js";
import {
  check,
  key,
  requireItem,
  type Authorization,
  type Binding,
} from "../../../packages/context-loom/src/core/Contracts.js";
import {
  checkDeliveryAccess,
  safeLine,
  type DeliveryMaterial,
} from "../../../packages/context-loom/src/core/DeliveryPrimitives.js";
import { calendarWriteRoute, preflightMacCalendarWrite, type MacJxaRunner } from "./CoreCalendarWriteMac.js";
import { trustedSource } from "./CoreConnectorCli.js";
import { autoDetectedLocalCliPlugins } from "./CoreConnectors.js";
import type { MailAttachment } from "./CoreDeliveryAttachments.js";
import {
  fileRoute,
  signedFile,
  verifyCapture,
  verifyFileSource,
  type DeliveryProject,
  type FileContext,
} from "./CoreDeliveryFile.js";
import { mailRoute, verifyMailSource } from "./CoreDeliveryMail.js";
import { cliDispatchRoute, mcpDispatchRoute } from "./CoreDeliveryPlugin.js";
import { mailBinding } from "./CoreMail.js";

export type DeliveryRuntime = {
  dataDir: string;
  bundledPluginsDir?: string;
  cachedPreferences?: { runtimeEnv?: { customVars?: Record<string, string> } };
  mailOAuth?: {
    ensureFreshAccount(
      account: MailAccountConfig,
      options?: { forceRefresh?: boolean; signal?: AbortSignal }
    ): Promise<MailAccountConfig>;
  };
  configStore: {
    listMailAccountsWithSecrets(): Promise<MailAccountConfig[]>;
    listCalendarFeeds?(): Promise<CalendarFeedConfig[]>;
    listPlugins?(): Promise<PluginManifest[]>;
    listMcpServers?(): Promise<McpServerConfig[]>;
    listSkills?(projectPath?: string): Promise<SkillInfo[]>;
    listMcpServersWithSecrets?(): Promise<McpReadServer[]>;
  };
};

export type DeliveryAccess = {
  enabled: boolean;
  auth: Authorization;
  options: { projects: DeliveryProject[]; selection: CoreSelection & { officeProjectIds?: string[] } };
  excludedRoot: string;
  exportOrigins?: ReadonlySet<string>;
  protectedFilePatterns?: string[];
};

const noGrant = "授权已改变，请重新核实来源和预览";
const stale = "预览、内容或执行目标已变化，请重新审阅";

export function deliveryFileContext(access: DeliveryAccess, binding: Binding): FileContext {
  const project = requireItem(
    access.options.projects.find((p) => p.id === binding.account),
    noGrant
  );
  const office = !!access.options.selection.officeProjectIds?.includes(project.id);
  check(
    binding.category === "workspace" &&
      access.options.selection.projectIds.includes(project.id) &&
      safeLine(project.path),
    noGrant
  );
  return {
    binding,
    project: { ...project },
    office,
    excludedRoot: access.excludedRoot,
    exportOrigins: access.exportOrigins,
    protectedFilePatterns: access.protectedFilePatterns,
  };
}

export function selectedBinding(access: DeliveryAccess, source: string) {
  return requireItem(
    access.auth.bindings.find((b) => b.source === source),
    noGrant
  );
}

export async function reviewedFiles(access: DeliveryAccess, m: ActionMaterial): Promise<MailAttachment[]> {
  const files: MailAttachment[] = [];
  for (const ref of m.attachments ?? []) {
    check(m.refs.includes(ref), noGrant);
    const ctx = deliveryFileContext(access, selectedBinding(access, ref.source));
    await verifyFileSource(ctx, ref);
    const { bytes } = await signedFile(ctx, ref);
    files.push({ name: basename(ref.locator), bytes });
  }
  return files;
}

export function remote(accounts: MailAccountConfig[], access: DeliveryAccess, binding: Binding) {
  const kind = binding.category;
  check(kind === "mail" || kind === "sent", noGrant);
  const matches = accounts.filter(
    (a) =>
      a.enabled &&
      access.options.selection.mailIds.includes(a.id) &&
      mailBinding(a, kind).source === binding.source
  );
  check(matches.length === 1, "无法确认唯一的原邮箱");
  return { ...matches[0] };
}

export async function resolveMailAccountForDelivery(
  rt: DeliveryRuntime,
  accounts: MailAccountConfig[],
  access: DeliveryAccess,
  binding: Binding,
  signal: AbortSignal
): Promise<MailAccountConfig> {
  const base = remote(accounts, access, binding);
  if (base.authType !== "xoauth2" || !rt.mailOAuth) return base;
  const refreshed = await rt.mailOAuth.ensureFreshAccount(base, { signal });
  const kind = binding.category === "sent" ? "sent" : "mail";
  check(
    refreshed.enabled &&
      !refreshed.oauthNeedsReauth &&
      refreshed.email.trim().toLowerCase() === base.email.trim().toLowerCase() &&
      mailBinding(refreshed, kind).source === binding.source,
    "邮箱令牌轮换后身份或权限校验未通过，已停止执行"
  );
  return refreshed;
}

export async function routeDeliveryTarget(params: {
  rt: DeliveryRuntime;
  scope: (signal: AbortSignal, revision?: number) => Promise<DeliveryAccess>;
  m: DeliveryMaterial;
  signal: AbortSignal;
  checkSources?: boolean;
  calendarRunner?: MacJxaRunner;
}) {
  const { rt, scope, m, signal, checkSources = false, calendarRunner } = params;
  const access = await scope(signal, m.grant);
  const sources = [m.source, ...m.refs.map((r) => r.source)];
  if (m.mail) sources.push(m.mail.sentSource);
  if (m.standaloneMail) sources.push(m.standaloneMail.sentSource);
  checkDeliveryAccess(access.auth, sources);
  const binding = selectedBinding(access, m.source);
  const mail =
    m.refs.some((r) => ["mail", "sent"].includes(selectedBinding(access, r.source).category)) ||
    Boolean(m.standaloneMail);
  const accounts = mail ? await rt.configStore.listMailAccountsWithSecrets() : [];
  signal.throwIfAborted();
  for (const source of new Set(sources)) {
    const b = selectedBinding(access, source);
    if (b.category === "capture") check(access.options.selection.captures, noGrant);
    if (b.category === "workspace") deliveryFileContext(access, b);
    if (b.category === "mail" || b.category === "sent") remote(accounts, access, b);
    if (b.category === "calendar") check(access.options.selection.calendarIds?.includes(b.account), noGrant);
    if (b.category === "chat")
      check(
        Boolean(access.options.selection.chatIds?.includes(b.account)) ||
          Boolean(access.options.selection.autoProjectChats),
        noGrant
      );
    if (b.category === "cli" || b.category === "mcp") {
      check(
        access.options.selection.connectors?.some((g) => g.kind === b.category && g.instance === b.resource),
        noGrant
      );
    }
  }
  if (checkSources) {
    for (const source of new Set(m.refs.map((ref) => ref.source))) {
      checkDeliveryAccess((await scope(signal, m.grant)).auth, sources);
      const b = selectedBinding(access, source);
      const refs = m.refs.filter((ref) => ref.source === source);
      switch (b.category) {
        case "mail":
        case "sent":
          await verifyMailSource(
            await resolveMailAccountForDelivery(rt, accounts, access, b, signal),
            b,
            refs,
            m,
            signal
          );
          break;
        case "workspace":
          for (const ref of refs) await verifyFileSource(deliveryFileContext(access, b), ref);
          break;
        case "capture":
          for (const ref of refs) verifyCapture(rt.dataDir, b, ref);
          break;
        case "calendar":
        case "chat":
        case "cli":
        case "mcp":
          check(
            refs.every((ref) => ref.source === b.source && !!ref.version),
            "引用来源核验信息不完整"
          );
          break;
        default:
          throw new Error("该来源尚不支持执行前核验");
      }
      signal.throwIfAborted();
    }
  }
  if (m.kind === "patch") {
    const ctx = deliveryFileContext(access, binding);
    if (!checkSources) await verifyFileSource(ctx, m.refs[0]);
    return {
      kind: "patch" as const,
      route: await fileRoute(ctx, m.refs[0]),
      ctx,
      target: resolve(ctx.project.path, m.target),
    };
  }
  if (m.pluginDispatch) {
    if (m.pluginDispatch.kind === "cli") {
      const expectedInstance = "cli:" + key("cli", m.pluginDispatch.pluginId);
      check(
        binding.category === "cli" &&
          (binding.resource === expectedInstance || binding.resource === m.pluginDispatch.pluginId),
        noGrant
      );
      const allPlugins = (await rt.configStore.listPlugins?.()) ?? [];
      let plugin = allPlugins.find((p) => p.id === m.pluginDispatch!.pluginId && p.enabled);
      if (!plugin && rt.bundledPluginsDir && rt.configStore.listPlugins && rt.configStore.listMcpServers) {
        const autoPlugins = await autoDetectedLocalCliPlugins(
          {
            dataDir: rt.dataDir,
            bundledPluginsDir: rt.bundledPluginsDir,
            cachedPreferences: rt.cachedPreferences,
            configStore: {
              listPlugins: () => rt.configStore.listPlugins!(),
              listMcpServers: () => rt.configStore.listMcpServers!(),
              listSkills: rt.configStore.listSkills?.bind(rt.configStore),
            },
          },
          allPlugins
        ).catch(() => []);
        plugin = autoPlugins.find((p) => p.id === m.pluginDispatch!.pluginId);
      }
      const verifiedPlugin = requireItem(plugin, "目标 CLI 插件未启用");
      let trustedSpec: PluginDispatchActionSpec | undefined;
      if (rt.bundledPluginsDir && rt.configStore.listPlugins && rt.configStore.listMcpServers) {
        const trusted = await trustedSource(
          {
            dataDir: rt.dataDir,
            bundledPluginsDir: rt.bundledPluginsDir,
            cachedPreferences: rt.cachedPreferences,
            configStore: {
              listPlugins: () => rt.configStore.listPlugins!(),
              listMcpServers: () => rt.configStore.listMcpServers!(),
              listSkills: rt.configStore.listSkills?.bind(rt.configStore),
            },
          },
          verifiedPlugin
        );
        trustedSpec = requireItem(
          trusted.dispatchActions?.find((a) => a.actionName === m.pluginDispatch!.actionName),
          "目标外发动作未通过内置插件声明核验"
        );
      }
      return {
        kind: "cli-dispatch" as const,
        route: cliDispatchRoute(verifiedPlugin, m.pluginDispatch.actionName, {
          trustedSpec,
          params: m.pluginDispatch.params,
          draftText: m.body,
          account: binding.account,
          actorFingerprint: binding.fingerprint,
          identityKind: m.pluginDispatch.targetMeta?.identityKind,
        }),
        plugin: verifiedPlugin,
        trustedSpec,
        expectedAccount: binding.account,
        dispatch: m.pluginDispatch,
        target: m.target,
      };
    }
    check(binding.category === "mcp", noGrant);
    const servers = (await rt.configStore.listMcpServersWithSecrets?.()) ?? [];
    const server = requireItem(
      servers.find(
        (s) =>
          s.id === m.pluginDispatch!.pluginId &&
          s.enabled &&
          (binding.resource === "mcp:" + key("mcp", s.source, s.id) || binding.resource === s.id)
      ),
      "目标 MCP 服务未启用"
    );
    return {
      kind: "mcp-dispatch" as const,
      route: mcpDispatchRoute(server, m.pluginDispatch.actionName),
      server,
      dispatch: m.pluginDispatch,
      target: m.target,
    };
  }
  if (m.calendarWrite) {
    const feeds = (await rt.configStore.listCalendarFeeds?.()) ?? [];
    const feed = requireItem(
      feeds.find(
        (f) =>
          f.id === m.calendarWrite!.feedId &&
          f.enabled &&
          Boolean(access.options.selection.calendarIds?.includes(f.id))
      ),
      "目标系统日历未启用或未授权"
    );
    const route = calendarWriteRoute(feed, binding, Boolean(calendarRunner));
    if (checkSources) {
      await preflightMacCalendarWrite({
        feed,
        binding,
        target: m.calendarWrite,
        signal,
        runner: calendarRunner,
      });
    }
    return {
      kind: "calendar-write" as const,
      route,
      feed,
      binding,
      target: feed.name || m.target,
    };
  }
  const account = await resolveMailAccountForDelivery(rt, accounts, access, binding, signal);
  if (m.standaloneMail) {
    if (m.item.id.startsWith("mandate:")) check(account.email.toLowerCase() === m.from.toLowerCase(), stale);
    return {
      kind: "standalone-mail" as const,
      route: mailRoute(account, binding),
      account,
      binding,
      target: m.target,
    };
  }
  return { kind: "draft" as const, route: mailRoute(account, binding), account, binding, target: m.target };
}
