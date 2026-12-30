import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { build } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  OfficeConnectorsPanel,
  type OfficeConnectorsPanelProps,
} from "../packages/ui/src/components/OfficeConnectorsPanel.js";
import { buildInstalledPluginEntries } from "../packages/ui/src/components/PluginPresentation.js";
import { PluginsWorkbenchDetailConfig } from "../packages/ui/src/components/PluginsWorkbenchDetailConfig.js";

const plugin = (name: string) => JSON.parse(readFileSync("plugins/" + name + "/plugin.json", "utf8"));
const retired =
  /\bloom_(?:sense_delta|list_clusters|search_docs|read_doc|list_doc_links|traverse_inferences|get_user_context|read_evidence|record_evidence|upsert_doc|link_docs|unlink_docs|upsert_inference|propose_user_rule|learn_owner_alias|consolidate_loom|submit_action)\b/;

test("T7 production entry graphs exclude the old store, collectors, transport and tool registrations", async () => {
  // Do not rely on a pre-existing dist, or on a dead-code pass removing the legacy initializer.
  const { metafile, outputFiles } = await build({
    entryPoints: [
      "apps/desktop/src/Main.ts",
      "apps/desktop/src/Preload.ts",
      "packages/workspace-mcp/src/Server.ts",
    ],
    bundle: true,
    platform: "node",
    target: "node24",
    format: "esm",
    packages: "external",
    outdir: "dist/entry-check",
    write: false,
    metafile: true,
  });
  const files = Object.keys(metafile.inputs).map((file) => file.replaceAll("\\", "/"));
  assert.ok(files.includes("apps/desktop/src/CoreLoomIpc.ts"));
  assert.ok(files.includes("packages/context-loom/src/lite/LoomUnderstand.ts"));
  assert.ok(
    !files.some((f) =>
      /apps\/desktop\/src\/(?:CoreWorker|CoreWorkerClient|CoreWire|CorePlanJournal)\.ts$/.test(f)
    )
  );
  assert.ok(
    !files.some((f) =>
      /packages\/context-loom\/src\/core\/(?:Journal|Pipeline|Documents|Brief|Delivery|NativeStore|NativeSynthesis|NativeReasoning|LibraryStorage|LibraryBackup|Memory|Tasks|Snapshot)\.ts$/.test(
        f
      )
    )
  );
  const old = files.filter(
    (f) =>
      /packages\/context-loom\/src\/(?!(?:core|lite|veloom)\/)/.test(f) ||
      /apps\/desktop\/src\/(?:LoomRunner|LoomExternalSense|LoomStartup|LoomIpc.*|LoomDeliverableOps|LoomAutoCadence|DeclarativeCliSense|WelcomeGreetingService)\.ts$/.test(
        f
      )
  );
  assert.deepEqual(old, []);
  for (const file of outputFiles) {
    const code = file.text;
    const calls =
      code.match(
        /veloom:loom2?:[a-zA-Z_:]+|loom_sense_delta|loom_upsert_doc|new LoomKernel|openLoomDatabase/g
      ) ?? [];
    assert.deepEqual(
      calls.filter((s) => s !== "veloom:loom2:updated"),
      [],
      file.path
    );
    assert.doesNotMatch(code, retired, file.path);
    if (/[/\\]Server\.js$/.test(file.path)) assert.ok(!code.includes("veloom:core:"));
  }
});

test("C/E mail and calendar descriptions distinguish opt-in reads, local busy time and signed direct replies", () => {
  const panel = (mode: "calendar" | "mail") =>
    renderToStaticMarkup(createElement<OfficeConnectorsPanelProps>(OfficeConnectorsPanel, { mode }));
  for (const calendar of [plugin("connectors/calendar").description, panel("calendar")]) {
    assert.match(calendar, /已授权的 macOS 日历.*默认不采集.*核实并勾选日历/);
    assert.match(calendar, /只在本机比对忙闲.*详情交给所选模型/);
    assert.doesNotMatch(calendar, /脉络当前不读取日历|留空读取全部|无需授权/);
  }
  for (const mail of [plugin("connectors/mail").description, panel("mail")]) {
    assert.match(mail, /默认不采集.*核实并勾选账号.*IMAP 只读.*正文交给所选模型/);
    assert.match(mail, /单独签发后.*SMTP.*原线程回复原发件人.*不支持群发/);
    assert.doesNotMatch(mail, /审批发信|零第三方|回复仅供预览|不会发送邮件|手动更新时|自动发送/);
  }
});

test("C/E CLI skills and template descriptions separate read grants from dispatch and retired tools", () => {
  for (const name of ["wecom", "feishu", "dingtalk"]) {
    const template = plugin("templates/" + name);
    assert.equal(template.defaultEnabled, false);
    assert.match(
      template.description,
      /指定群消息.*脉络默认不采集.*核实并勾选账户和只读工具.*保存后才允许读取/
    );
    assert.doesNotMatch(template.description, /脉络暂未接入|自动读取|自动发送|实时监听|变化触发/);
    assert.doesNotMatch(JSON.stringify(template.settingsSchema), /巡检|增量读取/);
    const group = template.senseSources.find(
      (source: { senseId: string }) => source.senseId === "group_messages"
    );
    const key = name === "dingtalk" ? "defaultGroupId" : "defaultChatId";
    assert.deepEqual(group.requiredSettings, [key]);
    assert.ok(group.argsTemplate.includes("{{setting." + key + "}}"));
    assert.match(
      template.settingsSchema.find((field: { key: string }) => field.key === key).description,
      /填写群 ID 不会开启采集/
    );
    const skill = name === "dingtalk" ? "dingtalk-distill" : name + "-cli";
    const help = readFileSync("plugins/templates/" + name + "/skills/" + skill + "/SKILL.md", "utf8");
    assert.match(help, /脉络默认不采集.*检查账户与工具.*核实并勾选.*只读来源.*保存/);
    assert.match(help, /不要写入脉络目录/);
    assert.match(help, /不要调用旧版脉络工具.*读取授权不允许外发或修改原件/);
    assert.doesNotMatch(help, /沉淀|合并更新到|SUMMARY\.md|INDEX\.md|send_group_message|create_todo/);
    assert.doesNotMatch(help, retired);
  }
});

test("C/E CLI declarations and MCP connectivity never promise a usable or automatically enabled read", () => {
  const cli = { ...plugin("templates/feishu"), enabled: true, skills: [] };
  const [declared, missing, service] = buildInstalledPluginEntries({
    plugins: [cli, { ...cli, id: "sample.connector", senseSources: undefined }],
    mcpServers: [
      {
        id: "sample",
        name: "样本服务",
        enabled: true,
        transport: "stdio",
        source: "user",
        command: "sample",
      },
    ],
    catalog: null,
    authProbes: {},
  });
  const render = (entry: typeof declared) =>
    renderToStaticMarkup(
      createElement(PluginsWorkbenchDetailConfig, {
        entry,
        open: true,
        busyKeys: new Set<string>(),
        latestViewRef: { current: { kind: "detail", itemKey: entry.key } },
        onRunAuthProbe() {},
        invalidateAuth() {},
        recheckWithSavedConfig() {},
        async runAction() {},
        showNotice() {},
        async onReloadExtensions() {},
      })
    );
  const ready = render(declared),
    mcp = render(service),
    unsupported = render(missing);
  assert.match(ready, /插件声明了.*实际可用范围以检查结果为准/);
  assert.match(mcp, /连接成功不代表工具适用于 Loomi/);
  for (const page of [ready, mcp]) {
    assert.match(page, /默认不采集.*检查账户与工具.*核实并勾选.*只读来源后保存/);
    assert.doesNotMatch(page, /脉络暂未接入|已授权脉络|自动采集/);
  }
  assert.match(unsupported, /未声明 Loomi 可检查的只读来源/);
  assert.doesNotMatch(unsupported, /检查账户与工具|核实并勾选|插件声明了/);
});
