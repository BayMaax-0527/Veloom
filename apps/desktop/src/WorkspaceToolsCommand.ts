import { createHash, randomUUID } from "node:crypto";
import { type Dirent, existsSync } from "node:fs";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, relative } from "node:path";
import type { ApiToolExecResult } from "@veloom/acp-gateway";
import { t } from "@veloom/shared/I18nRuntime.js";
import { safeSliceUtf16 } from "@veloom/shared/OfficeXmlHelpers.js";
import { HeadTailBuffer, windowCommandOutput } from "@veloom/shared/OutputWindowing.js";
import { platformAdapter } from "@veloom/shared/PlatformAdapter.js";
import { resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { resolveGeneratedDeliverableRelPath } from "@veloom/shared/SpaceInbox.js";
import { redactRuntimeSecrets } from "@veloom/shared/StructuredLogger.js";
import type { FileEntry, PermissionPolicy, PluginManifest, RuntimeEnvConfig } from "@veloom/shared/Types.js";
import {
  joinUniquePathDirs,
  mergeProcessEnv,
  readEnvPath,
  setSingleEnvPath,
} from "@veloom/shared/WinFsHelpers.js";
import type { ToolPermission } from "./ExternalToolPermissions.js";
import type { WorkspaceJobBinding } from "./JobTools.js";
import { getLoginShellPathDirs } from "./LoginShellEnv.js";
import { managedCliBinDirs } from "./ManagedConnectorCli.js";
import { killProcessTree, spawnWorkspaceProcess } from "./OfficeProcessRunner.js";
import { writeOfficeDeliverableToProject } from "./OfficeWorkspaceOps.js";
import { prepareSandboxedCommand } from "./OsSandboxRunner.js";
import {
  evaluateShellCommandPolicy,
  isBlockedRuntimeEnvVarName,
  sanitizeRuntimeEnvVars,
} from "./SecurityRules.js";
import { registerSpawnedPid, unregisterSpawnedPid } from "./StorageHygiene.js";
import { evaluateVeloomHardDeny } from "./VeloomHardDenyGuard.js";
import {
  checkBlockedProjectTarget,
  computeAllowedDataSubdirs,
  isPrunedSensitiveDir,
} from "./WorkspaceToolsWriteOps.js";

const FOREGROUND_MAX_BUFFER_BYTES = 512 * 1024;

export async function prepareWindowsCommandInvocation(
  command: string,
  winSysRoot: string,
  scratchRoot?: string
): Promise<{ args: string[]; cleanup: () => Promise<void> }> {
  const chcpExe = join(winSysRoot, "System32", "chcp.com");
  const hasChcp = existsSync(chcpExe);
  const quotedChcp = hasChcp ? `${/\s/.test(chcpExe) ? `"${chcpExe}"` : chcpExe} 65001>nul` : "";
  if (!/[\r\n]/.test(command)) {
    const chcpPrefix = quotedChcp ? `${quotedChcp} & ` : "";
    return {
      args: ["/d", "/s", "/c", `${chcpPrefix}${command}`],
      cleanup: async () => {},
    };
  }
  const baseScratch = scratchRoot ?? join(tmpdir(), "veloom-win-cmd");
  await mkdir(baseScratch, { recursive: true });
  const scriptPath = join(baseScratch, `veloom-cmd-${randomUUID()}.cmd`);
  const normalizedBody = command.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n/g, "\r\n");
  const lines = ["@echo off", ...(quotedChcp ? [quotedChcp] : []), normalizedBody, ""];
  await writeFile(scriptPath, lines.join("\r\n"), { encoding: "utf8", mode: 0o600 });
  let cleaned = false;
  return {
    args: ["/d", "/c", scriptPath],
    cleanup: async () => {
      if (cleaned) return;
      cleaned = true;
      await moveToSystemTrash(scriptPath).catch(() => {});
    },
  };
}

export interface WorkspaceOfficeGenContext {
  name: "veloom_generate_docx" | "veloom_generate_xlsx" | "veloom_generate_pptx";
  args: Record<string, unknown>;
  projectRoot: string;
  dataDir?: string | null;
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
    dataDir,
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
  const rawProt = checkBlockedProjectTarget({
    targetPath: relPath,
    projectRoot,
    dataDir,
    protectedFilePatterns: permissionPolicy?.protectedFilePatterns,
  });
  if (rawProt.blocked) {
    return {
      outputText: `拒绝写入受保护敏感文件（${rawProt.reason}）`,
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
  const resolvedProt = checkBlockedProjectTarget({
    targetPath: resolvedOfficeTarget,
    projectRoot,
    dataDir,
    protectedFilePatterns: permissionPolicy?.protectedFilePatterns,
  });
  if (resolvedProt.blocked) {
    return {
      outputText: `拒绝写入受保护敏感文件（${resolvedProt.reason}）`,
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
  const runCwd =
    typeof args.cwd === "string" && args.cwd.trim()
      ? await resolveProjectTarget(args.cwd.trim())
      : projectRoot;
  // Veloom Redlines 2 & 3: non-bypassable hard deny even in `full` TaskAccess preset.
  // Resolve runCwd BEFORE evaluating so relative paths inside args.cwd resolve accurately.
  const hardDeny = evaluateVeloomHardDeny({
    kind: "execute",
    commandText: command,
    projectRoot: runCwd,
    dataDir,
    allowedDataSubdirs: computeAllowedDataSubdirs(projectRoot, dataDir),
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
    const winSysRoot = platformAdapter.isWindows
      ? process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows"
      : "";
    const mergedPath = joinUniquePathDirs([
      ...(dataDir ? managedCliBinDirs(dataDir, cliPlugins ?? []) : []),
      customPath,
      ...(runtimeEnv?.extraPathDirs ?? []),
      readEnvPath(process.env),
      ...(winSysRoot ? [join(winSysRoot, "System32")] : []),
      ...getLoginShellPathDirs(),
      ...platformAdapter.extraSystemBinDirs(),
    ]);
    let shellBin: string;
    let shellArgs: string[];
    let winCmdCleanup: (() => Promise<void>) | null = null;
    if (platformAdapter.isWindows) {
      shellBin = process.env.ComSpec || process.env.COMSPEC || "cmd.exe";
      const winInvocation = await prepareWindowsCommandInvocation(command, winSysRoot);
      shellArgs = winInvocation.args;
      winCmdCleanup = winInvocation.cleanup;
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
      if (isBlockedRuntimeEnvVarName(k, { allowHome: true })) continue;
      sanitizedEnv[k] = v;
    }
    if (platformAdapter.isWindows) {
      if (!Object.keys(sanitizedEnv).some((k) => k.toLowerCase() === "pathext")) {
        sanitizedEnv.PATHEXT = process.env.PATHEXT ?? process.env.Pathext ?? ".COM;.EXE;.BAT;.CMD";
      }
      if (!Object.keys(sanitizedEnv).some((k) => k.toLowerCase() === "systemroot")) {
        sanitizedEnv.SystemRoot = winSysRoot;
      }
    }
    const env = mergeProcessEnv(sanitizedEnv, safeCustomVars);
    const extraAllowedEnvKeys = new Set(Object.keys(safeCustomVars));
    if (process.platform === "darwin" && cliPlugins?.length) {
      for (const plugin of cliPlugins) {
        const cliCmd = plugin.cli?.command?.trim();
        const fallbackEnv = plugin.cli?.keychainFallbackEnv;
        if (!plugin.enabled || !cliCmd || !fallbackEnv) continue;
        const escaped = cliCmd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const invokesCli = new RegExp(`(?:^|[\\s;&|(/\\\\])${escaped}(?:$|[\\s;&|)])`).test(command);
        if (!invokesCli) continue;
        for (const [k, v] of Object.entries(fallbackEnv)) {
          if (typeof v !== "string" || k.toLowerCase() === "path" || isBlockedRuntimeEnvVarName(k)) continue;
          if (env[k] === undefined) {
            env[k] = v;
            extraAllowedEnvKeys.add(k);
          }
        }
      }
    }
    if (platformAdapter.isWindows && env.PYTHONUTF8 === undefined) env.PYTHONUTF8 = "1";
    setSingleEnvPath(env, mergedPath);
    const rawSandboxed = prepareSandboxedCommand({
      command: shellBin,
      args: shellArgs,
      cwd: runCwd,
      projectRoot,
      dataDir,
      extraReadDirs: ctx.readOnlyMountDirs ? [...ctx.readOnlyMountDirs] : undefined,
      env,
      allowNetwork: true,
      extraAllowedEnvKeys,
    });
    const sandboxed = {
      ...rawSandboxed,
      cleanup: () => {
        rawSandboxed.cleanup?.();
        if (winCmdCleanup) {
          void winCmdCleanup();
        }
      },
    };
    const unsandboxedFallback = sandboxed.mode === "win-job" || sandboxed.mode === "env-only";
    const baseSummary = t("rt.perm.runCmdSummary", {
      cwd: relative(projectRoot, runCwd) || ".",
      cmd: command,
    });
    let granted = false;
    try {
      granted = await permit({
        kind: "execute",
        title: t("rt.perm.runCmdTitle", { cmd: safeSliceUtf16(command, 0, 72) }),
        summary: unsandboxedFallback
          ? `${baseSummary}\n[OS filesystem sandbox unavailable (${sandboxed.mode}); live confirmation required]`
          : baseSummary,
        ...(unsandboxedFallback
          ? { requireLiveConfirm: true, onceOnly: true }
          : requiresExplicitConfirm
            ? { onceOnly: true }
            : {}),
        rememberKey:
          "execute::" +
          createHash("sha256")
            .update(JSON.stringify([projectRoot, runCwd, shellBin, command, env]))
            .digest("hex"),
        permKey: `execute::${command}`,
      });
      if (!granted) {
        sandboxed.cleanup?.();
        return denied();
      }
      signal?.throwIfAborted();
      connectorSignal?.throwIfAborted();
      await resolveProjectPath(projectRoot, runCwd);
    } catch (permErr) {
      sandboxed.cleanup?.();
      throw permErr;
    }

    const runInBackground = Boolean(args.background);
    if (runInBackground && ctx.jobs) {
      const summary = ctx.jobs.registry.launchShellJob({
        sessionId: ctx.jobs.sessionId,
        label: safeSliceUtf16(command, 0, 80),
        command,
        cwd: runCwd,
        shellBin: sandboxed.command,
        shellArgs: sandboxed.args,
        sandboxMode: sandboxed.mode,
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
      const child = spawnWorkspaceProcess(sandboxed, runCwd);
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

const WALK_MAX_DEPTH = 8;
const WALK_MAX_FILES = 2500;
const WALK_STAT_CONCURRENCY = 32;

export async function walkProjectFiles(
  rootDir: string,
  dirPath = rootDir,
  depth = 0,
  acc: FileEntry[] = [],
  includeHidden = false,
  options?: { dataDir?: string | null; protectedFilePatterns?: string[] }
): Promise<FileEntry[]> {
  if (depth > WALK_MAX_DEPTH || acc.length >= WALK_MAX_FILES) return acc;
  let entries: Dirent[];
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return acc;
  }
  const subdirs: string[] = [];
  const fileCandidates: Array<{ name: string; fullPath: string }> = [];
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue;
    if (!includeHidden && entry.name.startsWith(".")) continue;
    const fullPath = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (isPrunedSensitiveDir(fullPath, rootDir, options?.dataDir)) continue;
      subdirs.push(fullPath);
    } else if (entry.isFile()) {
      if (
        checkBlockedProjectTarget({
          targetPath: fullPath,
          projectRoot: rootDir,
          dataDir: options?.dataDir,
          protectedFilePatterns: options?.protectedFilePatterns,
        }).blocked
      ) {
        continue;
      }
      fileCandidates.push({ name: entry.name, fullPath });
    }
  }
  for (let i = 0; i < fileCandidates.length && acc.length < WALK_MAX_FILES; i += WALK_STAT_CONCURRENCY) {
    const batch = fileCandidates.slice(i, Math.min(fileCandidates.length, i + (WALK_MAX_FILES - acc.length)));
    const slice = batch.slice(0, WALK_STAT_CONCURRENCY);
    const items = await Promise.all(
      slice.map(async ({ name, fullPath }): Promise<FileEntry> => {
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
        return {
          name,
          path: fullPath,
          relativePath: relative(rootDir, fullPath).replaceAll("\\", "/"),
          isDirectory: false,
          size,
          ext: extname(name).toLowerCase(),
          mtimeMs,
        };
      })
    );
    acc.push(...items);
  }
  for (const subdir of subdirs) {
    if (acc.length >= WALK_MAX_FILES) break;
    await walkProjectFiles(rootDir, subdir, depth + 1, acc, includeHidden, options);
  }
  return acc;
}
