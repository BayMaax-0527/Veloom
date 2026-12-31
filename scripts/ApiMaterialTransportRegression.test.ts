import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { ApiMaterials } from "../packages/acp-gateway/src/ApiMaterials.js";
import {
  type ApiMaterialImage,
  type ApiMaterialProgress,
  ExternalMcpBridge,
  type RunApiTurnOptions,
  runApiTurn,
} from "../packages/acp-gateway/src/Index.js";
import type { ApiProtocol } from "../packages/shared/src/Types.js";

const reader = "veloom_read_document";
const base = { sourceId: "contract", revision: "rev7" };
const text = "正文".repeat(8600) + "📌END_UNIQUE";
function png(red: number) {
  function chunk(type: string, data: Buffer) {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const content = Buffer.concat([Buffer.from(type), data]);
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc32(content));
    return Buffer.concat([length, content, checksum]);
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.from("00000001000000010802000000", "hex")),
    chunk("IDAT", deflateSync(Buffer.from([0, red, 128, 0]))),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}
const images: ApiMaterialImage[] = Array.from({ length: 11 }, (_, i) => ({
  ...base,
  label: "Contract",
  source: "document",
  imageId: `figure_${i + 1}`,
  imageNumber: i + 1,
  page: i + 2,
  mimeType: "image/png",
  dataBase64: png((i + 1) * 20),
}));
const protocols = ["openai-compatible", "gemini"] as const;
const options = (protocol: ApiProtocol): RunApiTurnOptions => ({
  profile: {
    id: protocol,
    name: protocol,
    protocol,
    baseUrl: "https://fixture.invalid",
    apiKey: "",
    models: ["m"],
    defaultModel: "m",
    enabled: true,
  },
  systemPrompt: "preserve system",
  modelId: null,
  thoughtLevel: null,
  messages: [{ role: "user", content: "Keep instructions", materials: [{ ...base, text }], images }],
  maxRetries: 0,
});
function events(...frames: object[]) {
  return new Response(frames.map((frame) => "data: " + JSON.stringify(frame) + "\n\n").join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}
function answer(protocol: ApiProtocol, value: string) {
  if (protocol === "gemini")
    return events({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: value }] } }] });
  return Response.json({ choices: [{ message: { content: value }, finish_reason: "stop" }] });
}
function calls(protocol: ApiProtocol, names: string[]) {
  if (protocol === "gemini")
    return events({
      candidates: [
        {
          finishReason: "STOP",
          content: {
            parts: names.map((name, index) => ({
              functionCall: { id: "tc" + index, name, args: { path: "a.pdf" } },
            })),
          },
        },
      ],
    });
  return Response.json({
    choices: [
      {
        message: {
          tool_calls: names.map((name, index) => ({
            id: "tc" + index,
            function: { name, arguments: '{"path":"a.pdf"}' },
          })),
        },
        finish_reason: "tool_calls",
      },
    ],
  });
}
function digest(bytes: string) {
  return createHash("sha256").update(Buffer.from(bytes, "base64")).digest("hex");
}
function sentImages(body: string) {
  const hashes: string[] = [];
  JSON.parse(body, (_, value) => {
    if (value?.type === "image_url") hashes.push(digest(value.image_url.url.split(",")[1]));
    if (value?.type === "image") hashes.push(digest(value.source.data));
    if (value?.inline_data || value?.inlineData)
      hashes.push(digest((value.inline_data ?? value.inlineData).data));
    return value;
  });
  return hashes;
}
const tools = [
  {
    name: reader,
    description: "read",
    inputSchema: { type: "object", properties: { path: { type: "string" } } },
  },
];

for (const protocol of protocols) {
  test(protocol + " preserves all text and visual bytes in mixed source order", async () => {
    const opts = options(protocol);
    const mixed = [
      images[10],
      { ...images[0], source: "user" as const, sourceId: "paste" },
      ...images.slice(0, -1),
    ];
    opts.messages[0].images = mixed;
    const progress: ApiMaterialProgress[] = [];
    await runApiTurn({
      ...opts,
      callbacks: { onMaterialProgress: (p) => progress.push(p) },
      fetchImpl: async (_, init) => {
        assert.equal(progress.length, 0);
        const body = String(init?.body);
        assert.ok(body.includes(text));
        assert.deepEqual(
          sentImages(body),
          mixed.map((img) => digest(img.dataBase64))
        );
        for (const item of mixed) {
          assert.ok(body.includes(item.imageId!));
          assert.ok(body.includes(item.sourceId!));
        }
        return answer(protocol, "done");
      },
    });
    assert.equal(progress.length, 2);
    assert.ok(progress.every((p) => p.complete));
    assert.equal(progress[0].delivered.length, 12);
  });

  test(
    protocol +
      " parallel tool calls return visual data after the correct call without exposing base64 previews",
    async () => {
      let attempts = 0;
      const receipts: ApiMaterialProgress[] = [];
      const previews: string[] = [];
      await runApiTurn({
        ...options(protocol),
        messages: [{ role: "user", content: "Read" }],
        tools,
        executeTool: async (_, args) => {
          assert.equal(args.path, "a.pdf");
          return {
            outputText: JSON.stringify({ ...base, text: "section", complete: true }),
            images: [images[10]],
          };
        },
        callbacks: {
          onMaterialProgress: (p) => receipts.push(p),
          onToolCallUpdate: (u) => previews.push(u.outputPreview ?? ""),
        },
        fetchImpl: async (_, init) => {
          if (!attempts++) return calls(protocol, [reader, reader]);
          assert.equal(receipts.length, 0);
          const body = String(init?.body);
          assert.deepEqual(sentImages(body), [digest(images[10].dataBase64), digest(images[10].dataBase64)]);
          const data = JSON.parse(body);
          if (protocol === "openai-compatible") {
            assert.deepEqual(
              data.messages.slice(-3).map((m: { role: string }) => m.role),
              ["tool", "tool", "user"]
            );
            assert.ok(data.messages.at(-1).content.some((p: { text?: string }) => p.text?.includes("tc1")));
          } else {
            const results = data.contents.at(-1).parts;
            assert.equal(results[1].functionResponse.id, "tc1");
            assert.ok(results.at(-1).inline_data);
          }
          return answer(protocol, "done");
        },
      });
      assert.equal(attempts, 2);
      assert.deepEqual(
        receipts.map((r) => r.toolCallId),
        ["tc0", "tc1"]
      );
      assert.ok(previews.every((p) => !p.includes(images[10].dataBase64)));
    }
  );

  test(
    protocol + " capacity rejection permits last image and tail first, then covers all without replay",
    async () => {
      const progress: ApiMaterialProgress[] = [];
      let attempts = 0,
        reply = "";
      const delivered: string[] = [];
      await runApiTurn({
        ...options(protocol),
        maxToolRounds: 20,
        callbacks: { onTextDelta: (t) => (reply += t), onMaterialProgress: (p) => progress.push(p) },
        fetchImpl: async (_, init) => {
          attempts++;
          const body = String(init?.body);
          assert.ok(body.includes("Keep instructions"));
          const hashes = sentImages(body);
          if (hashes.length > 3)
            return Response.json({ error: { message: "too many images" } }, { status: 400 });
          if (attempts === 2) {
            assert.equal(progress.length, 0);
            assert.ok(body.includes("veloomRead"));
            return answer(
              protocol,
              JSON.stringify({
                veloomRead: {
                  ref: 1,
                  offset: text.length - 10,
                  end: text.length,
                  imageNumbers: [11],
                  all: true,
                },
              })
            );
          }
          if (attempts === 3) {
            assert.ok(body.includes("END_UNIQUE"));
            assert.deepEqual(hashes, [digest(images[10].dataBase64)]);
          }
          delivered.push(...hashes);
          return answer(protocol, "ok");
        },
      });
      assert.equal(reply, "ok");
      assert.deepEqual(
        delivered,
        [images[10], ...images.slice(0, -1)].map((img) => digest(img.dataBase64))
      );
      assert.equal(progress.at(-1)?.complete, true);
      assert.equal(progress.at(-1)?.delivered[0], `text[0,${text.length})`);
    }
  );
}

test("Gemini 3 uses native functionResponse image parts and original IDs", async () => {
  let sent = 0;
  await runApiTurn({
    ...options("gemini"),
    modelId: "gemini-3-pro",
    messages: [{ role: "user", content: "read" }],
    tools,
    executeTool: async () => ({ outputText: "result", images: [images[2]] }),
    fetchImpl: async (_, init) => {
      if (!sent++) return calls("gemini", [reader]);
      const result = JSON.parse(String(init?.body)).contents.at(-1).parts[0].functionResponse;
      assert.equal(result.id, "tc0");
      assert.equal(result.parts[0].inlineData.data, images[2].dataBase64);
      return answer("gemini", "done");
    },
  });
});

test("HTTP 413 after tool dispatch never reexecutes completed actions, accepts the requested tool tail", async () => {
  let count = 0,
    executed = 0;
  const progress: ApiMaterialProgress[] = [];
  await runApiTurn({
    ...options("openai-compatible"),
    messages: [{ role: "user", content: "read" }],
    tools,
    callbacks: { onMaterialProgress: (p) => progress.push(p) },
    executeTool: async () => {
      executed++;
      return { outputText: JSON.stringify({ ...base, text, complete: true }) };
    },
    fetchImpl: async (_, init) => {
      count++;
      if (count === 1) return calls("openai-compatible", [reader]);
      const body = String(init?.body);
      assert.equal(executed, 1);
      if (count === 2) return new Response("over capacity", { status: 413 });
      if (count === 3) {
        assert.equal(progress.length, 0);
        assert.ok(!body.includes("END_UNIQUE"));
        return answer(
          "openai-compatible",
          JSON.stringify({ veloomRead: { ref: 1, offset: text.length - 10 } })
        );
      }
      assert.ok(body.includes("END_UNIQUE"));
      assert.equal(JSON.parse(JSON.parse(body).messages.at(-1).content).complete, false);
      return answer("openai-compatible", "verified");
    },
  });
  assert.equal(count, 4);
  assert.equal(progress.at(-1)?.complete, false);
  assert.equal(progress.at(-1)?.revision, base.revision);
});

test("non-tool endpoint uses only the advertised document reader and reports inaccessible images", async () => {
  let count = 0,
    executed = 0,
    reply = "";
  await runApiTurn({
    ...options("openai-compatible"),
    modelId: "deepseek-chat",
    messages: [{ role: "user", content: "read" }],
    tools,
    callbacks: { onTextDelta: (t) => (reply += t) },
    executeTool: async (name, args) => {
      executed++;
      assert.equal(name, reader);
      assert.equal(args.path, "a.pdf");
      return { outputText: "section", images: [images[1]] };
    },
    fetchImpl: async (_, init) => {
      count++;
      const body = String(init?.body);
      if (count === 1)
        return Response.json({ error: { message: "tools are not supported" } }, { status: 400 });
      assert.equal(JSON.parse(body).tools, undefined);
      if (count === 2) return answer("openai-compatible", '{"veloomDocument":{"path":"a.pdf"}}');
      assert.ok(body.includes("section"));
      assert.ok(!body.includes(images[1].dataBase64));
      return answer("openai-compatible", "section");
    },
  });
  assert.equal(executed, 1);
  assert.match(reply, /纯文本模型/);
  assert.doesNotMatch(reply, /veloomDocument/);
});

test("rejected request and interrupted streams never count as delivered", async () => {
  const receipts: ApiMaterialProgress[] = [];
  await assert.rejects(
    runApiTurn({
      ...options("openai-compatible"),
      callbacks: { onMaterialProgress: (p) => receipts.push(p) },
      fetchImpl: async () => events({ choices: [{ delta: { content: "partial" } }] }),
    }),
    /提前结束/
  );
  assert.equal(receipts.length, 0);
});

test("external MCP content preserves text tails, original image IDs and ignores unsafe URLs", async () => {
  const bridge = new ExternalMcpBridge();
  const { routes } = bridge as unknown as { routes: Map<string, unknown> };
  routes.set("pictures", {
    originalToolName: "report",
    client: {
      callTool: async () => ({
        content: [
          { type: "text", text: "M".repeat(25_001) + "LAST" },
          ...images.map((img) => ({ type: "image", data: img.dataBase64, mimeType: img.mimeType })),
          { type: "image", mimeType: "image/png", url: "https://untrusted.invalid" },
        ],
      }),
    },
  });
  const result = await bridge.callTool("pictures", {});
  assert.ok(result.outputText.includes("LAST"));
  assert.ok(!result.outputText.includes("untrusted.invalid"));
  assert.ok(!result.outputText.includes(images[0].dataBase64));
  assert.deepEqual(
    result.images?.map((i) => i.dataBase64),
    images.map((i) => i.dataBase64)
  );
  assert.equal(new Set(result.images?.map((i) => i.imageId)).size, 11);
});

test("reader gaps are never upgraded to complete by successful HTTP delivery", async () => {
  let sent = 0;
  const progress: ApiMaterialProgress[] = [];
  await runApiTurn({
    ...options("openai-compatible"),
    messages: [{ role: "user", content: "read" }],
    tools,
    callbacks: { onMaterialProgress: (p) => progress.push(p) },
    executeTool: async () => ({
      outputText: JSON.stringify({
        ...base,
        text: "page one",
        requested: ["page 1-3"],
        delivered: ["page 1"],
        remaining: ["page 2"],
        unavailable: ["page 3"],
        complete: false,
      }),
    }),
    fetchImpl: async () =>
      sent++ ? answer("openai-compatible", "done") : calls("openai-compatible", [reader]),
  });
  assert.equal(progress.length, 1);
  assert.equal(progress[0].complete, false);
  assert.deepEqual(progress[0].remaining, ["page 2"]);
  assert.deepEqual(progress[0].unavailable, ["page 3"]);
  assert.ok(progress[0].delivered.includes("page 1"));
});

test("draft warnings stay with their source until a complete reread of the same selection arrives", () => {
  const progress: ApiMaterialProgress[] = [];
  const materials = new ApiMaterials(
    { callbacks: { onMaterialProgress: (p) => progress.push(p) } },
    "gpt-4o"
  );
  const doc = {
    ...base,
    path: "/project/drafts/月报.xlsx",
    text: "totals",
    offset: 0,
    requested: ["all sheets"],
    complete: true,
    unavailable: [] as string[],
  };
  function read(id: string, data: Partial<typeof doc>) {
    materials.tool(id, reader, { outputText: JSON.stringify({ ...doc, ...data }) })();
  }
  const draft = { unavailable: ["汇总!C3: 公式无缓存值"], complete: false };
  read("draft", draft);
  read("different-file", {
    ...draft,
    sourceId: "different",
    path: "/other/月报.xlsx",
    unavailable: ["old book"],
  });
  materials.accept();
  read("another-sheet", { requested: ["detail"] });
  read("partial", { offset: 50 });
  materials.accept();
  read("corrected", { revision: "rev8" });
  assert.deepEqual(materials.unavailable, [
    "读取《月报.xlsx》时",
    ...draft.unavailable,
    "读取《月报.xlsx》时",
    "old book",
  ]);
  materials.accept();
  assert.deepEqual(materials.unavailable, ["读取《月报.xlsx》时", "old book"]);
  assert.deepEqual(progress[0].unavailable, draft.unavailable);
  assert.equal(progress[0].complete, false);
});

test("a repeated read after an acknowledged round stops without running it twice", async () => {
  let sent = 0,
    executed = 0,
    reply = "";
  await runApiTurn({
    ...options("openai-compatible"),
    messages: [{ role: "user", content: "read" }],
    tools,
    callbacks: { onTextDelta: (t) => (reply += t) },
    executeTool: async () => {
      executed++;
      return { outputText: "one" };
    },
    fetchImpl: async () => {
      if (++sent <= 2) return calls("openai-compatible", [reader]);
      return answer("openai-compatible", "one");
    },
  });
  assert.equal(sent, 3);
  assert.equal(executed, 1);
  assert.match(reply, /已停止重复读取/);
});

test("budget exhaustion retains partial text and unacknowledged ranges", async () => {
  let sent = 0,
    reply = "";
  const receipts: ApiMaterialProgress[] = [];
  await runApiTurn({
    ...options("openai-compatible"),
    maxToolRounds: 1,
    callbacks: { onTextDelta: (t) => (reply += t), onMaterialProgress: (p) => receipts.push(p) },
    fetchImpl: async () => {
      if (++sent === 1)
        return Response.json(
          { error: { code: "context_length_exceeded", message: "bad input" } },
          { status: 400 }
        );
      if (sent === 2)
        return answer("openai-compatible", '{"veloomRead":{"ref":1,"offset":0,"end":12,"all":true}}');
      return answer("openai-compatible", "partial answer");
    },
  });
  assert.equal(sent, 3);
  assert.match(reply, /partial answer/);
  assert.match(reply, /工具轮次已用完/);
  assert.equal(receipts.at(-1)?.complete, false);
  assert.ok(receipts.at(-1)?.remaining.includes("figure_11"));
});

test("an endpoint accepting one image per request reaches every image without an implicit material round cap", async () => {
  const delivered: string[] = [];
  let reply = "";
  await runApiTurn({
    ...options("openai-compatible"),
    toolDispatchBudget: 1,
    messages: [{ role: "user", content: "check all", images }],
    callbacks: { onTextDelta: (t) => (reply += t) },
    fetchImpl: async (_, init) => {
      const hashes = sentImages(String(init?.body));
      if (hashes.length > 1)
        return Response.json({ error: { message: "only one image allowed" } }, { status: 400 });
      if (!hashes.length) return answer("openai-compatible", '{"veloomRead":{"ref":1,"all":true}}');
      delivered.push(...hashes);
      return answer("openai-compatible", "checked");
    },
  });
  assert.equal(reply, "checked");
  assert.deepEqual(
    delivered,
    images.map((i) => digest(i.dataBase64))
  );
});

test("context overflow bisects only the failed text range and never breaks surrogate pairs", async () => {
  const body = "0123456789📌".repeat(1000) + "📌📌📌END";
  const accepted: string[] = [];
  let reply = "";
  await runApiTurn({
    ...options("openai-compatible"),
    messages: [{ role: "user", content: "review", materials: [{ ...base, text: body }] }],
    callbacks: { onTextDelta: (t) => (reply += t) },
    fetchImpl: async (_, init) => {
      const message: string = JSON.parse(String(init?.body)).messages.at(-1).content;
      if (!message.includes("veloomRead"))
        return Response.json({ error: "maximum context length exceeded" }, { status: 400 });
      const segment = message.split("\n").find((t) => /^[0-9📌]/u.test(t));
      if (!segment) return answer("openai-compatible", '{"veloomRead":{"ref":1,"all":true}}');
      if (segment.length > 999)
        return Response.json({ error: "maximum context length exceeded" }, { status: 400 });
      assert.equal(Buffer.from(segment).toString("utf8"), segment);
      accepted.push(segment);
      return answer("openai-compatible", "summarized");
    },
  });
  assert.equal(accepted.join(""), body);
  assert.equal(reply, "summarized");
});

test("overflow after vision delivery removes prior bytes without re-dispatching a write", async () => {
  let requests = 0,
    writes = 0;
  const progress: ApiMaterialProgress[] = [];
  await runApiTurn({
    ...options("openai-compatible"),
    tools: [{ ...tools[0], name: "save_report" }],
    callbacks: { onMaterialProgress: (p) => progress.push(p) },
    executeTool: async () => {
      writes++;
      return { outputText: "receipt 123" };
    },
    fetchImpl: async (_, init) => {
      requests++;
      if (requests === 1) return calls("openai-compatible", ["save_report"]);
      if (requests === 2) return Response.json({ error: "context_length_exceeded" }, { status: 400 });
      const body = String(init?.body);
      assert.equal(sentImages(body).length, 0);
      assert.ok(body.includes("previouslyDelivered"));
      assert.ok(body.includes("receipt 123"));
      assert.ok(body.includes("Keep instructions"));
      return answer("openai-compatible", "done");
    },
  });
  assert.equal(writes, 1);
  assert.equal(requests, 3);
  assert.equal(progress.length, 1);
  assert.equal(progress[0].complete, true);
});

test("segmented material recovery preserves plain non-document tool receipts", async () => {
  let requests = 0;
  await runApiTurn({
    ...options("openai-compatible"),
    messages: [{ role: "user", content: "check and read" }],
    tools: [...tools, { ...tools[0], name: "check_status" }],
    executeTool: async (name) =>
      name === "check_status"
        ? { outputText: "STATUS_RECEIPT_OK_42" }
        : { outputText: JSON.stringify({ ...base, text, complete: true }) },
    fetchImpl: async (_, init) => {
      requests++;
      const body = String(init?.body);
      if (requests === 1) return calls("openai-compatible", ["check_status", reader]);
      if (requests === 2) return new Response("over capacity", { status: 413 });
      assert.ok(body.includes("STATUS_RECEIPT_OK_42"), "Plain tool receipt must survive segmented clear()");
      if (requests === 3) {
        return answer("openai-compatible", '{"veloomRead":{"ref":2,"offset":0,"end":20}}');
      }
      return answer("openai-compatible", "all good");
    },
  });
  assert.equal(requests, 4);
});
