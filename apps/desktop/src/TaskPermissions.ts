import type * as acp from "@agentclientprotocol/sdk";
import { resolveProjectPath } from "../../../packages/shared/src/ProjectFiles.js";
import type { ScheduledTaskPermissions, ScheduledTaskRecord } from "../../../packages/shared/src/Types.js";

export function taskPermissions(input?: Partial<ScheduledTaskPermissions> | null): ScheduledTaskPermissions {
  return {
    projectWrites: input?.projectWrites === true,
    commands: input?.commands === true,
    externalMcp: input?.externalMcp === true,
    nativeAgent: input?.nativeAgent === true,
    loomWrites: input?.loomWrites === true,
  };
}

export function lacksNativeAuthorization(task: Pick<ScheduledTaskRecord, "providerId" | "permissions">): boolean {
  return !task.providerId.startsWith("api:") && !task.permissions.nativeAgent;
}

export const nativeAuthorizationMessage = "请在任务配置中明确授权 ACP 本机引擎";

export function allowsScheduledTool(task: ScheduledTaskRecord, name: string, external = false): boolean {
  if (external) return !task.dingtalk && task.permissions.externalMcp;
  if (task.dingtalk) return false;
  switch (name) {
    case "list_project_files":
    case "read_project_file":
    case "search_project_files":
    case "veloom_read_skill":
      return true;
    case "web_fetch":
      return task.permissions.externalMcp;
    case "read_external_reference":
      return task.externalPaths.length > 0;
    case "write_project_file":
    case "edit_project_file":
    case "veloom_generate_docx":
    case "veloom_generate_xlsx":
    case "veloom_generate_pptx":
    case "veloom_edit_xlsx":
    case "veloom_edit_docx":
      return task.permissions.projectWrites;
    case "veloom_run_command":
      return task.permissions.commands;
    case "veloom_loom_read_summary":
    case "veloom_loom_search":
    case "veloom_loom_read_note":
    case "loom_sense_delta":
    case "loom_list_clusters":
    case "loom_search_docs":
    case "loom_read_doc":
    case "loom_list_doc_links":
    case "loom_traverse_inferences":
    case "loom_get_user_context":
    case "loom_read_evidence":
      return Boolean(task.loom);
    case "veloom_loom_upsert_note":
    case "veloom_loom_update_summary":
    case "loom_record_evidence":
    case "loom_upsert_doc":
    case "loom_link_docs":
    case "loom_unlink_docs":
    case "loom_upsert_inference":
    case "loom_propose_user_rule":
    case "loom_consolidate_loom":
    case "loom_submit_action":
      return Boolean(task.loom) && task.permissions.loomWrites;
    default:
      return false;
  }
}

export async function scheduledAcpPermission(task: ScheduledTaskRecord, projectRoot: string, request: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse> {
  // The native engine has OS-level access. These decisions cover ACP permission requests.
  const call = request.toolCall;
  const paths = (call.locations ?? []).map((location) => location.path);
  let allowed = false;
  if (task.permissions.nativeAgent && !task.dingtalk) {
    if (call.kind === "execute") {
      allowed = task.permissions.commands;
    } else if (paths.length && (call.kind === "read" || (call.kind === "edit" && task.permissions.projectWrites))) {
      allowed = (await Promise.all(paths.map((path) => resolveProjectPath(projectRoot, path, call.kind === "edit")
        .then(() => true, () => false)))).every(Boolean);
    }
  }
  const option = allowed ? request.options.find((item) => item.kind === "allow_once") : undefined;
  return option ? { outcome: { outcome: "selected", optionId: option.optionId } } : { outcome: { outcome: "cancelled" } };
}
