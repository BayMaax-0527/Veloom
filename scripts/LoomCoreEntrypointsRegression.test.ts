import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { build } from "esbuild";

test("T7 production entry graphs exclude the old store, collectors, transport and tool registrations", async () => {
  // Do not rely on a pre-existing dist, or on a dead-code pass removing the legacy initializer.
  const { metafile, outputFiles } = await build({
    entryPoints: ["apps/desktop/src/Main.ts", "apps/desktop/src/Preload.ts", "apps/desktop/src/CoreWorker.ts",
      "packages/workspace-mcp/src/Server.ts"],
    bundle:true, platform:"node", target:"node24", format:"esm", packages:"external",
    outdir:"dist/entry-check", write:false, metafile:true,
  });
  const files = Object.keys(metafile.inputs).map(file => file.replaceAll("\\","/"));
  assert.ok(files.includes("apps/desktop/src/CoreLoomIpc.ts"));
  assert.ok(files.includes("packages/context-loom/src/core/Pipeline.ts"));
  const old = files.filter(f => /packages\/context-loom\/src\/(?!core\/)/.test(f) ||
    /apps\/desktop\/src\/(?:LoomRunner|LoomExternalSense|LoomStartup|LoomIpc.*|LoomDeliverableOps|LoomAutoCadence|DeclarativeCliSense|WelcomeGreetingService)\.ts$/.test(f));
  assert.deepEqual(old,[]);
  for (const file of outputFiles) {
    const code = file.text;
    const calls = code.match(/veloom:loom2?:[a-zA-Z_:]+|loom_sense_delta|loom_upsert_doc|new LoomKernel|openLoomDatabase/g) ?? [];
    assert.deepEqual(calls.filter(s => s !== "veloom:loom2:updated"),[], file.path);
    if (/[/\\]Server\.js$/.test(file.path)) assert.ok(!code.includes("veloom:core:"));
  }
});

test("T7 plugin descriptions and installed instructions never offer retired ingestion or dispatch", () => {
  const plugin = (name: string) => JSON.parse(readFileSync("plugins/" + name + "/plugin.json", "utf8"));
  assert.match(plugin("connectors/calendar").description, /脉络当前不读取日历/);
  const mail = plugin("connectors/mail").description;
  assert.match(mail, /所选模型/);
  assert.doesNotMatch(mail, /审批发信|零第三方/);
  for (const name of ["wecom","feishu","dingtalk"]) {
    const template = plugin("templates/" + name);
    assert.match(template.description, /脉络暂未接入/);
    assert.doesNotMatch(JSON.stringify(template.settingsSchema), /巡检|增量读取/);
    const skill = name === "dingtalk" ? "dingtalk-distill" : name + "-cli";
    const help = readFileSync("plugins/templates/" + name + "/skills/" + skill + "/SKILL.md", "utf8");
    assert.match(help, /不要写入脉络目录/);
    assert.doesNotMatch(help, /沉淀|合并更新到/);
  }
});
