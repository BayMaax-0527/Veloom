import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  LoomKernel,
  buildAvailableDispatchChannels,
  runCoalaFastCycle,
  withSpaceSerialLock,
} from "../../../packages/context-loom/src/Index.js";
import { GLOBAL_LOOM_ID, type ProviderId } from "../../../packages/shared/src/Types.js";
import { appendRuntimeDiagnostic } from "./BackupDiagnostics.js";
import { buildNativeMailDispatchChannels } from "./LoomDeliverableOps.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import { buildLoomRunnerForProvider } from "./MainPromptBuilder.js";
import { notifyLoom2Updated, type MainRuntime } from "./MainRuntime.js";
import {
  ackPendingQuickInboxDeltas,
  listPendingQuickInboxDeltas,
  loadQuickInboxEvidenceImages,
} from "./QuickInbox.js";

import { isBackgroundPausedByBudget } from "./SecurityRules.js";
import { computeBudgetStatus } from "./SettingsSystemIpc.js";
import { migrateQuickInbox } from "./QuickInboxMigration.js";

export interface ResolvedInboxEngine {
  providerId: ProviderId;
  modelId: string | null;
  thoughtLevel: string | null;
  label: string;
}

export async function resolveActiveInboxEngine(
  rt: MainRuntime,
  projectId: string | null
): Promise<ResolvedInboxEngine | null> {
  const [apiProfiles, acpProviders, prefs] = await Promise.all([
    rt.configStore.listApiProfiles().catch(() => []),
    detectDesktopAcpProviders(rt, { onlyInstalledOrAdded: true, includeAuthStatus: false }).catch(() => []),
    rt.configStore.getAppPreferences().catch(() => rt.cachedPreferences),
  ]);

  const readyApiById = new Map(
    apiProfiles
      .filter((p) => p.enabled && Boolean(p.defaultModel))
      .map((p) => [`api:${p.id}` as ProviderId, p])
  );
  const readyAcpById = new Map(
    acpProviders.filter((p) => p.ready).map((p) => [p.id as ProviderId, p])
  );

  const describe = (
    providerId: ProviderId,
    modelId: string | null = null,
    thoughtLevel: string | null = null
  ): ResolvedInboxEngine | null => {
    const api = readyApiById.get(providerId);
    if (api) {
      return {
        providerId,
        modelId: modelId || api.defaultModel || null,
        thoughtLevel,
        label: api.name || api.defaultModel || providerId,
      };
    }
    const acp = readyAcpById.get(providerId);
    if (acp) {
      return {
        providerId,
        modelId,
        thoughtLevel,
        label: acp.label || providerId,
      };
    }
    return null;
  };

  // 0. Honor dedicated background Loom engine if explicitly configured in Settings
  if (prefs.loomBackgroundProviderId) {
    const dedicated = describe(prefs.loomBackgroundProviderId, prefs.loomBackgroundModelId ?? null, null);
    if (dedicated) return dedicated;
  }

  // 1. Prefer the engine currently in use in the active/most-recent session of this space
  if (projectId && rt.db) {
    const recentSessions = rt.db.listSessions(projectId);
    const active = recentSessions[0];
    if (active) {
      const matched = describe(active.providerId, active.modelId ?? null, active.thoughtLevel ?? null);
      if (matched) return matched;
    }
  }

  // 2. Fallback to user's default provider preference
  if (prefs.defaultProviderId) {
    const matched = describe(prefs.defaultProviderId);
    if (matched) return matched;
  }

  // 3. Fallback to first ready ACP CLI or enabled API profile
  const firstAcp = acpProviders.find((p) => p.ready);
  if (firstAcp) return describe(firstAcp.id);
  const firstApi = apiProfiles.find((p) => p.enabled && Boolean(p.defaultModel));
  if (firstApi) return describe(`api:${firstApi.id}`);
  return null;
}

export class QuickInboxDistiller {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly pendingRequeue = new Set<string>();
  private disposed = false;
  private activeCycle?: AbortController;

  private readonly retries = new Map<string, number>();
  private migration?: Promise<void>;

  constructor(
    private readonly rt: MainRuntime,
    private readonly debounceMs = 2_000,
    private readonly retryMs = 30_000
  ) {}

  private prepareStorage(): Promise<void> {
    return this.migration ??= migrateQuickInbox(this.rt.dataDir).catch((error) => {
      this.migration = undefined;
      throw error;
    });
  }

  async resume(): Promise<void> {
    try {
      await this.prepareStorage();
      if ((await listPendingQuickInboxDeltas(this.rt.dataDir, GLOBAL_LOOM_ID)).length) this.enqueue(GLOBAL_LOOM_ID);
    } catch (error) {
      appendRuntimeDiagnostic("error", "quick_inbox", `恢复速记队列失败：${String(error)}`);
      this.schedule(GLOBAL_LOOM_ID, this.retryMs);
    }
  }

  private schedule(id: string, delay: number): void {
    if (this.disposed) return;
    const existing = this.timers.get(id);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.timers.delete(id);
      void this.runOnce(id);
    }, delay);
    timer.unref();
    this.timers.set(id, timer);
  }

  enqueue(projectId: string): void {
    this.schedule(projectId, this.debounceMs);
  }

  runOnce(id: string = GLOBAL_LOOM_ID): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const existing = this.inFlight.get(id);
    if (existing) {
      this.pendingRequeue.add(id);
      return existing;
    }
    const run = async () => {
      let completed = false;
      try {
        do {
          this.pendingRequeue.delete(id);
          if (id === GLOBAL_LOOM_ID) await this.prepareStorage();
          completed = await this.distill(id);
        } while (completed && !this.disposed && this.pendingRequeue.has(id));
      } catch (error) {
        completed = false;
        appendRuntimeDiagnostic("error", "quick_inbox", `后台速记整理失败：${String(error)}`);
      }
      if (completed) this.retries.delete(id);
      else {
        const lastDelay = this.retries.get(id) ?? 0;
        const delay = Math.min(lastDelay ? lastDelay * 2 : this.retryMs, 300_000);
        this.retries.set(id, delay);
        if (!this.timers.has(id)) this.schedule(id, delay);
      }
    };
    const task = run().finally(() => this.inFlight.delete(id));
    this.inFlight.set(id, task);
    return task;
  }

  private async distill(targetInboxId: string): Promise<boolean> {
    return withSpaceSerialLock(GLOBAL_LOOM_ID, async () => {
      const controller = new AbortController();
      this.activeCycle = controller;
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);
      try {
        return await this.distillLocked(targetInboxId, signal);
      } finally {
        this.activeCycle = undefined;
      }
    });
  }

  interruptActiveCycle(): void {
    this.activeCycle?.abort(new Error("已暂停后台速记整理，待整理项将在稍后继续"));
  }

  private async distillLocked(targetInboxId: string, signal: AbortSignal): Promise<boolean> {
    const pending = await listPendingQuickInboxDeltas(this.rt.dataDir, targetInboxId);
    if (!pending.length || this.disposed) return true;
    const budgetPaused = () => this.rt.cachedPreferences.budget?.pauseBackgroundOnLimit &&
      isBackgroundPausedByBudget(computeBudgetStatus(this.rt));
    if (budgetPaused()) return false;

    const activeWorkspace =
      (this.rt.activeProjectId ? this.rt.db?.getProject(this.rt.activeProjectId) : null) ??
      this.rt.db?.listProjects()[0] ??
      null;
    const personalFallbackDir = join(this.rt.dataDir, "personal-workspace");
    mkdirSync(personalFallbackDir, { recursive: true });
    const runnerProject = activeWorkspace ?? { id: GLOBAL_LOOM_ID, name: "个人工作区", path: personalFallbackDir };

    const engine = await resolveActiveInboxEngine(this.rt, activeWorkspace?.id ?? null);
    if (!engine) {
      appendRuntimeDiagnostic("warn", "quick_inbox", `No ready engine to distill ${pending.length} inbox item(s)`);
      return false;
    }

    const runner = await buildLoomRunnerForProvider(this.rt, {
      providerId: engine.providerId,
      project: runnerProject,
      modelId: engine.modelId,
      thoughtLevel: engine.thoughtLevel,
      usageSource: "loom_post_chat",
      signal,
    });
    if (!runner) return false;

    const [plugins, mcpServers, mailAccounts] = await Promise.all([
      this.rt.configStore.listPlugins(),
      this.rt.configStore.listMcpServers(),
      this.rt.configStore.listMailAccounts(),
    ]);
    const availableDispatchChannels = buildAvailableDispatchChannels({
      plugins,
      mcpServers,
      extraChannels: buildNativeMailDispatchChannels(mailAccounts, plugins),
    });

    signal.throwIfAborted();
    const kernel = new LoomKernel({ dataRoot: this.rt.dataDir, projectId: GLOBAL_LOOM_ID });
    try {
      const report = await runCoalaFastCycle({
        kernel,
        runner: (request) => {
          signal.throwIfAborted();
          if (budgetPaused()) throw new Error("预算已达上限，后台速记整理已暂停");
          return runner(request);
        },
        externalPluginItems: pending,
        availableDispatchChannels,
        loadEvidenceImages: (ev) => loadQuickInboxEvidenceImages(this.rt.dataDir, targetInboxId, ev),
        triggerSource: "post_chat",
      });
      await ackPendingQuickInboxDeltas(
        this.rt.dataDir,
        targetInboxId,
        pending.map((item) => item.sourceKey)
      );
      if (!report.skippedZeroToken) {
        notifyLoom2Updated(this.rt, GLOBAL_LOOM_ID, "quick_inbox_distilled");
      }
      appendRuntimeDiagnostic(
        "info",
        "quick_inbox",
        `Distilled ${pending.length} inbox item(s) via ${engine.providerId} (actions=${report.submittedActionIds.length})`
      );
      return true;
    } finally {
      kernel.close();
    }
  }

  async flushAll(): Promise<void> {
    const ids = new Set([GLOBAL_LOOM_ID, ...this.timers.keys(), ...this.inFlight.keys()]);
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await Promise.all([...ids].map((id) => this.runOnce(id)));
  }

  dispose(): void {
    this.disposed = true;
    this.interruptActiveCycle();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.pendingRequeue.clear();
    this.retries.clear();
  }
}
