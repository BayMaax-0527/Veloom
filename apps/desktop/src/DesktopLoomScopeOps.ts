import { check, hash } from "@veloom/context-loom/core/Contracts.js";
import type { CoreSelection } from "@veloom/shared/LoomCoreTypes.js";
import { findAccess, type Access } from "./CoreAccess.js";
import { inspectConnectorReads } from "./CoreConnectors.js";
import { invalidateCoreExports } from "./CoreExport.js";
import { approvedTool, checkRetainedSources, preserveChoices, reviewAutomation } from "./CoreScope.js";
import type { CoreWorkerClient } from "./CoreWorkerClient.js";
import type { MainRuntime } from "./MainRuntime.js";

export async function resolveDesktopLoomAccess(params: {
  rt: MainRuntime;
  client: CoreWorkerClient;
  exportOrigins: Set<string>;
  onBindingsChanged: () => void;
  onReaderIds: (ids: Set<string>) => void;
}): Promise<Access> {
  const { rt, client, exportOrigins, onBindingsChanged, onReaderIds } = params;
  const previous = await client.call("auth");
  const access = await findAccess(rt, previous.selection, previous.revision, false, previous);
  if (
    hash(previous.bindings) !== hash(access.auth.bindings) ||
    (previous.engine &&
      (previous.engine !== access.auth.engine || hash(previous.models) !== hash(access.auth.models)))
  ) {
    onBindingsChanged();
    access.auth = await client.call("authorize", access.auth, previous.revision);
    access.options.revision = access.auth.revision;
  } else {
    access.auth = previous;
  }
  onReaderIds(new Set(access.auth.selection.readers?.map((r) => r.provider)));
  return { ...access, exportOrigins };
}

export async function configureDesktopLoomScope(params: {
  rt: MainRuntime;
  client: CoreWorkerClient;
  input: CoreSelection;
  revision: number;
  approvedPlan?: string;
  inspectionGrants: Map<string, number>;
  onBeforeCommit: () => void;
  onRevisionChanged: (existing: Access["auth"], auth: Access["auth"]) => void;
}): Promise<void> {
  const { rt, client, input, revision, approvedPlan, inspectionGrants, onBeforeCommit, onRevisionChanged } =
    params;
  // Read the previously displayed selection without writing an intermediate scope. Compare and
  // commit once below. A concurrent settings or identity change still invalidates this revision.
  invalidateCoreExports(rt);
  const existing = await client.call("auth");
  check(existing.revision === revision, "授权范围已经变化，请重新打开设置");
  const before = await findAccess(rt, existing.selection, revision, false, existing);
  check(before.enabled, "脉络已停用");
  let access = await findAccess(rt, input, revision, true);
  const previous = new Set(before.options.selection.connectors?.map(approvedTool));
  for (const grant of access.auth.selection.connectors ?? []) {
    const approved = approvedTool(grant);
    check(
      previous.has(approved) || (inspectionGrants.get(approved) ?? 0) > Date.now(),
      "请先在前台核对该插件与账户的只读权限"
    );
  }
  checkRetainedSources(existing, before, input);
  const preserved = preserveChoices(before.options, input, access.options);
  if (hash(preserved) !== hash(input)) access = await findAccess(rt, preserved, revision, true);
  reviewAutomation(before, access, approvedPlan);
  onBeforeCommit();
  const auth = await client.call("authorize", access.auth, revision);
  if (auth.revision !== revision) {
    onRevisionChanged(existing, auth);
  }
}

export async function inspectDesktopLoomConnector(params: {
  rt: MainRuntime;
  instance: string;
  getAccess: () => Promise<Access>;
  setController: (ctrl: AbortController | undefined) => void;
  hasActiveInspection: () => boolean;
  inspectionGrants: Map<string, number>;
}) {
  const { rt, instance, getAccess, setController, hasActiveInspection, inspectionGrants } = params;
  const access = await getAccess();
  check(
    access.enabled && access.options.connectors?.some((o) => o.inspect && o.instance === instance),
    "该插件没有可核对的读取声明"
  );
  check(!hasActiveInspection(), "请等待当前插件核对完成");
  const controller = new AbortController();
  setController(controller);
  try {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
    const result = await inspectConnectorReads(rt, instance, signal);
    signal.throwIfAborted();
    check((await getAccess()).auth.revision === access.auth.revision, "读取范围已变化");
    signal.throwIfAborted();
    for (const [id, expires] of inspectionGrants) {
      if (expires <= Date.now()) inspectionGrants.delete(id);
    }
    for (const row of result) {
      if (row.grant && !row.unavailable) {
        inspectionGrants.set(approvedTool(row.grant), Date.now() + 15 * 60000);
      }
    }
    return result;
  } finally {
    setController(undefined);
  }
}
