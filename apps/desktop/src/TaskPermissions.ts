import { realpath } from "node:fs/promises";
import { relative } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import { resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import { validCalendarSources } from "@veloom/shared/ScheduledCalendars.js";
import { isBlockedSensitiveHostPath } from "@veloom/shared/SensitivePathRules.js";
import type {
  PermissionPolicy,
  ScheduledTaskPermissions,
  ScheduledTaskRecord,
} from "@veloom/shared/Types.js";
import {
  classifyToolScope,
  extractChangedPathsOfToolCall,
  type ScopeChangedPaths,
  selectSafeAutoAllowOption,
} from "./AcpScopePolicy.js";
import { evaluateShellCommandPolicy } from "./SecurityRules.js";
import { evaluateVeloomHardDeny } from "./VeloomHardDenyGuard.js";

export function taskPermissions(input?: Partial<ScheduledTaskPermissions> | null): ScheduledTaskPermissions {
  return {
    ...(validCalendarSources(input?.calendarSources) && input.calendarSources.length
      ? { calendarSources: [...input.calendarSources] }
      : {}),
    projectWrites: input?.projectWrites === true,
    commands: input?.commands === true,
    externalMcp: input?.externalMcp === true,
    webSearch: input?.webSearch === true,
    nativeAgent: input?.nativeAgent === true,
    loomWrites: input?.loomWrites === true,
  };
}

// The earliest collector template predates dingtalk_json. Match the exact prefix
// already disabled by DatabaseSchema, including SQLite LIKE's ASCII case folding.
const oldCollector =
  /^使用本机 dws CLI（结合 dingtalk-\* 技能）汇总我今天的重点待办、AI 听记摘要与关键群聊结论/i;
const invalidPermissions = "任务权限记录损坏，已停用";

interface ScheduleFlags {
  prompt?: string;
  retiredReason?: string;
  permissions?: Partial<ScheduledTaskPermissions> | null;
  loom?: unknown;
  loomId?: unknown;
  loomCycleMode?: unknown;
  dingtalk?: unknown;
  collectionCursor?: unknown;
  collectionPendingUntil?: unknown;
}

/** Check the unmodified input or stored record before applying any permission defaults. */
export function scheduleBlockReason(task: ScheduleFlags): string | undefined {
  if (task.retiredReason) return task.retiredReason;
  const permissions = task.permissions;
  if (
    permissions != null &&
    (typeof permissions !== "object" ||
      Array.isArray(permissions) ||
      (permissions.calendarSources !== undefined && !validCalendarSources(permissions.calendarSources)) ||
      (Object.hasOwn(permissions, "webSearch") && typeof permissions.webSearch !== "boolean") ||
      (Object.hasOwn(permissions, "loomWrites") && typeof permissions.loomWrites !== "boolean"))
  ) {
    return invalidPermissions;
  }
  if (task.loom != null || task.loomId != null || task.loomCycleMode != null || permissions?.loomWrites) {
    return "旧版脉络定时任务已停用";
  }
  if (
    task.dingtalk != null ||
    task.collectionCursor != null ||
    task.collectionPendingUntil != null ||
    (typeof task.prompt === "string" && oldCollector.test(task.prompt.trimStart()))
  ) {
    return "旧版独立连接器定时采集已停用";
  }
}

/** SQL NULL is the only absent legacy column. Never turn undecodable source data into a normal task. */
export function storedSchedulePolicy(
  row: Record<string, unknown>
): Pick<ScheduledTaskRecord, "permissions" | "retiredReason"> {
  let permissions: ScheduledTaskPermissions | undefined;
  if (row.permissions_json != null) {
    try {
      permissions = JSON.parse(String(row.permissions_json));
    } catch {
      return { permissions: taskPermissions(), retiredReason: invalidPermissions };
    }
    if (permissions == null) return { permissions: taskPermissions(), retiredReason: invalidPermissions };
  }
  const retiredReason = scheduleBlockReason({
    prompt: String(row.prompt ?? ""),
    permissions,
    loom: row.loom_json,
    dingtalk: row.dingtalk_json,
    collectionCursor: row.collection_cursor,
    collectionPendingUntil: row.collection_pending_until,
  });
  // Keep the source row intact but do not expose any old grants to the API/ACP adapters.
  return { permissions: taskPermissions(retiredReason ? undefined : permissions), retiredReason };
}

export function storedScheduleBlockReason(row: Record<string, unknown>): string | undefined {
  return storedSchedulePolicy(row).retiredReason;
}

export function lacksNativeAuthorization(
  task: Pick<ScheduledTaskRecord, "providerId" | "permissions">
): boolean {
  return !task.providerId.startsWith("api:") && !task.permissions.nativeAgent;
}

export const nativeAuthorizationMessage = "请在任务配置中明确授权 ACP 本机引擎";

export function allowsScheduledTool(task: ScheduledTaskRecord, name: string, external = false): boolean {
  if (scheduleBlockReason(task)) return false;
  if (external) return task.permissions.externalMcp;
  switch (name) {
    case "list_project_files":
    case "read_project_file":
    case "veloom_read_document":
    case "search_project_files":
    case "veloom_loom_search":
    case "veloom_loom_work":
    case "veloom_read_skill":
      return true;
    case "veloom_mail_list_accounts":
    case "veloom_mail_search":
    case "veloom_mail_read":
    case "veloom_calendar_list_sources":
    case "veloom_calendar_list_events":
      return Boolean(task.permissions.externalMcp || task.selectedSkillId);
    case "veloom_document_render":
    case "veloom_read_pdf":
    case "veloom_ask_user":
    case "veloom_present_files":
      return Boolean(task.selectedSkillId);
    case "veloom_run_python":
    case "veloom_job_list":
    case "veloom_job_output":
    case "veloom_job_kill":
      return Boolean(task.selectedSkillId && task.permissions.projectWrites);
    case "web_search":
      return task.permissions.webSearch === true;
    case "web_fetch":
      return task.permissions.webSearch === true || task.permissions.externalMcp === true;
    case "read_external_reference":
      return task.externalPaths.length > 0;
    case "write_project_file":
    case "edit_project_file":
    case "veloom_generate_docx":
    case "veloom_generate_xlsx":
    case "veloom_generate_pptx":
    case "veloom_generate_mindmap":
    case "veloom_edit_xlsx":
    case "veloom_edit_docx":
    case "veloom_edit_pptx":
      return task.permissions.projectWrites;
    case "veloom_run_command":
      return task.permissions.commands;
    default:
      return false;
  }
}

function extractAcpShellCommand(call: acp.RequestPermissionRequest["toolCall"]): string {
  const raw = call.rawInput;
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    for (const key of ["command", "cmd", "Command", "Cmd", "shell_command", "shellCommand", "ShellCommand"]) {
      const val = rec[key];
      if (typeof val === "string" && val.trim()) return val.trim();
      if (Array.isArray(val) && val.every((x) => typeof x === "string")) {
        const joined = val.join(" ").trim();
        if (joined) return joined;
      }
    }
  }
  return typeof call.title === "string" ? call.title.trim() : "";
}

export interface ScheduledAcpPermissionOptions {
  dataDir?: string | null;
  changedPaths?: ScopeChangedPaths;
  cuaKillSwitchTripped?: boolean;
}

export async function scheduledAcpPermission(
  task: ScheduledTaskRecord,
  projectRoot: string,
  request: acp.RequestPermissionRequest,
  permissionPolicy?: PermissionPolicy,
  authorizedReadPaths?: readonly string[],
  options?: ScheduledAcpPermissionOptions
): Promise<acp.RequestPermissionResponse> {
  // The native engine has OS-level access. These decisions cover ACP permission requests.
  const call = request.toolCall;
  const toolKind = call.kind ?? "other";
  const resolvedChangedPaths = options?.changedPaths ?? extractChangedPathsOfToolCall(call);
  const cmdText = toolKind === "execute" ? extractAcpShellCommand(call) : "";
  const rawInputText = (() => {
    try {
      return call.rawInput !== undefined && call.rawInput !== null
        ? JSON.stringify([call.title ?? "", call.rawInput])
        : String(call.title ?? "");
    } catch {
      return String(call.title ?? "");
    }
  })();

  const hardDeny = evaluateVeloomHardDeny({
    kind: toolKind,
    changedPaths: resolvedChangedPaths,
    commandText: cmdText,
    rawInputText,
    projectRoot,
    dataDir: options?.dataDir ?? undefined,
    protectedFilePatterns: permissionPolicy?.protectedFilePatterns,
    cuaKillSwitchTripped: options?.cuaKillSwitchTripped,
  });
  if (hardDeny.deny) {
    return { outcome: { outcome: "cancelled" } };
  }

  let allowed = false;
  if (task.permissions.nativeAgent && !scheduleBlockReason(task)) {
    if (toolKind === "execute") {
      if (task.permissions.commands && permissionPolicy && cmdText) {
        const verdict = evaluateShellCommandPolicy(
          cmdText,
          { ...permissionPolicy, requireConfirmForShell: true },
          {
            projectRoot,
            cwd: projectRoot,
            dataDir: options?.dataDir ?? undefined,
          }
        );
        // Fail closed: ONLY explicit allowlist match (`decision === "allow"`) may auto-approve
        // in scheduled runs; `"ask"` and `"deny"` must both be cancelled.
        allowed = verdict.decision === "allow";
      }
    } else if (toolKind === "fetch" || toolKind === "search") {
      allowed = task.permissions.webSearch === true;
    } else if (
      resolvedChangedPaths !== "unknown" &&
      resolvedChangedPaths.length > 0 &&
      (toolKind === "read" || (toolKind === "edit" && task.permissions.projectWrites))
    ) {
      const protectedPatterns = permissionPolicy?.protectedFilePatterns;
      const scope = classifyToolScope({
        kind: toolKind,
        changedPaths: resolvedChangedPaths,
        projectRoot,
        trustedExternalReadDirs: toolKind === "read" ? authorizedReadPaths : undefined,
      });
      if (
        scope.scope === "in_workspace_read" ||
        scope.scope === "in_workspace_write" ||
        (toolKind === "read" && scope.scope === "trusted_external_read")
      ) {
        allowed = scope.resolvedPaths.every(
          (resolvedPath) =>
            !isBlockedSensitiveHostPath({
              realTargetPath: resolvedPath,
              dataDir: options?.dataDir ?? undefined,
              allowedDataSubdirs: [projectRoot],
              protectedFilePatterns: protectedPatterns,
            }).blocked
        );
      } else if (toolKind === "read" && authorizedReadPaths?.length) {
        // Handle exact authorized single-file matches (not directories) while still enforcing Redline 2.
        const checks = await Promise.all(
          resolvedChangedPaths.map(async (candidatePath) => {
            try {
              const resolved = await resolveProjectPath(projectRoot, candidatePath, false);
              const rel = relative(projectRoot, resolved);
              return (
                !isBlockedSensitiveHostPath({
                  realTargetPath: resolved,
                  dataDir: options?.dataDir ?? undefined,
                  allowedDataSubdirs: [projectRoot],
                  protectedFilePatterns: protectedPatterns,
                }).blocked &&
                !isBlockedSensitiveHostPath({
                  realTargetPath: rel,
                  dataDir: options?.dataDir ?? undefined,
                  protectedFilePatterns: protectedPatterns,
                }).blocked
              );
            } catch {
              for (const extra of authorizedReadPaths) {
                if (!extra) continue;
                try {
                  const resolved = await resolveProjectPath(extra, candidatePath, false);
                  if (
                    !isBlockedSensitiveHostPath({
                      realTargetPath: resolved,
                      dataDir: options?.dataDir ?? undefined,
                      allowedDataSubdirs: [projectRoot],
                      protectedFilePatterns: protectedPatterns,
                    }).blocked
                  ) {
                    return true;
                  }
                } catch {
                  try {
                    const [realCandidate, realExtra] = await Promise.all([
                      realpath(candidatePath),
                      realpath(extra),
                    ]);
                    if (
                      realCandidate === realExtra &&
                      !isBlockedSensitiveHostPath({
                        realTargetPath: realCandidate,
                        dataDir: options?.dataDir ?? undefined,
                        allowedDataSubdirs: [projectRoot],
                        protectedFilePatterns: protectedPatterns,
                      }).blocked
                    ) {
                      return true;
                    }
                  } catch {
                    // try next authorized path
                  }
                }
              }
              return false;
            }
          })
        );
        allowed = checks.every(Boolean);
      }
    }
  }
  const option = allowed ? selectSafeAutoAllowOption(request.options) : undefined;
  return option
    ? { outcome: { outcome: "selected", optionId: option.optionId } }
    : { outcome: { outcome: "cancelled" } };
}
