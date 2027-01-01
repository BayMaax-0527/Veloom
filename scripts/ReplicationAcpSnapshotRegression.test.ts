import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { type IncomingMessage, request } from "node:http";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import {
  type HostWorkspaceToolHandler,
  invokeDesktopWorkspaceTool,
  openOfficeWriteApproval,
} from "@veloom/workspace-mcp/OfficeWriteApproval.js";
import { GoalDriver } from "../apps/desktop/src/GoalDriver.js";
import type { LiveSessionEntry, MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { SessionWorkflowManager } from "../apps/desktop/src/SessionWorkflowState.js";

const moduleUrl = (code: string) => "data:text/javascript," + encodeURIComponent(code);
const electron = registerHooks({
  resolve(name, ctx, next) {
    return name !== "electron"
      ? next(name, ctx)
      : {
          shortCircuit: true,
          url: moduleUrl(
            "export const net={},app={isReady:()=>false,getPath:()=>'/tmp',getLocale:()=>'zh-CN'},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={},nativeTheme={},Notification={},session={},safeStorage={},screen={},nativeImage={},protocol={};"
          ),
        };
  },
});
const [{ createAcpHostWorkspaceToolHandler }, { resolveAcpWorkspaceHostTools }] = await Promise.all([
  import("../apps/desktop/src/AcpHostWorkspaceTools.js"),
  import("../apps/desktop/src/MainAcpWorkspaceBridge.js"),
]).finally(() => electron.deregister());

function png(page: number) {
  const large = page === 1;
  const width = large ? 1200 : 2;
  const height = large ? 900 : 2;
  const header = Buffer.from("00000000000000000802000000", "hex");
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  const pixels = Buffer.alloc(height * (width * 3 + 1), page);
  for (let i = 0; i < height; i++) pixels[i * (width * 3 + 1)] = 0;
  function chunk(key: string, data: Buffer) {
    const size = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    const content = Buffer.concat([Buffer.from(key), data]);
    const check = Buffer.alloc(4);
    check.writeUInt32BE(crc32(content));
    return Buffer.concat([size, content, check]);
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels, { level: 0 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

async function connect(t: TestContext, project: string, loomi: boolean, handler: HostWorkspaceToolHandler) {
  const bridge = await openOfficeWriteApproval(async () => false, undefined, undefined, handler);
  t.after(() => bridge.close());
  const caps = resolveAcpWorkspaceHostTools(loomi);
  const client = new Client({ name: "VeloomSnapshotBridgeTest", version: "1" });
  const grants = join(project, "Grants.json");
  await writeFile(grants, JSON.stringify({ turnId: "r3", paths: [], scopes: {} }));
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [
        "--import",
        "tsx",
        fileURLToPath(new URL("../packages/workspace-mcp/src/Server.ts", import.meta.url)),
      ],
      env: {
        PATH: process.env.PATH ?? "",
        VELOOM_PROJECT_ROOT: project,
        VELOOM_OFFICE_APPROVAL_SOCKET: bridge.endpoint,
        VELOOM_AUTHORIZED_PATHS_FILE: grants,
        VELOOM_HOST_TOOLS: caps.hostTools,
      },
    })
  );
  t.after(() => client.close());
  const { tools } = await client.listTools();
  for (const name of ["veloom_ask_user", "veloom_get_goal", "veloom_update_goal", "veloom_document_render"]) {
    assert.ok(caps.boundWorkspaceTools.includes(name), name);
    assert.ok(
      tools.some((tool) => tool.name === name),
      name
    );
  }
  return async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as { type: string; text?: string; data?: string; mimeType?: string }[];
    return { error: Boolean(result.isError), text: content[0].text!, content };
  };
}

// Supply deterministic page geometry and PNGs at the native renderer boundary.
// Authorization, batching, the desktop handler, socket framing and MCP stdio stay real.
function fixtureRenderer(dir: string) {
  const source = moduleUrl(`
    export async function snapshotPages(path,options){
      const {pages=[2],signal,...facts}=options;
      return {pageCount:6,pages:pages.map(page=>({page,facts:{...facts,path,batch:pages}}))};
    }
    export {snapshotPages as snapshotSheet};
    import {readFile} from "node:fs/promises";
    import {setTimeout as wait} from "node:timers/promises";
    export async function captureSnapshotPage({page},dpi,signal){
      if(page===6) await wait(4000,undefined,{signal});
      return readFile(${JSON.stringify(dir)}+"/P"+page+".png");
    }
  `);
  return registerHooks({
    resolve(name, ctx, next) {
      if (
        ctx.parentURL?.includes("OfficeSnapshot.") &&
        ["./OfficeSnapshotPages.js", "./OfficeSnapshotSheet.js", "./IsolatedPdfPrint.js"].includes(name)
      )
        return { shortCircuit: true, url: source };
      return next(name, ctx);
    },
  });
}

for (const loomi of [false, true])
  test(
    "R3 MCP " +
      (loomi ? "Loomi" : "workspace") +
      " routes questions, goal CAS and ordered PNG batches to the bound session",
    async (t) => {
      const root = await realpath(await mkdtemp(join(tmpdir(), "VeloomSnapshot")));
      t.after(() => moveToSystemTrash(root).catch(() => {}));
      const path = join(root, "Project");
      const scratch = join(root, "Scratch");
      const external = join(root, "Reference.xlsm");
      const other = join(root, "Other.xlsx");
      const fromFolder = join(root, "Expanded.xlsx");
      await Promise.all([mkdir(path), mkdir(scratch)]);
      for (const file of [
        join(scratch, "Draft.pptx"),
        join(path, "Report.docx"),
        external,
        fromFolder,
        other,
      ])
        await writeFile(file, "fixture");
      const renderer = fixtureRenderer(root);
      t.after(() => renderer.deregister());
      for (let i = 1; i <= 5; i++) await writeFile(join(root, "P" + i + ".png"), png(i));
      const sessionId = loomi ? "pool" : "session";
      const eventId = loomi ? "loomi:replication:month" : sessionId;
      const active = new AbortController();
      const binding = { mode: "replicate" } as const;
      const driver = new GoalDriver({ getPersistedGoal: () => null, setPersistedGoal: () => {} });
      const goal = driver.createGoal(eventId, "核对本月数据", 30, { replication: binding }).goal!;
      const entry = {
        inTurn: true,
        activeEventSessionId: eventId,
        activeAuthorizedPaths: new Set([external, other]),
        activeReplication: { binding, runId: goal.id, paths: new Set([external, fromFolder]) },
      } as unknown as LiveSessionEntry;
      const manager = new SessionWorkflowManager({
        getPlanMode: () => false,
        setPlanMode: () => {},
        isTurnActive: () => true,
        deliverLateAnswer: () => {},
      });
      let acquired = 0,
        released = 0;
      const rt = {
        activeTurns: new Map([[eventId, active]]),
        liveSessions: new Map([[sessionId, entry]]),
        sessionWorkflows: manager,
        goalDriver: driver,
        cachedPreferences: { projectReadOnlyMounts: {} },
        configStore: { getPermissionPolicy: async () => ({ protectedFilePatterns: [] }) },
        portableRuntimeService: {
          scratch: {
            acquire: async (sid: string, run: string) => {
              assert.equal(sid, eventId);
              assert.equal(run, goal.id);
              acquired++;
              return {
                dir: scratch,
                release: () => {
                  released++;
                },
              };
            },
          },
        },
      } as unknown as MainRuntime;
      const tool = await connect(
        t,
        path,
        loomi,
        createAcpHostWorkspaceToolHandler({
          rt,
          sessionId,
          entry,
          project: { id: loomi ? "loomi:main" : "project", name: "Test", path },
          isLoomi: loomi,
        })
      );
      const current = JSON.parse((await tool("veloom_get_goal")).text).goal;
      assert.equal(current.id, goal.id);
      const patch = {
        expectedRevision: current.revision,
        status: "waiting_user",
        progressSummary: "确认抵销口径",
      };
      assert.ok(!(await tool("veloom_update_goal", patch)).error);
      assert.equal(driver.getGoal(eventId)?.activation, "disarmed");
      assert.equal((await tool("veloom_update_goal", patch)).error, true);
      const question = {
        question: "内部销售如何抵销？",
        mode: "blocking",
        header: "合并范围",
        options: [{ label: "全额", description: "内部发生额" }],
        multiSelect: true,
        allowCustom: true,
      };
      const waiting = tool("veloom_ask_user", question);
      for (let i = 0; i < 100 && !manager.getSnapshot(eventId).pendingQuestion; i++) await delay(10);
      const pending = manager.getSnapshot(eventId).pendingQuestion!;
      assert.ok(pending);
      assert.equal(pending.question, question.question);
      assert.deepEqual(pending.options, question.options);
      if (loomi) assert.ok(!manager.getSnapshot(sessionId).pendingQuestion);
      assert.equal(
        manager.answerQuestion(eventId, {
          requestId: pending.id,
          selectedOptions: ["全额"],
          customText: "按单据",
        }).ok,
        true
      );
      const reply = JSON.parse((await waiting).text);
      assert.equal(reply.questionId, pending.id);
      assert.equal(reply.customText, "按单据");
      assert.deepEqual(reply.selectedOptions, ["全额"]);

      const render = (args: Record<string, unknown>) => tool("veloom_document_render", args);
      const result = await render({ path: "Draft.pptx", pages: "1-5", dpi: 156 });
      assert.equal(result.error, false, result.text);
      const metadata = JSON.parse(result.text);
      assert.equal(metadata.dpi, 156);
      assert.deepEqual(
        metadata.renderedPages.map((p: { page: number }) => p.page),
        [1, 2, 3, 4, 5]
      );
      assert.deepEqual(metadata.renderedPages[4].facts.batch, [5]);
      const images = result.content.filter((block) => block.type === "image");
      assert.equal(images.length, 5);
      assert.ok(images[0].data!.length > 4 * 1024 * 1024);
      for (const [index, image] of images.entries()) {
        assert.equal(image.mimeType, "image/png");
        assert.equal(result.content[1 + 2 * index].text, metadata.renderedPages[index].label);
        assert.ok(Buffer.from(image.data!, "base64").equals(png(index + 1)));
      }
      const sheet = await render({ path: external, sheet: "汇总", range: "B2:F21", chart: 2 });
      assert.equal(sheet.error, false, sheet.text);
      const facts = JSON.parse(sheet.text).renderedPages[0].facts;
      assert.equal(facts.sheet, "汇总");
      assert.equal(facts.range, "B2:F21");
      assert.equal(facts.chart, "2");
      assert.equal(facts.path, external);
      assert.equal((await render({ path: "Report.docx", pages: [3] })).error, false);
      assert.equal((await render({ path: fromFolder, chart: "Sales" })).error, false);
      assert.equal((await render({ path: other })).error, true);
      assert.equal(released, 5);
      entry.activeDocumentScopes = new Map([["map.vmap", { revision: "a", allowedNodeIds: ["a"] }]]);
      assert.equal((await render({ path: "Draft.pptx" })).error, true);
      entry.activeDocumentScopes = undefined;

      const cancelled = render({ path: "Report.docx", pages: [6] });
      for (let i = 0; i < 100 && acquired < 6; i++) await delay(10);
      active.abort();
      assert.ok((await cancelled).error);
      assert.equal(acquired, 6);
      assert.equal(released, acquired);
    }
  );

test("R3 socket keeps the 4 MiB cap per image frame and per ordinary text response", async (t) => {
  const limit = 4 * 1024 * 1024;
  const image = { mimeType: "image/png", dataBase64: png(1).toString("base64"), label: "原文档 · 1" };
  const host = await openOfficeWriteApproval(
    async () => false,
    undefined,
    undefined,
    async (name) => {
      if (name === "veloom_document_render") return { outputText: "图片", images: [image] };
      return { outputText: "a".repeat(limit) };
    }
  );
  t.after(() => host.close());
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    request(
      {
        socketPath: host.socketPath,
        path: "/host-tool",
        method: "POST",
        agent: false,
        headers: { authorization: "Bearer " + host.token },
      },
      resolve
    )
      .once("error", reject)
      .end(JSON.stringify({ name: "veloom_document_render", args: { path: "p.docx" } }));
  });
  let bytes = 0;
  for await (const line of createInterface({ input: response })) {
    const size = Buffer.byteLength(line) + 1;
    assert.ok(size <= limit);
    bytes += size;
  }
  assert.ok(bytes > limit);
  const text = await invokeDesktopWorkspaceTool(host.endpoint, "veloom_read_skill", { name: "large" });
  assert.ok(text.isError);
});
