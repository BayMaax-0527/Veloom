import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type { RehearsalTurn } from "../apps/desktop/src/RehearsalTypes.js";

const fixture = fileURLToPath(new URL("./fixtures/RehearsalAcpCli.mjs", import.meta.url));
const workspaceMcpScript = fileURLToPath(new URL("../packages/workspace-mcp/src/Server.ts", import.meta.url));
const providers = registerHooks({
  resolve(name, context, next) {
    if (context.parentURL?.endsWith("/RehearsalAcp.ts")) {
      const source =
        name === "./MainIpcCliAgents.js"
          ? 'export async function detectDesktopAcpProviders(){return [{id:"other",ready:false},{id:"opencode",ready:true,launchCommand:process.execPath,launchArgs:[' +
            JSON.stringify(fixture) +
            "]}] }"
          : name === "./MainRuntimeEnv.js"
            ? "export async function prepareScopedAcpProviderLaunch(_,provider){return {env:{},args:provider.launchArgs}}"
            : null;
      if (source) return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(source) };
    }
    return next(name, context);
  },
});
const { runRehearsalAcp } = await import("../apps/desktop/src/RehearsalAcp.js").finally(() =>
  providers.deregister()
);

async function makeTurn(t: TestContext) {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "Rehearsal")));
  t.after(() => moveToSystemTrash(parent).catch(() => {}));
  const dir = join(parent, "Clean");
  await mkdir(dir);
  await writeFile(join(parent, "ParentAnswer.txt"), "PARENT_SECRET");
  await writeFile(join(dir, "SKILL.md"), "CHECK_SOURCE");
  const controller = new AbortController();
  const calls: string[] = [];
  const events: Record<string, unknown>[] = [];
  const task: RehearsalTurn = {
    rt: {
      workspaceMcpScript,
      db: { recordUsageEvent: (event: Record<string, unknown>) => events.push(event) },
    } as unknown as RehearsalTurn["rt"],
    model: { providerId: "opencode", modelId: "model-two", thoughtLevel: "medium" },
    sessionId: "child-uuid",
    dir,
    signal: controller.signal,
    prompt: "Build from SKILL.md and inputs",
    tools: ["veloom_run_python", "veloom_job_output", "veloom_document_render"].map((name) => ({
      name,
      description: name,
      inputSchema: { type: "object" },
    })),
    async execute(name, args, signal) {
      assert.ok(signal && !signal.aborted);
      calls.push(name);
      if (name === "veloom_run_python") {
        assert.equal(args.code, "print(7)");
        return { outputText: "job-1" };
      }
      if (name === "veloom_job_output") {
        assert.equal(args.jobId, "job-1");
        return { outputText: "7" };
      }
      assert.equal(name, "veloom_document_render");
      assert.equal(args.path, "outputs/Result.xlsx");
      return { outputText: "report", images: [{ mimeType: "image/png", dataBase64: "aW1hZ2U=" }] };
    },
  };
  return { task, controller, calls, events };
}

test("ACP creates fresh CLI sessions with the requested model, clean workspace and only rehearsal tools", async (t) => {
  const { task, calls, events } = await makeTurn(t);
  const first = await runRehearsalAcp(task);
  assert.match(first, /^complete-[0-9]+$/);
  assert.deepEqual(calls, ["veloom_run_python", "veloom_job_output", "veloom_document_render"]);
  assert.equal(events[0].modelId, "model-two");
  assert.equal(events[0].sessionId, "child-uuid");
  assert.equal(events[0].totalTokens, 12);
  assert.notEqual(await runRehearsalAcp(task), first);
});
test("ACP cancellation reaches the in-flight rehearsal tool and releases the temporary CLI", async (t) => {
  const { task, controller } = await makeTurn(t);
  let cancelled = false;
  task.execute = async (_, __, signal) => {
    controller.abort(new Error("user stopped"));
    cancelled = !!signal?.aborted;
    return { outputText: "cancelled" };
  };
  await assert.rejects(runRehearsalAcp(task), /user stopped/);
  assert.ok(cancelled);
});
