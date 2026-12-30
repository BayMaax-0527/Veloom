/**
 * Opt-in acceptance for synthetic cases. Launched inside Electron with a temporary --user-data-dir.
 * Only a single pre-selected model is allowed. No message, file or connector writes are exposed.
 */
import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { app } from "electron";
import { LoomLiteDb } from "../../packages/context-loom/src/lite/LoomLiteDb.js";
import { runLoom } from "../../packages/context-loom/src/lite/LoomUnderstand.js";
import type { LiteIO } from "../../packages/context-loom/src/lite/LoomWork.js";
import { coreCompletion } from "../../apps/desktop/src/CoreModel.js";
import { toLiteOriginal } from "../../apps/desktop/src/LiteSources.js";
import { electronFetch } from "../../apps/desktop/src/MainRuntime.js";
import { bindings, manager, streams } from "./LiteAcceptanceData.js";
import { matchesEvalModelId, selectedProfile } from "./LiveProfile.js";

async function acceptance(root: string) {
  const isolated = await realpath(root);
  assert.equal(dirname(isolated), await realpath("/tmp"));
  assert.match(basename(isolated), /^veloom-live-[a-zA-Z0-9]+$/);
  const { profile, model, thoughtLevel } = await selectedProfile();
  const arg = process.argv.at(-1) ?? "";
  const suite = Object.hasOwn(streams, arg) ? arg : Object.keys(streams)[0]!;
  console.log(JSON.stringify({ model, thoughtLevel, suite }));

  const store = new LoomLiteDb(join(isolated, "loom-lite.sqlite"));
  const observed = new Map<string, string>();
  try {
    for (const [index, batch] of streams[suite]!.entries()) {
      const now = Date.parse(batch.at);
      for (const b of bindings) {
        store.source({
          source_id: b.source,
          domain: b.domain,
          category: b.category,
          collection_state: "active",
          access_tier: "full",
          last_synced_at: now,
          last_gap_note: b.category === "cli" ? (batch.gap ?? "") : "",
        });
      }
      for (const observation of batch.input) {
        const b = bindings.find((x) => x.source === observation.source)!;
        const id = store.ingest(toLiteOriginal(b, observation.original, now));
        observed.set(id, observation.original.text);
      }
      const signal = new AbortController().signal;
      const io: LiteIO = {
        now,
        owner: manager.name,
        role: manager.role,
        rules: manager.rules,
        signal,
        infer: async (req) => {
          const result = await coreCompletion(
            profile,
            model,
            req,
            signal,
            electronFetch,
            undefined,
            thoughtLevel
          );
          console.log(
            JSON.stringify({
              response: req.stage,
              hash: req.hash,
              reported: result.reported,
              tokens: result.tokens,
              error: result.rejected,
              ...(process.env.VELOOM_EVAL_DEBUG === "1" ? { output: result.text } : {}),
            })
          );
          assert.ok(matchesEvalModelId(model, result.reported));
          assert.ok(!result.rejected, result.rejected);
          return result.text;
        },
        lookup: async (ids) => ids.map((originalId) => ({ originalId, text: observed.get(originalId) })),
      };
      const outcome = await runLoom(store, io);
      console.log(JSON.stringify({ batch: index, at: batch.at, ...outcome }));
    }
  } finally {
    store.close();
  }
}

app.setName("veloom");
void app.whenReady().then(async () => {
  try {
    if (!process.argv.some((v) => v.startsWith("--user-data-dir="))) throw new Error("需要隔离的测试目录");
    await acceptance(app.getPath("userData"));
    console.log("LIVE_ACCEPTED");
    app.exit(0);
  } catch (e) {
    console.log(e instanceof Error ? e.message.slice(0, 256) : "test failure");
    app.exit(1);
  }
});
