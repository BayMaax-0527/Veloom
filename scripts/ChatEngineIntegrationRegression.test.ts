import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { OpenDialogOptions } from "electron";
import { chooseChatAttachmentPaths } from "../apps/desktop/src/ChatAttachmentPicker.js";
import { buildApiChatHistory } from "../apps/desktop/src/ChatImageHistory.js";
import { createChatMentionResolver } from "../apps/desktop/src/ChatMentionReferences.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { ProviderConfigCache } from "../apps/desktop/src/ProviderConfigCache.js";
import { dedupeMentionPlugins } from "../apps/desktop/src/ProviderMentionHelpers.js";
import type { PromptAttachment } from "../packages/shared/src/Types.js";

test("native attachment picker offers a directory on Windows and Linux, mixed selection on macOS, and cancellation", async () => {
  for (const platform of ["win32", "linux", "darwin"] as const) {
    for (const response of [0, 1, 2]) {
      let choices = 0;
      let properties: OpenDialogOptions["properties"];
      const result = await chooseChatAttachmentPaths(platform, {
        showMessageBox: async () => {
          choices++;
          return { response, checkboxChecked: false };
        },
        showOpenDialog: async (options) => {
          properties = options.properties;
          return { canceled: false, filePaths: ["selection"] };
        },
      });
      assert.equal(choices, platform === "darwin" ? 0 : 1);
      if (platform !== "darwin" && response === 2) {
        assert.equal(result.canceled, true);
        assert.equal(properties, undefined);
      } else {
        const types =
          platform === "darwin"
            ? ["openFile", "openDirectory"]
            : [response === 1 ? "openDirectory" : "openFile"];
        assert.deepEqual(properties, [...types, "multiSelections"]);
        assert.deepEqual(result.filePaths, ["selection"]);
      }
    }
  }
});

test("project command probes isolate live and in-flight states and invalidate every project on provider changes", () => {
  const cache = new ProviderConfigCache();
  const projectA = cache.scope("codex", "/project/a");
  const projectB = cache.scope("codex", "/project/b");
  assert.notEqual(projectA, projectB);
  assert.equal(cache.scope("codex", "/project/a/."), projectA);
  assert.equal(cache.scope("api:test", "/project/a"), cache.scope("api:test", "/project/b"));
  cache.delete("codex");
  assert.notEqual(cache.scope("codex", "/project/a"), projectA);
  assert.notEqual(cache.scope("codex", "/project/b"), projectB);
});

test("mention candidates keep independent registrations and merge explicitly linked registrations", () => {
  const base = {
    name: "Review",
    displayName: "Review",
    description: "MCP",
    sourceLabel: "MCP",
    capabilities: ["mcp"],
  };
  const candidates = dedupeMentionPlugins([
    { ...base, id: "plugin:mcp:review-us", registrationKey: "mcp:review-us", targetId: "review-us" },
    { ...base, id: "plugin:mcp:review_us", registrationKey: "mcp:review_us", targetId: "review_us" },
    {
      ...base,
      id: "plugin:catalog",
      registrationKey: "mcp:review-us",
      targetId: "review-us",
      skillNames: ["review"],
    },
  ]);
  assert.deepEqual(
    candidates.map((p) => p.targetId),
    ["review-us", "review_us"]
  );
  assert.deepEqual(candidates[0].skillNames, ["review"]);
});

test("API history replays saved mentions and restores references for earlier messages without snapshots", async () => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-reference-history-"));
  const db = new VeloomDatabase(join(dir, "sample.sqlite"));
  try {
    const project = db.upsertProject("Example", dir);
    const source = db.createSession(project.id, "api:fixture", "压缩后的历史");
    db.addMessage({ sessionId: source.id, role: "system", content: "原始摘要" });
    const target = db.createSession(project.id, "api:fixture", "引用历史");
    const resolve = createChatMentionResolver(db, "api:fixture", dir);
    const mention: PromptAttachment = {
      id: "conversation:" + source.id,
      kind: "conversation",
      sessionId: source.id,
      name: source.title,
    };
    const first = await resolve([mention], false);
    db.addMessage({ sessionId: target.id, role: "user", content: "首轮", attachments: first });
    db.addMessage({ sessionId: source.id, role: "user", content: "后续补充" });
    db.addMessage({ sessionId: target.id, role: "user", content: "旧版记录", attachments: [mention] });
    const access = {
      projectRoot: dir,
      authorizedLocalPaths: new Set<string>(),
      assertInsideProject: async (path: string) => path,
    };
    const history = await buildApiChatHistory(
      db.listMessages(target.id),
      (message) => db.getMessageAttachmentsForPrompt(message),
      access,
      resolve
    );
    assert.match(history[0].content, /系统摘要：原始摘要/);
    assert.doesNotMatch(history[0].content, /后续补充/);
    assert.match(history[1].content, /系统摘要：原始摘要/);
    assert.match(history[1].content, /用户：后续补充/);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
