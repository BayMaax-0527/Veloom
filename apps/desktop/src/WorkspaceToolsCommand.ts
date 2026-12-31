import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, type Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { extname, join, relative } from "node:path";
import type { ApiToolExecResult } from "@veloom/acp-gateway";
import { t } from "@veloom/shared/I18nRuntime.js";
import { safeSliceUtf16 } from "@veloom/shared/OfficeXmlHelpers.js";
import { HeadTailBuffer, windowCommandOutput } from "@veloom/shared/OutputWindowing.js";
import { platformAdapter } from "@veloom/shared/PlatformAdapter.js";
import { redactRuntimeSecrets } from "@veloom/shared/StructuredLogger.js";
import { resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import { resolveGeneratedDeliverableRelPath } from "@veloom/shared/SpaceInbox.js";
import type { FileEntry, PermissionPolicy, PluginManifest, RuntimeEnvConfig } from "@veloom/shared/Types.js";
import {
  joinUniquePathDirs,
  mergeProcessEnv,
  readEnvPath,
  setSingleEnvPath,
} from "@veloom/shared/WinFsHelpers.js";
import type { ToolPermission } from "./ExternalToolPermissions.js";
import type { WorkspaceJobBinding } from "./JobTools.js";
import { managedCliBinDirs } from "./ManagedConnectorCli.js";
import { getLoginShellPathDirs } from "./LoginShellEnv.js";
import { killProcessTree } from "./OfficeProcessRunner.js";
import { prepareSandboxedCommand } from "./OsSandboxRunner.js";
import { registerSpawnedPid, unregisterSpawnedPid } from "./StorageHygiene.js";
import { writeOfficeDeliverableToProject } from "./OfficeWorkspaceOps.js";
import {
  evaluateShellCommandPolicy,
  isBlockedRuntimeEnvVarName,
  isProtectedSensitiveFile,
  sanitizeRuntimeEnvVars,
} from "./SecurityRules.js";
import { evaluateVeloomHardDeny } from "./VeloomHardDenyGuard.js";

const FOREGROUND_MAX_BUFFER_BYTES = 512 * 1024;

export interface WorkspaceOfficeGenContext {
  name: "veloom_generate_docx" | "veloom_generate_xlsx" | "veloom_generate_pptx";
  args: Record<string, unknown>;
  projectRoot: string;
  permissionPolicy?: PermissionPolicy;
  signal?: AbortSignal;
  resolveProjectTarget: (rawPath: string, allowMissing?: boolean) => Promise<string>;
  permit: (permission: ToolPermission) => Promise<boolean>;
  denied: () => ApiToolExecResult;
  onBeforeWrite?: (path: string) => Promise<void>;
  onWrite: (path: string) => void;
}

export async function executeWorkspaceOfficeGenerate(
  ctx: WorkspaceOfficeGenContext
): Promise<ApiToolExecResult> {
  const {
    name,
    args,
    projectRoot,
    permissionPolicy,
    signal,
    resolveProjectTarget,
    permit,
    denied,
    onBeforeWrite,
    onWrite,
  } = ctx;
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
  await onBeforeWrite?.(resolvedOfficeTarget);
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
            creator: typeof args.creator === "string" ? args.creator : undefined,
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
  readOnlyMountDirs?: readonly string[];
  cuaKillSwitchTripped?: boolean;
  jobs?: WorkspaceJobBinding;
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
  // Veloom Redlines 2 & 3: non-bypassable hard deny even in `full` TaskAccess preset.
  const hardDeny = evaluateVeloomHardDeny({
    kind: "execute",
    commandText: command,
    projectRoot,
    dataDir,
    protectedFilePatterns: permissionPolicy?.protectedFilePatterns,
    cuaKillSwitchTripped: ctx.cuaKillSwitchTripped,
  });
  if (hardDeny.deny) {
    return {
      outputText: hardDeny.reason,
      isError: true,
    };
  }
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
  const cwdAwareVerdict = permissionPolicy
    ? evaluateShellCommandPolicy(command, permissionPolicy, {
        projectRoot,
        cwd: runCwd,
        dataDir,
      })
    : null;
  if (cwdAwareVerdict?.decision === "deny") {
    return {
      outputText: `Shell 命令被安全黑名单拦截（命中规则「${cwdAwareVerdict.matchedRule ?? "deny"}」；可在设置 → 权限与安全中调整）`,
      isError: true,
    };
  }
  const baseVerdict = permissionPolicy
    ? evaluateShellCommandPolicy(command, permissionPolicy, { projectRoot, dataDir })
    : null;
  const requiresExplicitConfirm =
    Boolean(permissionPolicy?.requireConfirmForShell) &&
    baseVerdict?.decision === "allow" &&
    cwdAwareVerdict?.decision !== "allow";
  try {
    const safeCustomVars = sanitizeRuntimeEnvVars(runtimeEnv?.customVars);
    const customPath = readEnvPath(safeCustomVars);
    for (const key of Object.keys(safeCustomVars)) {
      if (key.toLowerCase() === "path") {
        delete safeCustomVars[key];
      }
    }
    const mergedPath = joinUniquePathDirs([
      ...(dataDir ? managedCliBinDirs(dataDir, cliPlugins ?? []) : []),
      customPath,
      ...(runtimeEnv?.extraPathDirs ?? []),
      readEnvPath(process.env),
      ...getLoginShellPathDirs(),
      ...platformAdapter.extraSystemBinDirs(),
    ]);
    let shellBin: string;
    let shellArgs: string[];
    if (platformAdapter.isWindows) {
      shellBin = process.env.ComSpec || process.env.COMSPEC || "cmd.exe";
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
      if (isBlockedRuntimeEnvVarName(k)) continue;
      sanitizedEnv[k] = v;
    }
    const env = mergeProcessEnv(sanitizedEnv, safeCustomVars);
    setSingleEnvPath(env, mergedPath);
    if (
      !(await permit({
        kind: "execute",
        title: t("rt.perm.runCmdTitle", { cmd: safeSliceUtf16(command, 0, 72) }),
        summary: t("rt.perm.runCmdSummary", { cwd: relative(projectRoot, runCwd) || ".", cmd: command }),
        ...(requiresExplicitConfirm ? { onceOnly: true } : {}),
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

    const sandboxed = prepareSandboxedCommand({
      command: shellBin,
      args: shellArgs,
      cwd: runCwd,
      projectRoot,
      dataDir,
      extraReadDirs: ctx.readOnlyMountDirs ? [...ctx.readOnlyMountDirs] : undefined,
      env,
      allowNetwork: true,
      extraAllowedEnvKeys: new Set(Object.keys(safeCustomVars)),
    });

    const runInBackground = Boolean(args.background);
    if (runInBackground && ctx.jobs) {
      const summary = ctx.jobs.registry.launchShellJob({
        sessionId: ctx.jobs.sessionId,
        label: safeSliceUtf16(command, 0, 80),
        command,
        cwd: runCwd,
        shellBin: sandboxed.command,
        shellArgs: sandboxed.args,
        env: sandboxed.env,
        onCleanup: sandboxed.cleanup,
      });
      return {
        outputText: JSON.stringify(
          {
            ok: true,
            background: true,
            jobId: summary.id,
            status: summary.status,
            pid: summary.pid,
            message: `Started background job ${summary.id}. Use veloom_job_output({ jobId: "${summary.id}" }) to read output or veloom_job_kill to stop it.`,
          },
          null,
          2
        ),
      };
    }

    const timeoutMs =
      Math.min(
        300,
        Math.max(
          1,
          typeof args.timeoutSec === "number" && Number.isFinite(args.timeoutSec) ? args.timeoutSec : 30
        )
      ) * 1000;
    const autoDetach = Boolean(ctx.jobs) && args.autoDetachOnTimeout !== false;

    const result = await new Promise<ApiToolExecResult>((resolveRun, rejectRun) => {
      const child = spawn(sandboxed.command, sandboxed.args, {
        cwd: runCwd,
        env: sandboxed.env,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      if (dataDir && child.pid) registerSpawnedPid(dataDir, child.pid, safeSliceUtf16(command, 0, 60));

      const stdoutBuf = new HeadTailBuffer({
        headCapBytes: 64 * 1024,
        tailCapBytes: FOREGROUND_MAX_BUFFER_BYTES - 64 * 1024,
      });
      const stderrBuf = new HeadTailBuffer({
        headCapBytes: 64 * 1024,
        tailCapBytes: FOREGROUND_MAX_BUFFER_BYTES - 64 * 1024,
      });
      let settled = false;

      const onStdout = (chunk: Buffer) => {
        stdoutBuf.push(chunk);
      };
      const onStderr = (chunk: Buffer) => {
        stderrBuf.push(chunk);
      };

      child.stdout?.on("data", onStdout);
      child.stderr?.on("data", onStderr);

      const cleanupListeners = (runSandboxCleanup = true) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (runSandboxCleanup) {
          if (dataDir && child.pid) unregisterSpawnedPid(dataDir, child.pid);
          sandboxed.cleanup?.();
        }
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanupListeners(true);
        killProcessTree(child);
        rejectRun(signal?.reason instanceof Error ? signal.reason : new Error("已手动停止生成"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const willDetach = Boolean(autoDetach && ctx.jobs);
        cleanupListeners(!willDetach);
        const initialStdout = redactRuntimeSecrets(stdoutBuf.toString());
        const initialStderr = redactRuntimeSecrets(stderrBuf.toString());

        if (willDetach && ctx.jobs) {
          child.stdout?.off("data", onStdout);
          child.stderr?.off("data", onStderr);
          const detachedJob = ctx.jobs.registry.attachProcessJob({
            sessionId: ctx.jobs.sessionId,
            label: safeSliceUtf16(command, 0, 80),
            command,
            cwd: runCwd,
            child,
            initialStdout,
            initialStderr,
            onCleanup: () => {
              if (dataDir && child.pid) unregisterSpawnedPid(dataDir, child.pid);
              sandboxed.cleanup?.();
            },
          });
          const partialJoined = [
            initialStdout.trim(),
            initialStderr.trim() ? `[stderr]\n${initialStderr.trim()}` : "",
          ]
            .filter(Boolean)
            .join("\n\n");
          const partial = windowCommandOutput(partialJoined, { maxChars: 4_000, headRatio: 0.15 }).text;
          resolveRun({
            outputText: JSON.stringify(
              {
                ok: true,
                detached: true,
                jobId: detachedJob.id,
                status: detachedJob.status,
                pid: detachedJob.pid,
                message: `Command exceeded ${Math.round(timeoutMs / 1000)}s foreground timeout and was automatically moved to background job ${detachedJob.id}. Use veloom_job_output or veloom_job_kill to inspect or stop it.`,
                ...(partial ? { partialOutput: partial } : {}),
              },
              null,
              2
            ),
          });
          return;
        }

        killProcessTree(child);
        const combined = [
          `命令执行超时（超过 ${Math.round(timeoutMs / 1000)}s 已中止）`,
          initialStdout.trim() ? `[stdout]\n${initialStdout.trim()}` : "",
          initialStderr.trim() ? `[stderr]\n${initialStderr.trim()}` : "",
        ]
          .filter(Boolean)
          .join("\n\n");
        resolveRun({ outputText: windowCommandOutput(combined, { maxChars: 16_000 }).text, isError: true });
      }, timeoutMs);
      timer.unref?.();

      child.once("error", (err) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        resolveRun({
          outputText: redactRuntimeSecrets(`命令执行失败：${err.message}`),
          isError: true,
        });
      });

      child.once("close", (code, sig) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        const stdout = redactRuntimeSecrets(stdoutBuf.toString());
        const stderr = redactRuntimeSecrets(stderrBuf.toString());
        if (code === 0) {
          const merged = [stdout.trim(), stderr.trim() ? `[stderr]\n${stderr.trim()}` : ""]
            .filter(Boolean)
            .join("\n\n");
          const windowed = windowCommandOutput(merged, { maxChars: 20_000 });
          resolveRun({ outputText: windowed.text || "（命令执行成功，无输出）" });
          return;
        }
        const combined = [
          `命令执行退出码：${code ?? sig ?? "error"}`,
          stdout.trim() ? `[stdout]\n${stdout.trim()}` : "",
          stderr.trim() ? `[stderr]\n${stderr.trim()}` : "",
        ]
          .filter(Boolean)
          .join("\n\n");
        resolveRun({ outputText: windowCommandOutput(combined, { maxChars: 16_000 }).text, isError: true });
      });
    });
    return result;
  } catch (err) {
    if (signal?.aborted) throw err;
    const e = err as { stdout?: string; stderr?: string; message?: string; code?: number };
    const combined = redactRuntimeSecrets(
      [
        `命令执行退出码：${e.code ?? "error"}`,
        e.stdout?.trim() ? `[stdout]\n${e.stdout.trim()}` : "",
        e.stderr?.trim() ? `[stderr]\n${e.stderr.trim()}` : "",
        !e.stdout && !e.stderr ? (e.message ?? String(err)) : "",
      ]
        .filter(Boolean)
        .join("\n\n")
    );
    return { outputText: windowCommandOutput(combined, { maxChars: 16_000 }).text, isError: true };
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
