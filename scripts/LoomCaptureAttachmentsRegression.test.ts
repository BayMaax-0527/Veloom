import assert from "node:assert/strict";
import { link, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { Access, ReadSession } from "../apps/desktop/src/CoreAccess.js";
import type { CaptureOptions } from "../apps/desktop/src/CoreCaptureAttachments.js";
import { captureBinding, readCaptures } from "../apps/desktop/src/CoreCaptures.js";
import { visionRequest, visionText } from "../apps/desktop/src/CoreCaptureVision.js";
import { exportOrigin } from "../apps/desktop/src/CoreExportOrigins.js";
import { coreCompletion } from "../apps/desktop/src/CoreModel.js";
import type { HostJob } from "../apps/desktop/src/CoreReadSession.js";
import { collectLiteSources } from "../apps/desktop/src/LiteSources.js";
import { saveQuickInboxCapture } from "../apps/desktop/src/QuickInbox.js";
import { collectInboxForBackup, planInboxMerge } from "../apps/desktop/src/QuickInboxMigration.js";
import { commitInboxFiles } from "../apps/desktop/src/QuickInboxStorage.js";
import type { ReadIndex, ReadPage } from "../packages/context-loom/src/core/Contracts.js";
import { dayMs } from "../packages/context-loom/src/core/WindowAging.js";
import { LoomLiteDb } from "../packages/context-loom/src/lite/LoomLiteDb.js";
import { runLoom } from "../packages/context-loom/src/lite/LoomUnderstand.js";
import { GLOBAL_LOOM_ID } from "../packages/shared/src/LoomTypes.js";
import { generateDocxBuffer } from "../packages/shared/src/OfficeDeliverables.js";
import { isolatedRoot, noon, owner, samples } from "./fixtures/CoreSamples.js";

const projectId = GLOBAL_LOOM_ID;
const image = {
  fileName: "不可靠的名称.png",
  mimeType: "image/png",
  dataBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/axm2Y0AAAAASUVORK5CYII=",
};
const at = (age = 0) => new Date(Date.parse(noon) - age * dayMs);
async function scan(dataDir: string, options: CaptureOptions, known: ReadIndex = []) {
  const pages: ReadPage[] = [];
  const b = captureBinding("work", options.mode);
  for await (const page of readCaptures(
    b,
    dataDir,
    noon,
    new AbortController().signal,
    known,
    new Map(),
    new Map(),
    options
  ))
    pages.push(page);
  return {
    pages,
    items: pages.flatMap((p) => p.items),
    gaps: pages.flatMap((p) => p.gaps),
    reused: pages.flatMap((p) => p.unchanged ?? []),
  };
}

test("Capture text consent cannot read pixels; native results stay separate from owner promises and are reused", async (t) => {
  const dataDir = isolatedRoot(t);
  const saved = await saveQuickInboxCapture({
    dataDir,
    projectId,
    now: at(),
    input: { text: "记录完成", images: [image, image] },
  });
  await saveQuickInboxCapture({
    dataDir,
    projectId,
    now: at(),
    input: { domainScope: "personal", images: [image] },
  });
  let calls = 0;
  const options: CaptureOptions = {
    local: async () => {
      calls++;
      return { text: "我答应下周公开名册。", partial: false };
    },
    visual: async () => assert.fail("readable screenshot sent externally"),
  };
  const limited = await scan(dataDir, options);
  assert.deepEqual(
    limited.items.map((i) => i.text),
    ["记录完成"]
  );
  assert.ok(limited.gaps.length);
  assert.equal(calls, 0);
  options.mode = "vision";
  const full = await scan(dataDir, options);
  assert.equal(calls, 1);
  assert.equal(full.items.length, 2);
  assert.deepEqual(full.gaps, []);
  assert.doesNotMatch(JSON.stringify(full), /不可靠的名称|iVBOR|assets\//);
  const known = full.items.map(({ object, version, stamp }) => ({ object, version, stamp, id: object }));
  assert.equal((await scan(dataDir, options, known)).reused.length, 2);
  assert.equal(calls, 1);
  await link(join(dataDir, saved.receipt.imagePaths[0]), join(dataDir, "other.png"));
  const changed = await scan(dataDir, options, known);
  assert.equal(changed.reused.length, 1);
  assert.ok(changed.gaps.length);
  assert.equal(calls, 1);
});

test("Capture visual fallback requires explicit permission, a low-confidence local read, and a complete transcription", async (t) => {
  const dataDir = isolatedRoot(t);
  await saveQuickInboxCapture({ dataDir, projectId, now: at(), input: { images: [image] } });
  let calls = 0;
  const options: CaptureOptions = {
    mode: "local",
    local: async () => ({ text: "", partial: true, preview: "/9j/aaaa" }),
    visual: async (jpeg) => {
      calls++;
      assert.equal(jpeg, "/9j/aaaa");
      return "已读图";
    },
  };
  assert.equal((await scan(dataDir, options)).items.length, 0);
  assert.equal(calls, 0);
  options.mode = "vision";
  const enhanced = await scan(dataDir, options);
  assert.equal(enhanced.items[0].text, "已读图");
  assert.equal(calls, 1);
  options.visual = async () => {
    throw new Error("budget limit");
  };
  const failed = await scan(dataDir, options);
  assert.equal(failed.items.length, 0);
  assert.ok(failed.gaps.length);
  assert.throws(() => visionText({ reported: "mock", text: '{"text":"推测","complete":false}' }));
  assert.throws(() =>
    visionText({ reported: "mock", text: '{"text":"推测","complete":true}', rejected: "unsupported" })
  );
  const request = visionRequest("capture:work");
  const response = await coreCompletion(
    {
      id: "offline",
      name: "test",
      models: ["test"],
      defaultModel: "test",
      enabled: true,
      protocol: "openai-compatible",
      baseUrl: "https://mock.example.test",
      headers: {},
      apiKey: "",
    },
    "test",
    request,
    new AbortController().signal,
    async (_, init) => {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.messages[1].content[1].image_url.url, "data:image/jpeg;base64,/9j/aaaa");
      assert.equal(body.tools, undefined);
      assert.equal(body.model, "test");
      return Response.json({
        model: "test",
        choices: [{ finish_reason: "stop", message: { content: '{"text":"结果","complete":true}' } }],
      });
    },
    undefined,
    null,
    "/9j/aaaa"
  );
  assert.equal(visionText(response), "结果");
});

test("Capture dropped text and Office files use verified snapshots, not live Markdown paths, even after restore", async (t) => {
  const dataDir = isolatedRoot(t),
    externalDir = isolatedRoot(t),
    restored = isolatedRoot(t);
  const txt = join(externalDir, "不能按文件名判断.md"),
    doc = join(externalDir, "不能按文件名判断.docx");
  await writeFile(txt, "旧内容");
  await writeFile(doc, await generateDocxBuffer({ title: "印刷", markdown: "会议安排在周四" }));
  const fingerprint = exportOrigin(await stat(txt));
  const saved = await saveQuickInboxCapture({
    dataDir,
    projectId,
    now: at(),
    input: { files: [{ path: txt }, { path: doc }] },
  });
  await writeFile(txt, "从未选择过的新内容");
  let result = await scan(dataDir, { mode: "local" });
  assert.ok(result.items.some((i) => i.text === "旧内容"));
  assert.ok(result.items.some((i) => i.text.includes("会议安排在周四")));
  assert.doesNotMatch(JSON.stringify(result), /不能按文件名判断|从未选择|inbox\/|assets\//);
  result = await scan(dataDir, { mode: "local", exportOrigins: new Set([fingerprint]) });
  assert.ok(result.gaps.length);
  assert.ok(!result.items.some((i) => i.text === "旧内容"));
  const archive = new Map();
  collectInboxForBackup(dataDir, archive);
  await commitInboxFiles(planInboxMerge(restored, archive).changes);
  assert.equal((await scan(restored, { mode: "local" })).items.length, 2);
  const raw = saved.result.rawFilePath!;
  const body = await readFile(raw, "utf8");
  await writeFile(raw, body.replace(/ · 已留存附件快照：.*/g, ""));
  result = await scan(dataDir, { mode: "local" });
  assert.ok(result.gaps.length);
  assert.equal(result.items.length, 0);
});

test("Capture clearing bounds precede image decoding, and old days are caught up in bounded order", async (t) => {
  const dataDir = isolatedRoot(t);
  for (const age of [60, 54, 48, 42, 39, 36, 2]) {
    await saveQuickInboxCapture({
      dataDir,
      projectId,
      now: at(age),
      input: { text: String(age), ...(age === 60 ? { images: [image] } : {}) },
    });
  }
  const options: CaptureOptions = { mode: "vision", local: async () => assert.fail("cleared pixels") };
  const known: ReadIndex = [];
  known.capture = { cleared: at(58).getTime(), through: at(58).getTime() };
  const first = await scan(dataDir, options, structuredClone(known));
  assert.deepEqual(
    first.items.map((o) => o.text),
    ["2", "54", "48", "42", "39"]
  );
  assert.equal(first.gaps.length, 0);
  known.capture.through = first.pages.at(-1)!.captureThrough!;
  assert.deepEqual(
    (await scan(dataDir, options, known)).items.map((o) => o.text),
    ["2", "36"]
  );
});

test("Capture old records retain their real date through ingestion and memory writing; no repeated import", async (t) => {
  const now = Date.parse(noon);
  t.mock.method(Date, "now", () => now);
  const dataDir = isolatedRoot(t);
  const b = captureBinding("work");
  const store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  await saveQuickInboxCapture({ dataDir, projectId, now: at(45), input: { text: samples.role } });

  const access = {
    enabled: true,
    auth: { revision: 1, engine: "test", selection: { ...owner, captures: true }, bindings: [b] },
    options: { projects: [], chats: [] },
  } as unknown as Access;
  const makeSession = () => {
    const controller = new AbortController();
    const streams = new Map<string, AsyncIterator<ReadPage>>();
    return {
      token: "capture-test",
      access,
      controller,
      async handle(job: HostJob) {
        const q = job.query;
        if (q.kind === "check") return;
        if (q.kind === "release") {
          const it = streams.get(q.source);
          streams.delete(q.source);
          await it?.return?.(undefined);
          return;
        }
        if (q.kind === "pull") {
          let it = streams.get(q.binding.source);
          if (!it) {
            it = readCaptures(q.binding, dataDir, q.until, controller.signal, q.known ?? [])[
              Symbol.asyncIterator
            ]();
            streams.set(q.binding.source, it);
          }
          const next = await it.next();
          if (next.done) {
            streams.delete(q.binding.source);
            return null;
          }
          if (!next.value.next) {
            streams.delete(q.binding.source);
            await it.return?.(undefined);
          }
          return next.value;
        }
        return undefined;
      },
    } as unknown as ReadSession;
  };

  let inferCalls = 0;
  const seenAt: number[] = [];
  const runOnce = async () => {
    const collected = await collectLiteSources(store, makeSession());
    assert.deepEqual(collected.gaps, []);
    const result = await runLoom(store, {
      now,
      owner: owner.name,
      role: owner.role,
      rules: owner.rules,
      infer: async (req) => {
        inferCalls += 1;
        const materials = JSON.parse(req.input).context.materials as Array<{
          id: string;
          at?: string;
          text: string;
        }>;
        for (const m of materials) if (m.at) seenAt.push(Date.parse(m.at));
        return JSON.stringify({
          memoryOps: [
            {
              factKind: "decision",
              topicKey: "北辰试点负责人",
              narrative: "张总负责项目",
              citations: [{ originalId: materials[0]!.id, quote: "张总负责项目" }],
            },
          ],
          workOps: [],
        });
      },
    });
    assert.deepEqual(result.issues, []);
    return collected;
  };

  const first = await runOnce();
  assert.equal(first.added, 1);
  assert.equal(inferCalls, 1);
  const stored = store.db
    .prepare("SELECT original_id, occurred_at, raw_text, ingest_status FROM originals WHERE active=1")
    .all() as Array<{ original_id: string; occurred_at: number; raw_text: string; ingest_status: string }>;
  assert.equal(stored.length, 1);
  assert.equal(stored[0]!.occurred_at, at(45).getTime());
  assert.ok(stored[0]!.raw_text.includes("张总"));
  assert.equal(stored[0]!.ingest_status, "processed");
  const facts = store.db
    .prepare("SELECT narrative, citations_json FROM narrative_facts WHERE recorded_until IS NULL")
    .all() as Array<{ narrative: string; citations_json: string }>;
  assert.ok(
    facts.some((f) => f.narrative.includes("张总") && f.citations_json.includes(stored[0]!.original_id))
  );
  assert.ok(seenAt.includes(at(45).getTime()));

  const second = await runOnce();
  assert.equal(second.added, 0);
  assert.equal(inferCalls, 1);
});
