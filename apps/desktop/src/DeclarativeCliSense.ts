import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { expandSearchBinDirs } from "../../../packages/acp-gateway/src/Index.js";
import {
  aggregateThreadedSenseSlices,
  appendUnifiedSenseChunks,
  isLowSignalNoiseSlice,
  sha256Hex,
  type LoomKernel,
} from "../../../packages/context-loom/src/Index.js";
import type {
  LoomDomainScope,
  LoomExternalSourceConfig,
  LoomSenseDeltaItem,
  LoomSourceCheckpoint,
  PluginCliAuthProbeSpec,
  PluginManifest,
  PluginSenseSourceSpec,
} from "../../../packages/shared/src/Types.js";

const execFileAsync = promisify(execFile);

function buildSenseCliEnv(extraSearchDirs: string[] = []): NodeJS.ProcessEnv {
  const dirs = Array.from(
    new Set([
      ...expandSearchBinDirs(extraSearchDirs),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      join(homedir(), ".local", "bin"),
      ...(process.env.PATH ? process.env.PATH.split(delimiter) : []),
    ])
  ).filter(Boolean);
  return { ...process.env, PATH: dirs.join(delimiter) };
}

export type GenericCliExec = (
  command: string,
  args: string[],
  signal?: AbortSignal
) => Promise<{ stdout: string; stderr: string }>;

function createDefaultCliExec(extraSearchDirs: string[] = []): GenericCliExec {
  const env = buildSenseCliEnv(extraSearchDirs);
  return async (command, args, signal) => {
    const { stdout, stderr } = await execFileAsync(command, args, {
      env,
      signal,
      timeout: 45_000,
      maxBuffer: 6 * 1024 * 1024,
    });
    return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
  };
}

const defaultCliExec: GenericCliExec = createDefaultCliExec();

function getByDotPath(obj: unknown, dotPath?: string): unknown {
  if (!dotPath || !dotPath.trim() || obj == null || typeof obj !== "object") return undefined;
  let cur: unknown = obj;
  for (const part of dotPath.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function unwrapStandardEnvelope(parsed: unknown): { payload: unknown; metaNextToken: string } {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { payload: parsed, metaNextToken: "" };
  }
  const rec = parsed as Record<string, unknown>;
  if (rec.success === false || rec.ok === false || (rec.outcome && rec.outcome !== "success")) {
    throw new Error(typeof rec.error === "string" && rec.error ? rec.error : "CLI 返回失败或结果不完整");
  }
  const metaNext = getByDotPath(rec, "meta.pagination.next_token");
  const metaNextToken = typeof metaNext === "string" && metaNext.trim() ? metaNext.trim() : "";
  return { payload: rec.data ?? rec.result ?? rec, metaNextToken };
}

function sanitizeSignedUrls(text: string): string {
  return text.replace(
    /https?:\/\/[^\s<>"\]]+(?:[?&](?:x-(?:oss|amz)-[^=]+|signature|access_token)=[^\s<>"\]]*)/gi,
    "[签名链接已省略]"
  );
}

function pickFirstString(obj: Record<string, unknown>, paths: Array<string | undefined>): string {
  for (const rawPath of paths) {
    if (!rawPath) continue;
    for (const p of rawPath.split("|").map((s) => s.trim()).filter(Boolean)) {
      const val = p.includes(".") ? getByDotPath(obj, p) : obj[p];
      if (typeof val === "string" && val.trim()) return val.trim();
      if (typeof val === "number" && Number.isFinite(val)) return String(val);
    }
  }
  return "";
}

function sanitizeArgValue(raw: string): string {
  return raw.replace(/[\0\r\n]+/g, "").trim();
}

function sanitizeUntrustedOptionValue(raw: string, label: string): string {
  const cleaned = sanitizeArgValue(raw);
  if (cleaned.startsWith("-")) {
    throw new Error(`安全拦截：远程 ${label} 不允许以 '-' 开头`);
  }
  return cleaned;
}

/**
 * Safely materialize declarative `argsTemplate` without shell interpolation.
 * Automatically drops optional flag+value pairs (like `--cursor {{cursor}}` or `--profile {{setting.defaultProfile}}`)
 * whenever their template variable resolves to empty.
 */
export function buildDeclarativeSenseArgv(
  template: string[],
  vars: {
    fromIso?: string;
    untilIso?: string;
    cursor?: string;
    page?: number;
    itemId?: string;
    profile?: string;
    settings?: Record<string, string>;
  }
): string[] {
  const settings = vars.settings ?? {};
  const out: string[] = [];
  for (let i = 0; i < template.length; i++) {
    const raw = template[i]!;
    const resolveVar = (key: string): string => {
      if (key === "fromIso") return sanitizeArgValue(vars.fromIso ?? "");
      if (key === "untilIso") return sanitizeArgValue(vars.untilIso ?? "");
      if (key === "cursor") return sanitizeUntrustedOptionValue(vars.cursor ?? "", "cursor");
      if (key === "page") return vars.page != null ? String(vars.page) : "";
      if (key === "itemId") return sanitizeUntrustedOptionValue(vars.itemId ?? "", "itemId");
      if (key === "profile") return sanitizeUntrustedOptionValue(vars.profile ?? "", "profile");
      if (key.startsWith("setting.")) {
        const sk = key.slice("setting.".length);
        return sanitizeArgValue(settings[sk] ?? "");
      }
      return "";
    };
    const pureMatch = raw.match(/^\{\{([^}]+)\}\}$/);
    if (pureMatch) {
      const val = resolveVar(pureMatch[1]!.trim());
      if (!val) {
        if (out.length > 0 && out[out.length - 1]!.startsWith("-")) out.pop();
        continue;
      }
      out.push(val);
      continue;
    }
    if (raw.includes("{{cursor}}") && !vars.cursor) continue;
    const expanded = raw.replace(/\{\{([^}]+)\}\}/g, (_m, keyRaw: string) => resolveVar(keyRaw.trim()));
    out.push(expanded);
  }
  return out;
}

function parseDeclarativeOutput(
  stdout: string,
  spec: PluginSenseSourceSpec
): { items: unknown[]; nextCursor: string; hasMore: boolean } {
  const trimmed = stdout.trim();
  if (!trimmed) return { items: [], nextCursor: "", hasMore: false };

  let rawParsed: unknown;
  let parsedAsJson = false;
  try {
    rawParsed = JSON.parse(trimmed) as unknown;
    parsedAsJson = true;
  } catch {
    parsedAsJson = false;
  }

  if (parsedAsJson) {
    const { payload, metaNextToken } = unwrapStandardEnvelope(rawParsed);
    const nextFromRoot = spec.nextCursorPath ? getByDotPath(rawParsed, spec.nextCursorPath) : undefined;
    const nextFromPayload = spec.nextCursorPath ? getByDotPath(payload, spec.nextCursorPath) : undefined;
    const rawNext = nextFromRoot ?? nextFromPayload ?? getByDotPath(payload, "nextPageToken") ?? getByDotPath(payload, "nextToken") ?? metaNextToken;
    const nextCursor = typeof rawNext === "string" && rawNext.trim() ? rawNext.trim() : "";
    const hasMore = getByDotPath(payload, "hasMore") === true || getByDotPath(rawParsed, "hasMore") === true;

    if (spec.itemsPath) {
      for (const pathCandidate of spec.itemsPath.split("|").map((s) => s.trim()).filter(Boolean)) {
        const extracted = getByDotPath(rawParsed, pathCandidate) ?? getByDotPath(payload, pathCandidate);
        if (extracted !== undefined && extracted !== null) {
          return { items: Array.isArray(extracted) ? extracted : [extracted], nextCursor, hasMore };
        }
      }
      return { items: [], nextCursor, hasMore };
    }
    if (Array.isArray(payload)) return { items: payload, nextCursor, hasMore };
    if (payload && typeof payload === "object") {
      const rec = payload as Record<string, unknown>;
      for (const fallbackKey of ["items", "todos", "minutes", "messages", "records", "results", "data"]) {
        if (Array.isArray(rec[fallbackKey])) return { items: rec[fallbackKey] as unknown[], nextCursor, hasMore };
      }
      return { items: [payload], nextCursor, hasMore };
    }
    return { items: [payload], nextCursor, hasMore };
  }

  const lines = trimmed.split("\n").map((l) => l.trim()).filter(Boolean);
  const jsonLines: unknown[] = [];
  let allJson = lines.length > 0;
  for (const line of lines) {
    try {
      jsonLines.push(JSON.parse(line));
    } catch {
      allJson = false;
      break;
    }
  }
  if (allJson) return { items: jsonLines, nextCursor: "", hasMore: false };
  return { items: [{ text: trimmed }], nextCursor: "", hasMore: false };
}

export interface DeclarativeCliAuthResult {
  authenticated: boolean;
  activeProfile: string | null;
  profiles: Array<{ id: string; label: string }>;
  error?: string;
}

/**
 * Universal declarative CLI auth & account-profile probe driven purely by `plugin.json` `cli.authProbe`.
 * Works identically for any CLI tool (zero vendor code).
 */
export async function probeDeclarativeCliAuth(params: {
  command: string;
  spec: PluginCliAuthProbeSpec;
  settings?: Record<string, string>;
  requestedProfile?: string;
  execCli?: GenericCliExec;
  signal?: AbortSignal;
}): Promise<DeclarativeCliAuthResult> {
  const execCli = params.execCli ?? defaultCliExec;
  const settings = params.settings ?? {};
  const spec = params.spec;
  const profiles: Array<{ id: string; label: string }> = [];
  let activeProfile: string | null =
    params.requestedProfile?.trim() ||
    (spec.profileSettingKey ? settings[spec.profileSettingKey]?.trim() || null : null);

  if (spec.profileListArgs && spec.profileListArgs.length > 0) {
    try {
      const argv = buildDeclarativeSenseArgv(spec.profileListArgs, { settings });
      const { stdout } = await execCli(params.command, argv, params.signal);
      const raw = JSON.parse(stdout.trim()) as unknown;
      const { payload } = unwrapStandardEnvelope(raw);
      const list =
        (spec.profileItemsPath ? getByDotPath(raw, spec.profileItemsPath) ?? getByDotPath(payload, spec.profileItemsPath) : null) ??
        getByDotPath(payload, "profiles") ??
        (Array.isArray(payload) ? payload : []);
      if (Array.isArray(list)) {
        let currentCandidate: string | null = null;
        for (const row of list) {
          if (!row || typeof row !== "object") continue;
          const rec = row as Record<string, unknown>;
          const id = pickFirstString(rec, [spec.profileIdPath, "profile", "id", "name"]);
          if (!id) continue;
          const labelParts = (spec.profileLabelPaths ?? ["corpName", "userName", "label", "name"])
            .map((p) => pickFirstString(rec, [p]))
            .filter(Boolean);
          profiles.push({ id, label: labelParts.join(" / ") || id });
          if (spec.profileCurrentPath && getByDotPath(rec, spec.profileCurrentPath) === true) {
            currentCandidate = id;
          }
        }
        if (activeProfile === "default" && profiles.length > 0 && !profiles.some((p) => p.id === "default")) {
          activeProfile = null;
        }
        if (!activeProfile) {
          activeProfile = profiles.length === 1 ? profiles[0]!.id : currentCandidate;
        }
      }
    } catch {
      // Profile listing is best-effort; statusArgs remains authoritative
    }
  }

  if (profiles.length > 1 && !activeProfile) {
    return {
      authenticated: false,
      activeProfile: null,
      profiles,
      error: "检测到多个组织账号，请先选择要使用的账号",
    };
  }

  try {
    const argv = buildDeclarativeSenseArgv(spec.statusArgs, {
      settings,
      profile: activeProfile ?? "",
    });
    const { stdout } = await execCli(params.command, argv, params.signal);
    const raw = JSON.parse(stdout.trim()) as unknown;
    const { payload } = unwrapStandardEnvelope(raw);
    const authVal = spec.authenticatedPath
      ? getByDotPath(raw, spec.authenticatedPath) ?? getByDotPath(payload, spec.authenticatedPath)
      : getByDotPath(payload, "authenticated");
    const tokenInvalid =
      payload &&
      typeof payload === "object" &&
      (payload as Record<string, unknown>).token_valid === false &&
      (payload as Record<string, unknown>).refresh_token_valid !== true;
    const authenticated = Boolean(authVal) && !tokenInvalid;
    return {
      authenticated,
      activeProfile,
      profiles,
      error: authenticated ? undefined : "尚未登录或授权已过期",
    };
  } catch (err) {
    return {
      authenticated: false,
      activeProfile,
      profiles,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function extractOwnerHintsFromCliAuth(auth: DeclarativeCliAuthResult): string[] {
  const hints = new Set<string>();
  const matched = auth.profiles.find((p) => p.id === auth.activeProfile);
  if (matched?.label) {
    // Typical labels: "CorpName / UserName" or "UserName (email@corp.com)" — extract person/email segments (avoid org name)
    const parts = matched.label
      .split(/[\/|·]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const tail = parts.length >= 2 ? parts[parts.length - 1]! : parts[0] ?? "";
    const emailMatch = matched.label.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
    if (emailMatch?.[0]) hints.add(emailMatch[0]);
    const cleanTail = tail.replace(/\([^)]*\)/g, "").trim();
    if (cleanTail.length >= 2 && cleanTail.length <= 32) hints.add(cleanTail);
  }
  if (auth.activeProfile) {
    const colonParts = auth.activeProfile.split(":");
    const userSegment = colonParts.length === 2 ? colonParts[1]!.trim() : "";
    if (userSegment.length >= 3) hints.add(userSegment);
  }
  return [...hints];
}

/**
 * Universal, vendor-neutral runner for `plugin.senseSources` declared in ANY `plugin.json`.
 * Zero vendor TypeScript required in Veloom host code; supports cursor & numbered pagination,
 * per-item detail fetches (`detailArgsTemplate`), incremental cursors, unified noise filtering,
 * sender attribution, owner detection, and thread aggregation.
 */
export async function collectDeclarativeCliPluginSense(params: {
  kernel: LoomKernel;
  source: LoomExternalSourceConfig;
  plugin: PluginManifest;
  ownerIdentifiers?: readonly string[];
  onOwnerHints?: (hints: string[]) => void;
  execCli?: GenericCliExec;
  extraSearchDirs?: string[];
  signal?: AbortSignal;
  nowIso?: string;
}): Promise<LoomSenseDeltaItem[]> {
  const { kernel, source, plugin, signal } = params;
  const specs = plugin.senseSources ?? [];
  if (!plugin.cli || specs.length === 0) return [];

  const command = plugin.settings?.cliCommand?.trim() || plugin.cli.command;
  if (!command) return [];

  const execCli =
    params.execCli ??
    (params.extraSearchDirs?.length ? createDefaultCliExec(params.extraSearchDirs) : defaultCliExec);
  const settings = { ...(plugin.settings ?? {}) };
  const baseKey = `ext:${source.sourceId}`;
  let activeProfile = "";
  const effectiveOwnerIds = new Set<string>(params.ownerIdentifiers ?? []);

  // Optional declarative auth preflight (verifies auth, prevents silent cross-account drift, and resolves active profile)
  if (plugin.cli.authProbe) {
    const profileKey = plugin.cli.authProbe.profileSettingKey;
    const rawExplicit = profileKey ? (settings[profileKey] ?? "").trim() : "";
    const explicitProfile = rawExplicit === "default" ? "" : rawExplicit;
    const boundProfileKey = `${baseKey}:bound-profile`;
    const boundProfile = kernel.getIngestCursor(boundProfileKey)?.cursorValue ?? "";
    const auth = await probeDeclarativeCliAuth({
      command,
      spec: plugin.cli.authProbe,
      settings,
      requestedProfile: explicitProfile || boundProfile || undefined,
      execCli,
      signal,
    });
    if (!auth.authenticated) {
      throw new Error(auth.error || `${plugin.name} 尚未登录或授权已失效`);
    }
    activeProfile = auth.activeProfile ?? explicitProfile ?? "";
    const cliHints = extractOwnerHintsFromCliAuth(auth);
    for (const h of cliHints) effectiveOwnerIds.add(h);
    if (cliHints.length > 0) params.onOwnerHints?.(cliHints);
    if (activeProfile && profileKey) {
      settings[profileKey] = activeProfile;
    }
    if (!boundProfile && activeProfile) {
      const concurrent = kernel.getIngestCursor(boundProfileKey)?.cursorValue;
      if (concurrent && concurrent !== activeProfile) return [];
      if (!concurrent) kernel.setIngestCursor(boundProfileKey, activeProfile);
    }
  }

  const untilIso = params.nowIso ?? new Date().toISOString();
  const scopePrefix = activeProfile
    ? `${baseKey}:account:${encodeURIComponent(activeProfile)}`
    : baseKey;
  const domainScope: LoomDomainScope = source.domainScope === "personal" ? "personal" : "work";
  const headerTag = `[归属域：${domainScope === "personal" ? "个人" : "工作"}][来源：${source.displayName}]${source.scopeInstruction ? ` [巡检范围：${source.scopeInstruction}]` : ""}`;

  const rawItems: LoomSenseDeltaItem[] = [];

  for (const spec of specs) {
    if (signal?.aborted) break;
    if ((spec.requiredSettings ?? []).some((k) => !(settings[k] ?? "").trim())) {
      continue;
    }

    const specCursorKey = `${scopePrefix}:sense:${spec.senseId}`;
    const prevCursor = kernel.getIngestCursor(specCursorKey);
    const fromIso = prevCursor?.cursorValue || new Date(Date.parse(untilIso) - 24 * 60 * 60 * 1000).toISOString();
    const maxPages = Math.max(1, Math.min(spec.maxPages ?? 5, 10));

    let pageCursor = "";
    const seenCursors = new Set<string>();
    const seenItemIds = new Set<string>();
    const specSlices: LoomSenseDeltaItem[] = [];
    let truncatedByMaxPages = false;

    for (let page = 1; page <= maxPages; page++) {
      signal?.throwIfAborted();
      const argv = buildDeclarativeSenseArgv(spec.argsTemplate, {
        fromIso,
        untilIso,
        cursor: pageCursor,
        page,
        profile: plugin.cli.authProbe?.profileSettingKey ? settings[plugin.cli.authProbe.profileSettingKey] : undefined,
        settings,
      });
      if (spec.numberedPageArg && !argv.includes(spec.numberedPageArg)) {
        argv.push(spec.numberedPageArg, String(page));
      }
      const { stdout } = await execCli(command, argv, signal);
      const { items, nextCursor, hasMore } = parseDeclarativeOutput(stdout, spec);

      for (const raw of items) {
        signal?.throwIfAborted();
        const rec: Record<string, unknown> =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : { text: String(raw ?? "") };

        const title = pickFirstString(rec, [spec.titlePath, "title", "subject", "name"]);
        const actor = pickFirstString(rec, [
          spec.actorPath,
          "actor",
          "senderName",
          "senderNick",
          "senderDisplayName",
          "sender",
          "author",
          "from",
        ]);
        const threadKey = pickFirstString(rec, [spec.threadPath, "threadKey", "threadId", "chatId", "groupId", "conversationId"]);
        const rawTime = pickFirstString(rec, [spec.timePath, "eventAt", "createTime", "sentTime", "updatedAt", "createdAt", "time"]);
        const eventAt = rawTime && !Number.isNaN(Date.parse(rawTime)) ? new Date(rawTime).toISOString() : untilIso;
        const itemId =
          pickFirstString(rec, [spec.idPath, "id", "messageId", "taskId", "taskUuid"]) ||
          sha256Hex(`${spec.senseId}|${actor}|${title}|${JSON.stringify(rec).slice(0, 240)}`).slice(0, 16);

        if (seenItemIds.has(itemId)) continue;
        seenItemIds.add(itemId);

        let text = pickFirstString(rec, [spec.textPath, "text", "content.text.content", "content.content", "content", "summary", "body", "description"]);
        let pendingDetailMissing = false;

        // Optional per-item detail fetch (e.g. meeting summaries, issue descriptions)
        if (spec.detailArgsTemplate && spec.detailArgsTemplate.length > 0) {
          const preKey = `${specCursorKey}:item:${itemId}`;
          const prevDetailCursor = kernel.getIngestCursor(preKey)?.cursorValue;
          if (!prevDetailCursor || prevDetailCursor === "pending_empty") {
            try {
              const detailArgv = buildDeclarativeSenseArgv(spec.detailArgsTemplate, {
                itemId,
                profile: plugin.cli.authProbe?.profileSettingKey ? settings[plugin.cli.authProbe.profileSettingKey] : undefined,
                settings,
              });
              const detailOut = await execCli(command, detailArgv, signal);
              let detailText = "";
              try {
                const parsedDetail = JSON.parse(detailOut.stdout.trim()) as unknown;
                const { payload } = unwrapStandardEnvelope(parsedDetail);
                detailText =
                  typeof payload === "string"
                    ? payload
                    : pickFirstString(
                        (payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {}),
                        [spec.detailTextPath, "fullSummary", "summary", "content", "body", "text"]
                      );
              } catch {
                detailText = detailOut.stdout.trim();
              }
              if (detailText) text = detailText;
              else pendingDetailMissing = true;
            } catch (detailErr) {
              if (signal?.aborted) throw detailErr;
              // Single-item detail error must not abort the entire plugin sense pass
              console.warn(`跳过单条详情抓取失败 (${spec.senseId}/${itemId}):`, detailErr instanceof Error ? detailErr.message : String(detailErr));
              continue;
            }
          } else {
            continue;
          }
        }

        if (pendingDetailMissing && !text) {
          // Summary still generating on remote service — do not permanently skip future retries
          continue;
        }
        if (!text) text = JSON.stringify(rec);
        text = sanitizeSignedUrls(text);
        if (isLowSignalNoiseSlice({ title, actorPrincipal: actor, body: text }).noisy) continue;

        const itemKey = `${specCursorKey}:item:${itemId}`;
        const itemHash = sha256Hex(`${title}\n${actor}\n${text}`);
        if (kernel.getIngestCursor(itemKey)?.cursorValue === itemHash) continue;

        const formatted = [
          headerTag,
          `[${spec.label}]${title ? ` ${title}` : ""}`,
          actor ? `发言/发起方：${actor}` : "",
          text,
        ]
          .filter(Boolean)
          .join("\n");

        const itemCheckpoint: LoomSourceCheckpoint = {
          sourceKey: itemKey,
          cursorValue: itemHash,
          contentHash: itemHash,
        };

        appendUnifiedSenseChunks(
          specSlices,
          {
            sourceKey: itemKey,
            sourceKind: "external_plugin",
            sourceLocator: `${source.sourceId}/${spec.senseId}/${itemId}`,
            channelId: `${source.sourceId}:${spec.senseId}`,
            isolationKey: `${source.sourceId}:${spec.senseId}:${threadKey || itemId}`,
            eventAt,
            actorPrincipal: actor || null,
            threadKey: threadKey || null,
            excerpt: formatted,
            metadata: {
              pluginId: plugin.id,
              senseId: spec.senseId,
              itemId,
              domainScope,
              scopeInstruction: source.scopeInstruction,
              contentRevision: itemHash,
            },
          },
          [itemCheckpoint],
          { kernel, ownerIdentifiers: [...effectiveOwnerIds] }
        );
      }

      if (spec.numberedPageArg) {
        if (!hasMore) break;
        if (page === maxPages) truncatedByMaxPages = true;
      } else {
        if (!nextCursor || seenCursors.has(nextCursor)) break;
        if (page === maxPages) {
          truncatedByMaxPages = true;
          break;
        }
        seenCursors.add(nextCursor);
        pageCursor = nextCursor;
      }
    }

    signal?.throwIfAborted();
    const aggregated = aggregateThreadedSenseSlices(specSlices);
    if (truncatedByMaxPages) {
      // Do not advance window cursor past untilIso when pagination hit maxPages; emit slices so already-fetched items still distill
      rawItems.push(...aggregated);
    } else {
      const windowCheckpoint: LoomSourceCheckpoint = {
        sourceKey: specCursorKey,
        cursorValue: untilIso,
        previousCursorValue: prevCursor?.cursorValue ?? null,
      };
      const last = aggregated.at(-1);
      if (last) {
        last.sourceCheckpoints = [...(last.sourceCheckpoints ?? []), windowCheckpoint];
        rawItems.push(...aggregated);
      } else {
        kernel.setIngestCursor(specCursorKey, untilIso);
      }
    }
  }

  return rawItems;
}
