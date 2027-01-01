import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { WebContents } from "electron";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import {
  extractExcelJsCell,
  extractExcelJsImageCoords,
  formatExcelJsPreviewCell,
  parseXlsxOoxmlFallback,
} from "../packages/shared/src/SpreadsheetOoxml.js";
import {
  captureAxSnapshotOnGuest,
  dispatchGuestDomAction,
  ensureGuestDebugger,
  extractGuestContent,
  inspectLiveDomElement,
  safeOrigin,
  safeWcMeta,
  verifyLiveElementBeforeAct,
  type ManagedGuestRecord,
} from "../apps/desktop/src/BrowserBridgeDomOps.js";
import {
  convertIsolated,
  findMacRasterizerBinary,
  findPdftoppmBinary,
  killProcessTree,
  resetPdftoppmBinaryCache,
  runProcessIsolated,
} from "../apps/desktop/src/OfficeProcessRunner.js";
import * as PptxColor from "../apps/desktop/src/PptxXmlColor.js";
import * as PptxText from "../apps/desktop/src/PptxTextStyle.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const VALID_1X1_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082",
  "hex"
);

function noop(): void {
  // intentional no-op
}

function makePcm16Base64(sampleCount: number, amplitude = 0): string {
  const buf = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i += 1) {
    const val = amplitude === 0 ? 0 : Math.round(Math.sin(i / 8) * amplitude * 32767);
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, val)), i * 2);
  }
  return buf.toString("base64");
}

// 1. apps/desktop/src/SpeechWorkerProcess.ts
test("R4-P2-10 [SpeechWorkerProcess]: JSONL worker protocol, VAD segments, tail flush, cancel, isolated transcribe_pcm, shutdown", async (t) => {
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "vl-b5-speech-worker-")));
  const runtimeDir = join(workDir, "runtime");
  const modDir = join(runtimeDir, "node_modules", "sherpa-onnx-node");
  await mkdir(modDir, { recursive: true });
  await writeFile(join(runtimeDir, "package.json"), '{"name":"fake-speech-rt"}', "utf8");

  const fakeSherpaCode = `
    let decodeSeq = 0;
    const merge = (arr) => {
      const len = arr.reduce((s, c) => s + c.length, 0);
      const out = new Float32Array(len);
      let off = 0;
      for (const c of arr) { out.set(c, off); off += c.length; }
      return out;
    };
    class FakeVad {
      constructor() { this.queue = []; this.detected = false; this.collected = []; this.cursor = 0; }
      acceptWaveform(samples) {
        let peak = 0;
        for (let i = 0; i < samples.length; i += 1) peak = Math.max(peak, Math.abs(samples[i]));
        if (peak > 0.25) {
          this.detected = true;
          this.collected.push(new Float32Array(samples));
          const total = this.collected.reduce((s, c) => s + c.length, 0);
          if (peak > 0.6 && total >= 3200) {
            this.queue.push({ start: Math.max(0, this.cursor - total), samples: merge(this.collected) });
            this.collected = [];
            this.detected = false;
          }
        } else { this.detected = false; }
        this.cursor += samples.length;
      }
      isEmpty() { return this.queue.length === 0; }
      isDetected() { return this.detected; }
      front() { return this.queue[0]; }
      pop() { this.queue.shift(); }
      flush() {
        const merged = merge(this.collected);
        let peak = 0;
        for (const v of merged) peak = Math.max(peak, Math.abs(v));
        if (merged.length >= 3200 && peak > 0.5) {
          this.queue.push({ start: Math.max(0, this.cursor - merged.length), samples: merged });
          this.collected = [];
        }
      }
      reset() { this.queue = []; this.collected = []; this.detected = false; }
    }
    module.exports = {
      Vad: FakeVad,
      OfflineRecognizer: {
        async createAsync(config) {
          return {
            createStream() { return { samples: null, acceptWaveform(o) { this.samples = o.samples; } }; },
            async decodeAsync(stream) {
              decodeSeq += 1;
              if (config.modelConfig.paraformer) return { text: "paraformer " + decodeSeq };
              return { text: "<|zh|><|NEUTRAL|><|Speech|>你好世界" + decodeSeq + "(" + (stream.samples?.length ?? 0) + ")" };
            },
          };
        },
      },
    };
  `;
  await writeFile(join(modDir, "index.js"), fakeSherpaCode, "utf8");

  const workerScript = join(REPO_ROOT, "apps", "desktop", "src", "SpeechWorkerProcess.ts");
  const child = spawn(process.execPath, ["--import", "tsx", workerScript], {
    cwd: REPO_ROOT,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const messages: Array<Record<string, unknown>> = [];
  const waiters: Array<() => void> = [];
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    try {
      messages.push(JSON.parse(line) as Record<string, unknown>);
      for (const w of waiters.splice(0)) w();
    } catch {
      // ignore non-JSON debug output
    }
  });
  t.after(async () => {
    rl.close();
    if (child.exitCode === null) child.kill("SIGKILL");
    await moveToSystemTrash(workDir).catch(noop);
  });

  const waitFor = async (pred: (m: Record<string, unknown>) => boolean, ms = 5000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const hit = messages.find(pred);
      if (hit) return hit;
      await new Promise<void>((res) => {
        const timer = setTimeout(res, 50);
        waiters.push(() => {
          clearTimeout(timer);
          res();
        });
      });
    }
    throw new Error(`Worker timeout. Received: ${JSON.stringify(messages)}`);
  };
  const sendReq = (msg: Record<string, unknown>) => child.stdin.write(`${JSON.stringify(msg)}\n`);

  child.stdin.write("{broken-json\n");
  sendReq({ type: "transcribe_pcm", id: 1, pcm16Base64: makePcm16Base64(4000, 0.5) });
  const preInit = await waitFor((m) => m.id === 1);
  assert.equal(preInit.ok, false);
  assert.match(String(preInit.error), /not initialized/i);

  sendReq({
    type: "init",
    id: 2,
    runtimeDir,
    modelPath: join(workDir, "model.onnx"),
    tokensPath: join(workDir, "tokens.txt"),
    vadModelPath: join(workDir, "silero.onnx"),
    language: "zh",
    modelKind: "sensevoice",
  });
  assert.equal((await waitFor((m) => m.id === 2)).modelKind, "sensevoice");

  sendReq({ type: "start_session", id: 3, sessionId: "sess-1" });
  assert.equal((await waitFor((m) => m.id === 3)).ok, true);
  sendReq({ type: "audio_chunk", sessionId: "wrong-session", pcm16Base64: makePcm16Base64(3584, 0.8) });
  sendReq({ type: "audio_chunk", sessionId: "sess-1", pcm16Base64: makePcm16Base64(1024, 0) });
  // Exact 7 * 512 = 3584 samples so FakeVad emits cleanly with empty tail buffer
  sendReq({ type: "audio_chunk", sessionId: "sess-1", pcm16Base64: makePcm16Base64(3584, 0.8) });
  const liveSeg = await waitFor((m) => m.type === "segment" && m.sessionId === "sess-1");
  assert.ok(String(liveSeg.text).startsWith("你好世界"));
  assert.equal(String(liveSeg.text).includes("<|zh|>"), false);

  // Isolated transcribe_pcm while live session stays active (short, VAD segment, RMS fallback)
  sendReq({ type: "transcribe_pcm", id: 4, pcm16Base64: makePcm16Base64(800, 0.7) });
  assert.equal((await waitFor((m) => m.id === 4)).text, "");
  sendReq({ type: "transcribe_pcm", id: 5, pcm16Base64: makePcm16Base64(5000, 0.8) });
  assert.ok(((await waitFor((m) => m.id === 5)).segments as unknown[]).length >= 1);
  sendReq({ type: "transcribe_pcm", id: 6, pcm16Base64: makePcm16Base64(4000, 0.35) });
  assert.ok(String((await waitFor((m) => m.id === 6)).text).length > 0);

  // Live session RMS tail flush on finish_session + unknown finish + cancel + paraformer + shutdown
  sendReq({ type: "audio_chunk", sessionId: "sess-1", pcm16Base64: makePcm16Base64(3600, 0.35) });
  sendReq({ type: "finish_session", id: 7, sessionId: "sess-1" });
  const finRes = await waitFor((m) => m.id === 7);
  assert.equal(finRes.emittedSegments, true);
  assert.ok(String(finRes.text).startsWith("你好世界"));

  sendReq({ type: "finish_session", id: 8, sessionId: "sess-unknown" });
  assert.equal((await waitFor((m) => m.id === 8)).text, "");
  sendReq({ type: "start_session", id: 9, sessionId: "sess-cancel" });
  await waitFor((m) => m.id === 9);
  sendReq({ type: "cancel_session", id: 10, sessionId: "sess-cancel" });
  assert.equal((await waitFor((m) => m.id === 10)).ok, true);

  sendReq({
    type: "init",
    id: 11,
    runtimeDir,
    modelPath: join(workDir, "p.onnx"),
    tokensPath: join(workDir, "t.txt"),
    vadModelPath: join(workDir, "v.onnx"),
    language: "auto",
    modelKind: "paraformer",
  });
  assert.equal((await waitFor((m) => m.id === 11)).modelKind, "paraformer");

  const exitPromise = new Promise<number | null>((res) => child.once("exit", (code) => res(code)));
  sendReq({ type: "shutdown", id: 12 });
  assert.equal((await waitFor((m) => m.id === 12)).ok, true);
  assert.equal(await exitPromise, 0);
});

// 2. apps/desktop/src/BrowserBridgeDomOps.ts
function createMockGuest(overrides?: {
  destroyed?: boolean;
  cdpHandler?: (method: string, params?: Record<string, unknown>) => unknown;
  execJsImpl?: (script: string) => unknown;
}) {
  const state = {
    url: "https://app.example.com/dashboard",
    title: "Dashboard",
    destroyed: overrides?.destroyed ?? false,
    attached: false,
    detachListeners: [] as Array<() => void>,
  };
  const cdpCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const wc = {
    isDestroyed: () => state.destroyed,
    getURL: () => state.url,
    getTitle: () => state.title,
    executeJavaScript: async (script: string) =>
      overrides?.execJsImpl
        ? overrides.execJsImpl(script)
        : { scrollY: 45, scrollHeight: 1200, viewportHeight: 600 },
    debugger: {
      isAttached: () => state.attached,
      attach: () => {
        state.attached = true;
      },
      once: (ev: string, fn: () => void) => {
        if (ev === "detach") state.detachListeners.push(fn);
      },
      sendCommand: async (method: string, params?: Record<string, unknown>) => {
        cdpCalls.push({ method, params });
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "frame-main" } } };
        if (method === "Page.createIsolatedWorld") return { executionContextId: 42 };
        if (method === "Runtime.evaluate") {
          const expr = String(params?.expression ?? "");
          const val = overrides?.execJsImpl
            ? overrides.execJsImpl(expr)
            : { scrollY: 45, scrollHeight: 1200, viewportHeight: 600 };
          return { result: { value: val } };
        }
        return overrides?.cdpHandler ? overrides.cdpHandler(method, params) : {};
      },
    },
  } as unknown as WebContents;
  const rec: ManagedGuestRecord = {
    webContents: wc,
    partition: "persist:veloom-browser",
    attached: false,
    dispatchingCdpInput: false,
    refMap: new Map(),
    snapshotUrl: state.url,
    consoleErrors: [],
    recentDownloads: [],
  };
  return { rec, cdpCalls, state };
}

test("R4-P2-10 [BrowserBridgeDomOps]: debugger lifecycle, AX snapshot, live inspection, TOCTOU guard, CDP actions, extract", async () => {
  assert.equal(safeOrigin("https://docs.example.com:8443/path"), "https://docs.example.com:8443");
  assert.equal(safeOrigin("not-a-url"), "");

  const { rec: dead } = createMockGuest({ destroyed: true });
  assert.deepEqual(safeWcMeta(dead.webContents), { url: "", title: "" });
  await assert.rejects(() => ensureGuestDebugger(dead), /标签页已关闭/);

  let liveNode: Record<string, unknown> = { connected: true, type: "", name: "Save Draft" };
  let boxModel: Record<string, unknown> = { model: { content: [10, 20, 50, 20, 50, 60, 10, 60] } };
  let selectRes: Record<string, unknown> = { ok: true };
  let sawDispatchFlag = false;

  const { rec, cdpCalls, state } = createMockGuest({
    cdpHandler: (method, params) => {
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { ignored: true, role: { value: "button" }, name: { value: "Skip" }, backendDOMNodeId: 1 },
            { role: { value: "textbox" }, name: { value: "API Key" }, backendDOMNodeId: 10 },
            { role: { value: "button" }, name: { value: "Save Draft" }, backendDOMNodeId: 11 },
            { role: { value: "combobox" }, name: { value: "Country" }, backendDOMNodeId: 12 },
          ],
        };
      }
      if (method === "DOM.describeNode")
        return {
          node: {
            attributes: params?.backendNodeId === 10 ? ["id", "pw", "type", "PASSWORD"] : ["id", "btn"],
          },
        };
      if (method === "DOM.getNodeForLocation") return { backendNodeId: 11 };
      if (method === "DOM.resolveNode")
        return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
      if (method === "Runtime.callFunctionOn") {
        return {
          result: {
            value: String(params?.functionDeclaration ?? "").includes("HTMLSelectElement")
              ? selectRes
              : liveNode,
          },
        };
      }
      if (method === "DOM.getBoxModel") return boxModel;
      if (method === "Input.dispatchMouseEvent" && rec.dispatchingCdpInput) sawDispatchFlag = true;
      return {};
    },
    execJsImpl: (script) => {
      if (script.includes('const mode = "tables"'))
        return { title: "Dashboard", tables: [{ index: 1, rowCount: 2, rows: [["A", "B"]] }] };
      if (script.includes('const mode = "text"')) return { title: "Dashboard", text: "Main body" };
      return { scrollY: 45, scrollHeight: 1200, viewportHeight: 600 };
    },
  });

  await ensureGuestDebugger(rec);
  assert.equal(rec.attached, true);
  state.detachListeners[0]?.();
  assert.equal(rec.attached, false);
  state.attached = false;

  const snap = await captureAxSnapshotOnGuest(rec, { maxElements: 50 });
  assert.equal(snap.elements.length, 3);
  assert.equal(snap.elements[0]?.inputType, "password");
  assert.equal(cdpCalls.filter((c) => c.method === "DOM.describeNode").length, 1);

  const elBtn = rec.refMap.get("e2")!;
  assert.equal((await inspectLiveDomElement(rec, "e2", elBtn)).liveName, "Save Draft");
  assert.ok(cdpCalls.some((c) => c.method === "Runtime.releaseObject" && c.params?.objectId === "obj-11"));

  liveNode = { connected: false, type: "", name: "Save Draft" };
  assert.match((await inspectLiveDomElement(rec, "e2", elBtn)).staleReason ?? "", /已从当前页面移除/);

  const checkAct = (expectedLiveName: string, highRiskApproved: boolean) =>
    verifyLiveElementBeforeAct(rec, elBtn, {
      action: "click",
      ref: "e2",
      verification: { expectedUrl: state.url, expectedLiveName, expectedLiveInputType: "", highRiskApproved },
    });

  liveNode = { connected: true, type: "", name: "Save Draft" };
  assert.equal((await checkAct("Save Draft", false)).ok, true);
  liveNode = { connected: true, type: "", name: "Delete Account" };
  const mutated = await checkAct("Save Draft", false);
  assert.equal(mutated.ok, false);
  assert.match(mutated.error, /点击劫持/);
  const unapproved = await checkAct("Delete Account", false);
  assert.equal(unapproved.ok, false);
  assert.match(unapproved.error, /高危操作/);
  assert.equal((await checkAct("Delete Account", true)).ok, true);

  state.url = "https://other.attacker.test/phish";
  assert.match((await inspectLiveDomElement(rec, "e2", elBtn)).staleReason ?? "", /新站点/);
  assert.equal(rec.refMap.size, 0);
  state.url = rec.snapshotUrl;

  cdpCalls.length = 0;
  await dispatchGuestDomAction(rec, elBtn, { action: "click", ref: "e2" });
  assert.equal(sawDispatchFlag, true);
  assert.equal(rec.dispatchingCdpInput, false);
  assert.deepEqual(
    cdpCalls
      .filter((c) => c.method === "Input.dispatchMouseEvent")
      .map((m) => [m.params?.type, m.params?.x, m.params?.y]),
    [
      ["mouseMoved", 30, 40],
      ["mousePressed", 30, 40],
      ["mouseReleased", 30, 40],
    ]
  );
  boxModel = { model: { content: [] } };
  await assert.rejects(() => dispatchGuestDomAction(rec, elBtn, { action: "click", ref: "e2" }), /不可见/);

  cdpCalls.length = 0;
  await dispatchGuestDomAction(
    rec,
    { ref: "e1", role: "textbox", name: "API Key", backendDOMNodeId: 10 },
    { action: "fill", ref: "e1", value: "hello" }
  );
  assert.equal(rec.dispatchingCdpInput, false);
  assert.ok(cdpCalls.some((c) => c.method === "Input.insertText" && c.params?.text === "hello"));

  const elSel = { ref: "e3", role: "combobox", name: "Country", backendDOMNodeId: 12 };
  await dispatchGuestDomAction(rec, elSel, { action: "select", ref: "e3", value: "CN" });
  selectRes = { ok: false, error: "未在下拉列表中找到匹配选项：ZZ" };
  await assert.rejects(
    () => dispatchGuestDomAction(rec, elSel, { action: "select", ref: "e3", value: "ZZ" }),
    /未在下拉列表中找到/
  );
  assert.equal(((await extractGuestContent(rec, "text")) as { text: string }).text, "Main body");
  assert.equal(
    ((await extractGuestContent(rec, "tables")) as { tables: Array<{ rowCount: number }> }).tables[0]
      ?.rowCount,
    2
  );
});

// 3. packages/shared/src/SpreadsheetOoxml.ts
test("R4-P2-10 [SpreadsheetOoxml]: ExcelJS cell extractors, image anchors, and OOXML fallback parser", async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Data");
  ws.getCell("A1").value = 42.5;
  ws.getCell("B1").value = new Date(Date.UTC(2025, 0, 15));
  ws.getCell("C1").value = { formula: "SUM(A1:A1)", result: 42.5 };
  ws.getCell("D1").value = { formula: "A1*2" };
  ws.getCell("E1").value = { richText: [{ text: "Hello " }, { text: "Rich" }] };
  ws.getCell("F1").value = {
    text: { richText: [{ text: "LinkText" }] },
    hyperlink: "https://example.com",
  } as unknown as ExcelJS.CellValue;
  ws.getCell("G1").value = { error: "#DIV/0!" };

  assert.deepEqual(extractExcelJsCell(ws.getCell("A1"), 1), {
    col: 1,
    formula: undefined,
    text: "42.5",
    numeric: 42.5,
  });
  assert.equal(formatExcelJsPreviewCell(ws.getCell("B1")), "2025-01-15");
  assert.equal(extractExcelJsCell(ws.getCell("C1"), 3).formula, "SUM(A1:A1)");
  assert.equal(extractExcelJsCell(ws.getCell("D1"), 4).issue, "公式无缓存值");
  assert.equal(formatExcelJsPreviewCell(ws.getCell("D1")), "=A1*2");
  assert.equal(extractExcelJsCell(ws.getCell("E1"), 5).text, "Hello Rich");
  assert.equal(extractExcelJsCell(ws.getCell("F1"), 6).text, "LinkText");
  assert.equal(formatExcelJsPreviewCell(ws.getCell("G1")), "#DIV/0!");

  const brokenCell = {
    type: ExcelJS.ValueType.Formula,
    get formula() {
      throw new Error("missing");
    },
    get result() {
      throw new Error("missing");
    },
    get value() {
      throw new Error("broken");
    },
  } as unknown as ExcelJS.Cell;
  assert.deepEqual(extractExcelJsCell(brokenCell, 9), {
    col: 9,
    formula: "[shared]",
    text: "",
    issue: "公式无缓存值",
  });
  assert.equal(formatExcelJsPreviewCell(brokenCell), "");
  assert.deepEqual(extractExcelJsImageCoords({ range: "C5:E9" }), { col: 3, row: 5 });
  assert.deepEqual(extractExcelJsImageCoords({ range: { tl: { col: 0, row: 2 } } }), { col: 1, row: 3 });
  assert.deepEqual(extractExcelJsImageCoords(null), { col: 1, row: 1 });

  const zip = new JSZip();
  zip.file(
    "xl/workbook.xml",
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><workbookPr date1904="0"/><sheets><sheet name="Revenue" sheetId="1" r:id="rId1"/><sheet name="ChartTab" sheetId="2" r:id="rId2"/></sheets></workbook>'
  );
  zip.file(
    "xl/_rels/workbook.xml.rels",
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chartsheet" Target="chartsheets/sheet1.xml"/></Relationships>'
  );
  zip.file(
    "xl/sharedStrings.xml",
    '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>总计</t><rPh sb="0" eb="2"><t>zongji</t></rPh></si><si><r><t>Q1 </t></r><r><t>Report</t></r></si></sst>'
  );
  zip.file(
    "xl/styles.xml",
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/></cellXfs></styleSheet>'
  );
  zip.file(
    "xl/worksheets/sheet1.xml",
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="inlineStr"><is><t>InlineNote</t></is></c><c r="D1" t="b"><v>1</v></c><c r="E1" t="e"><v>#N/A</v></c></row><row r="2"><c r="A2" s="1"><v>45672</v></c><c r="B2"><f t="shared" si="0">10+5</f><v>15</v></c><c r="C2"><f t="shared" si="0"/><v>15</v></c><c r="D2"><f>B2*2</f></c></row></sheetData><mergeCells><mergeCell ref="A1:B1"/></mergeCells><drawing r:id="rIdDraw"/></worksheet>'
  );
  zip.file(
    "xl/worksheets/_rels/sheet1.xml.rels",
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdDraw" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/></Relationships>'
  );
  zip.file(
    "xl/drawings/drawing1.xml",
    '<wsDr xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><twoCellAnchor><from><col>2</col><row>3</row></from><pic><blipFill><blip r:embed="rIdImg1"/></blipFill></pic></twoCellAnchor></wsDr>'
  );
  zip.file(
    "xl/drawings/_rels/drawing1.xml.rels",
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/chart.png"/></Relationships>'
  );
  zip.file("xl/media/chart.png", VALID_1X1_PNG);

  const sheets = await parseXlsxOoxmlFallback(zip, { includeImages: true });
  assert.equal(sheets.length, 1);
  const rev = sheets[0]!;
  const r1 = rev.rows.get(1)!;
  assert.equal(r1.find((c) => c.col === 1)?.text, "总计");
  assert.equal(
    r1.find((c) => c.col === 2),
    undefined
  );
  assert.equal(r1.find((c) => c.col === 3)?.text, "InlineNote");
  assert.equal(r1.find((c) => c.col === 4)?.text, "true");
  assert.equal(r1.find((c) => c.col === 5)?.issue, "#N/A");
  const r2 = rev.rows.get(2)!;
  assert.equal(r2.find((c) => c.col === 1)?.text, "2025-01-15T00:00:00.000Z");
  assert.equal(r2.find((c) => c.col === 3)?.formula, "10+5");
  assert.equal(r2.find((c) => c.col === 4)?.issue, "公式无缓存值");
  assert.equal(rev.images[0]?.col, 3);
  assert.deepEqual(await rev.images[0]?.load(), VALID_1X1_PNG);

  const xxeZip = new JSZip();
  xxeZip.file("xl/workbook.xml", '<!DOCTYPE foo [<!ENTITY xxe "bad">]><workbook/>');
  await assert.rejects(() => parseXlsxOoxmlFallback(xxeZip), /不安全的 XML 实体声明/);
  await assert.rejects(() => parseXlsxOoxmlFallback(new JSZip()), /缺少 xl\/workbook\.xml/);
});

// 4. apps/desktop/src/OfficeProcessRunner.ts
test("R4-P2-10 [OfficeProcessRunner]: runProcessIsolated, killProcessTree, convertIsolated, and binary locators", async (t) => {
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "vl-b5-proc-")));
  t.after(async () => {
    resetPdftoppmBinaryCache();
    await moveToSystemTrash(workDir).catch(noop);
  });

  const ok = await runProcessIsolated(process.execPath, [
    "-e",
    'process.stdout.write("hi"); process.stderr.write("w");',
  ]);
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.stdout, "hi");
  assert.equal(ok.stderr, "w");
  assert.equal(
    Buffer.byteLength(
      (
        await runProcessIsolated(process.execPath, ["-e", 'process.stdout.write("A".repeat(4096))'], {
          maxOutputBytes: 64,
        })
      ).stdout,
      "utf8"
    ),
    64
  );
  assert.equal((await runProcessIsolated(process.execPath, ["-e", "process.exit(7)"])).exitCode, 7);
  assert.equal(
    (await runProcessIsolated(process.execPath, ["-e", "setTimeout(()=>{},10000)"], { timeoutMs: 150 }))
      .timedOut,
    true
  );

  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error("stop")), 120);
  assert.equal(
    (
      await runProcessIsolated(process.execPath, ["-e", "setTimeout(()=>{},10000)"], {
        timeoutMs: 5000,
        signal: ac.signal,
      })
    ).aborted,
    true
  );

  const parentProc = spawn(
    process.execPath,
    [
      "-e",
      'const { spawn } = require("node:child_process"); const gc = spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)"], { stdio: "ignore" }); console.log(String(gc.pid)); setTimeout(()=>{},30000);',
    ],
    { detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] }
  );
  const gcPid = await new Promise<number>((res, rej) => {
    let buf = "";
    const timer = setTimeout(() => rej(new Error("grandchild timeout")), 3000);
    parentProc.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const m = /^(\d+)/.exec(buf.trim());
      if (m) {
        clearTimeout(timer);
        res(Number(m[1]));
      }
    });
  });
  const closed = new Promise<void>((res) => parentProc.once("close", () => res()));
  killProcessTree(parentProc, 150);
  await closed;
  let gcAlive = true;
  for (let i = 0; i < 20; i += 1) {
    try {
      process.kill(gcPid, 0);
      await new Promise((r) => setTimeout(r, 30));
    } catch {
      gcAlive = false;
      break;
    }
  }
  assert.equal(gcAlive, false);

  const fakeSoffice = join(workDir, "fake-soffice.mjs");
  const argsFile = join(workDir, "args.json");
  await writeFile(
    fakeSoffice,
    `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
const args = process.argv.slice(2);
writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(args));
if (args.includes("fail:fmt")) { process.stderr.write("conversion failed"); process.exit(2); }
const outDir = args[args.indexOf("--outdir") + 1];
const fmt = args[args.indexOf("--convert-to") + 1].split(":")[0];
writeFileSync(join(outDir, basename(args[args.length - 1], extname(args[args.length - 1])) + "." + fmt), "%PDF-1.4");`,
    "utf8"
  );
  await chmod(fakeSoffice, 0o755);

  const sampleDoc = join(workDir, "Report.docx");
  const outDir = join(workDir, "out");
  await mkdir(outDir, { recursive: true });
  await writeFile(sampleDoc, "dummy", "utf8");

  const conv = await convertIsolated({
    sofficePath: fakeSoffice,
    inputPath: sampleDoc,
    convertTo: "pdf:writer_pdf_Export",
    outDir,
  });
  assert.equal(conv.outputPath, join(outDir, "Report.pdf"));
  const passedArgs = JSON.parse(await readFile(argsFile, "utf8")) as string[];
  assert.ok(
    passedArgs.includes("--headless") && passedArgs.some((a) => a.startsWith("-env:UserInstallation=file://"))
  );
  assert.equal(
    (await readdir(outDir)).some((n) => n.startsWith(".lo-profile-")),
    false
  );
  await assert.rejects(
    () => convertIsolated({ sofficePath: fakeSoffice, inputPath: sampleDoc, convertTo: "fail:fmt", outDir }),
    /conversion failed/
  );

  resetPdftoppmBinaryCache();
  assert.equal(await findPdftoppmBinary(), await findPdftoppmBinary());
  const macBin = await findMacRasterizerBinary();
  if (process.platform === "darwin")
    assert.ok(macBin && (macBin.kind === "sips" || macBin.kind === "qlmanage"));
  else assert.equal(macBin, null);
});

// 5. apps/desktop/src/PptxXmlColor.ts
test("R4-P2-10 [PptxXmlColor]: XML/rel helpers, color modifiers, theme, fills, backgrounds, lines, image budget", async () => {
  assert.equal(PptxColor.normalizePptxPartPath("../media/image1.png", "ppt/slides"), "ppt/media/image1.png");
  assert.equal(
    PptxColor.normalizePptxPartPath("/ppt/theme/theme1.xml", "ppt/slides"),
    "ppt/theme/theme1.xml"
  );
  assert.equal(PptxColor.normalizePptxPartPath(""), "");
  assert.equal(PptxColor.parseXmlDoc('<!DOCTYPE x [<!ENTITY a "b">]><root/>'), null);

  const sldIdLst = PptxColor.parseXmlDoc(
    '<p:sldIdLst xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldId id="256" r:id="rId2" flag="1" off="false"/></p:sldIdLst>'
  )!;
  const sldId = PptxColor.directChild(sldIdLst, "sldId")!;
  assert.equal(PptxColor.attrLocal(sldId, "id"), "256");
  assert.equal(PptxColor.attrRelId(sldId), "rId2");
  assert.equal(PptxColor.numAttr(sldId, "id"), 256);
  assert.equal(PptxColor.boolAttr(sldId, "flag"), true);
  assert.equal(PptxColor.boolAttr(sldId, "off"), false);
  assert.equal(PptxColor.elementsByLocal(sldIdLst, "sldId").length, 1);

  const zip = new JSZip();
  zip.file(
    "ppt/theme/theme1.xml",
    '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements><a:clrScheme name="C"><a:dk1><a:sysClr val="windowText" lastClr="102030"/></a:dk1><a:accent1><a:srgbClr val="3366CC"/></a:accent1></a:clrScheme><a:fontScheme name="F"><a:majorFont><a:latin typeface="Inter"/><a:ea typeface="PingFang SC"/></a:majorFont><a:minorFont><a:latin typeface="Roboto"/></a:minorFont></a:fontScheme></a:themeElements></a:theme>'
  );
  zip.file(
    "ppt/slides/_rels/slide1.xml.rels",
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/pic.png"/><Relationship Id="rIdExt" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com" TargetMode="External"/></Relationships>'
  );
  zip.file("ppt/media/pic.png", VALID_1X1_PNG);
  zip.file("ppt/media/bad.bin", Buffer.from("not-an-image"));

  const tracker = { totalUncompressedBytes: 0 };
  const theme = await PptxColor.parseTheme(zip, "ppt/theme/theme1.xml", tracker);
  assert.equal(theme.colors.dk1, "#102030");
  assert.equal(PptxColor.resolveFontName("+mj-lt", theme), "PingFang SC, Inter");
  assert.equal(PptxColor.resolveFontName("+mn-ea", theme), "Roboto");
  assert.ok(PptxColor.findZipEntry(zip, "PPT/MEDIA/PIC.PNG"));

  const rels = await PptxColor.readPartRelations(zip, "ppt/slides/slide1.xml", tracker);
  assert.equal(rels.get("rIdImg")?.target, "ppt/media/pic.png");
  assert.equal(rels.has("rIdExt"), false);

  const budget: PptxColor.ImageBudget = { totalBytes: 0, cache: new Map() };
  const dataUrl = await PptxColor.loadImageDataUrl(zip, "ppt/media/pic.png", budget);
  assert.ok(dataUrl?.startsWith("data:image/png;base64,"));
  assert.equal(await PptxColor.loadImageDataUrl(zip, "ppt/media/pic.png", budget), dataUrl);
  assert.equal(await PptxColor.loadImageDataUrl(zip, "ppt/media/bad.bin", budget), undefined);

  const clrXml = PptxColor.parseXmlDoc(
    '<root xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c1><a:srgbClr val="3366CC"><a:alpha val="50000"/></a:srgbClr></c1><c2><a:srgbClr val="000000"><a:tint val="50000"/></a:srgbClr></c2><c3><a:srgbClr val="FFFFFF"><a:shade val="50000"/></a:srgbClr></c3><c4><a:schemeClr val="accent1"><a:lumMod val="75000"/><a:lumOff val="10000"/><a:satMod val="80000"/></a:schemeClr></c4><c5><a:schemeClr val="phClr"/></c5><c6><a:prstClr val="gold"/></c6><c7><a:sysClr val="window" lastClr="AABBCC"/></c7></root>'
  )!;
  const cmap = PptxColor.DEFAULT_COLOR_MAP;
  assert.equal(
    PptxColor.resolveColorNode(PptxColor.directChild(clrXml, "c1"), theme, cmap),
    "rgba(51, 102, 204, 0.5)"
  );
  assert.equal(PptxColor.resolveColorNode(PptxColor.directChild(clrXml, "c2"), theme, cmap), "#808080");
  assert.equal(PptxColor.resolveColorNode(PptxColor.directChild(clrXml, "c3"), theme, cmap), "#808080");
  assert.match(
    PptxColor.resolveColorNode(PptxColor.directChild(clrXml, "c4"), theme, cmap) ?? "",
    /^#[0-9A-F]{6}$/
  );
  assert.equal(
    PptxColor.resolveColorNode(PptxColor.directChild(clrXml, "c5"), theme, cmap, "#FF00AA"),
    "#FF00AA"
  );
  assert.equal(PptxColor.resolveColorNode(PptxColor.directChild(clrXml, "c6"), theme, cmap), "#FFD700");
  assert.equal(PptxColor.resolveColorNode(PptxColor.directChild(clrXml, "c7"), theme, cmap), "#AABBCC");
  assert.equal(PptxColor.isColorDark("#102030"), true);
  assert.equal(PptxColor.isColorDark("#FAFAFA"), false);

  const ovrDoc = PptxColor.parseXmlDoc(
    '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:clrMapOvr><a:overrideClrMapping bg1="dk1" tx1="lt1"/></p:clrMapOvr></p:sld>'
  )!;
  const customMap = PptxColor.parseColorMapOverride(ovrDoc, PptxColor.parseColorMap(null, cmap));
  assert.equal(customMap.bg1, "dk1");

  const fillsDoc = PptxColor.parseXmlDoc(
    '<root xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><fNone><a:noFill/></fNone><fGrad><a:gradFill><a:gsLst><a:gs pos="100000"><a:srgbClr val="0000FF"/></a:gs><a:gs pos="0"><a:srgbClr val="FF0000"/></a:gs></a:gsLst><a:lin ang="5400000"/></a:gradFill></fGrad><fBlip><a:blipFill><a:blip r:embed="rIdImg"/></a:blipFill></fBlip><p:cSld><p:bg><p:bgPr><a:solidFill><a:schemeClr val="bg1"/></a:solidFill></p:bgPr></p:bg></p:cSld><spPr><a:ln w="25400"><a:solidFill><a:srgbClr val="223344"/></a:solidFill></a:ln></spPr><spPrNoLn/><style><a:lnRef idx="2"><a:schemeClr val="accent1"/></a:lnRef></style></root>'
  )!;
  assert.deepEqual(
    await PptxColor.resolveFill(
      PptxColor.directChild(fillsDoc, "fNone"),
      theme,
      customMap,
      rels,
      zip,
      budget
    ),
    { explicitNone: true }
  );
  assert.equal(
    (
      await PptxColor.resolveFill(
        PptxColor.directChild(fillsDoc, "fGrad"),
        theme,
        customMap,
        rels,
        zip,
        budget
      )
    ).fill,
    "linear-gradient(180deg, #FF0000 0%, #0000FF 100%)"
  );
  assert.equal(
    (
      await PptxColor.resolveFill(
        PptxColor.directChild(fillsDoc, "fBlip"),
        theme,
        customMap,
        rels,
        zip,
        budget
      )
    ).imageDataUrl,
    dataUrl
  );
  assert.equal(
    (
      await PptxColor.parseBackground(
        PptxColor.directChild(fillsDoc, "cSld"),
        theme,
        customMap,
        rels,
        zip,
        budget
      )
    ).background,
    "#102030"
  );
  assert.deepEqual(PptxColor.parseLineStyle(PptxColor.directChild(fillsDoc, "spPr"), null, theme, cmap), {
    borderColor: "#223344",
    borderWidthPt: 2,
  });
  assert.deepEqual(
    PptxColor.parseLineStyle(
      PptxColor.directChild(fillsDoc, "spPrNoLn"),
      PptxColor.directChild(fillsDoc, "style"),
      theme,
      cmap
    ),
    { borderColor: "#3366CC", borderWidthPt: 1 }
  );
});

// 6. apps/desktop/src/PptxTextStyle.ts
test("R4-P2-10 [PptxTextStyle]: alignment, group xfrm, placeholders, style inheritance, bullets, and tables", () => {
  const theme: PptxColor.ThemeInfo = {
    colors: { ...PptxColor.DEFAULT_THEME_COLORS, accent1: "#1E3A8A", lt2: "#E5E7EB" },
    majorFont: "PingFang SC, Inter",
    minorFont: "Noto Sans",
  };
  assert.equal(PptxText.parseAlign("ctr"), "center");
  assert.equal(PptxText.parseAlign("dist"), "justify");
  assert.equal(PptxText.parseAlign("bad"), undefined);
  assert.equal(PptxText.parseVAlign("ctr"), "middle");
  assert.equal(PptxText.parseVAlign("bad"), undefined);

  const xfrmDoc = PptxColor.parseXmlDoc(
    '<root xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><grp1><a:off x="100" y="200"/><a:ext cx="400" cy="200"/><a:chOff x="0" y="0"/><a:chExt cx="200" cy="100"/></grp1><child rot="5400000"><a:off x="50" y="25"/><a:ext cx="100" cy="50"/></child></root>'
  )!;
  const grp = PptxText.composeGroupTransform(PptxColor.directChild(xfrmDoc, "grp1"));
  assert.deepEqual(grp, { x: 100, y: 200, sx: 2, sy: 2 });
  const placed = PptxText.parseXfrm(PptxColor.directChild(xfrmDoc, "child"), 1000, 1000, grp);
  assert.deepEqual(placed.box, { x: 0.2, y: 0.25, w: 0.2, h: 0.1 });
  assert.equal(placed.rotation, 90);

  const phDoc = PptxColor.parseXmlDoc(
    '<root xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:ph type="ctrTitle"/><p:ph idx="2"/><a:bodyPr tIns="127000" lIns="254000"/><spE><a:prstGeom prst="ellipse"/></spE><spR><a:prstGeom prst="roundRect"/></spR><spL><a:prstGeom prst="straightConnector1"/></spL><spD><a:prstGeom prst="rect"/></spD></root>'
  )!;
  const [ph0, ph1] = PptxColor.directChildren(phDoc, "ph");
  const titleTpl: PptxText.PlaceholderTemplate = { levelStyles: new Map() };
  const bodyTpl: PptxText.PlaceholderTemplate = { levelStyles: new Map() };
  const phMap = new Map<string, PptxText.PlaceholderTemplate>([
    ["title:", titleTpl],
    ["body:2", bodyTpl],
  ]);
  assert.equal(PptxText.lookupPlaceholder(phMap, PptxText.getPlaceholderKey(ph0!)), titleTpl);
  assert.equal(PptxText.lookupPlaceholder(phMap, PptxText.getPlaceholderKey(ph1!)), bodyTpl);
  assert.deepEqual(PptxText.parsePaddingPt(PptxColor.directChild(phDoc, "bodyPr")), [10, 7.2, 3.6, 20]);
  assert.equal(PptxText.parseShapeKind(PptxColor.directChild(phDoc, "spE"), false), "ellipse");
  assert.equal(PptxText.parseShapeKind(PptxColor.directChild(phDoc, "spR"), false), "roundRect");
  assert.equal(PptxText.parseShapeKind(PptxColor.directChild(phDoc, "spL"), false), "line");
  assert.equal(PptxText.parseShapeKind(PptxColor.directChild(phDoc, "spD"), true), "line");

  const textDoc = PptxColor.parseXmlDoc(
    '<root xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><masterLst><a:defPPr algn="l"><a:defRPr sz="1600" b="0"><a:latin typeface="+mn-lt"/></a:defRPr></a:defPPr><a:lvl2pPr algn="r"><a:defRPr sz="1400" i="1"><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></a:defRPr></a:lvl2pPr></masterLst><a:txBody><a:p><a:pPr algn="ctr"><a:buAutoNum/><a:spcBef><a:spcPts val="600"/></a:spcBef><a:lnSpc><a:spcPct val="150000"/></a:lnSpc></a:pPr><a:r><a:rPr b="1" u="sng"/><a:t>First</a:t></a:r><a:br/><a:fld><a:rPr strike="sngStrike"/><a:t>Field</a:t></a:fld></a:p><a:p><a:pPr lvl="1"><a:buAutoNum/></a:pPr><a:r><a:t>Second</a:t></a:r></a:p><a:p><a:pPr><a:buChar char="–"/></a:pPr><a:r><a:t>Dash</a:t></a:r></a:p><a:p><a:r><a:t>   </a:t></a:r></a:p></a:txBody></root>'
  )!;
  const masterStyles = PptxText.parseListStyles(
    PptxColor.directChild(textDoc, "masterLst"),
    theme,
    PptxColor.DEFAULT_COLOR_MAP
  );
  const paras = PptxText.parseParagraphs(
    PptxColor.directChild(textDoc, "txBody"),
    theme,
    PptxColor.DEFAULT_COLOR_MAP,
    [masterStyles],
    undefined,
    18,
    "#111827"
  );
  assert.equal(paras.paragraphs.length, 3);
  assert.equal(paras.paragraphs[0]?.bullet, "1.");
  assert.equal(paras.paragraphs[0]?.runs[0]?.fontFamily, "Noto Sans");
  assert.equal(paras.paragraphs[0]?.runs[2]?.strike, true);
  assert.equal(paras.paragraphs[1]?.bullet, "2.");
  assert.equal(paras.paragraphs[1]?.runs[0]?.italic, true);
  assert.equal(paras.paragraphs[1]?.runs[0]?.color, "#1E3A8A");
  assert.equal(paras.paragraphs[2]?.bullet, "–");

  const tblDoc = PptxColor.parseXmlDoc(
    '<a:tbl xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:tblPr firstRow="1" bandRow="1"/><a:tblGrid><a:gridCol w="200"/><a:gridCol w="600"/></a:tblGrid><a:tr><a:tc gridSpan="2"><a:txBody><a:p><a:r><a:t>Header</a:t></a:r></a:p></a:txBody></a:tc><a:tc hMerge="1"><a:txBody><a:p><a:r><a:t/></a:r></a:p></a:txBody></a:tc></a:tr><a:tr><a:tc><a:txBody><a:p><a:r><a:t>Band</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>Dark</a:t></a:r></a:p></a:txBody><a:tcPr><a:solidFill><a:srgbClr val="111111"/></a:solidFill></a:tcPr></a:tc></a:tr></a:tbl>'
  )!;
  const tbl = PptxText.parseTable(tblDoc, theme, PptxColor.DEFAULT_COLOR_MAP, "#111827");
  assert.deepEqual(tbl.colWidths, [25, 75]);
  assert.equal(tbl.styledRows[0]?.length, 1);
  assert.equal(tbl.styledRows[0]?.[0]?.color, "#FFFFFF");
  assert.equal(tbl.styledRows[1]?.[0]?.fill, "#E5E7EB");
  assert.equal(tbl.styledRows[1]?.[1]?.color, "#FFFFFF");
});
