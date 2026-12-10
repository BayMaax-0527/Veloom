import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  extractApiProfileId,
  isApiProviderId,
  runApiTurn,
} from "../../../packages/acp-gateway/src/Index.js";
import type { ConfigStore } from "../../../packages/config-store/src/Store.js";
import {
  buildFallbackWelcomeGreetings,
  buildWelcomeContextSnapshot,
  buildWelcomeGreetingPrompt,
  LoomKernel,
  parseWelcomeGreetingCandidates,
  readWelcomeGreetingCache,
  shouldRefreshWelcomeGreeting,
  writeWelcomeGreetingCache,
  type LoomPhaseRunner,
  type WelcomeRecentScheduleRun,
} from "../../../packages/context-loom/src/Index.js";
import {
  GLOBAL_LOOM_ID,
  type LoomWelcomeGreetingCache,
  type ProviderId,
} from "../../../packages/shared/src/Types.js";
import { isWithinQuietHours } from "./BackupDiagnostics.js";
import type { VeloomDatabase } from "./Database.js";

const GREETING_LLM_TIMEOUT_MS = 22_000;
const FAILURE_BACKOFF_MS = 10 * 60 * 1000;

let activeRefreshPromise: Promise<LoomWelcomeGreetingCache | null> | null = null;
let failureBackoffUntilMs = 0;

export interface RefreshWelcomeGreetingDeps {
  dataDir: string;
  db: VeloomDatabase;
  configStore: ConfigStore;
  fetchImpl: typeof fetch;
  projectId?: string | null;
  isBackgroundPaused?: () => boolean;
  onLoomUpdated?: (projectId: string, reason: string) => void;
  buildRunner: (params: {
    providerId: ProviderId;
    project: { id: string; name: string; path: string };
    modelId?: string | null;
    signal?: AbortSignal;
  }) => Promise<LoomPhaseRunner | null>;
  now?: Date;
}

function resolveProject(db: VeloomDatabase, projectId?: string | null) {
  if (projectId) {
    const exact = db.getProject(projectId);
    if (exact) return exact;
  }
  return db.listProjects()[0] ?? null;
}

function loadRecentRuns(db: VeloomDatabase, projectId: string | null): WelcomeRecentScheduleRun[] {
  if (!projectId) return [];
  try {
    return db
      .listProjectTaskRuns(projectId)
      .slice(0, 6)
      .map((r) => ({
        id: r.id,
        taskId: r.taskId,
        taskName: r.taskName,
        status: r.status,
        finishedAt: r.finishedAt,
        startedAt: r.startedAt,
        summary: r.summary,
      }));
  } catch {
    return [];
  }
}

async function runRefreshCore(deps: RefreshWelcomeGreetingDeps): Promise<LoomWelcomeGreetingCache | null> {
  const now = deps.now ?? new Date();
  const nowMs = now.getTime();
  const activeProject = resolveProject(deps.db, deps.projectId);
  const recentRuns = loadRecentRuns(deps.db, activeProject?.id ?? null);

  let existingCache: LoomWelcomeGreetingCache | null = null;
  let snapshot: ReturnType<typeof buildWelcomeContextSnapshot>;

  const probeKernel = new LoomKernel({ dataRoot: deps.dataDir, projectId: GLOBAL_LOOM_ID });
  try {
    existingCache = readWelcomeGreetingCache(probeKernel);
    snapshot = buildWelcomeContextSnapshot({
      selfAnchor: probeKernel.getSelfAnchor(),
      actions: probeKernel.listActions(),
      docs: probeKernel.listAllDocs(),
      activities: probeKernel.listActivityLog(10),
      projectName: activeProject?.name ?? null,
      recentRuns,
      now,
    });
  } finally {
    probeKernel.close();
  }

  if (!shouldRefreshWelcomeGreeting(existingCache, snapshot, nowMs)) {
    return existingCache;
  }

  const localFallback: LoomWelcomeGreetingCache = {
    candidates: buildFallbackWelcomeGreetings(snapshot),
    period: snapshot.period,
    contextDigest: snapshot.contextDigest,
    source: "local",
    generatedAt: now.toISOString(),
  };

  if (process.env.VELOOM_SMOKE_TEST === "1" || nowMs < failureBackoffUntilMs) {
    return existingCache?.source === "llm" ? existingCache : localFallback;
  }

  const prefs = await deps.configStore.getAppPreferences();
  if (isWithinQuietHours(prefs.quietHours) || deps.isBackgroundPaused?.()) {
    return existingCache?.source === "llm" ? existingCache : localFallback;
  }

  const chosenProvider = prefs.loomBackgroundProviderId || prefs.defaultProviderId;
  if (!chosenProvider) {
    return existingCache?.source === "llm" ? existingCache : localFallback;
  }
  const chosenModel = prefs.loomBackgroundProviderId
    ? prefs.loomBackgroundModelId ?? null
    : prefs.defaultModelId ?? null;

  const prompts = buildWelcomeGreetingPrompt(snapshot, existingCache?.candidates ?? []);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("欢迎语生成超时")), GREETING_LLM_TIMEOUT_MS);
  timer.unref?.();

  try {
    let rawOutput = "";
    if (isApiProviderId(chosenProvider)) {
      const profileId = extractApiProfileId(chosenProvider);
      const profile = (await deps.configStore.listApiProfiles()).find((p) => p.id === profileId && p.enabled);
      if (!profile) return existingCache?.source === "llm" ? existingCache : localFallback;
      await runApiTurn({
        profile,
        modelId: chosenModel,
        thoughtLevel: null,
        fetchImpl: deps.fetchImpl,
        signal: controller.signal,
        maxToolRounds: 1,
        systemPrompt: prompts.systemPrompt,
        messages: [{ role: "user", content: prompts.workingMemoryPrompt }],
        tools: [],
        executeTool: async () => ({ outputText: "{}" }),
        callbacks: {
          onTextDelta: (delta) => {
            rawOutput += delta;
          },
          onUsage: (usage) => {
            try {
              deps.db.recordUsageEvent({
                projectId: activeProject?.id ?? GLOBAL_LOOM_ID,
                source: "loom_post_chat",
                providerId: chosenProvider,
                modelId: chosenModel,
                inputTokens: usage.inputTokens,
                outputTokens: usage.outputTokens,
                thoughtTokens: usage.thoughtTokens,
                cachedTokens: usage.cachedTokens,
                totalTokens: usage.totalTokens,
                contextUsed: usage.used,
                contextSize: usage.size,
                costAmount: usage.cost?.amount,
                costCurrency: usage.cost?.currency,
              });
            } catch {
              // usage accounting must never block greeting refresh
            }
          },
        },
      });
    } else {
      const fallbackDir = join(deps.dataDir, "personal-workspace");
      mkdirSync(fallbackDir, { recursive: true });
      const runnerProject = activeProject ?? { id: GLOBAL_LOOM_ID, name: "个人工作区", path: fallbackDir };
      const runner = await deps.buildRunner({
        providerId: chosenProvider,
        project: runnerProject,
        modelId: chosenModel,
        signal: controller.signal,
      });
      if (!runner) return existingCache?.source === "llm" ? existingCache : localFallback;
      const result = await runner({
        phase: "reason",
        cycleRunId: `welcome-${randomUUID().slice(0, 8)}`,
        systemPrompt: prompts.systemPrompt,
        workingMemoryPrompt: prompts.workingMemoryPrompt,
        allowedTools: [],
        executeTool: () => ({}),
      });
      rawOutput = result.summaryText;
    }

    const candidates = parseWelcomeGreetingCandidates(rawOutput);
    if (candidates.length === 0) {
      failureBackoffUntilMs = Date.now() + FAILURE_BACKOFF_MS;
      return existingCache?.source === "llm" ? existingCache : localFallback;
    }

    const nextCache: LoomWelcomeGreetingCache = {
      candidates,
      period: snapshot.period,
      contextDigest: snapshot.contextDigest,
      source: "llm",
      generatedAt: new Date().toISOString(),
    };
    const saveKernel = new LoomKernel({ dataRoot: deps.dataDir, projectId: GLOBAL_LOOM_ID });
    try {
      const saved = writeWelcomeGreetingCache(saveKernel, nextCache);
      failureBackoffUntilMs = 0;
      deps.onLoomUpdated?.(GLOBAL_LOOM_ID, "welcome_greeting");
      return saved;
    } finally {
      saveKernel.close();
    }
  } catch {
    failureBackoffUntilMs = Date.now() + FAILURE_BACKOFF_MS;
    return existingCache?.source === "llm" ? existingCache : localFallback;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Single-flight background refresher for New Chat dynamic welcome greetings.
 * Never throws; returns cached or local context-aware greetings immediately when skipped.
 */
export function refreshWelcomeGreetingInBackground(
  deps: RefreshWelcomeGreetingDeps
): Promise<LoomWelcomeGreetingCache | null> {
  if (activeRefreshPromise) return activeRefreshPromise;
  activeRefreshPromise = runRefreshCore(deps).finally(() => {
    activeRefreshPromise = null;
  });
  return activeRefreshPromise;
}

export function resetWelcomeGreetingBackoffForTest(): void {
  failureBackoffUntilMs = 0;
  activeRefreshPromise = null;
}
