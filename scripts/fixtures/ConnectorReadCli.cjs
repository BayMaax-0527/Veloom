#!/usr/bin/env node
// Copied into the isolated runtime by tests. No dependency on the user's PATH tools or profile.
const { appendFileSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const config = JSON.parse(readFileSync(join(__dirname, "case.json"), "utf8"));
const args = process.argv.slice(2);
const flag = (key) => (args.includes(key) ? args[args.indexOf(key) + 1] : "");
const profile = flag("--profile");
const cursor = flag("--page-token") || flag("--cursor");
appendFileSync(
  join(__dirname, "trace.jsonl"),
  JSON.stringify({
    args,
    pid: process.pid,
    leaked: Object.hasOwn(process.env, "VELOOM_SHOULD_NOT_INHERIT"),
  }) + "\n"
);
const output = (data) => process.stdout.write(JSON.stringify({ success: true, data }));
const when = "2026-12-08T03:00:00.000Z";
const row = { messageId: "common", createTime: when, senderNick: "陈澈", conversationId: "team-a" };
if (args[0] === "--version") process.stdout.write(config.version ?? "1.0.0");
else if (args[0] === "profile")
  output({ profiles: ["org:alice", "org:bob"].map((profile) => ({ profile })) });
else if (args[0] === "auth") {
  output({ profile, authenticated: config.auth ?? true, userId: config.user ?? profile });
} else if (config.hang) setInterval(() => {}, 1000);
else if (config.error) {
  process.stderr.write("sensitive diagnostic " + config.error);
  process.exitCode = 2;
} else if (args[0] === "chat") {
  if (args.includes("--metadata-only"))
    output({
      messages: [
        { messageId: row.messageId, createTime: when, conversationId: row.conversationId, version: "v1" },
      ],
      hasMore: false,
    });
  else if (!cursor)
    output(
      config.first ?? { messages: [{ ...row, text: "账号 " + profile }], nextPageToken: "opaque-page-secret" }
    );
  else
    output(config.second ?? { messages: [{ ...row, messageId: "second", text: "第二页" }], hasMore: false });
} else if (args[0] === "todo") {
  const page = Number(flag("--page"));
  output({ todos: page === 1 ? [{ taskId: "task", description: "请核对", planFinishDate: when }] : [] });
} else if (args[0] === "minutes") {
  if (config.minutes) {
    const revision = (id) => (config.replace === id ? "v2" : "v1");
    if (args[1] === "+search")
      output({
        minutes: Array.from({ length: config.minutes }, (_, i) => ({
          taskUuid: "task-" + i,
          version: revision("task-" + i),
          title: "听记",
          createdAt: when,
        })),
      });
    else
      output({
        taskUuid: flag("--id"),
        version: revision(flag("--id")),
        fullSummary: "详情 " + flag("--id"),
      });
  } else if (args[1] === "+search")
    output({ minutes: [{ taskUuid: config.item ?? "task", title: "原件", createdAt: when }] });
  else output({ taskUuid: config.other ?? "task", fullSummary: "完整详情" });
} else process.exitCode = 2;
