import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import {
  assemblePromptContentBlocks,
  generateApiAutoSessionTitle,
  runApiAutoSessionTitleTask,
  sanitizeAutoSessionTitle,
  sanitizeFallbackSessionTitle,
} from "../apps/desktop/src/SessionAutoTitle.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import type { ApiProviderProfile, SessionRecord } from "../packages/shared/src/Types.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function trashPath(target: string): Promise<void> {
  try {
    await moveToSystemTrash(target);
  } catch {
    // fallback ignore in non-mac CI
  }
}

const SAMPLE_API_PROFILE: ApiProviderProfile = {
  id: "test-openai",
  name: "Test OpenAI",
  protocol: "openai-compatible",
  baseUrl: "https://api.example.test/v1",
  apiKey: "sk-test",
  models: ["gpt-4.1-mini"],
  defaultModel: "gpt-4.1-mini",
  enabled: true,
};

function makeOpenAiSseFetch(
  replyText: string,
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
): typeof fetch {
  return (async () => {
    const chunks = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: replyText } }] })}\n\n`,
      ...(usage ? [`data: ${JSON.stringify({ choices: [], usage })}\n\n`] : []),
      `data: [DONE]\n\n`,
    ];
    const body = new ReadableStream({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(new TextEncoder().encode(chunk));
        }
        controller.close();
      },
    });
    return new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof fetch;
}

test("sanitizeAutoSessionTitle blocks Veloom XML tags and custom instruction leaks while cleaning valid titles", () => {
  const customInstructions = "回复始终使用简体中文，结论先行，不要废话。";

  // Exact failure mode reported from Codex ACP session_info_update
  assert.equal(
    sanitizeAutoSessionTitle("<veloom_user_instructions> 回复始终使用简体中文，结论", { customInstructions }),
    null
  );
  // Verbatim custom instruction leak even without XML wrapper
  assert.equal(sanitizeAutoSessionTitle("回复始终使用简体中文，结论先行", { customInstructions }), null);
  // Trailing injected XML suffix after real user prompt
  assert.equal(
    sanitizeAutoSessionTitle("测试 <veloom_user_instructions> 回复始终使用简体中文", { customInstructions }),
    "测试"
  );
  // Wrapper & prefix cleanup on genuine LLM titles
  assert.equal(
    sanitizeAutoSessionTitle("标题：「Q3 人才盘点校准方案」。\n补充说明行", { customInstructions }),
    "Q3 人才盘点校准方案"
  );
  assert.equal(
    sanitizeAutoSessionTitle('# "组织架构调整汇报提纲"', { customInstructions }),
    "组织架构调整汇报提纲"
  );
  // Default / empty titles are rejected
  assert.equal(sanitizeAutoSessionTitle("新对话", { customInstructions }), null);
  assert.equal(sanitizeAutoSessionTitle("   ", { customInstructions }), null);
});

test("sanitizeFallbackSessionTitle extracts clean first line and strips XML wrappers", () => {
  assert.equal(
    sanitizeFallbackSessionTitle(
      "<veloom_user_instructions>\n规则\n</veloom_user_instructions>\n帮我检查工资表公式\n第二行细节"
    ),
    "帮我检查工资表公式"
  );
  assert.equal(sanitizeFallbackSessionTitle("<veloom_user_instructions> 只有标签"), "新对话");
});

test("assemblePromptContentBlocks places user prompt in block 0 ahead of Veloom XML injections", () => {
  const blocks = assemblePromptContentBlocks({
    text: "测试",
    loomInjection: "<veloom_user_instructions>\n回复始终使用简体中文，结论先行\n</veloom_user_instructions>",
    handoff: "<veloom_conversation_handoff>\n历史摘要\n</veloom_conversation_handoff>",
    refLines: ['<veloom_pasted_text name="片段">\n参考段落\n</veloom_pasted_text>'],
  });

  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].type, "text");
  assert.equal((blocks[0] as { type: "text"; text: string }).text, "测试");
  assert.equal(blocks[1].type, "text");
  const trailer = (blocks[1] as { type: "text"; text: string }).text;
  assert.match(trailer, /<veloom_referenced_context>/);
  assert.match(trailer, /<veloom_conversation_handoff>/);
  assert.match(trailer, /<veloom_user_instructions>/);
});

test("Database.updateSessionTitleIfDefault renames default session once and returns updated record", async () => {
  const dir = makeTempDir("veloom-db-title-");
  try {
    mkdirSync(dir, { recursive: true });
    const db = new VeloomDatabase(join(dir, "veloom.sqlite"));
    try {
      const proj = db.upsertProject("测试", dir);
      const sess = db.createSession(proj.id, "codex", "新对话");
      const first = db.updateSessionTitleIfDefault(sess.id, "测试\n附加说明");
      assert.ok(first);
      assert.equal(first.title, "测试");

      // Second call must not overwrite already-titled session
      const second = db.updateSessionTitleIfDefault(sess.id, "另一条消息");
      assert.equal(second, null);
      assert.equal(db.getSession(sess.id)?.title, "测试");
    } finally {
      db.close();
    }
  } finally {
    await trashPath(dir);
  }
});

test("API auto session title generates concise title, emits session_updated, and respects concurrent manual rename", async () => {
  const dir = makeTempDir("veloom-api-autotitle-");
  try {
    const db = new VeloomDatabase(join(dir, "veloom.sqlite"));
    try {
      const proj = db.upsertProject("测试", dir);
      const sess = db.createSession(proj.id, "api:test-openai", "新对话");
      db.updateSessionTitleIfDefault(sess.id, "帮我对比今年 Q3 和 Q4 的组织架构调整方案并给 CEO 写汇报提纲");

      const eligible = new Set<string>([sess.id]);
      const emitted: SessionRecord[] = [];
      let recordedTokens = 0;

      const updated = await runApiAutoSessionTitleTask(
        {
          autoTitleEligibleSessions: eligible,
          getSession: (id) => db.getSession(id),
          renameSession: (id, title) => db.renameSession(id, title),
          emitSessionUpdated: (_id, s) => emitted.push(s),
          recordUsage: (u) => {
            recordedTokens += u.totalTokens ?? 0;
          },
          fetchImpl: makeOpenAiSseFetch("「Q3/Q4 组织架构对比与汇报提纲」。", {
            prompt_tokens: 80,
            completion_tokens: 14,
            total_tokens: 94,
          }),
        },
        {
          sessionId: sess.id,
          profile: SAMPLE_API_PROFILE,
          modelId: "gpt-4.1-mini",
          providerId: "api:test-openai",
          userText: "帮我对比今年 Q3 和 Q4 的组织架构调整方案并给 CEO 写汇报提纲",
          assistantText: "以下从组织层级、汇报关系和成本变化三个维度对比 Q3 与 Q4 方案…",
        }
      );

      assert.ok(updated);
      assert.equal(updated.title, "Q3/Q4 组织架构对比与汇报提纲");
      assert.equal(db.getSession(sess.id)?.title, "Q3/Q4 组织架构对比与汇报提纲");
      assert.equal(emitted.length, 1);
      assert.equal(emitted[0].title, "Q3/Q4 组织架构对比与汇报提纲");
      assert.equal(eligible.has(sess.id), false);
      assert.equal(recordedTokens, 94);

      // Concurrent manual rename race guard: if eligibility is removed mid-flight, auto-title must not overwrite
      const sess2 = db.createSession(proj.id, "api:test-openai", "新对话");
      db.updateSessionTitleIfDefault(sess2.id, "临时提问");
      const eligible2 = new Set<string>([sess2.id]);
      const emitted2: SessionRecord[] = [];
      const racingFetch: typeof fetch = (async () => {
        // Simulate user manually renaming while API auto-title request is in flight
        db.renameSession(sess2.id, "我手动起的名字");
        eligible2.delete(sess2.id);
        return makeOpenAiSseFetch("AI 自动生成的标题")("https://api.example.test/v1");
      }) as typeof fetch;

      const raceResult = await runApiAutoSessionTitleTask(
        {
          autoTitleEligibleSessions: eligible2,
          getSession: (id) => db.getSession(id),
          renameSession: (id, title) => db.renameSession(id, title),
          emitSessionUpdated: (_id, s) => emitted2.push(s),
          fetchImpl: racingFetch,
        },
        {
          sessionId: sess2.id,
          profile: SAMPLE_API_PROFILE,
          modelId: "gpt-4.1-mini",
          providerId: "api:test-openai",
          userText: "临时提问",
          assistantText: "回复内容",
        }
      );

      assert.equal(raceResult, null);
      assert.equal(db.getSession(sess2.id)?.title, "我手动起的名字");
      assert.equal(emitted2.length, 0);

      // Graceful failure on network error
      const failRes = await generateApiAutoSessionTitle({
        profile: SAMPLE_API_PROFILE,
        modelId: "gpt-4.1-mini",
        userText: "测试",
        assistantText: "收到",
        fetchImpl: (async () => {
          throw new Error("network down");
        }) as typeof fetch,
      });
      assert.equal(failRes.title, null);
    } finally {
      db.close();
    }
  } finally {
    await trashPath(dir);
  }
});
