/** Explicit opt-in synthetic acceptance. Bundle one adapter for Electron with its own fresh userData. */
import assert from "node:assert/strict";
import { appendFileSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { hash, type Services } from "@veloom/context-loom/core/Contracts";
import { app } from "electron";
import { coreEngineCompletion } from "../../apps/desktop/src/CoreModel.js";
import { electronFetch } from "../../apps/desktop/src/MainRuntimeEnv.js";
import { type Batch, streams } from "./LiteAcceptanceData.js";
import { selectedProfile } from "./LiveProfile.js";

export type RecordEntry = (event: string, data?: Record<string, unknown>) => void;
export type LiveAdapter = (ctx: {
  dir: string;
  provider: string;
  model: string;
  batches: Batch[];
  log: RecordEntry;
  infer: Services["infer"];
}) => Promise<void>;

export function runAcceptance(side: "baseline" | "lite", run: LiveAdapter) {
  app.setName("veloom");
  void app
    .whenReady()
    .then(async () => {
      const env = process.env;
      const root = realpathSync(app.getPath("userData"));
      assert.equal(dirname(root), realpathSync("/tmp"));
      assert.match(basename(root), /^veloom-live-[a-zA-Z0-9]+$/);
      const stat = lstatSync(root);
      assert.equal(stat.mode & 0o077, 0);
      assert.equal(stat.uid, process.getuid?.());
      assert.equal(app.commandLine.getSwitchValue("user-data-dir"), env.RUNROOT);
      assert.equal(root, realpathSync(env.RUNROOT ?? ""));
      const { profile, model, thoughtLevel } = await selectedProfile();
      assert.equal(profile.id, "opencode");
      assert.equal(model, "deepseek-v4.1-flash");
      assert.equal(profile.protocol, "openai-compatible");
      assert.equal(new URL(profile.baseUrl).protocol, "https:");
      const provider = "api:" + profile.id;
      const route = {
        provider,
        profile,
        model,
        thoughtLevel,
        kind: "api" as const,
        engine: hash(provider, model, thoughtLevel, profile.enabled, profile.baseUrl, profile.protocol),
      };
      const round = env.ROUND ?? "";
      assert.match(round, /^[A-Za-z0-9]+$/);
      assert(env.OUT);
      const file = join(env.OUT, round + ".jsonl");
      writeFileSync(file, "", { flag: "wx", mode: 0o600 });
      const log: RecordEntry = (event, data = {}) => {
        const record = { side, event, at: new Date().toISOString(), ...data };
        const json = JSON.stringify(record, (_, v) =>
          typeof v === "string"
            ? v.replaceAll(profile.apiKey, "[secret]").replaceAll(profile.baseUrl, "[endpoint]")
            : v
        );
        appendFileSync(file, json + "\n");
        if (["setup", "http", "end", "finish", "internalError"].includes(event)) console.log("LOOM " + json);
      };
      const names = env.LITE_CASES?.split(",") ?? Object.keys(streams);
      assert.ok(
        names.length && new Set(names).size === names.length && names.every((n) => Object.hasOwn(streams, n))
      );
      log("setup", {
        provider,
        model,
        thoughtLevel,
        names,
        samples: hash(streams),
        node: process.versions.node,
        electron: process.versions.electron,
        revision: env.REVISION,
      });
      let calls = 0,
        sent = 0,
        next = 0,
        stop = false,
        failed = false;
      // Limit the entire run to two active requests even with concurrent internal lanes.
      const queue = [Promise.resolve(), Promise.resolve()];
      async function worker() {
        while (!stop && next < names.length) {
          const name = names[next++];
          const dir = join(root, name);
          mkdirSync(dir);
          const record: RecordEntry = (event, data) => log(event, { name, ...data });
          const infer: Services["infer"] = async (req, signal) => {
            const id = ++calls,
              index = id % queue.length,
              prior = queue[index];
            let done = () => {};
            queue[index] = new Promise<void>((resolve) => {
              done = resolve;
            });
            try {
              await prior;
              signal.throwIfAborted();
              if (stop) throw Error("stopped");
              const t = performance.now();
              record("request", {
                id,
                stage: req.stage,
                request: req.hash,
                system: req.system,
                input: req.input,
              });
              const res = await coreEngineCompletion(
                route,
                req,
                AbortSignal.any([signal, AbortSignal.timeout(180000)]),
                async (url, init) => {
                  if (stop || sent >= 120) {
                    stop = true;
                    throw Error("stopped");
                  }
                  const payload = JSON.parse(String(init?.body));
                  assert.equal(payload.model, model);
                  const seq = ++sent;
                  const response = await electronFetch(url, init);
                  record("http", {
                    id,
                    seq,
                    status: response.status,
                    effort: payload.reasoning_effort,
                    stream: payload.stream,
                  });
                  if ([401, 402, 403].includes(response.status)) stop = true;
                  return response;
                }
              );
              record("result", {
                id,
                stage: req.stage,
                ms: Math.round(performance.now() - t),
                reported: res.reported,
                tokens: res.tokens,
                rejected: !!res.rejected,
                output: res.text,
              });
              if (res.reported !== model) {
                stop = true;
                throw Error("model mismatch");
              }
              return res;
            } catch (e) {
              record("callError", { id, kind: e instanceof Error ? e.name : "failure" });
              throw e;
            } finally {
              done();
            }
          };
          try {
            await run({ dir, provider, model, batches: structuredClone(streams[name]), log: record, infer });
            record("end");
          } catch (e) {
            failed = true;
            record("internalError", {
              kind: e instanceof Error ? e.name : "failure",
              location: e instanceof Error ? e.stack?.match(/Runner\.cjs:\d+:\d+/)?.[0] : undefined,
            });
          }
        }
      }
      await Promise.all([worker(), worker()]);
      log("finish", { calls, sent, stop, failed });
      app.exit(stop || failed ? 2 : 0);
    })
    .catch(() => {
      console.error("LOOM isolation or configuration rejected");
      app.exit(1);
    });
}
