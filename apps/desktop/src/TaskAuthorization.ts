import { lstatSync, realpathSync } from "node:fs";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import type { TaskAccess } from "@veloom/shared/TaskAccess.js";
import type { PermissionPolicy } from "@veloom/shared/Types.js";
import type { ToolPermission } from "./ExternalToolPermissions.js";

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
      if (!info.isDirectory() || realpathSync(dir) !== dir) throw new Error("成果目录已变化。");
      return { dir, key: JSON.stringify([dir, String(info.dev), String(info.ino)]) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(dir) === dir) throw error;
      dir = dirname(dir);
    }
  }
}

// No model-generated keyword is trusted as public. Only a short literal supplied
// in this turn can qualify. Identifiers, URLs and fields need an explicit card.
export function publicQuery(query: string, prompt: string) {
  return (
    query.length >= 2 &&
    query.length <= 96 &&
    prompt.includes(query) &&
    /^[\p{L}\p{N} -]+$/u.test(query) &&
    !/(?:\d{5}|[a-z0-9]{18}|password|token|secret|private|credential|bearer|confidential|customer|internal|@|:\/\/)/i.test(
      prompt
    ) &&
    !["密钥", "密码", "机密", "内部", "身份证", "手机号", "客户", "私密", "个人信息"].some((word) =>
      prompt.includes(word)
    )
  );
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
  prompt,
  ask,
  current,
}: {
  root: string;
  access?: TaskAccess;
  policy: PermissionPolicy;
  managed?: boolean;
  prompt: string;
  ask: Ask;
  current: () => boolean;
}) {
  const created = new Map<string, string>();
  const directories = new Map<string, string>();
  const pending = new Map<string, Promise<boolean>>();
  const refused = new Set<string>();
  const writing = new Map<string, ReturnType<typeof directory>>();
  const preset = access?.preset ?? "ask";
  const fileDecision = async (p: ToolPermission, signal?: AbortSignal) => {
    const file = p.file!;
    const path = resolve(file.path);
    const rel = relative(root, path);
    if (!rel || isAbsolute(rel) || rel.split(sep).includes("..") || access?.readOnly) return false;
    const parent = directory(dirname(path));
    const identity = parent.key;
    const dir = dirname(path);
    const before = stamp(path);
    const check = () =>
      current() && !signal?.aborted && directory(dir).key === identity && stamp(path) === before;
    if (directories.has(dir) && directories.get(dir) !== identity) throw new Error("成果目录已被替换。");
    if (created.has(path)) {
      if (created.get(path) !== before) throw new Error("成果已被修改，请保留当前版本并重新核对。");
      if (directories.has(dir) && check()) {
        writing.set(path, parent);
        return true;
      }
    }
    if (refused.has(path)) return false;
    const safeNew =
      file.create &&
      !before &&
      extensions.has(extname(path).toLowerCase()) &&
      !rel.split(sep).some((part) => part.startsWith("."));
    if (!safeNew) {
      const ok = await askSingleEdit({ ...p, title: "核对单次修改 · " + rel }, ask, signal);
      if (!ok) refused.add(path);
      return ok && check();
    }
    const reusable = policy.rememberSessionApprovals !== false;
    if (!directories.has(dir) && !managed && preset !== "full" && !policy.autoApproveProjectWrites) {
      const existing = pending.get(dir);
      if (existing) {
        await existing;
        if (!directories.has(dir)) return false;
      } else {
        const result = ask(
          {
            ...p,
            onceOnly: true,
            ...(reusable
              ? {
                  title: "允许本任务在「" + (relative(root, dir) || root) + "」新建并修改成果？",
                  summary:
                    p.summary +
                    "\n可新建普通文本和办公文档，并续改本任务新建且未被改动的文件。不会覆盖原件、执行命令或发送消息。",
                  grantTask: () => {
                    if (check()) directories.set(dir, identity);
                  },
                }
              : {}),
          },
          signal
        );
        pending.set(dir, result);
        try {
          if (!(await result)) {
            refused.add(path);
            return false;
          }
        } finally {
          pending.delete(dir);
        }
      }
    } else if (reusable) directories.set(dir, identity);
    if (!check()) return false;
    writing.set(path, parent);
    return true;
  };
  return {
    record(path: string) {
      const expected = writing.get(path);
      writing.delete(path);
      if (!expected || !current() || directory(expected.dir).key !== expected.key) return;
      const dir = dirname(path);
      const actual = directory(dir);
      if (actual.dir !== dir) return;
      const value = stamp(path);
      if (value) {
        if (directories.get(dir) === expected.key) directories.set(dir, actual.key);
        created.set(path, value);
      }
    },
    async authorize(p: ToolPermission, signal?: AbortSignal) {
      if (!current() || signal?.aborted) return false;
      if (p.file) return fileDecision(p, signal);
      if (p.kind === "edit") return !access?.readOnly && askSingleEdit(p, ask, signal);
      if (p.kind === "execute" && (access?.readOnly || access?.noCommands || access?.noNetwork)) return false;
      if (p.searchQuery || p.page) {
        if (access?.noNetwork) return false;
        if (p.searchQuery && preset !== "ask" && publicQuery(p.searchQuery, prompt)) return true;
        if (
          p.page &&
          preset === "full" &&
          prompt.includes(p.page) &&
          /^https:\/\/[a-z0-9.-]+\/?$/i.test(p.page)
        )
          return true;
      }
      if (refused.has(p.permKey)) return false;
      const granted = await ask(
        { ...p, onceOnly: p.onceOnly || p.kind === "execute" || (preset === "ask" && p.kind === "other") },
        signal
      );
      if (!granted) refused.add(p.permKey);
      return granted && current();
    },
  };
}
