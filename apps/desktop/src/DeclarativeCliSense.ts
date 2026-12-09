import { execFile } from "node:child_process";
import { promisify } from "node:util";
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
  PluginManifest,
  PluginSenseSourceSpec,
} from "../../../packages/shared/src/Types.js";

const execFileAsync = promisify(execFile);
const PATH_ENV = { ...process.env, PATH: `${process.env.PATH ?? ""}:/opt/homebrew/bin:/usr/local/bin` };

export type GenericCliExec = (
  command: string,
  args: string[],
  signal?: AbortSignal
) => Promise<{ stdout: string; stderr: string }>;

const defaultCliExec: GenericCliExec = async (command, args, signal) => {
  const { stdout, stderr } = await execFileAsync(command, args, {
    env: PATH_ENV,
    signal,
    timeout: 45_000,
    maxBuffer: 6 * 1024 * 1024,
  });
  return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
};

function getByDotPath(obj: unknown, dotPath?: string): unknown {
  if (!dotPath || !dotPath.trim() || obj == null || typeof obj !== "object") return undefined;
  let cur: unknown = obj;
  for (const part of dotPath.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function pickFirstString(obj: Record<string, unknown>, paths: Array<string | undefined>): string {
  for (const p of paths) {
    if (!p) continue;
    const val = p.includes(".") ? getByDotPath(obj, p) : obj[p];
    if (typeof val === "string" && val.trim()) return val.trim();
    if (typeof val === "number" && Number.isFinite(val)) return String(val);
  }
  return "";
}

function sanitizeSettingValue(raw: string): string {
  // Block NUL/control bytes; execFile passes argv directly without shell interpolation.
  return raw.replace(/[\0\r\n]+/g, "").trim();
}

/**
 * Safely materialize declarative `argsTemplate` without shell interpolation.
 * Automatically drops optional `--cursor {{cursor}}` flag pairs when `cursor` is empty on page 1.
 */
export function buildDeclarativeSenseArgv(
  template: string[],
  vars: {
    fromIso: string;
    untilIso: string;
    cursor: string;
    settings: Record<string, string>;
  }
): string[] {
  const out: string[] = [];
  for (let i = 0; i < template.length; i++) {
    const raw = template[i]!;
    if (raw === "{{cursor}}") {
      if (!vars.cursor) {
        if (out.length > 0 && out[out.length - 1]!.startsWith("-")) out.pop();
        continue;
      }
      out.push(vars.cursor);
      continue;
    }
    if (raw.includes("{{cursor}}") && !vars.cursor) {
      continue;
    }
    const expanded = raw.replace(/\{\{([^}]+)\}\}/g, (_m, keyRaw: string) => {
      const key = keyRaw.trim();
      if (key === "fromIso") return vars.fromIso;
      if (key === "untilIso") return vars.untilIso;
      if (key === "cursor") return vars.cursor;
      if (key.startsWith("setting.")) {
        const sk = key.slice("setting.".length);
        return sanitizeSettingValue(vars.settings[sk] ?? "");
      }
      return "";
    });
    if (!expanded && raw.startsWith("{{") && raw.endsWith("}}")) {
      if (out.length > 0 && out[out.length - 1]!.startsWith("-")) out.pop();
      continue;
    }
    out.push(expanded);
  }
  return out;
}

function parseDeclarativeOutput(stdout: string, spec: PluginSenseSourceSpec): { items: unknown[]; nextCursor: string } {
  const trimmed = stdout.trim();
  if (!trimmed) return { items: [], nextCursor: "" };

  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const nextCursorVal = spec.nextCursorPath ? getByDotPath(parsed, spec.nextCursorPath) : undefined;
    const nextCursor = typeof nextCursorVal === "string" && nextCursorVal.trim() ? nextCursorVal.trim() : "";
    if (spec.itemsPath) {
      const extracted = getByDotPath(parsed, spec.itemsPath);
      return { items: Array.isArray(extracted) ? extracted : extracted != null ? [extracted] : [], nextCursor };
    }
    if (Array.isArray(parsed)) return { items: parsed, nextCursor };
    if (parsed && typeof parsed === "object") {
      const rec = parsed as Record<string, unknown>;
      for (const fallbackKey of ["items", "data", "messages", "records", "results"]) {
        if (Array.isArray(rec[fallbackKey])) return { items: rec[fallbackKey] as unknown[], nextCursor };
      }
      return { items: [parsed], nextCursor };
    }
    return { items: [parsed], nextCursor };
  } catch {
    // Support Universal Subprocess NDJSON Sense Contract (one JSON object per line) or plain text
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
    if (allJson) return { items: jsonLines, nextCursor: "" };
    return { items: [{ text: trimmed }], nextCursor: "" };
  }
}

/**
 * Universal, vendor-neutral runner for `plugin.senseSources` declared in ANY `plugin.json`.
 * Zero vendor TypeScript required in Veloom host code; supports pagination, incremental cursors,
 * unified noise filtering, sender attribution, owner detection, and thread aggregation.
 */
export async function collectDeclarativeCliPluginSense(params: {
  kernel: LoomKernel;
  source: LoomExternalSourceConfig;
  plugin: PluginManifest;
  ownerIdentifiers?: readonly string[];
  execCli?: GenericCliExec;
  signal?: AbortSignal;
  nowIso?: string;
}): Promise<LoomSenseDeltaItem[]> {
  const { kernel, source, plugin, signal } = params;
  const specs = plugin.senseSources ?? [];
  if (!plugin.cli || specs.length === 0) return [];

  const command = plugin.settings?.cliCommand?.trim() || plugin.cli.command;
  if (!command) return [];

  const execCli = params.execCli ?? defaultCliExec;
  const settings = plugin.settings ?? {};
  const untilIso = params.nowIso ?? new Date().toISOString();
  const baseKey = `ext:${source.sourceId}`;
  const domainScope: LoomDomainScope = source.domainScope === "personal" ? "personal" : "work";
  const headerTag = `[归属域：${domainScope === "personal" ? "个人" : "工作"}][来源：${source.displayName}]${source.scopeInstruction ? ` [巡检范围：${source.scopeInstruction}]` : ""}`;

  const rawItems: LoomSenseDeltaItem[] = [];

  for (const spec of specs) {
    if (signal?.aborted) break;
    // Skip cleanly if required plugin settings (e.g. target channel/group) are not configured
    if ((spec.requiredSettings ?? []).some((k) => !(settings[k] ?? "").trim())) {
      continue;
    }

    const specCursorKey = `${baseKey}:sense:${spec.senseId}`;
    const prevCursor = kernel.getIngestCursor(specCursorKey);
    const fromIso = prevCursor?.cursorValue || new Date(Date.parse(untilIso) - 24 * 60 * 60 * 1000).toISOString();
    const maxPages = Math.max(1, Math.min(spec.maxPages ?? 5, 10));

    let pageCursor = "";
    const seenCursors = new Set<string>();
    const specSlices: LoomSenseDeltaItem[] = [];

    for (let page = 0; page < maxPages; page++) {
      if (signal?.aborted) break;
      const argv = buildDeclarativeSenseArgv(spec.argsTemplate, {
        fromIso,
        untilIso,
        cursor: pageCursor,
        settings,
      });
      const { stdout } = await execCli(command, argv, signal);
      const { items, nextCursor } = parseDeclarativeOutput(stdout, spec);

      for (const raw of items) {
        const rec: Record<string, unknown> =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : { text: String(raw ?? "") };

        const title = pickFirstString(rec, [spec.titlePath, "title", "subject", "name"]);
        const text = pickFirstString(rec, [spec.textPath, "text", "content", "summary", "body", "description"]) || JSON.stringify(rec);
        const actor = pickFirstString(rec, [spec.actorPath, "actor", "senderName", "senderNick", "sender", "author", "from"]);
        const threadKey = pickFirstString(rec, [spec.threadPath, "threadKey", "threadId", "chatId", "groupId", "conversationId"]);
        const rawTime = pickFirstString(rec, [spec.timePath, "eventAt", "createTime", "sentTime", "updatedAt", "createdAt", "time"]);
        const eventAt = rawTime && !Number.isNaN(Date.parse(rawTime)) ? new Date(rawTime).toISOString() : untilIso;
        const itemId =
          pickFirstString(rec, [spec.idPath, "id", "messageId", "taskId", "taskUuid"]) ||
          sha256Hex(`${spec.senseId}|${actor}|${title}|${text.slice(0, 240)}`).slice(0, 16);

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
              domainScope,
              scopeInstruction: source.scopeInstruction,
              contentRevision: itemHash,
            },
          },
          [itemCheckpoint],
          { kernel, ownerIdentifiers: params.ownerIdentifiers }
        );
      }

      if (!nextCursor || seenCursors.has(nextCursor)) break;
      seenCursors.add(nextCursor);
      pageCursor = nextCursor;
    }

    const aggregated = aggregateThreadedSenseSlices(specSlices);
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

  return rawItems;
}
