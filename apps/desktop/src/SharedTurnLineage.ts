import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { relative, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { DocumentScope } from "@veloom/shared/DocumentReader.js";
import { isContainedPathForPlatform } from "@veloom/shared/WinFsHelpers.js";
import {
  checkArtifactStaleness,
  type LineageSourceInput,
  listArtifactLineage,
  recordArtifactLineage,
} from "./ArtifactLineageService.js";

export function computeSyncFileRevision(targetPath: string): string | null {
  try {
    const info = statSync(targetPath);
    if (!info.isFile() || info.size > 20 * 1024 * 1024) return null;
    return createHash("sha256").update(readFileSync(targetPath)).digest("hex");
  } catch {
    return null;
  }
}

export async function computeAsyncFileRevision(targetPath: string): Promise<string | null> {
  try {
    const info = await stat(targetPath);
    if (!info.isFile() || info.size > 20 * 1024 * 1024) return null;
    const bytes = await readFile(targetPath);
    return createHash("sha256").update(bytes).digest("hex");
  } catch {
    return null;
  }
}

export function recordDirectTurnArtifactLineage(params: {
  rawDb: DatabaseSync;
  sessionId: string;
  turnId?: string | null;
  writtenPath: string;
  documentScopes: ReadonlyMap<string, DocumentScope>;
  turnReadSources: ReadonlyMap<string, { revision: string | null; range?: string }>;
}): void {
  try {
    const sources: LineageSourceInput[] = [];
    for (const [srcPath, scope] of params.documentScopes.entries()) {
      sources.push({
        path: srcPath,
        revision:
          typeof (scope as { revision?: unknown })?.revision === "string"
            ? String((scope as { revision?: unknown }).revision)
            : null,
      });
    }
    for (const [srcPath, meta] of params.turnReadSources.entries()) {
      sources.push({
        path: srcPath,
        revision: meta.revision,
        ...(meta.range ? { range: meta.range } : {}),
      });
    }
    if (sources.length > 0) {
      recordArtifactLineage(params.rawDb, {
        sessionId: params.sessionId,
        turnId: params.turnId ?? null,
        outputPath: params.writtenPath,
        outputRevision: computeSyncFileRevision(params.writtenPath),
        sources,
      });
    }
  } catch {
    // non-fatal lineage tracking
  }
}

export async function buildStaleArtifactPromptSection(params: {
  rawDb: DatabaseSync;
  sessionId: string;
  resolvedProjectRoot: string;
  sessionAuthorizedPaths: ReadonlySet<string>;
}): Promise<string | null> {
  try {
    const { rawDb, sessionId, resolvedProjectRoot, sessionAuthorizedPaths } = params;
    const candidateOutputs = new Set<string>();
    for (const p of sessionAuthorizedPaths) {
      if (isContainedPathForPlatform(resolve(p), resolvedProjectRoot)) candidateOutputs.add(resolve(p));
    }
    for (const rec of listArtifactLineage(rawDb, { sessionId, limit: 15 })) {
      if (isContainedPathForPlatform(rec.outputPath, resolvedProjectRoot)) {
        candidateOutputs.add(rec.outputPath);
      }
      if (candidateOutputs.size >= 5) break;
    }
    const staleLines: string[] = [];
    for (const outPath of [...candidateOutputs].slice(0, 5)) {
      const report = await checkArtifactStaleness(rawDb, outPath).catch(() => null);
      if (!report?.stale) continue;
      const changed = report.sources
        .filter((s) => s.status !== "unchanged")
        .slice(0, 4)
        .map((s) => `${relative(resolvedProjectRoot, s.sourcePath) || s.sourcePath} (${s.status})`)
        .join(", ");
      if (changed) {
        staleLines.push(`- ${relative(resolvedProjectRoot, outPath) || outPath}: 来源已变更 [${changed}]`);
      }
    }
    if (staleLines.length > 0) {
      return `<veloom_artifact_staleness>\n以下既有交付产物的上游来源材料已更新或缺失，如需续改请优先重新核对对应来源：\n${staleLines.join("\n")}\n</veloom_artifact_staleness>`;
    }
  } catch {
    // non-fatal staleness check
  }
  return null;
}
