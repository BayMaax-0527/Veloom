import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, extname, join, relative, resolve } from "node:path";
import { check, requireItem } from "@veloom/context-loom/core/Contracts";
import type { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { type Card, parse, permitted } from "@veloom/context-loom/lite/LoomWork";
import type { PromptAttachment } from "@veloom/shared/CoreTypes.js";
import { documentIdentity } from "@veloom/shared/DocumentReader.js";
import type {
  LiteArtifactView,
  LiteFacets,
  LiteProductPreview,
  LiteRequest,
} from "@veloom/shared/LoomLite.js";
import { parseMindMapJson, serializeMindMapToPlaybook } from "@veloom/shared/Mindmap.js";
import { projectFileIdentity, readEditableText, resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import {
  normalizePathForCompare,
  pathsEqual,
  sanitizeWindowsSafeFilename,
} from "@veloom/shared/WinFsHelpers.js";
import { dialog, shell } from "electron";
import { inspectHostPathsForChat } from "./ChatAttachments.js";
import { bindDocumentScopes, restoreChatImageAttachments } from "./ChatImageHistory.js";
import type { Access } from "./CoreAccess.js";
import { assertMindMapBranches } from "./DocumentPromptCompiler.js";
import { recoveredLoomiFile } from "./LoomiReplication.js";
import type { ChatInput } from "./LoomiRuns.js";
import type { MainRuntime } from "./MainRuntime.js";
import { readOfficePreviewData } from "./OfficePreview.js";
import { isBlockedSensitiveHostPath } from "./SecurityRules.js";
import { readSpreadsheetPreview } from "./Spreadsheet.js";

type Selected = { identity: string; real: string; selectedAt: number };
const SELECTION_TTL_MS = 30 * 60 * 1000;
const selections = new WeakMap<object, Map<string, Promise<Selected | null>>>();
// The renderer can request only files from this window's picker or native drop.
export function selectFiles(sender: object, paths: string[]) {
  const selected = selections.get(sender) ?? new Map<string, Promise<Selected | null>>();
  selections.set(sender, selected);
  const now = Date.now();
  // A folder may contain more than one IPC batch. Do not evict still-valid
  // grants selected at the start of the same drop. release() consumes them.
  for (const [path, pending] of selected)
    void pending.then((item) => {
      if ((!item || now - item.selectedAt > SELECTION_TTL_MS) && selected.get(path) === pending)
        selected.delete(path);
    });
  for (const p of paths) {
    selected.set(
      p,
      realpath(p)
        .then(async (real) => {
          if (isBlockedSensitiveHostPath({ realTargetPath: real }).blocked) return null;
          return { identity: await projectFileIdentity(real), real, selectedAt: now };
        })
        .catch(() => null)
    );
  }
}

export async function isSelectedFileForSender(sender: object, rawPath: string): Promise<boolean> {
  const selected = selections.get(sender);
  if (!selected || selected.size === 0 || !rawPath?.trim()) return false;
  const targetReal = await realpath(rawPath).catch(() => null);
  if (!targetReal) return false;
  const targetIdentity = await projectFileIdentity(targetReal).catch(() => null);
  if (!targetIdentity) return false;
  const now = Date.now();
  const direct = selected.get(rawPath);
  if (direct) {
    const item = await direct.catch(() => null);
    if (
      item &&
      now - item.selectedAt <= SELECTION_TTL_MS &&
      pathsEqual(item.real, targetReal) &&
      item.identity === targetIdentity
    ) {
      return true;
    }
  }
  for (const entryPromise of selected.values()) {
    const item = await entryPromise.catch(() => null);
    if (
      item &&
      now - item.selectedAt <= SELECTION_TTL_MS &&
      pathsEqual(item.real, targetReal) &&
      item.identity === targetIdentity
    ) {
      return true;
    }
  }
  return false;
}

export async function inspectLoomiReplication(
  rt: MainRuntime,
  sender: object,
  paths: string[],
  projectId?: string,
  purpose: "replicate" | "replay" = "replicate"
) {
  const rawPaths: string[] = [];
  const warnings: string[] = [];
  for (const path of paths) {
    if (await isSelectedFileForSender(sender, path)) rawPaths.push(path);
    else warnings.push("文件未由本窗口选择或已变化，请重新选择 " + basename(path));
  }
  const projectRoot = projectId ? rt.db.listProjects().find((p) => p.id === projectId)?.path : undefined;
  const { protectedFilePatterns } = await rt.configStore.getPermissionPolicy();
  const files = new Set<string>();
  const inspected = await inspectHostPathsForChat({
    rawPaths,
    purpose,
    projectRoot,
    authorizedLocalPaths: files,
    dataDir: rt.dataDir,
    allowedDataSubdirs: projectRoot ? [projectRoot] : [],
    protectedFilePatterns,
  });
  // Register files resolved under a selected directory with this same window.
  selectFiles(
    sender,
    [...files].filter((path) => !rawPaths.includes(path))
  );
  return { attachments: inspected.attachments, warnings: [...warnings, ...inspected.warnings] };
}

export async function revokeSelectedFiles(sender: object, paths: readonly string[]): Promise<number> {
  const selected = selections.get(sender);
  if (!selected || selected.size === 0 || paths.length === 0) return 0;
  const targetRawPaths = new Set<string>();
  const targetRealPaths = new Set<string>();
  for (const raw of paths) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed) continue;
    targetRawPaths.add(normalizePathForCompare(trimmed));
    targetRawPaths.add(normalizePathForCompare(resolve(trimmed)));
    const real = await realpath(trimmed).catch(() => null);
    if (real) targetRealPaths.add(normalizePathForCompare(real));
  }
  if (targetRawPaths.size === 0) return 0;
  let removed = 0;
  for (const [key, entryPromise] of [...selected.entries()]) {
    if (
      targetRawPaths.has(normalizePathForCompare(key)) ||
      targetRawPaths.has(normalizePathForCompare(resolve(key)))
    ) {
      selected.delete(key);
      removed += 1;
      continue;
    }
    const resolved = await entryPromise.catch(() => null);
    const resolvedKey = resolved ? normalizePathForCompare(resolved.real) : null;
    if (resolvedKey && (targetRealPaths.has(resolvedKey) || targetRawPaths.has(resolvedKey))) {
      selected.delete(key);
      removed += 1;
    }
  }
  return removed;
}
// Only plain questions without tools or retained products may return their empty
// working directory. Pop synchronously so overlapping windows never share it.
export const LOOMI_WORKSPACE_PREFIX = "loomi:";

export function parseManagedLoomiWorkspaceId(workspace?: string | null): string | undefined {
  if (!workspace) return undefined;
  if (workspace.startsWith(LOOMI_WORKSPACE_PREFIX)) return workspace.slice(LOOMI_WORKSPACE_PREFIX.length);
  if (workspace.startsWith("velo:")) return workspace.slice(5);
  return undefined;
}

const MAX_SCOPE_WORKSPACES_PER_RUNTIME = 64;
const idle = new WeakMap<MainRuntime, string[]>();
const scopeWorkspaces = new WeakMap<MainRuntime, Map<string, string>>();

function getScopeWorkspaces(rt: MainRuntime): Map<string, string> {
  let map = scopeWorkspaces.get(rt);
  if (!map) {
    map = new Map();
    scopeWorkspaces.set(rt, map);
  }
  return map;
}

function isBoundToAnyScope(rt: MainRuntime, workspaceId: string): boolean {
  const map = scopeWorkspaces.get(rt);
  if (!map) return false;
  for (const bound of map.values()) {
    if (bound === workspaceId) return true;
  }
  return false;
}

function rememberScopeWorkspace(rt: MainRuntime, scopeKey: string, workspaceId: string): void {
  const map = getScopeWorkspaces(rt);
  map.delete(scopeKey);
  map.set(scopeKey, workspaceId);
  while (map.size > MAX_SCOPE_WORKSPACES_PER_RUNTIME) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function releaseEmptyWorkspace(rt: MainRuntime, project: Project) {
  const workspaceId = parseManagedLoomiWorkspaceId(project.id);
  if (!workspaceId) return;
  if (isBoundToAnyScope(rt, workspaceId)) return;
  const ids = idle.get(rt) ?? [];
  if (!ids.includes(workspaceId)) ids.push(workspaceId);
  idle.set(rt, ids);
}

async function resolveExistingManagedDir(
  rt: MainRuntime,
  folder: string,
  id: string
): Promise<string | null> {
  const currentDir = join(folder, id);
  if ((await lstat(currentDir).catch(() => null))?.isDirectory()) return currentDir;
  const legacyDir = join(rt.dataDir, "velo-products", id);
  if ((await lstat(legacyDir).catch(() => null))?.isDirectory()) return legacyDir;
  return null;
}

async function managed(rt: MainRuntime, id?: string, scopeKey?: string) {
  const folder = join(rt.dataDir, "loomi-products");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  check((await lstat(folder)).isDirectory(), "成果目录不可用");
  if (!id && scopeKey) {
    const bound = scopeWorkspaces.get(rt)?.get(scopeKey);
    if (bound && (await resolveExistingManagedDir(rt, folder, bound))) {
      id = bound;
    }
  }
  if (!id) {
    const pool = idle.get(rt);
    while (pool?.length) {
      const available = pool.pop();
      if (!available || isBoundToAnyScope(rt, available)) continue;
      const path = join(folder, available);
      if ((await lstat(path).catch(() => null))?.isDirectory() && (await readdir(path)).length === 0) {
        id = available;
        break;
      }
    }
  }
  if (!id) {
    id = randomUUID();
    await mkdir(join(folder, id), { mode: 0o700 });
  }
  check(/^[a-f0-9-]{36}$/.test(id), "原成果目录不存在");
  const targetDir = await resolveExistingManagedDir(rt, folder, id);
  check(targetDir, "原成果目录不存在");
  if (scopeKey) rememberScopeWorkspace(rt, scopeKey, id);
  return { id: LOOMI_WORKSPACE_PREFIX + id, name: "临时成果", path: await realpath(targetDir) };
}
export async function turnProject(
  rt: MainRuntime,
  r: ChatInput,
  prior?: LiteFacets,
  _popup = false,
  scopeKey?: string,
  previousWorkspace?: string
) {
  const execution = prior?.execution;
  const projectId = execution?.projectId ?? (execution?.workspace ? undefined : r.projectId);
  if (!projectId) {
    if (
      !execution?.workspace &&
      previousWorkspace &&
      scopeKey &&
      (await resolveExistingManagedDir(rt, join(rt.dataDir, "loomi-products"), previousWorkspace))
    )
      rememberScopeWorkspace(rt, scopeKey, previousWorkspace);
    return managed(rt, execution?.workspace, scopeKey);
  }
  const project = requireItem(
    rt.db.listProjects().find((p) => p.id === projectId),
    "原项目不可用，未访问其他同名项目"
  );
  if (!execution?.projectId && rt.activeProjectId !== null && projectId !== rt.activeProjectId) {
    const hasAttachmentInProject = Boolean(
      r.attachments?.some((a) => {
        if (a.kind !== "file" || !a.path) return false;
        try {
          resolveProjectPath(project.path, a.path);
          return true;
        } catch {
          return false;
        }
      })
    );
    check(hasAttachmentInProject, "当前项目已变化，请重新选择");
  }
  return project;
}
export type Project = Awaited<ReturnType<typeof turnProject>>;
export const assertInside = (path: string, root: string) => resolveProjectPath(root, path);

export async function prepareFiles(
  rt: MainRuntime,
  project: Project,
  input: ChatInput,
  popup: boolean,
  signal: AbortSignal
) {
  const sender = (popup ? rt.loomiPopup : rt.mainWindow)?.webContents;
  const selected = sender && selections.get(sender);
  const selectedForTurn = new Map<string, Promise<Selected | null>>();
  const verifiedFiles = new Map<string, string>();
  const sessionAuthorizedPaths = new Set<string>();
  const policy = await rt.configStore.getPermissionPolicy();
  const protectedFilePatterns = policy.protectedFilePatterns;
  const items: PromptAttachment[] = [];
  for (const raw of input.attachments ?? []) {
    signal.throwIfAborted();
    if (raw.path) {
      const recovered = recoveredLoomiFile(raw);
      const selection = recovered ? undefined : selected?.get(raw.path);
      if (selection) selectedForTurn.set(raw.path, selection);
      const item = recovered ?? (await selection);
      check(
        item &&
          Date.now() - item.selectedAt <= SELECTION_TTL_MS &&
          (await realpath(raw.path)) === item.real &&
          item.identity === (await projectFileIdentity(item.real)),
        "文件未由本窗口选择或已变化，请重新选择"
      );
      const intake = await inspectHostPathsForChat({
        rawPaths: [item.real],
        projectRoot: project.path,
        authorizedLocalPaths: sessionAuthorizedPaths,
        dataDir: rt.dataDir,
        allowedDataSubdirs: [project.path],
        protectedFilePatterns,
      });
      const file = requireItem(intake.attachments[0], intake.warnings[0] ?? "无法读取附件");
      check(file.path === item.real && !file.isDirectory, "请选择单个文件");
      verifiedFiles.set(item.real, item.identity);
      items.push({
        ...file,
        id: raw.id,
        replicationRole: raw.replicationRole,
        replicationSingle: raw.replicationSingle,
        nodeIds: raw.nodeIds,
        ...(raw.docScope ? { docScope: raw.docScope } : {}),
      });
    } else if (raw.kind === "image" && raw.dataBase64) {
      items.push({
        id: raw.id,
        name: raw.name,
        kind: "image",
        dataBase64: raw.dataBase64,
        mimeType: raw.mimeType,
      });
    } else if (raw.kind === "pasted_text" && raw.previewText) {
      items.push({ id: raw.id, name: raw.name, kind: "pasted_text", previewText: raw.previewText });
    } else if (raw.kind === "quote" && raw.quote) {
      items.push({ id: raw.id, name: raw.name, kind: "quote", quote: raw.quote });
    } else throw new Error("附件内容缺失，请重新选择");
  }
  const access = {
    projectRoot: project.path,
    authorizedLocalPaths: sessionAuthorizedPaths,
    assertInsideProject: assertInside,
    signal,
    dataDir: rt.dataDir,
    protectedFilePatterns,
  };
  await assertMindMapBranches(items, access);
  const safeAttachments = await restoreChatImageAttachments(items, access);
  check(
    !safeAttachments.some((a) => a.kind === "image" && !a.dataBase64),
    "图片编码不支持，请换用 PNG 或 JPEG"
  );
  const documentScopes = await bindDocumentScopes(safeAttachments, access);
  const release = () => {
    for (const [path, grant] of selectedForTurn) if (selected?.get(path) === grant) selected.delete(path);
  };
  return {
    sessionAuthorizedPaths,
    safeAttachments,
    documentScopes,
    protectedFilePatterns,
    release,
    verifiedFiles,
  };
}
export async function writtenProducts(rt: MainRuntime, project: Project, paths: string[]) {
  const out: LiteArtifactView[] = [];
  const seen = new Set<string>();
  const policy = await rt.configStore.getPermissionPolicy();
  for (const p of paths) {
    const path = await resolveProjectPath(project.path, p).catch(() => null);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    if (
      isBlockedSensitiveHostPath({
        realTargetPath: path,
        dataDir: rt.dataDir,
        allowedDataSubdirs: [project.path],
        protectedFilePatterns: policy.protectedFilePatterns,
      }).blocked
    )
      continue;
    const identity = await documentIdentity(path).catch(() => null);
    if (!identity) continue;
    out.push({
      id: randomUUID(),
      revision: 1,
      title: basename(path),
      meta: relative(project.path, path),
      filePath: path,
      kind: path.endsWith(".vmap") ? "mindmap" : "document",
      digest: identity.revision,
      projectId: project.id.startsWith("loomi:") ? undefined : project.id,
    });
  }
  return out;
}

export async function handleProduct(
  rt: MainRuntime,
  store: LoomLiteDb,
  r: Extract<LiteRequest, { op: "openProduct" | "saveProduct" | "previewProduct" }>,
  access?: Access,
  onSaved?: () => void
): Promise<LiteProductPreview | undefined> {
  const load = () => {
    const card = store.db
      .prepare("SELECT * FROM work_cards WHERE card_id=?")
      .get(r.cardId) as unknown as Card;
    check(card && card.card_state === "open" && permitted(store.db, card, false), "成果不可用或已是旧版本");
    const f = parse<LiteFacets>(card.facets_json);
    const p = f.artifacts?.find((x) => x.id === r.productId);
    check(p && p.revision === r.revision, "请重新打开当前成果");
    return { p, f };
  };
  const { p, f } = load();
  const { filePath: file, digest } = p;
  if (r.op === "saveProduct" && !file && p.kind === "document" && p.content) {
    const name = sanitizeWindowsSafeFilename(basename(p.title).replace(/\.md$/i, ""), {
      fallback: "文档",
      replacement: "_",
      maxLength: 60,
    });
    await saveProductCopy(
      name + ".md",
      async () => {
        const live = load().p;
        check(!live.filePath && live.content === p.content, "内容已变化，请重新打开");
        return Buffer.from(p.content!);
      },
      onSaved
    );
    return;
  }
  check(file && digest && f.execution, "请重新打开当前成果");
  const project = await turnProject(rt, { op: "chat", text: "" }, f);
  void access;
  const current = async () => {
    const [actual] = await writtenProducts(rt, project, [file]);
    check(
      Boolean(actual?.filePath && pathsEqual(actual.filePath, file)) &&
        actual.digest === digest &&
        load().p.digest === digest,
      "文件已变化，无法使用旧版"
    );
  };
  await current();
  if (r.op === "previewProduct") {
    let preview: LiteProductPreview;
    const ext = extname(file).toLowerCase();
    if ([".xlsx", ".xlsm", ".csv", ".tsv"].includes(ext))
      preview = { kind: "sheet", data: await readSpreadsheetPreview(file, r.target) };
    else if ([".pdf", ".docx", ".pptx"].includes(ext))
      preview = {
        kind: "office",
        data: await readOfficePreviewData(file, join(rt.dataDir, "preview-cache")),
      };
    else {
      const { content } = await readEditableText(file);
      preview =
        ext === ".vmap"
          ? { kind: "mindmap", text: serializeMindMapToPlaybook(parseMindMapJson(content)) }
          : { kind: "text", text: content };
    }
    await current();
    return preview;
  }
  if (r.op === "openProduct") {
    if (
      ![
        ".pdf",
        ".txt",
        ".md",
        ".docx",
        ".xlsx",
        ".xlsm",
        ".pptx",
        ".png",
        ".jpg",
        ".jpeg",
        ".webp",
        ".csv",
      ].includes(extname(file).toLowerCase())
    ) {
      shell.showItemInFolder(file);
      return;
    }
    const error = await shell.openPath(file);
    check(!error, error);
  } else {
    await saveProductCopy(
      basename(file),
      async () => {
        await current();
        const bytes = await readFile(file);
        check(createHash("sha256").update(bytes).digest("hex") === digest, "文件已变化，请重新打开");
        return bytes;
      },
      onSaved
    );
  }
}

async function saveProductCopy(name: string, read: () => Promise<Buffer>, onSaved?: () => void) {
  const choice = await dialog.showSaveDialog({ title: "保存成果副本", defaultPath: name });
  if (!choice.filePath || choice.canceled) return;
  check(extname(choice.filePath).toLowerCase() === extname(name).toLowerCase(), "另存时请保留原文件格式");
  const bytes = await read();
  const existing = await lstat(choice.filePath).catch(() => null);
  if (existing) {
    check(existing.isFile() && !existing.isSymbolicLink(), "目标路径不是可覆盖的普通文件");
    await shell.trashItem(choice.filePath);
  }
  await writeFile(choice.filePath, bytes, { flag: "wx", mode: 0o600 });
  onSaved?.();
}
