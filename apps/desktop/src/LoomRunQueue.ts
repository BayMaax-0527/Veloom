import { check, hash } from "@veloom/context-loom/core/Contracts";
import { pairedTargets } from "@veloom/context-loom/core/ReadPlan";
import type { CoreProgress, MatterRecheck, RunTrigger } from "@veloom/shared/LoomCoreTypes.js";
import type { Access } from "./CoreAccess.js";
import type { CoreWorkerClient } from "./CoreWorkerClient.js";
import { LoomBatchChanged } from "./CoreContinuity.js";

/** Serialize source reads, sharing a result only for the same request and authorization epoch. */
export class LoomRunQueue {
  private pending?: { id: string; task: Promise<CoreProgress> };
  private readonly callbacks = new Set<Promise<unknown>>();

  get busy() {
    return !!this.pending;
  }

  schedule(id: string, start: () => Promise<CoreProgress>) {
    if (this.pending?.id === id) return this.pending.task;
    const previous = this.pending?.task;
    const task = (async () => {
      if (previous) await previous.catch(() => {});
      return start();
    })().finally(() => {
      if (this.pending?.task === task) this.pending = undefined;
    });
    this.pending = { id, task };
    return task;
  }

  track<T>(task: Promise<T>) {
    this.callbacks.add(task);
    return task.finally(() => this.callbacks.delete(task));
  }

  async drain() {
    await this.pending?.task.catch(() => {});
    while (this.callbacks.size) await Promise.allSettled([...this.callbacks]);
  }
}

/** Re-read the live grant and the actual event batch before widening paired mailbox reads. */
export async function resolveRunFocus(
  client: CoreWorkerClient,
  access: Access,
  quitting: boolean,
  trigger: RunTrigger,
  targets?: string[],
  revision?: number,
  recheck?: MatterRecheck
) {
  check(!access.options.unavailable, access.options.unavailable || "模型未配置");
  check(access.auth.bindings.length > 0, access.options.scopeIssue || "请先保存读取范围");
  if (revision !== undefined) {
    check(access.auth.revision === revision && access.enabled && !quitting, "后台更新范围已改变");
    const plan = await client.call("pulse", { op: "view", revision });
    if (!plan.status.running || plan.batch?.trigger !== trigger || hash(plan.batch.targets) !== hash(targets))
      throw new LoomBatchChanged("后台更新已取消或合并");
  }
  if (targets)
    check(
      targets.every((id) => access.auth.bindings.some((b) => b.source === id)),
      "所选来源已失效"
    );
  if (recheck) {
    check(
      access.enabled && !quitting && access.auth.revision === recheck.scope,
      "权限或设置已变化，不能继续核对"
    );
    // An empty allow-list denies all reads during a matter-only review.
    return [];
  }
  if (targets)
    return pairedTargets(
      access.auth.bindings.filter((b) => !access.auth.selection.paused?.includes(b.source)),
      targets
    );
}
