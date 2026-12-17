import { randomUUID } from "node:crypto";
import type { CoreDocument, CoreState } from "@veloom/shared/LoomCoreTypes.js";
import { check } from "@veloom/context-loom/core/Contracts";
import type { Access } from "./CoreAccess.js";
import type { CoreWorkerClient } from "./CoreWorkerClient.js";
import { verifyWorkspaceVersion } from "./CoreSources.js";
import { extractSafeGlossaryTerms } from "./LoomGlossaryTerms.js";
import { showDesktopNotification, type MainRuntime } from "./MainRuntime.js";

export async function isLegacyProposalValid(
  doc: CoreDocument,
  proposal: string,
  access: Access
): Promise<boolean> {
  const p = doc.proposals.find((item) => item.id === proposal);
  if (!p || doc.status !== "current" || p.state !== "preview") return false;
  if (doc.evidence.some((e) => access.auth.selection.paused?.includes(e.source))) return false;
  if (p.kind !== "patch") return true;
  const ref = doc.evidence.find((e) => e.id === p.targetRef);
  const binding = access.auth.bindings.find((b) => b.source === ref?.source && b.category === "workspace");
  const project = access.options.projects.find((x) => x.id === binding?.account);
  if (!project || !ref || !binding) return false;
  return verifyWorkspaceVersion(
    project,
    ref.source,
    ref.locator,
    ref.version,
    binding.domain,
    access.excludedRoot,
    access.auth.selection.officeProjectIds?.includes(project.id),
    access.exportOrigins
  );
}

export async function projectLegacyCoreState(params: {
  client: CoreWorkerClient;
  access: Access;
  stale: Set<string>;
  isClosing: () => boolean;
}): Promise<{ view: Omit<CoreState, "options">; glossaryTerms: string[] }> {
  const { client, access, stale, isClosing } = params;
  let view = await client.call("view");
  if (!access.enabled) {
    view.documents = [];
    view.library = [];
    view.matters = [];
    view.actions = view.actions.filter((a) => a.origin === "user");
    view.coverage = [];
    delete view.brief;
    delete view.progress;
  }
  for (const doc of view.documents) {
    for (const p of doc.proposals) {
      if (p.kind === "patch" && p.state === "preview" && !(await isLegacyProposalValid(doc, p.id, access))) {
        p.state = "changed";
        p.body = "";
        stale.add(p.id);
      }
    }
  }
  if (stale.size && access.enabled) view = await client.call("view", [...stale]);
  check(access.auth.revision === (await client.call("auth")).revision, "授权已改变，请刷新");
  check(!isClosing(), "脉络正在关闭");
  const glossaryTerms = access.enabled ? extractSafeGlossaryTerms(view.documents, view.library ?? []) : [];
  return { view, glossaryTerms };
}

export async function notifyLegacyBrief(params: {
  rt: MainRuntime;
  client: CoreWorkerClient;
  isRunning: () => boolean;
  isClosing: () => boolean;
  project: (stale: Set<string>) => Promise<CoreState>;
}): Promise<void> {
  const { rt, client, isRunning, isClosing, project } = params;
  if (!isRunning() || isClosing() || rt.isQuitting) return;
  const view = await client.call("view");
  if (!view.brief?.notify) return;
  const stale = new Set<string>();
  const live = await project(stale);
  if (!live.options.enabled || !live.brief?.notify || !isRunning() || rt.isQuitting) return;
  const token = randomUUID();
  const count = await client.call("claimNotice", live.brief.readId, [...stale], token);
  if (!count) return;
  const failed = () => {
    void client.call("noticeFailed", token).catch(() => {});
  };
  if (isClosing() || rt.isQuitting || !isRunning()) return failed();
  showDesktopNotification("脉络简报", count + " 项重要变化，点击一起查看", rt.openBrief, failed);
}
