import {
  LoomKernel,
  buildAvailableDispatchChannels,
  runCoalaFastCycle,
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

  constructor(
    private readonly rt: MainRuntime,
    private readonly debounceMs = 2_000
  ) {}

  enqueue(projectId: string): void {
    if (this.disposed) return;
    const prev = this.timers.get(projectId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.timers.delete(projectId);
      void this.triggerProject(projectId);
    }, this.debounceMs);
    this.timers.set(projectId, timer);
  }

  private triggerProject(projectId: string): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const existing = this.inFlight.get(projectId);
    if (existing) {
      this.pendingRequeue.add(projectId);
      return existing;
    }
    const task = this.runOnce(projectId).finally(() => {
      this.inFlight.delete(projectId);
      if (!this.disposed && this.pendingRequeue.delete(projectId)) {
        void this.triggerProject(projectId);
      }
    });
    this.inFlight.set(projectId, task);
    return task;
  }

  async runOnce(inboxId: string = GLOBAL_LOOM_ID): Promise<void> {
    const targetInboxId = inboxId || GLOBAL_LOOM_ID;
    const pending = await listPendingQuickInboxDeltas(this.rt.dataDir, targetInboxId);
    if (pending.length === 0) return;

    const activeWorkspace =
      (this.rt.activeProjectId ? this.rt.db?.getProject(this.rt.activeProjectId) : null) ??
      this.rt.db?.listProjects()[0] ??
      null;
    const runnerProject = activeWorkspace ?? { id: GLOBAL_LOOM_ID, name: "个人脉络", path: this.rt.dataDir };

    const engine = await resolveActiveInboxEngine(this.rt, activeWorkspace?.id ?? null);
    if (!engine) {
      appendRuntimeDiagnostic("warn", "quick_inbox", `No ready engine to distill ${pending.length} inbox item(s)`);
      return;
    }

    const runner = await buildLoomRunnerForProvider(this.rt, {
      providerId: engine.providerId,
      project: runnerProject,
      modelId: engine.modelId,
      thoughtLevel: engine.thoughtLevel,
      usageSource: "loom_post_chat",
    });
    if (!runner) return;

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

    const kernel = new LoomKernel({ dataRoot: this.rt.dataDir, projectId: GLOBAL_LOOM_ID });
    try {
      const report = await runCoalaFastCycle({
        kernel,
        runner,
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
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      appendRuntimeDiagnostic("error", "quick_inbox", `Background inbox distillation failed: ${msg}`);
    } finally {
      kernel.close();
    }
  }

  async flushAll(): Promise<void> {
    const projectIds = [...this.timers.keys()];
    for (const id of projectIds) {
      const timer = this.timers.get(id);
      if (timer) clearTimeout(timer);
      this.timers.delete(id);
    }
    await Promise.all([
      ...projectIds.map((id) => this.triggerProject(id)),
      ...this.inFlight.values(),
    ]);
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.pendingRequeue.clear();
  }
}
