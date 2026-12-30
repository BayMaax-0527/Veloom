/** Explicit opt-in synthetic acceptance. Bundle one adapter for Electron with its own fresh userData. */
import assert from "node:assert/strict";
import { appendFileSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { hash, type ModelResponse, type Services } from "@veloom/context-loom/core/Contracts";
import type { CoreAcpRunner } from "../../apps/desktop/src/CoreAcpModel.js";
import { coreEngineCompletion } from "../../apps/desktop/src/CoreModel.js";
import type { MainRuntime } from "../../apps/desktop/src/MainRuntime.js";
import { type Batch, streams } from "./LiteAcceptanceData.js";
import { matchesEvalModelId, type SelectedLiveProfile, selectedProfile } from "./LiveProfile.js";

type ExtendedModelResponse = ModelResponse & {
  cachedTokens?: number;
  thoughtTokens?: number;
};

export type RecordEntry = (event: string, data?: Record<string, unknown>) => void;

export type LiveAdapter = (ctx: {
  dir: string;
  provider: string;
  kind: "api" | "acp";
  model: string;
  thoughtLevel: string | null;
  batches: Batch[];
  log: RecordEntry;
  infer: Services["infer"];
}) => Promise<void>;

export interface EvalInferDispatcherOptions {
  selected: SelectedLiveProfile;
  record: RecordEntry;
  sendFetch: typeof fetch;
  acpRunner?: CoreAcpRunner;
  maxCalls?: number;
  timeoutMs?: number;
  isStopped: () => boolean;
  markStopped: () => void;
  nextCallId: () => number;
  nextSendSeq: () => number;
  scheduleSlot?: <T>(callId: number, fn: () => Promise<T>) => Promise<T>;
}

export function redactSensitiveLogRecord(
  record: Record<string, unknown>,
  secrets: { apiKey?: string; baseUrl?: string }
): string {
  const apiKey = secrets.apiKey?.trim() ?? "";
  const baseUrl = secrets.baseUrl?.trim() ?? "";
  return JSON.stringify(record, (_, value) => {
    if (typeof value !== "string") return value;
    let out = value;
    if (apiKey) out = out.replaceAll(apiKey, "[secret]");
    if (baseUrl) out = out.replaceAll(baseUrl, "[endpoint]");
    return out;
  });
}

function readOptionalTokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function createEvalInferDispatcher(options: EvalInferDispatcherOptions): Services["infer"] {
  const {
    selected,
    record,
    sendFetch,
    acpRunner,
    maxCalls = 120,
    timeoutMs = 180_000,
    isStopped,
    markStopped,
    nextCallId,
    nextSendSeq,
    scheduleSlot,
  } = options;
  const { provider, kind, model, thoughtLevel, route } = selected;

  return async (req, signal) => {
    const id = nextCallId();
    const execute = async (): Promise<ModelResponse> => {
      signal.throwIfAborted();
      if (isStopped()) throw new Error("stopped");
      const startedAt = performance.now();
      const systemChars = req.system.length;
      const inputChars = req.input.length;
      record("request", {
        id,
        stage: req.stage,
        provider,
        kind,
        model,
        thoughtLevel,
        systemChars,
        inputChars,
        request: req.hash,
        system: req.system,
        input: req.input,
      });

      const wrappedAcpRunner: CoreAcpRunner | undefined =
        kind === "acp"
          ? async (targetRoute, request, callSignal, onUsage, jpeg) => {
              if (isStopped()) throw new Error("stopped");
              const seq = nextSendSeq();
              if (seq > maxCalls) {
                markStopped();
                throw new Error("stopped");
              }
              assert.ok(acpRunner, "ACP runner must be configured for kind='acp'");
              record("acp", {
                id,
                seq,
                stage: request.stage,
                provider: targetRoute.provider,
                kind: "acp",
                model: targetRoute.model,
                thoughtLevel: targetRoute.thoughtLevel,
                systemChars: request.system.length,
              });
              return acpRunner(targetRoute, request, callSignal, onUsage, jpeg);
            }
          : undefined;

      const wrappedFetch: typeof fetch = async (url, init) => {
        if (isStopped()) throw new Error("stopped");
        const seq = nextSendSeq();
        if (seq > maxCalls) {
          markStopped();
          throw new Error("stopped");
        }
        let effort: unknown;
        let stream: unknown;
        if (kind === "api" && typeof init?.body === "string") {
          const payload = JSON.parse(init.body) as Record<string, unknown>;
          if (selected.profile.protocol === "openai-compatible" && typeof payload.model === "string") {
            assert.ok(
              matchesEvalModelId(model, payload.model),
              `Unexpected API payload model: ${payload.model} (expected ${model})`
            );
          }
          effort = payload.reasoning_effort;
          stream = payload.stream;
        }
        const response = await sendFetch(url, init);
        record("http", {
          id,
          seq,
          status: response.status,
          provider,
          kind,
          model,
          thoughtLevel,
          effort,
          stream,
        });
        if ([401, 402, 403].includes(response.status)) markStopped();
        return response;
      };

      const res = (await coreEngineCompletion(
        route,
        req,
        AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        wrappedFetch,
        undefined,
        undefined,
        undefined,
        wrappedAcpRunner
      )) as ExtendedModelResponse;

      record("result", {
        id,
        stage: req.stage,
        provider,
        kind,
        model,
        thoughtLevel,
        ms: Math.round(performance.now() - startedAt),
        reported: res.reported,
        tokens: readOptionalTokenCount(res.tokens),
        inputTokens: readOptionalTokenCount(res.inputTokens),
        outputTokens: readOptionalTokenCount(res.outputTokens),
        cachedTokens: readOptionalTokenCount(res.cachedTokens),
        thoughtTokens: readOptionalTokenCount(res.thoughtTokens),
        systemChars,
        inputChars,
        rejected: Boolean(res.rejected),
        ...(res.rejected ? { rejectedReason: res.rejected } : {}),
        output: res.text,
      });

      if (!matchesEvalModelId(model, res.reported)) {
        markStopped();
        throw new Error(`model mismatch: requested ${model}, reported ${res.reported}`);
      }
      return res;
    };

    try {
      return scheduleSlot ? await scheduleSlot(id, execute) : await execute();
    } catch (error) {
      record("callError", {
        id,
        provider,
        kind,
        model,
        thoughtLevel,
        errorKind: error instanceof Error ? error.name : "failure",
      });
      throw error;
    }
  };
}

function createIsolatedEvalAcpRuntime(rootDir: string, selected: SelectedLiveProfile): MainRuntime {
  return {
    dataDir: rootDir,
    cachedPreferences: selected.preferences,
    configStore: {
      listPlugins: async () => [],
    },
  } as unknown as MainRuntime;
}

export function runAcceptance(side: "baseline" | "lite", run: LiveAdapter) {
  void import("electron")
    .then(async ({ app }) => {
      app.setName("veloom");
      await app.whenReady();
      const env = process.env;
      const root = realpathSync(app.getPath("userData"));
      assert.equal(dirname(root), realpathSync("/tmp"));
      assert.match(basename(root), /^veloom-live-[a-zA-Z0-9]+$/);
      const stat = lstatSync(root);
      assert.equal(stat.mode & 0o077, 0);
      assert.equal(stat.uid, process.getuid?.());
      assert.equal(app.commandLine.getSwitchValue("user-data-dir"), env.RUNROOT);
      assert.equal(root, realpathSync(env.RUNROOT ?? ""));

      const selected = await selectedProfile();
      const { provider, kind, model, thoughtLevel, profile } = selected;
      if (kind === "api") {
        assert.equal(profile.id, "opencode");
        assert.equal(new URL(profile.baseUrl).protocol, "https:");
      } else {
        assert.equal(provider, "opencode");
        assert.ok(selected.acpProvider?.ready && selected.acpProvider.launchCommand);
      }

      const round = env.ROUND ?? "";
      assert.match(round, /^[A-Za-z0-9]+$/);
      assert(env.OUT);
      const file = join(env.OUT, round + ".jsonl");
      writeFileSync(file, "", { flag: "wx", mode: 0o600 });

      const secrets = kind === "api" ? { apiKey: profile.apiKey, baseUrl: profile.baseUrl } : {};
      const log: RecordEntry = (event, data = {}) => {
        const record = { side, event, at: new Date().toISOString(), ...data };
        const json = redactSensitiveLogRecord(record, secrets);
        appendFileSync(file, json + "\n");
        if (["setup", "http", "acp", "end", "finish", "internalError"].includes(event)) {
          console.log("LOOM " + json);
        }
      };

      const names = env.LITE_CASES?.split(",") ?? Object.keys(streams);
      assert.ok(
        names.length && new Set(names).size === names.length && names.every((n) => Object.hasOwn(streams, n))
      );
      log("setup", {
        provider,
        kind,
        model,
        thoughtLevel,
        names,
        samples: hash(streams),
        node: process.versions.node,
        electron: process.versions.electron,
        revision: env.REVISION,
      });

      const { electronFetch } = await import("../../apps/desktop/src/MainRuntimeEnv.js");
      let evalAcpRuntime: MainRuntime | null = null;
      let acpRunner: CoreAcpRunner | undefined;
      let closePool: ((rt: MainRuntime) => Promise<void>) | undefined;
      if (kind === "acp") {
        const acpMod = await import("../../apps/desktop/src/CoreAcpModel.js");
        evalAcpRuntime = createIsolatedEvalAcpRuntime(root, selected);
        acpRunner = (targetRoute, request, callSignal, onUsage, jpeg) =>
          acpMod.runCoreAcpCompletion(evalAcpRuntime!, targetRoute, request, callSignal, onUsage, jpeg);
        closePool = acpMod.closeCoreAcpPool;
      }

      let calls = 0;
      let sent = 0;
      let next = 0;
      let stop = false;
      let failed = false;
      // Limit the entire run to two active requests even with concurrent internal lanes.
      const queue = [Promise.resolve(), Promise.resolve()];

      async function worker() {
        while (!stop && next < names.length) {
          const name = names[next++];
          const dir = join(root, name);
          mkdirSync(dir);
          const record: RecordEntry = (event, data) => log(event, { name, ...data });
          const infer = createEvalInferDispatcher({
            selected,
            record,
            sendFetch: electronFetch,
            acpRunner,
            isStopped: () => stop,
            markStopped: () => {
              stop = true;
            },
            nextCallId: () => ++calls,
            nextSendSeq: () => ++sent,
            scheduleSlot: async (id, fn) => {
              const slotIdx = id % queue.length;
              const prior = queue[slotIdx];
              let release = () => {};
              queue[slotIdx] = new Promise<void>((resolve) => {
                release = resolve;
              });
              try {
                await prior;
                return await fn();
              } finally {
                release();
              }
            },
          });

          try {
            await run({
              dir,
              provider,
              kind,
              model,
              thoughtLevel,
              batches: structuredClone(streams[name]),
              log: record,
              infer,
            });
            record("end");
          } catch (error) {
            failed = true;
            record("internalError", {
              kind: error instanceof Error ? error.name : "failure",
              location: error instanceof Error ? error.stack?.match(/Runner\.cjs:\d+:\d+/)?.[0] : undefined,
            });
          }
        }
      }

      try {
        await Promise.all([worker(), worker()]);
      } finally {
        if (evalAcpRuntime && closePool) {
          await closePool(evalAcpRuntime).catch(() => {});
        }
      }
      log("finish", { provider, kind, model, thoughtLevel, calls, sent, stop, failed });
      app.exit(stop || failed ? 2 : 0);
    })
    .catch(() => {
      console.error("LOOM isolation or configuration rejected");
      process.exit(1);
    });
}
