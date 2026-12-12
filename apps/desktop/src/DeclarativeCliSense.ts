import {
  aggregateThreadedSenseSlices,
  appendUnifiedSenseChunks,
  computeMirrorFingerprint,
  isLowSignalNoiseSlice,
  sha256Hex,
  type LoomKernel,
} from "../../../packages/context-loom/src/Index.js";
import { runImmediateTx } from "../../../packages/context-loom/src/Schema.js";
import type {
  LoomDomainScope,
  LoomExternalSourceConfig,
  LoomSenseDeltaItem,
  LoomSourceCheckpoint,
  PluginManifest,
  PluginSenseSourceSpec,
} from "../../../packages/shared/src/Types.js";

import {
  buildDeclarativeSenseArgv, createDefaultCliExec, defaultCliExec, getByDotPath, pickFirstString,
  probeDeclarativeCliAuth, unwrapStandardEnvelope, type DeclarativeCliAuthResult, type GenericCliExec,
} from "./PluginCliAuth.js";

// Kept for isolated collector tests. Desktop login checks import PluginCliAuth directly.
export { buildDeclarativeSenseArgv, probeDeclarativeCliAuth, type DeclarativeCliAuthResult, type GenericCliExec };

function sanitizeSignedUrls(text: string): string {
  return text.replace(
    /https?:\/\/[^\s<>"\]]+(?:[?&](?:x-(?:oss|amz)-[^=]+|signature|access_token)=[^\s<>"\]]*)/gi,
    "[签名链接已省略]"
  );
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

interface CliListItem {
  itemId: string;
  title: string;
  actor: string;
  threadKey: string;
  eventAt: string;
  sourceEventAt?: string | null;
  listHash?: string;
  attempts?: number;
  text: string;
}

interface CliScanProgress {
  window?: { fromIso: string; untilIso: string; page: number; cursor: string };
  retries: CliListItem[];
}

const MAX_DETAIL_RETRIES = 12;

function parseScanProgress(raw: string | null): CliScanProgress {
  if (!raw) return { retries: [] };
  try {
    const parsed = JSON.parse(raw) as Partial<CliScanProgress>;
    const retries = Array.isArray(parsed?.retries) ? parsed.retries : [];
    return { window: parsed?.window, retries };
  } catch {
    return { retries: [] };
  }
}

function parseSourceTime(raw: string): string | null {
  if (!raw) return null;
  let millis: number;
  if (/^[+-]?\d+(?:\.\d+)?$/.test(raw)) {
    const epoch = Number(raw);
    // CLI sources use Unix seconds (up to ten digits) and milliseconds.
    millis = Math.abs(epoch) < 10_000_000_000 ? epoch * 1000 : epoch;
  } else {
    millis = Date.parse(raw);
  }
  const date = new Date(millis);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function hashDetailListing(record: Record<string, unknown>): string {
  const listing = JSON.stringify(record, (_key, value: unknown) => {
    if (typeof value === "string") return sanitizeSignedUrls(value);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    }
    return value;
  });
  return sha256Hex(listing);
}

// Legacy item cursors contain only a text hash. Recover a single item's archived time
// when available, so a changed deadline is received and an unchanged row is not replayed.
function matchesLegacyItemTime(
  kernel: LoomKernel, sourceLocator: string, channelId: string, oldHash: string, eventAt: string
): boolean {
  const fingerprint = (contentRevision: string) => computeMirrorFingerprint({
    sourceKind: "external_plugin", sourceLocator, channelId, eventAt, excerpt: "", metadata: { contentRevision },
  });
  const row = kernel.db.prepare(
    "SELECT event_at FROM loom_evidence WHERE project_id = ? AND mirror_fingerprint IN (?, ?) LIMIT 1"
  ).get(kernel.projectId, fingerprint(oldHash), fingerprint(oldHash + ":0")) as { event_at: string } | undefined;
  // Aggregated legacy threads do not have a per-item time receipt. Adopt their accepted baseline.
  return !row || row.event_at === eventAt;
}

function readListItem(raw: unknown, spec: PluginSenseSourceSpec, untilIso: string): CliListItem {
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
  const sourceEventAt = parseSourceTime(rawTime);
  const itemId =
    pickFirstString(rec, [spec.idPath, "id", "messageId", "taskId", "taskUuid"]) ||
    sha256Hex(`${spec.senseId}|${actor}|${title}|${JSON.stringify(rec).slice(0, 240)}`).slice(0, 16);
  const text = pickFirstString(rec, [spec.textPath, "text", "content.text.content", "content.content", "content", "summary", "body", "description"]);
  return {
    itemId, title, actor, threadKey, eventAt: sourceEventAt ?? untilIso, sourceEventAt,
    listHash: spec.detailArgsTemplate?.length ? hashDetailListing(rec) : undefined,
    text: text || (spec.detailArgsTemplate?.length ? "" : JSON.stringify(rec)),
  };
}

function readDetailText(stdout: string, spec: PluginSenseSourceSpec): string {
  let parsed: unknown;
  try { parsed = JSON.parse(stdout); } catch { return stdout.trim(); }
  const { payload } = unwrapStandardEnvelope(parsed);
  return typeof payload === "string" ? payload : pickFirstString(
    payload && typeof payload === "object" ? payload as Record<string, unknown> : {},
    [spec.detailTextPath, "fullSummary", "summary", "content", "body", "text"]
  );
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

  const profileKey = plugin.cli.authProbe?.profileSettingKey;
  const cliProfile = profileKey ? settings[profileKey] : undefined;
  const nowIso = params.nowIso ?? new Date().toISOString();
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
    const progressKey = specCursorKey + ":progress";
    const previousProgress = kernel.getIngestCursor(progressKey)?.cursorValue ?? null;
    const progress: CliScanProgress = parseScanProgress(previousProgress);
    const window = progress.window;
    const untilIso = window?.untilIso ?? nowIso;
    const fromIso = window?.fromIso ?? (prevCursor?.cursorValue || new Date(Date.parse(untilIso) - 86_400_000).toISOString());
    const maxPages = Math.max(1, Math.min(spec.maxPages ?? 5, 10));
    const firstPage = window?.page ?? 1;
    let pageCursor = window?.cursor ?? "";
    let nextWindow: CliScanProgress["window"];
    const seenCursors = new Set<string>(pageCursor ? [pageCursor] : []);
    const seenItemIds = new Set<string>();
    const retries = new Map(progress.retries.map((item) => [item.itemId, item]));
    const retryBatch = progress.retries.slice(0, 10);
    const dueRetries = new Set(retryBatch.map((item) => item.itemId));
    const specSlices: LoomSenseDeltaItem[] = [];
    const checkpoints: LoomSourceCheckpoint[] = [];
    const channelId = `${source.sourceId}:${spec.senseId}`;

    const queueRetry = (item: CliListItem, reason?: string) => {
      const nextAttempts = (item.attempts ?? 0) + 1;
      if (nextAttempts >= MAX_DETAIL_RETRIES) {
        console.warn(`详情重试已达上限 (${spec.senseId}/${item.itemId})，跳过该条${reason ? `: ${reason}` : ""}`);
        return;
      }
      retries.set(item.itemId, { ...item, attempts: nextAttempts });
    };

    const collectItem = async (item: CliListItem) => {
      const { itemId, title, actor, threadKey, eventAt } = item;
      if (seenItemIds.has(itemId)) return;
      seenItemIds.add(itemId);
      retries.delete(itemId);
      const itemKey = `${specCursorKey}:item:${itemId}`;
      const previous = kernel.getIngestCursor(itemKey);
      const listCursor = item.listHash ? "list:" + item.listHash : null;
      if (listCursor && previous?.cursorValue === listCursor) return;
      let text = item.text;
      if (spec.detailArgsTemplate?.length) {
        try {
          const detailArgv = buildDeclarativeSenseArgv(spec.detailArgsTemplate, {
            itemId, profile: cliProfile, settings,
          });
          const detailOut = await execCli(command, detailArgv, signal);
          const detail = readDetailText(detailOut.stdout, spec);
          if (detail) text = detail;
          else if (!text) { queueRetry(item); return; }
        } catch (error) {
          signal?.throwIfAborted();
          const reason = error instanceof Error ? error.message : String(error);
          queueRetry(item, reason);
          console.warn(`稍后重试详情 (${spec.senseId}/${itemId}):`, reason);
          return;
        }
      }
      text = sanitizeSignedUrls(text);
      if (isLowSignalNoiseSlice({ title, actorPrincipal: actor, body: text }).noisy) return;

      const textHash = sha256Hex(`${title}\n${actor}\n${text}`);
      const itemHash = item.sourceEventAt ? sha256Hex(JSON.stringify([textHash, item.sourceEventAt])) : textHash;
      const sourceLocator = `${source.sourceId}/${spec.senseId}/${itemId}`;
      const itemCheckpoint: LoomSourceCheckpoint = {
        sourceKey: itemKey,
        cursorValue: listCursor ?? "item:" + itemHash,
        previousCursorValue: previous?.cursorValue ?? null,
        contentHash: itemHash,
      };
      if (previous?.cursorValue === itemCheckpoint.cursorValue) return;
      const sameLegacyItem = previous?.cursorValue === textHash &&
        (!item.sourceEventAt || matchesLegacyItemTime(kernel, sourceLocator, channelId, textHash, item.sourceEventAt));
      if (previous?.contentHash === itemHash || sameLegacyItem) {
        checkpoints.push(itemCheckpoint);
        return;
      }

      const formatted = [
        headerTag,
        `[${spec.label}]${title ? ` ${title}` : ""}`,
        actor ? `发言/发起方：${actor}` : "",
        text,
      ]
        .filter(Boolean)
        .join("\n");

      appendUnifiedSenseChunks(
        specSlices,
        {
          sourceKey: itemKey,
          sourceKind: "external_plugin",
          sourceLocator,
          channelId,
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
    };

    for (let offset = 0; offset < maxPages; offset++) {
      signal?.throwIfAborted();
      const page = firstPage + offset;
      const argv = buildDeclarativeSenseArgv(spec.argsTemplate, {
        fromIso, untilIso, cursor: pageCursor, page, profile: cliProfile, settings,
      });
      if (spec.numberedPageArg && !argv.includes(spec.numberedPageArg)) argv.push(spec.numberedPageArg, String(page));
      const { stdout } = await execCli(command, argv, signal);
      const { items, nextCursor, hasMore } = parseDeclarativeOutput(stdout, spec);
      for (const raw of items) {
        signal?.throwIfAborted();
        const item = readListItem(raw, spec, untilIso);
        const existingRetry = retries.get(item.itemId);
        const mergedItem: CliListItem = existingRetry
          ? { ...item, attempts: existingRetry.listHash === item.listHash ? existingRetry.attempts : 0 }
          : item;
        if (existingRetry && !dueRetries.has(item.itemId)) retries.set(item.itemId, mergedItem);
        else await collectItem(mergedItem);
      }

      if (spec.numberedPageArg) {
        if (!hasMore) break;
      } else {
        if (!nextCursor || seenCursors.has(nextCursor)) break;
        seenCursors.add(nextCursor);
        pageCursor = nextCursor;
      }
      if (offset + 1 === maxPages) nextWindow = { fromIso, untilIso, page: page + 1, cursor: pageCursor };
    }

    // Use the newest listed metadata for retries. Also retry failed IDs missing from this page or window.
    for (const item of retryBatch) {
      signal?.throwIfAborted();
      await collectItem(item);
    }

    signal?.throwIfAborted();
    const aggregated = aggregateThreadedSenseSlices(specSlices);
    const nextProgress = nextWindow || retries.size ? JSON.stringify({ window: nextWindow, retries: [...retries.values()] }) : "";
    if (nextProgress !== (previousProgress ?? "")) checkpoints.push({
      sourceKey: progressKey, cursorValue: nextProgress,
      previousCursorValue: previousProgress,
    });
    if (!nextWindow) checkpoints.push({
      sourceKey: specCursorKey, cursorValue: untilIso, previousCursorValue: prevCursor?.cursorValue ?? null,
    });
    const last = aggregated.at(-1);
    if (last) {
      last.sourceCheckpoints = [...(last.sourceCheckpoints ?? []), ...checkpoints];
      rawItems.push(...aggregated);
    } else {
      runImmediateTx(kernel.db, () => {
        if (checkpoints.some((cp) => (kernel.getIngestCursor(cp.sourceKey)?.cursorValue ?? null) !== cp.previousCursorValue)) return;
        for (const cp of checkpoints) kernel.setIngestCursor(cp.sourceKey, cp.cursorValue, cp.contentHash);
      });
    }
  }

  return rawItems;
}
