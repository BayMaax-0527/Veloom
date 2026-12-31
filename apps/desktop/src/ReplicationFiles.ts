import { realpath } from "node:fs/promises";
import { basename } from "node:path";
import { projectFileIdentity } from "@veloom/shared/ProjectFiles.js";
import type { MessageRecord, PromptAttachment } from "@veloom/shared/Types.js";
import { isContainedPathForPlatform } from "@veloom/shared/WinFsHelpers.js";
import { expandReplicationInputs } from "./ChatAttachments.js";
import { materialKey } from "./ReplicationPrompt.js";

// Host records live with the owning goal, never in renderer-supplied attachment
// metadata. Preserve the effective role separately from a user's manual choice.
export interface ReplicationFile {
  path: string;
  identity: string;
  role?: PromptAttachment["replicationRole"];
  manual: boolean;
  id?: string;
  docScope?: PromptAttachment["docScope"];
  nodeIds?: PromptAttachment["nodeIds"];
}

export async function verifiedReplicationFile(path: string, identity: string) {
  return (
    (await realpath(path).catch(() => null)) === path &&
    (await projectFileIdentity(path).catch(() => null)) === identity
  );
}

export async function collectRunInputs(
  fresh: ReadonlyMap<string, PromptAttachment>,
  saved: readonly ReplicationFile[],
  projectRoot: string,
  dataDir: string,
  protectedFilePatterns: string[] | undefined,
  signal: AbortSignal,
  learn: boolean,
  materialHistory?: readonly MessageRecord[],
  current: readonly ReplicationFile[] = []
) {
  // Suggestions describe exactly the batch just seen in the composer. Do not
  // run target inference against a merged list of old and new selections.
  const selections = new Map<string, PromptAttachment[]>();
  for (const file of fresh.values()) {
    if (!file.path) continue;
    const list = selections.get(file.path) ?? [];
    list.push(file);
    selections.set(file.path, list);
  }
  const added = await expandReplicationInputs(
    new Map([...selections].map(([path, items]) => [path, items[0]])),
    projectRoot,
    dataDir,
    protectedFilePatterns,
    signal,
    learn
  );
  const records = new Map(saved.map((file) => [materialKey(file), file]));
  function record(file: ReplicationFile) {
    const key = materialKey(file);
    const old = records.get(key);
    if (!file.manual && old?.manual && old.identity === file.identity) return old;
    records.set(key, file);
    return file;
  }
  // These files were accepted in this turn, after the recipient history snapshot.
  // Keep each batch's roles but revalidate file identities like any saved input.
  const currentPaths = new Set<string>();
  for (const file of current) {
    record(file);
    currentPaths.add(file.path);
  }
  const missing = [...added.unreadable];
  const roles = new Map<string, PromptAttachment["replicationRole"]>();
  const confirmed = new Map<string, PromptAttachment>();
  // The user may have limited the materials passed to another recipient.
  // Cold-start grants only restore files still visible to that recipient.
  const visible = new Set<string>();
  const folders: string[] = [];
  if (saved.length && materialHistory) {
    for (const message of materialHistory) {
      if (message.role !== "user") continue;
      for (const file of message.attachments ?? []) {
        if (file.kind !== "file" || !file.path) continue;
        if (file.isDirectory) folders.push(file.path);
        else visible.add(file.path);
      }
    }
  }
  for (const item of records.values()) {
    signal.throwIfAborted();
    if (added.paths.has(item.path)) {
      if (!(await verifiedReplicationFile(item.path, item.identity))) records.delete(materialKey(item));
      continue;
    }
    if (
      materialHistory &&
      !currentPaths.has(item.path) &&
      !visible.has(item.path) &&
      !folders.some((root) => isContainedPathForPlatform(item.path, root))
    )
      continue;
    if (await verifiedReplicationFile(item.path, item.identity)) {
      confirmed.set(item.path, {
        id: item.path,
        path: item.path,
        kind: "file",
        name: basename(item.path),
        replicationRole: item.role,
      });
    } else missing.push(item.path);
  }
  if (confirmed.size) {
    const prior = await expandReplicationInputs(
      confirmed,
      projectRoot,
      dataDir,
      protectedFilePatterns,
      signal
    );
    for (const [path, role] of prior.roles) roles.set(path, role);
    missing.push(...prior.unreadable);
  }
  for (const [path, role] of added.roles) {
    signal.throwIfAborted();
    const identity = await projectFileIdentity(path).catch(() => null);
    if (!identity || (await realpath(path).catch(() => null)) !== path) {
      missing.push(path);
      continue;
    }
    const scoped = selections.get(path);
    if (!scoped) record({ path, identity, role, manual: false });
    for (const { replicationRole: manual, id, docScope, nodeIds } of scoped ?? [])
      record({ path, identity, role: manual ?? role, manual: Boolean(manual), id, docScope, nodeIds });
    roles.set(path, role);
  }
  // File permissions remain path-based. Selection and role are per region, including on resume.
  const active = [...records.values()].filter((item) => roles.has(item.path));
  const explicitTargets = new Set<string>();
  for (const item of active) {
    if (item.role === "target" && item.manual) explicitTargets.add(item.path);
    if (item.role === "target" || !explicitTargets.has(item.path)) roles.set(item.path, item.role);
  }
  return {
    records: [...records.values()],
    paths: new Set(roles.keys()),
    roles,
    explicitTargets,
    prompt: JSON.stringify({
      files: active.map(({ path, role, docScope }) => ({ path, role, docScope })),
      unreadable: missing,
    }),
  };
}
