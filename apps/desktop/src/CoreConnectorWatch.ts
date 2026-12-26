import type { ConnectorChangeSet } from "@veloom/shared/ConnectorReadTypes.js";
import type { Original } from "../../../packages/context-loom/src/core/Contracts.js";
import { ensure, type Capability, type Session } from "./CoreConnectorSession.js";
import type { Probe, ProbeContext } from "./CoreConnectorProbe.js";

const CONNECTOR_BACKOFF_BASE_MS = 30_000;
const CONNECTOR_BACKOFF_MAX_MS = 600_000;
const CONNECTOR_QUARANTINE_FAILURES = 6;

const watchFailureCounts = new Map<string, number>();

function watchFailureKey(probe: Probe): string {
  return probe.source ? `${probe.source}::${probe.policy}` : `policy:${probe.policy}`;
}

export function computeConnectorBackoffMs(failures: number): number {
  const step = Math.max(0, Math.min(failures - 1, 5));
  return Math.min(CONNECTOR_BACKOFF_MAX_MS, CONNECTOR_BACKOFF_BASE_MS * 2 ** step);
}

/** The long-lived session only receives invalidations. Re-open a short, guarded read
 * for each burst to verify current credentials, tool revision, account and quota. */
export async function watchProbe(
  probe: Probe,
  context: ProbeContext,
  session: Session,
  open: () => Promise<Capability>,
  read: (eventQuota: ProbeContext["eventQuota"]) => Promise<ConnectorChangeSet<Original>>,
  openingSignal: AbortSignal
) {
  const plan = probe.plan;
  let deliberate = false,
    active = false,
    queued = false,
    running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let next = 0;
  const stop = () => {
    deliberate = true;
    session.close();
  };
  function track(task: Promise<void>) {
    void (context.trackListener?.(task) ?? task).catch(() => {});
  }
  const fail = async () => {
    if (context.listenerSignal.aborted || probe.plan !== plan || deliberate) return;
    const key = watchFailureKey(probe);
    const failures = (watchFailureCounts.get(key) ?? 0) + 1;
    watchFailureCounts.delete(key);
    watchFailureCounts.set(key, failures);
    if (watchFailureCounts.size > 256) {
      const oldest = watchFailureCounts.keys().next().value;
      if (oldest !== undefined) watchFailureCounts.delete(oldest);
    }
    const quarantined = failures >= CONNECTOR_QUARANTINE_FAILURES;
    const delayMs = computeConnectorBackoffMs(failures);
    await context.publish({
      status: "limited",
      review: "failed",
      changes: [],
      reason: quarantined
        ? `原生监听连续失败 ${failures} 次，已停止自动重连并隔离（需手动重试或修改配置）`
        : "原生监听中断，将按退避策略重连并补查",
      ...(!quarantined ? { nextProbeAt: new Date(Date.now() + delayMs).toISOString() } : {}),
    });
  };
  probe.stop = stop;
  const run = async () => {
    if (!active || running || session.signal.aborted) return;
    running = true;
    queued = false;
    next = Date.now() + 1000;
    try {
      if (Date.now() >= probe.expires) return stop();
      const quota = await context.guardListener();
      session.check();
      const result = await read(quota);
      session.check();
      watchFailureCounts.delete(watchFailureKey(probe));
      await context.publish(result);
    } catch {
      session.close();
    } finally {
      running = false;
      if (queued) schedule();
    }
  };
  function schedule() {
    queued = true;
    if (!active || running || timer || session.signal.aborted) return;
    timer = setTimeout(
      () => {
        timer = undefined;
        track(run());
      },
      Math.max(0, next - Date.now())
    ).unref();
  }
  session.onClose(() => {
    clearTimeout(timer);
    if (probe.stop !== stop) return;
    probe.stop = undefined;
    probe.listening = false;
    context.onListening?.(false);
    if (active) track(fail());
    active = false;
  });
  openingSignal.addEventListener("abort", stop, { once: true });
  try {
    openingSignal.throwIfAborted();
    const cap = await open();
    ensure(cap.subscribe && plan === probe.plan, "插件已不支持指定订阅");
    await session.wait(() => cap.subscribe!(schedule), 15000);
    await session.verify();
    session.check();
    ensure(probe.stop === stop && plan === probe.plan, "订阅计划已更新");
    probe.listening = active = true;
    context.onListening?.(true);
    if (queued) schedule();
  } catch (error) {
    stop();
    throw error;
  } finally {
    openingSignal.removeEventListener("abort", stop);
  }
}
