import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { documentIdentity } from "@veloom/shared/DocumentIdentity.js";
import { officeEditPreview } from "@veloom/shared/OfficeEditPreview.js";
import {
  editXlsxBuffer,
  replaceTextInDrawingXml,
  replaceTextInWordXml,
} from "@veloom/shared/OfficeInPlaceEditor.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { extractLegacySummaryFromBlocks, summaryBlocks } from "@veloom/shared/Timeline.js";
import type { TimelineBlock } from "@veloom/shared/Types.js";
import ExcelJS from "exceljs";
import { DEFAULT_IPC_ARGS_SCHEMAS } from "../apps/desktop/src/IpcSchemas.js";
import { chatPanelExport } from "../apps/desktop/src/LoomiBriefContent.js";
import { EXTRA_WORKSPACE_TOOLS, executeExtraWorkspaceTool } from "../apps/desktop/src/WorkspaceToolsExtra.js";
import { fetchApiModels } from "../packages/acp-gateway/src/ApiClient.js";
import { sanitizeSchemaForGemini } from "../packages/acp-gateway/src/ApiClientStream.js";
import {
  openOfficeWriteApproval,
  requestOfficeWriteApproval,
} from "../packages/workspace-mcp/src/OfficeWriteApproval.js";

async function original() {
  const book = new ExcelJS.Workbook();
  book.addWorksheet("订单").addRows([
    ["订单", "数量"],
    ["A", 3],
    ["B", 4],
  ]);
  return Buffer.from(await book.xlsx.writeBuffer());
}
test("工作表工具声明、批量写入与独立读回均区分数量、编号和真假值", async () => {
  const schema = EXTRA_WORKSPACE_TOOLS.find((t) => t.name === "veloom_edit_xlsx")!.inputSchema;
  const properties = JSON.parse(JSON.stringify(schema)).properties.ops.items.properties;
  for (const s of [properties.value, properties.rows.items.items]) {
    assert.deepEqual(
      s.anyOf.map((v: { type: string }) => v.type),
      ["string", "number", "boolean", "null"]
    );
    const geminiParam = sanitizeSchemaForGemini(s);
    assert.deepEqual(geminiParam.anyOf, [{ type: "string" }, { type: "number" }, { type: "boolean" }]);
    assert.deepEqual(Object.keys(geminiParam), ["anyOf"]);
  }
  const bytes = await original();
  const row = [7, "7", "007", true, null];
  const result = await editXlsxBuffer(bytes, [
    { op: "insert_rows", beforeRow: 2, count: 2 },
    { op: "insert_rows", beforeRow: 4, rows: [row] },
    { op: "append_rows", rows: [] },
    { op: "append_rows", rows: [row] },
    { op: "set_cell", cell: "B5", value: 7 },
  ]);
  assert.deepEqual([result.requestedOps, result.appliedOps, result.skippedOps], [5, 4, [3]]);
  assert.deepEqual(
    result.cells?.slice(0, 5).map((c) => c.value),
    row
  );
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(Uint8Array.from(result.buffer).buffer);
  const s = book.worksheets[0];
  assert.equal(s.getCell("B5").value, 7);
  assert.equal(s.getCell("A5").value, "A");
  assert.equal(s.getCell("A2").value, null);
  assert.equal(s.getCell("A3").value, null);
  for (const r of [4, 7])
    assert.deepEqual(
      row.map((_, i) => s.getCell(r, i + 1).value),
      row
    );
});
test("附件连续写入绑定本轮确切版本，空操作与外部覆盖均不发伪通知", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "JourneyRepairs")));
  t.after(() => moveToSystemTrash(root).catch(() => {}));
  const path = join(root, "表.xlsx"),
    bytes = await original();
  await writeFile(path, bytes);
  const scope = await documentIdentity(path),
    writes: string[] = [],
    reviews: string[] = [];
  const ctx = {
    projectRoot: root,
    documentScopes: new Map([[path, scope]]),
    onWrite: (p: string) => writes.push(p),
    denied: () => ({ isError: true, outputText: "拒绝" }),
    permit: async ({ summary }: { summary: string }) => {
      reviews.push(summary);
      return true;
    },
  };
  const edit = (ops: unknown[]) =>
    executeExtraWorkspaceTool("veloom_edit_xlsx", { path: "表.xlsx", ops }, ctx);
  const noop = await edit([{ op: "append_rows", rows: [] }]);
  assert.ok(noop?.isError);
  assert.equal(JSON.parse(noop.outputText).appliedOps, 0);
  assert.deepEqual(JSON.parse(noop.outputText).skippedOps, [1]);
  assert.equal(reviews.length, 0);
  assert.deepEqual(await readFile(path), bytes);
  assert.equal(writes.length, 0);
  for (const value of [7, "007"]) {
    const result = await edit([{ op: "set_cell", cell: "B2", value }]);
    assert.ok(result && !result.isError);
    assert.deepEqual(scope, await documentIdentity(path));
    const read = await executeExtraWorkspaceTool(
      "veloom_read_document",
      { path: "表.xlsx", sheet: "订单", mode: "read", range: "B2:B2" },
      ctx
    );
    assert.ok(read && !read.isError);
    assert.equal(JSON.parse(read.outputText).revision, scope.revision);
  }
  assert.match(reviews[0], /订单!B2.*数值 3 → 数值 7/);
  assert.equal(reviews.length, 2);
  assert.match(reviews[1], /订单!B2.*数值 7 → 文本 "007"/);
  await writeFile(path, bytes);
  await assert.rejects(edit([{ op: "set_cell", cell: "B2", value: 8 }]), /附件已变化/);
  assert.deepEqual(await readFile(path), bytes);
  assert.deepEqual(writes, [path, path]);
});
test("长批次审批摘要完整经过 ACP 本机桥，仅请求一次", async (t) => {
  const lines = "表!B2 3 → 7 🧩\n".repeat(600);
  const seen: string[] = [];
  const bridge = await openOfficeWriteApproval(async (_path, _signal, summary) => {
    seen.push(summary ?? "");
    return true;
  });
  t.after(() => bridge.close());
  assert.equal(await requestOfficeWriteApproval(bridge.endpoint, "试算.xlsx", lines), true);
  assert.deepEqual(seen, [lines]);
});
for (const [ns, apply] of [
  ["w", replaceTextInWordXml],
  ["a", replaceTextInDrawingXml],
] as const) {
  test(ns + " 多段替换保留粗体与蓝色，重复和增删 Unicode 字符不破坏文字", () => {
    const run = (s: string, r = "") =>
      "<" + ns + ":r>" + r + "<" + ns + ":t>" + s + "</" + ns + ":t></" + ns + ":r>";
    const p = (s: string) => "<" + ns + ":p>" + s + "</" + ns + ":p>";
    const sample = (word: string, end = "发运") =>
      run("本周") + run(word, "<" + ns + ":b/>") + run(end, "<" + ns + ":color/>");
    const text = p(sample("暂定") + sample("暂定"));
    for (const find of ["本周暂定发运", "暂定发运"]) {
      assert.equal(
        apply(text, find, find.replace("暂定", "确认"), true).xml,
        p(sample("确认") + sample("确认"))
      );
    }
    assert.equal(apply(text, "暂定发运", "确认交付", false).xml, p(sample("确认", "交付") + sample("暂定")));
    assert.equal(apply(p(run("🚚") + run("日")), "🚚日", "🚚明日", true).xml, p(run("🚚明") + run("日")));
  });
}
test("Surface 快照按消息段、位置、摘要读取，保留相邻代码与初始状态", () => {
  const owner = { kind: "chat" as const, sessionId: "s", messageId: "m", blockId: "b" };
  const raw = JSON.stringify({
    version: 1,
    root: "panel",
    state: { boxes: 9 },
    elements: {
      panel: { type: "Card", props: { title: "报价" }, children: ["qty", "total"] },
      qty: { type: "Slider", props: { label: "箱数", min: 1, max: 50, step: 1, unit: "箱", bind: "/boxes" } },
      total: {
        type: "MetricRow",
        props: { items: [{ label: "运费", value: { $math: ["multiply", { $state: "/boxes" }, 17] } }] },
      },
    },
  });
  const code = "~~~veloom-ui\n" + raw + "\n~~~";
  const markdown = "报价\n\n~~~js\nalert(1)\n~~~\n\n" + code + "\n\n" + code;
  const slots: number[] = [];
  const result = chatPanelExport(
    (req) => {
      assert.deepEqual(req.owner, owner);
      assert.match(req.digest, /^[0-9a-f]{64}$/);
      slots.push(req.slot);
      return req.slot === 2
        ? { revision: 1, changes: { boxes: 37 }, canShare: true }
        : { revision: 0, changes: {} as Record<string, number>, canShare: true };
    },
    owner,
    markdown
  );
  assert.deepEqual(slots, [2, 3]);
  assert.match(result.snapshots[0], /本地已保存[\s\S]*37箱[\s\S]*629/);
  assert.match(result.snapshots[1], /初始状态[\s\S]*9箱[\s\S]*153/);
  assert.ok(result.text.includes("alert(1)") && !result.text.includes("veloom-ui"));
});
test("OpenAI 专用型号不进入聊天候选，自定义服务及未知聊天型号保留", async () => {
  const data = [
    "whisper-1",
    "tts-1-hd",
    "gpt-image-1",
    "gpt-image-2.5-sunburst-2026-09-08",
    "gpt-image-2.6-flare",
    "gpt-live-1.2",
    "gpt-live-transcribe",
    "gpt-transcribe",
    "gpt-realtime-2.1-mini",
    "gpt-realtime-2025-08-28",
    "gpt-audio",
    "gpt-4o-mini-transcribe",
    "text-embedding-3-large",
    "omni-moderation-latest",
    "sora-2",
    "future-chat",
    "gpt-6-luna",
  ].map((id) => ({ id }));
  const list = (baseUrl: string) =>
    fetchApiModels({ baseUrl, protocol: "openai-compatible", apiKey: "fixture" }, async () =>
      Response.json({ data })
    );
  assert.deepEqual((await list("https://api.openai.com/v1")).models, [
    "future-chat",
    "gpt-6-luna",
    "gpt-audio",
  ]);
  assert.equal((await list("https://compatible.test/v1")).models.length, data.length);
});
test("会话编排 IPC 校验接受实际枚举、拒绝旧形状", () => {
  const schema = DEFAULT_IPC_ARGS_SCHEMAS["veloom:sessions:updateOrg"];
  for (const archive of ["hide", "show", "only"])
    for (const order of ["manual", "updated"])
      assert.ok(schema.safeParse(["p", { grouped: false, order, archive }]).success);
  for (const patch of [{ grouped: {} }, { order: [] }, { archive: [] }, { order: "invalid" }])
    assert.ok(!schema.safeParse(["p", patch]).success);
});
test("展开时保留完整执行过程，纯文本仅合并与最终答复开头完全一致的独立段落", () => {
  const blocks: TimelineBlock[] = [
    { id: "a", type: "text", text: "未给批号" },
    { id: "b", type: "thought", text: "已停止" },
    { id: "c", type: "text", text: "未给批号\n\n回执未授权" },
  ];
  assert.equal(extractLegacySummaryFromBlocks(blocks).content, "未给批号\n\n回执未授权");
  assert.equal(blocks.length, 3);
  blocks[0] = { id: "a", type: "text", text: "未给" };
  assert.equal(summaryBlocks(blocks).length, 3);
});

test("Office 预览与执行别名优先级一致、前序行变更不误报旧值、且拒绝非法空公式与对象单元格值", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "OfficeAudit")));
  t.after(() => moveToSystemTrash(root).catch(() => {}));
  const path = join(root, "表.xlsx");
  const bytes = await original();
  await writeFile(path, bytes);

  const preview = await officeEditPreview(path, [
    { op: "rename_sheet", sheet: "订单", from: "其他", to: "排期" },
    { op: "add_sheet", sheet: "汇总", name: "忽略名" },
    { op: "insert_rows", sheet: "排期", beforeRow: 2, count: 1 },
    { op: "set_cell", sheet: "排期", cell: "B2", value: 9 },
  ]);
  assert.match(preview, /工作表 订单 → 排期/);
  assert.match(preview, /新建工作表 汇总/);
  assert.match(preview, /排期!B2　受前序行列?变更影响，原值未预览 → 数值 9/);

  await assert.rejects(
    () => editXlsxBuffer(bytes, [{ op: "set_cell", sheet: "订单", cell: "B2", formula: "=" }]),
    /公式/
  );
  await assert.rejects(
    () => editXlsxBuffer(bytes, [{ op: "set_cell", sheet: "订单", cell: "B2", value: { bad: 1 } as never }]),
    /单元格值/
  );
  const emptyInsert = await editXlsxBuffer(bytes, [
    { op: "insert_rows", sheet: "订单", beforeRow: 2, rows: [] },
  ]);
  assert.equal(emptyInsert.appliedOps, 0);
});
