import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { sanitizeProjectDirName } from "../../../packages/context-loom/src/Schema.js";
import type { LoomSenseDeltaItem } from "../../../packages/shared/src/Types.js";
import { BackupFileTransaction, readOptional, resolveUnder, safeSegment, type FileChange } from "./BackupFiles.js";

export const inboxDate = /^\d{4}-\d{2}-\d{2}$/;
const assetPattern = /^assets\/(\d{4}-\d{2}-\d{2})\/(?:[a-f0-9]{64}|\d{6}-[a-f0-9]{6}-\d+)\.(?:png|jpe?g|webp|gif)$/i;
const locks = new Map<string, Promise<unknown>>();

export function withInboxLock<T>(dataDir: string, action: () => T | Promise<T>): Promise<T> {
  const key = resolve(dataDir);
  const next = (locks.get(key) ?? Promise.resolve()).catch(() => {}).then(action);
  locks.set(key, next);
  return next.finally(() => { if (locks.get(key) === next) locks.delete(key); });
}

export function inboxScope(id: string): string {
  const scope = sanitizeProjectDirName(id);
  if (!safeSegment(scope)) throw new Error("收集库标识无效");
  return scope;
}

export function inboxAsset(path: string, date?: string): boolean {
  const match = assetPattern.exec(path);
  return !!match && (!date || match[1] === date);
}

export function inboxArchiveName(name: string): boolean {
  const [base, scope, ...parts] = name.split("/");
  if (base !== "inbox" || !safeSegment(scope) || !/^[a-zA-Z0-9._-]+$/.test(scope)) return false;
  const leaf = parts.join("/");
  return leaf === "pending.json" || /^\d{4}-\d{2}-\d{2}\.md$/.test(leaf) || inboxAsset(leaf);
}

export function portableInboxPath(value: unknown, scope: string): string | undefined {
  if (typeof value !== "string") return;
  const path = value.replace(/\\/g, "/");
  const match = path.match(/(?:^|\/)(inbox\/[a-zA-Z0-9._-]+\/(?:assets\/[^/]+\/[^/]+|\d{4}-\d{2}-\d{2}\.md))$/);
  const name = match?.[1] ?? `inbox/${scope}/${path}`;
  if (inboxArchiveName(name) && !name.endsWith("/pending.json")) return name;
}

export function managedAsset(date: string, bytes: Buffer, extension: string): string {
  const ext = extension.toLowerCase().replace(/^\.jpeg$/, ".jpg");
  const rel = `assets/${date}/${createHash("sha256").update(bytes).digest("hex")}${ext}`;
  if (!inboxAsset(rel)) throw new Error("收集图片格式无效");
  return rel;
}

export function dayEntries(markdown: string): Array<{ id: string; body: string }> {
  const heads = [...markdown.matchAll(/^### \d{2}:\d{2}(?: · (?:工作|个人))? <!-- (cap_[a-f0-9]{12}) -->[ \t]*\r?$/gm)];
  return heads.map((head, index) => ({
    id: head[1], body: markdown.slice(head.index!, heads[index + 1]?.index ?? markdown.length),
  }));
}

export function mapDayAssets(markdown: string, date: string, replace: (rel: string) => string): string {
  return markdown.replace(/(!\[(?:\\.|[^\]\\\r\n])*\]\()(assets\/[^)\s]+)(\))/g, (match, start, rel, end) =>
    inboxAsset(rel, date) ? start + replace(rel) + end : match);
}

export function parsePending(raw: Buffer | undefined): LoomSenseDeltaItem[] {
  if (!raw) return [];
  const value: unknown = JSON.parse(raw.toString("utf8"));
  if (!Array.isArray(value) || value.some((row) => row?.sourceKind !== "quick_inbox" || typeof row.sourceKey !== "string")) {
    throw new Error("收集箱待整理记录格式无效");
  }
  return value;
}

export function readPending(dataDir: string, scope: string): LoomSenseDeltaItem[] {
  return parsePending(readOptional(resolveUnder(dataDir, `inbox/${scope}/pending.json`)));
}

export function plannedFile(root: string, rel: string, contents: Buffer | string, createOnly = false): FileChange {
  return { root, rel, contents: Buffer.isBuffer(contents) ? contents : Buffer.from(contents), executable: false, createOnly };
}

export async function commitInboxFiles(changes: FileChange[]): Promise<void> {
  const tx = new BackupFileTransaction();
  let committed = false;
  let rolledBack = false;
  try {
    await tx.stageAsync(changes);
    tx.publish();
    committed = true;
  } finally {
    try {
      if (!committed) tx.rollback();
      rolledBack = true;
    } finally {
      if (committed || rolledBack) tx.cleanup(!committed);
    }
  }
}

export function uniqueProjectName(root: string, proposed: string, reserved: Set<string>): string {
  const name = basename(proposed).replace(/[\\:\x00-\x1f]/g, "_");
  if (!safeSegment(name)) throw new Error("项目文件名无效");
  const extension = extname(name);
  const stem = basename(name, extension);
  let sequence = 1;
  let candidate = name;
  while (reserved.has(candidate.normalize("NFC").toLowerCase()) || lstatSync(join(root, candidate), { throwIfNoEntry: false })) {
    candidate = `${stem}-${++sequence}${extension}`;
  }
  reserved.add(candidate.normalize("NFC").toLowerCase());
  return candidate;
}
