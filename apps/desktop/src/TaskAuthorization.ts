import { lstatSync, realpathSync } from "node:fs";
import { dirname, extname, relative, resolve, sep } from "node:path";
import type { TaskAccess } from "@veloom/shared/TaskAccess.js";
import type { PermissionPolicy } from "@veloom/shared/Types.js";
import {
  isDirectCanonicalMatch,
  normalizePathForCompare,
  pathsEqual,
  safeRelativeInsideRoot,
} from "@veloom/shared/WinFsHelpers.js";
import type { ToolPermission } from "./ExternalToolPermissions.js";
import { isSearchEngineSerpUrl } from "./WebSearchPolicy.js";

type Ask = (p: ToolPermission, signal?: AbortSignal) => Promise<boolean>;
const extensions = new Set([".txt", ".md", ".csv", ".docx", ".xlsx", ".pptx", ".vmap"]);
function stamp(path: string) {
  try {
    const info = lstatSync(path, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n) throw new Error("无法核对文件身份，操作已停止。");
    return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join("/");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}
function directory(dir: string) {
  // An approved new file may live in a directory the writer has yet to create.
  // Pin the closest existing ancestor and recheck it when the writer reports success.
  for (;;) {
    try {
      const info = lstatSync(dir, { bigint: true });
      const real = realpathSync(dir);
      if (!info.isDirectory() || !isDirectCanonicalMatch(dir, real)) throw new Error("成果目录已变化。");
      return {
        dir,
        key: JSON.stringify([normalizePathForCompare(real), String(info.dev), String(info.ino)]),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(dir) === dir) throw error;
      dir = dirname(dir);
    }
  }
}

function webDecisionKey(p: ToolPermission) {
  if (p.searchQuery) return "query:" + p.searchQuery.trim().toLowerCase().replace(/\s+/g, " ");
  if (p.page && URL.canParse(p.page)) {
    const target = new URL(p.page);
    target.hash = "";
    return "page:" + target.href;
  }
  return p.permKey;
}

// A wider action requires a live, single-use decision. It never changes the task policy.
export async function askSingleEdit(p: ToolPermission, ask: Ask | undefined, signal?: AbortSignal) {
  if (signal?.aborted || !p.title.trim() || !p.permKey || !ask) return false;
  const expiry = AbortSignal.timeout(180000);
  const active = signal ? AbortSignal.any([signal, expiry]) : expiry;
  try {
    const answer = await ask({ ...p, onceOnly: true, grantTask: undefined }, active);
    return answer === true && !active.aborted;
  } catch {
    return false;
  }
}

export function taskAuthorization({
  root,
  access,
  policy,
  managed,
  ask,
  current,
}: {
  root: string;
  access?: TaskAccess;
  policy: PermissionPolicy;
  managed?: boolean;
  ask: Ask;
  current: () => boolean;
}) {
  const created = new Map<string, string>();
  const directories = new Map<string, string>();
  const pending = new Map<string, Promise<boolean>>();
  const refused = new Set<string>();
  const writing = new Map<string, ReturnType<typeof directory>>();
  const preset = access?.preset ?? "ask";
  const fileDecision = async (p: ToolPermission, elevated: boolean, signal?: AbortSignal) => {
    const file = p.file!;
    const path = resolve(file.path);
    const rel = safeRelativeInsideRoot(root, path);
    if (!rel || access?.readOnly) return false;
    const parent = directory(dirname(path));
    const identity = parent.key;
    const dir = dirname(path);
    const dirKey = normalizePathForCompare(dir);
    const pathKey = normalizePathForCompare(path);
    const before = stamp(path);
    const check = () =>
      current() && !signal?.aborted && directory(dir).key === identity && stamp(path) === before;
    if (directories.has(dirKey) && directories.get(dirKey) !== identity)
      throw new Error("成果目录已被替换。");
    if (created.has(pathKey)) {
      if (created.get(pathKey) !== before) throw new Error("成果已被修改，请保留当前版本并重新核对。");
      if (directories.has(dirKey) && check()) {
        writing.set(pathKey, parent);
        return true;
      }
    }
    if (refused.has(pathKey)) return false;
    const safeNew =
      file.create &&
      !before &&
      extensions.has(extname(path).toLowerCase()) &&
      !rel.split(sep).some((part) => part.startsWith("."));
    if (!safeNew) {
      if (elevated && !p.requireLiveConfirm) return check();
      const ok = await askSingleEdit({ ...p, title: "核对单次修改 · " + rel }, ask, signal);
      if (!ok) refused.add(pathKey);
      return ok && check();
    }
    const reusable = policy.rememberSessionApprovals !== false && !p.requireLiveConfirm;
    if (p.requireLiveConfirm) {
      const ok = await askSingleEdit({ ...p, title: "核对单次新建 · " + rel }, ask, signal);
      if (!ok) refused.add(pathKey);
      if (!ok || !check()) return false;
      writing.set(pathKey, parent);
      return true;
    }
    if (!directories.has(dirKey) && !managed && !elevated && !policy.autoApproveProjectWrites) {
      const existing = pending.get(dirKey);
      if (existing) {
        await existing;
        if (!directories.has(dirKey)) return false;
      } else {
        const result = ask(
          {
            ...p,
            onceOnly: true,
            ...(reusable
              ? {
                  title:
                    "允许本任务在「" +
                    (safeRelativeInsideRoot(root, dir) || relative(root, dir) || root) +
                    "」新建并修改成果？",
                  summary:
                    p.summary +
                    "\n可新建普通文本和办公文档，并续改本任务新建且未被改动的文件。不会覆盖原件、执行命令或发送消息。",
                  grantTask: () => {
                    if (check()) directories.set(dirKey, identity);
                  },
                }
              : {}),
          },
          signal
        );
        pending.set(dirKey, result);
        try {
          if (!(await result)) {
            refused.add(pathKey);
            return false;
          }
        } finally {
          pending.delete(dirKey);
        }
      }
    } else if (reusable) directories.set(dirKey, identity);
    if (!check()) return false;
    writing.set(pathKey, parent);
    return true;
  };
  return {
    record(path: string) {
      const resolvedPath = resolve(path);
      const pathKey = normalizePathForCompare(resolvedPath);
      const expected = writing.get(pathKey);
      writing.delete(pathKey);
      if (!expected || !current() || directory(expected.dir).key !== expected.key) return;
      const dir = dirname(resolvedPath);
      const dirKey = normalizePathForCompare(dir);
      const actual = directory(dir);
      if (!pathsEqual(actual.dir, dir)) return;
      const value = stamp(resolvedPath);
      if (value) {
        if (directories.get(dirKey) === expected.key) directories.set(dirKey, actual.key);
        created.set(pathKey, value);
      }
    },
    async authorize(
      p: ToolPermission,
      signal?: AbortSignal,
      reviewed: import("./TaskAutoReview.js").ReviewResult = false
    ) {
      if (!current() || signal?.aborted) return false;
      // A successful review belongs to this invocation only. Full is the
      // session preset. Neither can grant tools excluded by the workspace.
      const elevated = preset === "full" || (preset === "assist" && Boolean(reviewed));
      if (p.file) return fileDecision(p, elevated, signal);
      if (p.kind === "edit")
        return !access?.readOnly && ((elevated && !p.requireLiveConfirm) || askSingleEdit(p, ask, signal));
      if (p.kind === "execute" && (access?.readOnly || access?.noCommands || access?.noNetwork)) return false;
      const key = webDecisionKey(p);
      if (refused.has(key)) return false;
      const network = Boolean(p.searchQuery || p.page || (p.kind === "search" && p.isReadOnly === false));
      if (network && access?.noNetwork) return false;
      // DSH web_fetch has no per-page approval. Search result pages follow
      // Veloom's user-selected search approval like the search tool itself.
      // Never auto-approve when tainted (`requireLiveConfirm`) so external input cannot exfiltrate via web_fetch.
      if (
        p.kind === "read" &&
        p.page &&
        preset === "ask" &&
        access &&
        !p.requireLiveConfirm &&
        !isSearchEngineSerpUrl(p.page)
      )
        return true;
      if (
        elevated &&
        !p.cua &&
        !p.requireLiveConfirm &&
        (p.kind !== "other" ||
          p.isReadOnly ||
          reviewed === "confirmed" ||
          policy.requireConfirmForExternalWrites === false)
      )
        return true;
      const forceOnce = Boolean(
        network || p.onceOnly || p.requireLiveConfirm || (preset === "ask" && p.kind === "other")
      );
      const allowSessionRemember =
        p.kind === "execute" ? Boolean(p.allowSessionRemember) : p.allowSessionRemember;
      const granted = await ask(
        {
          ...p,
          onceOnly: forceOnce,
          ...(allowSessionRemember !== undefined ? { allowSessionRemember } : {}),
        },
        signal
      );
      if (!granted) refused.add(key);
      return granted && current();
    },
  };
}
