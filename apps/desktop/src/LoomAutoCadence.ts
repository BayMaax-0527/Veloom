import {
  buildAvailableDispatchChannels,
  listOptedInWorkspaceSources,
  LoomKernel,
  runCoalaFastCycle,
  runCoalaSlowGardener,
} from "../../../packages/context-loom/src/Index.js";
import { GLOBAL_LOOM_ID } from "../../../packages/shared/src/Types.js";
import { buildSenseComputeForProvider } from "./AcpSenseCompute.js";
import { isWithinQuietHours } from "./BackupDiagnostics.js";
import { evaluateLoomAutoCadenceDue, type AutoCadenceDueResult } from "./LoomCadencePolicy.js";
import { buildNativeMailDispatchChannels } from "./LoomDeliverableOps.js";
import { collectOptedInExternalSources } from "./LoomExternalSense.js";
import { buildLoomRunnerForProvider } from "./MainPromptBuilder.js";
import {
  electronFetch,
  type MainRuntime,
  notifyLoom2Progress,
  notifyLoom2Updated,
} from "./MainRuntime.js";
import {
  ackPendingQuickInboxDeltas,
  listPendingQuickInboxDeltas,
  loadQuickInboxEvidenceImages,
} from "./QuickInbox.js";
import { isBackgroundPausedByBudget } from "./SecurityRules.js";
import { computeBudgetStatus } from "./SettingsSystemIpc.js";

const AUTO_FAST_CURSOR_KEY = "system:auto_fast_at";
const AUTO_SLOW_CURSOR_KEY = "system:auto_slow_at";
const HEARTBEAT_MS = 60_000;
const INITIAL_BOOT_DELAY_MS = 90_000;

export { evaluateLoomAutoCadenceDue, type AutoCadenceDueResult };

function parseTimestampMs(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

export function startLoomAutoCadenceLoop(rt: MainRuntime): () => void {
  if (process.env.VELOOM_SMOKE_TEST === "1") return () => {};
  let stopped = false;
  let inFlight = false;

  const tick = async () => {
    if (stopped || inFlight || rt.isQuitting) return;
    inFlight = true;
    try {
      const prefs = rt.cachedPreferences;
      const chosenProvider = prefs.loomBackgroundProviderId || prefs.defaultProviderId;
      if (!chosenProvider) return;
      const chosenModel = prefs.loomBackgroundProviderId
        ? prefs.loomBackgroundModelId ?? null
        : prefs.defaultModelId ?? null;

      const nowMs = Date.now();
      const probeKernel = new LoomKernel({ dataRoot: rt.dataDir, projectId: GLOBAL_LOOM_ID });
      let lastFastMs: number | null = null;
      let lastSlowMs: number | null = null;
      let hasDocs = false;
      try {
        lastFastMs = parseTimestampMs(probeKernel.getIngestCursor(AUTO_FAST_CURSOR_KEY)?.cursorValue);
        lastSlowMs = parseTimestampMs(probeKernel.getIngestCursor(AUTO_SLOW_CURSOR_KEY)?.cursorValue);
        hasDocs = probeKernel.listAllDocs().length > 0;
      } finally {
        probeKernel.close();
      }

      const due = evaluateLoomAutoCadenceDue({
        config: prefs.loomCadence,
        masterAutoEnabled: prefs.agent?.loomAutoCycleEnabled !== false,
        nowMs,
        lastFastMs,
        lastSlowMs,
        inQuietHours: isWithinQuietHours(prefs.quietHours),
        pausedByBudget: isBackgroundPausedByBudget(computeBudgetStatus(rt)),
      });
      if (!due.runFast && !due.runSlow) return;

      const allProjects = rt.db.listProjects();
      const runnerProject = allProjects[0] ?? { id: GLOBAL_LOOM_ID, name: "个人脉络", path: rt.dataDir };
      const runner = await buildLoomRunnerForProvider(rt, {
        providerId: chosenProvider,
        project: runnerProject,
        modelId: chosenModel,
        usageSource: "loom_post_chat",
      });
      if (!runner) return;

      const kernel = new LoomKernel({ dataRoot: rt.dataDir, projectId: GLOBAL_LOOM_ID });
      try {
        if (due.runFast) {
          const [plugins, mcpServers, mailAccounts] = await Promise.all([
            rt.configStore.listPlugins(),
            rt.configStore.listMcpServers(),
            rt.configStore.listMailAccounts(),
          ]);
          const availableDispatchChannels = buildAvailableDispatchChannels({
            plugins,
            mcpServers,
            extraChannels: buildNativeMailDispatchChannels(mailAccounts, plugins),
          });
          const optedInWorkspaces = listOptedInWorkspaceSources(kernel, allProjects);
          const chatSessions = allProjects
            .flatMap((p) => rt.db.listSessions(p.id))
            .filter((s) => Boolean(s.loomReferenceEnabled))
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
            .slice(0, 30)
            .map((s) => ({
              sessionId: s.id,
              sessionTitle: s.title,
              messages: rt.db.listMessages(s.id).map((m) => ({
                id: m.originMessageId ?? m.id,
                role: m.role,
                content: m.content,
                createdAt: m.createdAt,
              })),
            }));
          const senseCompute = await buildSenseComputeForProvider(rt, {
            providerId: chosenProvider,
            modelId: chosenModel,
            projectRoot: runnerProject.path,
          });

          const [externalPluginItems, pendingInboxItems] = await Promise.all([
            collectOptedInExternalSources({
              kernel,
              configStore: rt.configStore,
              fetchImpl: electronFetch,
              senseCompute,
              onProgress: (label) =>
                notifyLoom2Progress(rt, { projectId: GLOBAL_LOOM_ID, stage: "sense", current: 0, total: 1, label }),
            }),
            listPendingQuickInboxDeltas(rt.dataDir, GLOBAL_LOOM_ID),
          ]);
          const report = await runCoalaFastCycle({
            kernel,
            workspaceSources: optedInWorkspaces,
            runner,
            chatSessions,
            externalPluginItems: [...externalPluginItems, ...pendingInboxItems],
            availableDispatchChannels,
            loadEvidenceImages: (ev) => loadQuickInboxEvidenceImages(rt.dataDir, GLOBAL_LOOM_ID, ev),
            onProgress: (p) => notifyLoom2Progress(rt, p),
            triggerSource: "scheduled_fast",
          });
          if (pendingInboxItems.length > 0) {
            await ackPendingQuickInboxDeltas(
              rt.dataDir,
              GLOBAL_LOOM_ID,
              pendingInboxItems.map((item) => item.sourceKey)
            );
          }
          kernel.setIngestCursor(AUTO_FAST_CURSOR_KEY, new Date().toISOString());
          notifyLoom2Progress(rt, { projectId: GLOBAL_LOOM_ID, stage: "done", current: 1, total: 1, label: "" });
          if (!report.skippedZeroToken) notifyLoom2Updated(rt, GLOBAL_LOOM_ID, "auto_fast_cycle");
        }

        if (due.runSlow && hasDocs) {
          await runCoalaSlowGardener({
            kernel,
            runner,
            allowColdEviction: true,
          });
          kernel.setIngestCursor(AUTO_SLOW_CURSOR_KEY, new Date().toISOString());
          notifyLoom2Updated(rt, GLOBAL_LOOM_ID, "auto_slow_gardener");
        } else if (due.runSlow && !hasDocs) {
          kernel.setIngestCursor(AUTO_SLOW_CURSOR_KEY, new Date().toISOString());
        }
      } finally {
        kernel.close();
      }
    } catch (error) {
      console.warn("脉络自动后台节律执行跳过：", error instanceof Error ? error.message : String(error));
    } finally {
      inFlight = false;
    }
  };

  let interval: ReturnType<typeof setInterval> | null = null;
  const bootTimer = setTimeout(() => {
    if (stopped) return;
    void tick();
    interval = setInterval(() => void tick(), HEARTBEAT_MS);
    interval.unref?.();
  }, INITIAL_BOOT_DELAY_MS);
  bootTimer.unref?.();

  return () => {
    stopped = true;
    clearTimeout(bootTimer);
    if (interval) clearInterval(interval);
  };
}
