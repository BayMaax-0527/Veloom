import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { hash } from "@veloom/context-loom/core/Contracts";
import type {
  PluginManifest,
  PluginSettingFieldSpec,
  PluginSettingOptionItem,
  PluginSettingOptionProbeRequest,
  PluginSettingOptionProbeResult,
  PluginSettingOptionProbeSpec,
} from "@veloom/shared/PluginMarketplaceTypes.js";
import { sameCliCommandBasename } from "./CoreConnectorCli.js";
import { cliOutput, configuredValue, program, safeConnectorCustomEnv } from "./CoreConnectorProcess.js";
import { field, pathValue, payload } from "./CoreConnectorRows.js";
import { ConnectorIssue, ensure, json, record, Session, type ConnectorHost } from "./CoreConnectorSession.js";
import { managedConnectorSearchDirs } from "./ManagedConnectorCli.js";
import { buildDeclarativeSenseArgv } from "./PluginCliAuth.js";

const DEFAULT_OPTION_PROBE_TIMEOUT_MS = 8_000;
const DEFAULT_OPTION_PROBE_MAX_BYTES = 512 * 1024;
const DEFAULT_OPTION_PROBE_MAX_ITEMS = 100;

function insideDir(root: string, target: string): boolean {
  const rel = relative(root, target);
  return !!rel && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

function safeProbeArg(value: unknown, maxLen = 256): value is string {
  return (
    configuredValue(value) &&
    (value as string).length <= maxLen &&
    !/^[-@]|\s$|^\s|[\r\n\0]/.test(value as string)
  );
}

function safeSearchQuery(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\r\n\0]+/g, " ")
    .trim()
    .slice(0, 120);
}

async function resolveTrustedManifest(host: ConnectorHost, plugin: PluginManifest): Promise<PluginManifest> {
  const matches: PluginManifest[] = [];
  const bundled = await realpath(host.bundledPluginsDir);
  const templatesDir = join(bundled, "templates");
  const candidates = plugin.bundled
    ? [plugin.path]
    : (await readdir(templatesDir, { withFileTypes: true }).catch(() => []))
        .filter((d) => d.isDirectory())
        .map((d) => join(templatesDir, d.name, "plugin.json"));
  for (const file of candidates) {
    try {
      const actual = await realpath(file);
      if (!insideDir(bundled, actual) || (await stat(actual)).size > 256_000) continue;
      const source = JSON.parse(await readFile(actual, "utf8")) as PluginManifest;
      if (source.id === plugin.id) matches.push(source);
    } catch {
      // skip malformed template
    }
  }
  ensure(matches.length === 1, "未找到唯一的内置连接器声明，拒绝执行选项探测");
  const trusted = matches[0];
  ensure(
    Boolean(trusted.cli?.command) &&
      Boolean(plugin.cli?.command) &&
      trusted.version === plugin.version &&
      sameCliCommandBasename(trusted.cli!.command.trim(), plugin.cli!.command.trim()) &&
      hash(trusted.cli!.authProbe ?? null) === hash(plugin.cli!.authProbe ?? null),
    "连接器程序、版本或账号声明未通过可信核对"
  );
  return trusted;
}

function renderOptionProbeArgv(
  spec: PluginSettingOptionProbeSpec,
  params: { profile?: string; query?: string; cursor?: string; settings?: Record<string, string> }
): string[] {
  const query = safeSearchQuery(params.query);
  const template = query && spec.searchArgsTemplate?.length ? spec.searchArgsTemplate : spec.argsTemplate;
  ensure(template.length > 0, "连接器未声明只读列表命令");
  if (params.profile && !safeProbeArg(params.profile)) {
    throw new ConnectorIssue("所选账号 Profile 参数无效");
  }
  if (params.cursor && !safeProbeArg(params.cursor, 512)) {
    throw new ConnectorIssue("分页游标参数无效");
  }
  if (query && /^[-@]/.test(query)) {
    throw new ConnectorIssue("搜索关键词不能以连字符开头");
  }
  const args = buildDeclarativeSenseArgv(template, {
    profile: params.profile,
    cursor: params.cursor,
    query: query || undefined,
    settings: params.settings,
  });

  // Strip optional flag + empty query/cursor/profile pairs if any placeholder stayed empty
  const cleaned: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const cur = args[i];
    if (cur.includes("{{") || cur.includes("}}")) {
      throw new ConnectorIssue("选项探测模板包含未解析的占位符");
    }
    if (cur.startsWith("-") && i + 1 < args.length && args[i + 1] === "") {
      i += 1;
      continue;
    }
    if (cur === "") continue;
    cleaned.push(cur);
  }
  if (
    params.cursor &&
    spec.cursorArg &&
    /^--[a-z0-9-]+$/i.test(spec.cursorArg) &&
    !cleaned.includes(spec.cursorArg)
  ) {
    cleaned.push(spec.cursorArg, params.cursor);
  }
  ensure(cleaned.length > 0, "选项探测命令参数为空");
  return cleaned;
}

function firstPathValue(data: unknown, specPath: string): unknown {
  for (const candidate of specPath.split("|")) {
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    const value = pathValue(data, trimmed);
    if (value !== undefined) return value;
  }
  return undefined;
}

export function extractOptionProbeItems(
  rawStdout: string,
  spec: PluginSettingOptionProbeSpec,
  queryFilter?: string
): { items: PluginSettingOptionItem[]; nextCursor: string | null; truncated: boolean } {
  const parsed = json(rawStdout);
  const data = payload(parsed);
  const rows = Array.isArray(data)
    ? data
    : spec.itemsPath
      ? (firstPathValue(data, spec.itemsPath) ?? firstPathValue(parsed, spec.itemsPath))
      : firstPathValue(data, "items|chats|groups|conversations|data");
  ensure(Array.isArray(rows), "连接器返回的群列表格式无法识别");

  const maxItems = Math.min(200, Math.max(1, spec.maxItems ?? DEFAULT_OPTION_PROBE_MAX_ITEMS));
  const rawItems: PluginSettingOptionItem[] = [];
  const seen = new Set<string>();
  const normalizedQuery = safeSearchQuery(queryFilter).toLowerCase();

  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const value = field(row, spec.valuePath).trim();
    if (!value || !safeProbeArg(value) || seen.has(value)) continue;
    const label = field(row, spec.labelPath).trim() || value;
    const subtitle = spec.subtitlePath ? field(row, spec.subtitlePath).trim() || undefined : undefined;
    const org = spec.orgPath ? field(row, spec.orgPath).trim() || undefined : undefined;
    const rawIdentity = spec.identityKindPath ? field(row, spec.identityKindPath).trim().toLowerCase() : "";
    const identityKind: "user" | "bot" | "unknown" | undefined =
      rawIdentity === "user" ||
      rawIdentity === "member" ||
      rawIdentity === "open_id" ||
      rawIdentity === "user_id"
        ? "user"
        : rawIdentity === "bot" || rawIdentity === "app" || rawIdentity === "app_id"
          ? "bot"
          : rawIdentity
            ? "unknown"
            : undefined;

    if (
      normalizedQuery &&
      !spec.searchArgsTemplate?.length &&
      !label.toLowerCase().includes(normalizedQuery) &&
      !value.toLowerCase().includes(normalizedQuery) &&
      !(subtitle?.toLowerCase().includes(normalizedQuery) ?? false) &&
      !(org?.toLowerCase().includes(normalizedQuery) ?? false)
    ) {
      continue;
    }

    seen.add(value);
    rawItems.push({
      value,
      label: label.slice(0, 120),
      ...(subtitle ? { subtitle: subtitle.slice(0, 160) } : {}),
      ...(org ? { org: org.slice(0, 120) } : {}),
      ...(identityKind ? { identityKind } : {}),
    });
  }

  // Disambiguate duplicate group names by attaching org / short ID into subtitle
  const nameCounts = new Map<string, number>();
  for (const item of rawItems) {
    const k = item.label.toLowerCase();
    nameCounts.set(k, (nameCounts.get(k) ?? 0) + 1);
  }
  const disambiguated = rawItems.map((item) => {
    const dup = (nameCounts.get(item.label.toLowerCase()) ?? 0) > 1;
    if (!dup) return item;
    const shortId =
      item.value.length > 14 ? `${item.value.slice(0, 10)}…${item.value.slice(-4)}` : item.value;
    const parts = [item.org, item.subtitle, `ID: ${shortId}`].filter(Boolean);
    return { ...item, subtitle: Array.from(new Set(parts)).join(" · ") };
  });

  const truncated = disambiguated.length > maxItems;
  const items = truncated ? disambiguated.slice(0, maxItems) : disambiguated;
  const hasMoreRaw = firstPathValue(data, "hasMore|has_more") ?? firstPathValue(parsed, "hasMore|has_more");
  const cursorExpr = spec.cursorPath || "nextCursor|next_cursor|pageToken|page_token|nextPageToken";
  const nextCursorRaw = firstPathValue(data, cursorExpr) ?? firstPathValue(parsed, cursorExpr);
  const nextCursor =
    hasMoreRaw === false
      ? null
      : typeof nextCursorRaw === "string" && nextCursorRaw.trim()
        ? nextCursorRaw.trim()
        : typeof nextCursorRaw === "number" && Number.isInteger(nextCursorRaw) && nextCursorRaw > 0
          ? String(nextCursorRaw)
          : null;

  return { items, nextCursor, truncated };
}

/**
 * Main-process-only trusted optionProbe runner (B2-03).
 * Never accepts arbitrary argv from renderer; verifies bundled declaration, binary, version,
 * and active account identity both before and after probing.
 */
export async function probePluginSettingOptions(params: {
  host: ConnectorHost;
  plugin: PluginManifest;
  request: PluginSettingOptionProbeRequest;
  signal?: AbortSignal;
}): Promise<PluginSettingOptionProbeResult> {
  const { host, plugin, request } = params;
  try {
    ensure(plugin.enabled && plugin.cli?.command, "连接器未启用或未配置 CLI");
    const trusted = await resolveTrustedManifest(host, plugin);
    const fieldSpec: PluginSettingFieldSpec | undefined = trusted.settingsSchema?.find(
      (f) => f.key === request.settingKey
    );
    ensure(fieldSpec?.optionProbe, "该设置项未声明可信的只读列表探测能力");
    const probeSpec = fieldSpec!.optionProbe!;

    const timeoutMs = Math.min(
      20_000,
      Math.max(1_000, probeSpec.timeoutMs ?? DEFAULT_OPTION_PROBE_TIMEOUT_MS)
    );
    const timeoutSig = AbortSignal.timeout(timeoutMs);
    const combinedSignal = params.signal ? AbortSignal.any([params.signal, timeoutSig]) : timeoutSig;

    const dirs = managedConnectorSearchDirs(host.dataDir).filter(
      (dir) => basename(dir) === "plugin-cli-runtime" || "veloom.connector." + basename(dir) === trusted.id
    );
    const settings = plugin.settings ?? {};
    const configuredCmd =
      typeof settings.cliCommand === "string" && settings.cliCommand.trim()
        ? settings.cliCommand.trim()
        : trusted.cli!.command;
    const effectiveCmd = sameCliCommandBasename(configuredCmd, trusted.cli!.command)
      ? configuredCmd
      : trusted.cli!.command;
    const customEnv = safeConnectorCustomEnv(
      host.cachedPreferences?.runtimeEnv?.customVars,
      effectiveCmd,
      trusted.cli!.allowedEnvPrefixes
    );
    const proc = await program(effectiveCmd, [], customEnv, dirs, {
      keychainFallbackEnv: trusted.cli!.keychainFallbackEnv,
    });

    const session = new Session(combinedSignal, undefined, false);
    try {
      const versionArgs = trusted.cli!.versionArgs?.length ? trusted.cli!.versionArgs : ["--version"];
      const version = (await cliOutput(session, proc, versionArgs)).trim();
      ensure(Boolean(version) && version.length <= 512, "无法核实连接器 CLI 版本");

      const authProbe = trusted.cli!.authProbe;
      const profileKey = authProbe?.profileSettingKey || "defaultProfile";
      const profile = request.profile?.trim() || settings[profileKey]?.trim() || undefined;
      if (profile && !safeProbeArg(profile)) {
        throw new ConnectorIssue("所选账号 Profile 无效");
      }

      const verifyAccount = async (): Promise<{ label: string; fingerprint: string }> => {
        if (!authProbe?.statusArgs?.length || !authProbe.authenticatedPath) {
          const acc = profile || "default";
          return { label: acc, fingerprint: hash(acc, basename(effectiveCmd)) };
        }
        const statusArgv = buildDeclarativeSenseArgv(authProbe.statusArgs, { profile, settings });
        const rawStatus = json(await cliOutput(session, proc, statusArgv));
        const statusData = payload(rawStatus);
        const ok =
          pathValue(statusData, authProbe.authenticatedPath) ??
          pathValue(rawStatus, authProbe.authenticatedPath);
        const canAutoRefresh = record(statusData) && statusData.refresh_token_valid === true;
        ensure(
          record(statusData) &&
            ok === true &&
            ((statusData.token_valid !== false && statusData.expired !== true) || canAutoRefresh),
          "当前连接器账号未登录或授权已过期，请先完成登录"
        );
        const profileId = field(statusData, "profile|profileId|profile_id");
        const user = field(
          statusData,
          "accountId|account_id|userId|user_id|openId|open_id|unionId|user.id|user.unionId|user.name|account"
        );
        const tenant = field(statusData, "tenantId|tenant_id|tenant_key|corpId|corp_id");
        const account = profile || profileId || user || "default";
        ensure(!profile || !profileId || profile === profileId, "选定账号与当前连接器身份不一致");
        return { label: account, fingerprint: hash(account, user, tenant) };
      };

      const beforeActor = await verifyAccount();
      const probeArgv = renderOptionProbeArgv(probeSpec, {
        profile: profile || (beforeActor.label !== "default" ? beforeActor.label : undefined),
        query: request.query,
        cursor: request.cursor,
        settings,
      });

      const rawStdout = await cliOutput(session, proc, probeArgv);
      const maxBytes = probeSpec.maxOutputBytes ?? DEFAULT_OPTION_PROBE_MAX_BYTES;
      ensure(
        Buffer.byteLength(rawStdout, "utf8") <= maxBytes,
        "群列表响应体积超限，请使用关键词搜索缩小范围"
      );

      const afterActor = await verifyAccount();
      ensure(beforeActor.fingerprint === afterActor.fingerprint, "探测期间连接器账号已切换，已丢弃返回结果");

      const extracted = extractOptionProbeItems(rawStdout, probeSpec, request.query);
      return {
        ok: true,
        items: extracted.items,
        nextCursor: extracted.nextCursor,
        accountLabel: afterActor.label,
        truncated: extracted.truncated,
      };
    } finally {
      session.close();
    }
  } catch (err) {
    return {
      ok: false,
      items: [],
      manualFallbackRecommended: true,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
