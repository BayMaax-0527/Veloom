import { basename } from "node:path";
import { check, hash } from "@veloom/context-loom/core/Contracts";
import { mandateFile } from "@veloom/context-loom/lite/ActionDelegationFile";
import type { Mandate } from "@veloom/context-loom/lite/ActionMandates";
import type { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { deliveryFileContext, type DeliveryAccess } from "./CoreDelivery.js";
import { fileRoute } from "./CoreDeliveryFile.js";
import { projectBinding, temporaryFile } from "./CoreSources.js";
import { toLiteOriginal } from "./LiteSources.js";
import { lastLiteClear } from "./LiteSourcesScope.js";

// A standing file grant names the project and path. Refresh only that object.
// Do not advance the source cursor or silently adopt a different project or encoding.
export async function refreshMandateFile(
  store: LoomLiteDb,
  m: Mandate,
  access: () => Promise<DeliveryAccess>,
  now: () => number,
  live: () => void,
  signal?: AbortSignal
) {
  const grant = m.grant;
  if (grant.operation !== "replace_file_text") return;
  const changed = "委托的文件、项目或授权已变化";
  const scope = async () => {
    const a = await access();
    live();
    check(a.enabled && hash(a.auth) === m.permission, changed);
    const { binding, ref, file } = mandateFile(store.db, a.auth, m.domain, grant, now());
    const ctx = deliveryFileContext(a, binding);
    check(ctx.project.name === grant.project && (ctx.office || !/\.(docx|pptx)$/i.test(grant.path)), changed);
    return { ctx, ref, id: file.original_id };
  };
  const { ctx, ref, id } = await scope();
  const { binding, project, excludedRoot, office, exportOrigins } = ctx;
  const current = await projectBinding(project, binding.domain, excludedRoot, office);
  check(current.source === binding.source, changed);
  const target = await temporaryFile(project, grant.path, excludedRoot, exportOrigins, live);
  const item = await target.read(signal ?? new AbortController().signal);
  live();
  if (item.version === ref.version) return;
  check(
    (await fileRoute(ctx, { ...ref, version: item.version, stamp: item.stamp, when: item.when })) === m.route,
    changed
  );
  const latest = await scope();
  check(
    latest.id === id &&
      latest.ctx.project.path === project.path &&
      Date.parse(item.when) > lastLiteClear(store, binding),
    changed
  );
  const row = toLiteOriginal(
    binding,
    { ...item, object: grant.path, title: basename(grant.path), locator: grant.path, actor: "" },
    now()
  );
  const saved = store.ingestVersion(row, "current");
  check(!saved.cleared && !saved.gap, changed);
}
