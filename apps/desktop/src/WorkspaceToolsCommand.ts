import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, type Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { extname, join, relative } from "node:path";
import { promisify } from "node:util";
import type { ApiToolExecResult } from "@veloom/acp-gateway";
import { t } from "@veloom/shared/I18nRuntime.js";
import { platformAdapter } from "@veloom/shared/PlatformAdapter.js";
import { resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import { resolveGeneratedDeliverableRelPath } from "@veloom/shared/SpaceInbox.js";
import type { FileEntry, PermissionPolicy, PluginManifest, RuntimeEnvConfig } from "@veloom/shared/Types.js";
import type { ToolPermission } from "./ExternalToolPermissions.js";
import { managedCliBinDirs } from "./ManagedConnectorCli.js";
import { writeOfficeDeliverableToProject } from "./OfficeWorkspaceOps.js";
import { evaluateShellCommandPolicy, isProtectedSensitiveFile } from "./SecurityRules.js";

const execFileAsync = promisify(execFile);

export interface WorkspaceOfficeGenContext {
  name: "veloom_generate_docx" | "veloom_generate_xlsx" | "veloom_generate_pptx";
  args: Record<string, unknown>;
  projectRoot: string;
  permissionPolicy?: PermissionPolicy;
  signal?: AbortSignal;
  resolveProjectTarget: (rawPath: string, allowMissing?: boolean) => Promise<string>;
  permit: (permission: ToolPermission) => Promise<boolean>;
  denied: () => ApiToolExecResult;
  onWrite: (path: string) => void;
}

export async function executeWorkspaceOfficeGenerate(
  ctx: WorkspaceOfficeGenContext
): Promise<ApiToolExecResult> {
  const { name, args, projectRoot, permissionPolicy, signal, resolveProjectTarget, permit, denied, onWrite } =
    ctx;
  const format = name === "veloom_generate_docx" ? "docx" : name === "veloom_generate_xlsx" ? "xlsx" : "pptx";
  const rawRelPath = String(args.path ?? "").trim();
  const fallbackTitle = typeof args.title === "string" ? args.title : undefined;
  if (!rawRelPath && !fallbackTitle?.trim()) return { outputText: "请提供输出文件路径 path", isError: true };
  const relPath = resolveGeneratedDeliverableRelPath(
    rawRelPath,
    fallbackTitle,
    `deliverable-${Date.now()}`,
    `.${format}`
  );
  const rawProt = isProtectedSensitiveFile(relPath, permissionPolicy?.protectedFilePatterns);
  if (rawProt.protected) {
    return {
      outputText: `拒绝写入受保护敏感文件（命中规则「${rawProt.matchedRule}」）`,
      isError: true,
    };
  }
  let resolvedOfficeTarget = await resolveProjectTarget(
    relPath.toLowerCase().endsWith("." + format) ? relPath : relPath + "." + format,
    true
  );
  if (existsSync(resolvedOfficeTarget)) {
    const ext = extname(resolvedOfficeTarget);
    const stem = resolvedOfficeTarget.slice(0, resolvedOfficeTarget.length - ext.length);
    for (let n = 2; n < 10_000; n += 1) {
      const candidate = `${stem}-${n}${ext}`;
      if (!existsSync(candidate)) {
        resolvedOfficeTarget = candidate;
        break;
      }
    }
  }
  const resolvedProt = isProtectedSensitiveFile(
    resolvedOfficeTarget,
    permissionPolicy?.protectedFilePatterns
  );
  if (resolvedProt.protected) {
    return {
      outputText: `拒绝写入受保护敏感文件（命中规则「${resolvedProt.matchedRule}」）`,
      isError: true,
    };
  }
  const normalizedRel = relative(projectRoot, resolvedOfficeTarget);
  const label =
    format === "docx" ? "Word (.docx)" : format === "xlsx" ? "Excel (.xlsx)" : "PowerPoint (.pptx)";
  if (
    !(await permit({
      kind: "edit",
      title: t("rt.perm.generateOfficeTitle", { label }),
      summary: `${normalizedRel}${typeof args.title === "string" ? t("rt.perm.generateOfficeTitleLine", { title: args.title }) : ""}`,
      file: { path: resolvedOfficeTarget, create: true },
      permKey: JSON.stringify(["office_generate", projectRoot, format, normalizedRel]),
    }))
  ) {
    return denied();
  }
  signal?.throwIfAborted();
  const saved = await writeOfficeDeliverableToProject({
    projectRoot,
    format,
    relativePath: normalizedRel,
    title: typeof args.title === "string" ? args.title : undefined,
    markdown: typeof args.markdown === "string" ? args.markdown : undefined,
    docx:
      format === "docx"
        ? {
            title: String(args.title ?? "未命名文档"),
            subtitle: typeof args.subtitle === "string" ? args.subtitle : undefined,
            author: typeof args.author === "string" ? args.author : undefined,
            includeCover: typeof args.includeCover === "boolean" ? args.includeCover : true,
            includeToc: typeof args.includeToc === "boolean" ? args.includeToc : false,
            markdown: typeof args.markdown === "string" ? args.markdown : undefined,
            sections: Array.isArray(args.sections) ? (args.sections as never) : undefined,
          }
        : undefined,
    xlsx:
      format === "xlsx"
        ? {
            title: typeof args.title === "string" ? args.title : undefined,
            sheets: Array.isArray(args.sheets) ? (args.sheets as never) : [],
          }
        : undefined,
    pptx:
      format === "pptx" && Array.isArray(args.slides) && args.slides.length > 0
        ? {
            title: String(args.title ?? "未命名演示文稿"),
            subtitle: typeof args.subtitle === "string" ? args.subtitle : undefined,
            author: typeof args.author === "string" ? args.author : undefined,
            slides: args.slides as never,
          }
        : undefined,
  });
  onWrite(saved.path);
  return {
    outputText: JSON.stringify({ ok: true, format, ...saved }, null, 2),
    locations: [{ path: saved.path }],
  };
}

export interface WorkspaceRunCommandContext {
  args: Record<string, unknown>;
  projectRoot: string;
  dataDir?: string | null;
  cliPlugins?: PluginManifest[];
  permissionPolicy?: PermissionPolicy;
  runtimeEnv?: RuntimeEnvConfig;
  signal?: AbortSignal;
  connectorSignal?: AbortSignal;
  resolveProjectTarget: (rawPath: string, allowMissing?: boolean) => Promise<string>;
  permit: (permission: ToolPermission) => Promise<boolean>;
  denied: () => ApiToolExecResult;
}

export async function executeWorkspaceRunCommand(
  ctx: WorkspaceRunCommandContext
): Promise<ApiToolExecResult> {
  const {
    args,
    projectRoot,
    dataDir,
    cliPlugins,
    permissionPolicy,
    runtimeEnv,
    signal,
    connectorSignal,
    resolveProjectTarget,
    permit,
    denied,
  } = ctx;
  const command = String(args.command ?? "").trim();
  if (!command) return { outputText: "命令不能为空", isError: true };
  if (permissionPolicy) {
    const verdict = evaluateShellCommandPolicy(command, permissionPolicy);
    if (verdict.decision === "deny") {
      return {
        outputText: `Shell 命令被安全黑名单拦截（命中规则「${verdict.matchedRule ?? "deny"}」；可在设置 → 权限与安全中调整）`,
        isError: true,
      };
    }
  }
  const runCwd =
    typeof args.cwd === "string" && args.cwd.trim()
      ? await resolveProjectTarget(args.cwd.trim())
      : projectRoot;
  try {
    const pathSep = platformAdapter.pathDelimiter;
    const extraPath = (runtimeEnv?.extraPathDirs ?? []).filter(Boolean).join(pathSep);
    const mergedPath = [
      ...(dataDir ? managedCliBinDirs(dataDir, cliPlugins ?? []) : []),
      runtimeEnv?.customVars?.PATH ?? runtimeEnv?.customVars?.Path,
      extraPath,
      process.env.PATH ?? process.env.Path ?? "",
      ...platformAdapter.extraSystemBinDirs(),
    ]
      .filter(Boolean)
      .join(pathSep);
    let shellBin: string;
    let shellArgs: string[];
    if (platformAdapter.isWindows) {
      shellBin = process.env.COMSPEC || "cmd.exe";
      shellArgs = ["/d", "/s", "/c", command];
    } else if (existsSync("/bin/zsh")) {
      shellBin = "/bin/zsh";
      shellArgs = ["-c", command];
    } else if (existsSync("/bin/bash")) {
      shellBin = "/bin/bash";
      shellArgs = ["-c", command];
    } else {
      shellBin = "/bin/sh";
      shellArgs = ["-c", command];
    }
    const sanitizedEnv: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (/^(?:VELOOM_|ELECTRON_|NODE_OPTIONS$|CHROME_)/i.test(k)) continue;
      sanitizedEnv[k] = v;
    }
    const env = { ...sanitizedEnv, ...(runtimeEnv?.customVars ?? {}), PATH: mergedPath };
    if (
      !(await permit({
        kind: "execute",
        title: t("rt.perm.runCmdTitle", { cmd: command.slice(0, 72) }),
        summary: t("rt.perm.runCmdSummary", { cwd: relative(projectRoot, runCwd) || ".", cmd: command }),
        rememberKey:
          "execute::" +
          createHash("sha256")
            .update(JSON.stringify([projectRoot, runCwd, shellBin, shellArgs, env]))
            .digest("hex"),
        permKey: `execute::${command}`,
      }))
    )
      return denied();
    signal?.throwIfAborted();
    connectorSignal?.throwIfAborted();
    await resolveProjectPath(projectRoot, runCwd);
    const { stdout, stderr } = await execFileAsync(shellBin, shellArgs, {
      cwd: runCwd,
      timeout: 30_000,
      signal,
      maxBuffer: 512 * 1024,
      env,
    });
    const merged = [stdout?.trim(), stderr?.trim() ? `[stderr]\n${stderr.trim()}` : ""]
      .filter(Boolean)
      .join("\n\n");
    const clipped =
      merged.length > 20_000
        ? `${merged.slice(0, 20_000)}\n…（输出已截断，共 ${merged.length} 字符）`
        : merged;
    return { outputText: clipped || "（命令执行成功，无输出）" };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string; code?: number };
    const combined = [
      `命令执行退出码：${e.code ?? "error"}`,
      e.stdout?.trim() ? `[stdout]\n${e.stdout.trim()}` : "",
      e.stderr?.trim() ? `[stderr]\n${e.stderr.trim()}` : "",
      !e.stdout && !e.stderr ? (e.message ?? String(err)) : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    return { outputText: combined.slice(0, 16_000), isError: true };
  }
}

export async function walkProjectFiles(
  rootDir: string,
  dirPath = rootDir,
  depth = 0,
  acc: FileEntry[] = [],
  includeHidden = false
): Promise<FileEntry[]> {
  if (depth > 5 || acc.length >= 600) return acc;
  let entries: Dirent[];
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    if (acc.length >= 600) break;
    if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue;
    if (!includeHidden && entry.name.startsWith(".")) continue;
    const fullPath = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      await walkProjectFiles(rootDir, fullPath, depth + 1, acc, includeHidden);
    } else if (entry.isFile()) {
      let size = 0;
      let mtimeMs = 0;
      try {
        const info = await stat(fullPath);
        size = info.size;
        mtimeMs = info.mtimeMs;
      } catch {
        size = 0;
        mtimeMs = 0;
      }
      acc.push({
        name: entry.name,
        path: fullPath,
        relativePath: relative(rootDir, fullPath),
        isDirectory: false,
        size,
        ext: extname(entry.name).toLowerCase(),
        mtimeMs,
      });
    }
  }
  return acc;
}
