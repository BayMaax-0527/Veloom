/**
 * Opt-in acceptance for synthetic cases. Launched inside Electron with a temporary --user-data-dir.
 * Only a single pre-selected model is allowed. No message, file or connector writes are exposed.
 */
import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { app } from "electron";
import { coreCompletion } from "../../apps/desktop/src/CoreModel.js";
import { electronFetch } from "../../apps/desktop/src/MainRuntime.js";
import { selectedProfile } from "./LiveProfile.js";
import { runScenario } from "./CoreScenario.js";

async function acceptance(root: string) {
  const isolated = await realpath(root);
  assert.equal(dirname(isolated), await realpath("/tmp"));
  assert.match(basename(isolated), /^veloom-live-[a-zA-Z0-9]+$/);
  const { profile, model, thoughtLevel } = await selectedProfile();
  console.log(JSON.stringify({ model, thoughtLevel, suite: process.argv.at(-1) }));
  await runScenario(
    root,
    process.argv.at(-1) ?? "",
    profile.id,
    model,
    async (req, signal) => {
      const facts = JSON.parse(req.input).facts ?? [];
      const aliases = Object.fromEntries(
        facts
          .filter((f: { doc?: string }) => f.doc)
          .map((f: { when: string; title: string; doc: string }) => [f.when + " " + f.title, f.doc])
      );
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
          ...(process.env.VELOOM_EVAL_DEBUG === "1" ? { output: result.text, aliases } : {}),
        })
      );
      assert.equal(result.reported, model);
      return result;
    },
    (entry) => console.log(JSON.stringify(entry))
  );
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
