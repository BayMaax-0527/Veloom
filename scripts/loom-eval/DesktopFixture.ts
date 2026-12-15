/**
 * Manual Electron fixture, separate from LiveCore. No user data or provider credentials.
 * Run in a fresh OS temporary directory under --user-data-dir=<root>/fixture.
 * Launch Veloom against <root>/desktop with VELOOM_SMOKE_TEST and VELOOM_INTERACTIVE_SMOKE.
 * Optional --writing uses only local request/material pairs with no mail account.
 * Optional --review-only gives the test account a loopback SMTP address that rejects every connection.
 * Optional --with-chat accepts only local synthetic streaming turns. A "hold" file delays their replies.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createServer as createSocketServer, type AddressInfo } from "node:net";
import { app } from "electron";
import { ConfigStore } from "../../packages/config-store/src/Store.js";
import { createElectronSecretCodec } from "../../apps/desktop/src/MainRuntime.js";
import { VeloomDatabase } from "../../apps/desktop/src/Database.js";
import { mailboxServer } from "../fixtures/CoreMailbox.js";
import { fixtureModel, replay } from "../fixtures/CoreReplay.js";
import { samples } from "../fixtures/CoreSamples.js";
import { writingInputs, writingReplay, writingSamples } from "../fixtures/WritingSamples.js";

async function start() {
  const arg = process.argv.find((x) => x.startsWith("--user-data-dir="))?.slice("--user-data-dir=".length);
  if (!arg || basename(arg) !== "fixture") throw new Error("需要隔离的测试目录");
  const root = dirname(await realpath(arg));
  if (dirname(root) !== (await realpath(tmpdir())) || !basename(root).startsWith("veloom-ui-"))
    throw new Error("需要临时测试目录");
  const project = join(root, "project");
  const data = join(root, "desktop", "veloom-data");
  await mkdir(project);
  const alternate = join(root, "alternate");
  await mkdir(alternate);
  await mkdir(data, { recursive: true });
  const db = new VeloomDatabase(join(data, "veloom.sqlite"));
  db.upsertProject("独立项目", alternate);
  const active = db.upsertProject("运营与渠道", project);
  for (const title of ["项目例会", "渠道周报"]) {
    const session = db.createSession(active.id, "api:fixture", title);
    db.addMessage({
      sessionId: session.id,
      role: "user",
      providerId: "api:fixture",
      content: title + "会议记录",
    });
  }
  db.close();
  const writing = process.argv.includes("--writing");
  const files = writing
    ? writingSamples.flatMap((s) =>
        writingInputs(s).map((value, i) => [s.topic + (i === 0 ? "要求" : "进展"), value])
      )
    : [
        ["名册", samples.roster],
        ["纪要", samples.meeting],
        ["说明书", samples.guide],
      ];
  for (const [name, value] of files) {
    await writeFile(join(project, name + ".md"), value, { flag: "wx" });
  }
  const mail = await mailboxServer();
  const title = "运营组 2026年四季度 人才盘点";
  const now = Date.now();
  mail.inbox.push(
    { id: "ask", title, body: samples.ask, when: new Date(now - 7200000).toISOString() },
    {
      id: "pilot",
      title: "渠道组 2026年四季度 北辰试点",
      body: samples.pilot,
      when: new Date(now - 3600000).toISOString(),
    }
  );
  const token = randomUUID();
  const chat = process.argv.includes("--with-chat");
  const models = chat ? [fixtureModel, "other-fixture"] : [fixtureModel];
  const api = createServer(async (req, res) => {
    try {
      if (
        req.method !== "POST" ||
        req.url !== "/v1/chat/completions" ||
        req.headers.authorization !== "Bearer " + token
      ) {
        res.writeHead(403).end();
        return;
      }
      let raw = "";
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 100000) throw new Error("overflow");
      }
      const body = JSON.parse(raw);
      if (chat && body.stream && models.includes(body.model)) {
        // Log only capability and synthetic test markers, never content, paths or credentials.
        const parts = JSON.stringify(body.messages);
        const references = (parts.match(/<veloom_matter>/g) ?? []).length;
        console.log(
          JSON.stringify({
            turn: body.model,
            references,
            roster: parts.includes("正式12人"),
            pilot: parts.includes("60人"),
            hasTools: !!body.tools?.length,
            hasProject: parts.includes(project) || parts.includes(alternate),
            messages: body.messages.length,
            numbered: parts.includes("简报原第"),
            advice: parts.includes("advice"),
          })
        );
        for (let i = 0; existsSync(join(root, "hold")) && !res.destroyed && i < 1200; i++) {
          await new Promise((r) => setTimeout(r, 100));
        }
        if (res.destroyed) return;
        const frame = (content: string, finish_reason: string | null) =>
          "data: " +
          JSON.stringify({
            model: body.model,
            choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason }],
          }) +
          "\n\n";
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          frame(references ? "本机已核对所选事项。" : "本机已收到普通对话。", null) +
            frame("", "stop") +
            "data: [DONE]\n\n"
        );
        return;
      }
      const stage = body.messages[0].content.match(/\bS[1-4]\b/)?.[0];
      if (!stage || body.model !== fixtureModel || body.tools || body.stream) throw new Error("wrong stage");
      const content = JSON.stringify(
        (writing ? writingReplay : replay)({ stage, input: body.messages[1].content })
      );
      console.log(JSON.stringify({ stage, bytes: content.length }));
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          model: fixtureModel,
          choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        })
      );
    } catch {
      res.writeHead(400).end();
    }
  });
  await new Promise<void>((done, reject) => {
    api.once("error", reject);
    api.listen(0, "127.0.0.1", done);
  });
  const store = new ConfigStore(
    join(data, "config"),
    join(process.cwd(), "plugins"),
    createElectronSecretCodec()
  );
  await store.upsertApiProfile({
    name: "离线回放",
    protocol: "openai-compatible",
    enabled: true,
    apiKey: token,
    id: "fixture",
    baseUrl: "http://127.0.0.1:" + (api.address() as AddressInfo).port + "/v1",
    defaultModel: fixtureModel,
    models,
  });
  await store.setAppPreferences({
    onboardingCompleted: true,
    loomBackgroundProviderId: "api:fixture",
    loomBackgroundModelId: fixtureModel,
    defaultProviderId: "api:fixture",
    defaultModelId: fixtureModel,
  });
  // The UI must be able to review a complete envelope without submitting
  // anything, even locally. Treat an attempt to contact SMTP as a failure.
  let connections = 0;
  const rejectMail =
    !writing && process.argv.includes("--review-only")
      ? createSocketServer((socket) => {
          ++connections;
          socket.destroy();
        })
      : undefined;
  if (rejectMail) {
    await new Promise<void>((ready, reject) => {
      rejectMail.once("error", reject);
      rejectMail.listen(0, "127.0.0.1", ready);
    });
    mail.account.smtpHost = "127.0.0.1";
    mail.account.smtpPort = (rejectMail.address() as AddressInfo).port;
  }
  if (!writing) await store.upsertMailAccount(mail.account);
  if (!writing && chat)
    await store.upsertMailAccount({
      ...mail.account,
      id: "needs-auth",
      name: "待授权邮箱",
      email: "new@example.test",
      username: "new@example.test",
      password: "",
    });
  console.log("FIXTURE_READY");
  const timer = setInterval(() => {
    if (!mail.sent.length && existsSync(join(root, "sent"))) {
      mail.sent.push({
        id: "answer",
        title: "Re: " + title,
        body: samples.answer,
        reply: "ask",
        when: new Date().toISOString(),
      });
    }
    mail.setUnavailable(existsSync(join(root, "offline")));
    if (existsSync(join(root, "stop"))) {
      clearInterval(timer);
      api.close();
      rejectMail?.close();
      void mail.close().finally(() => {
        console.log(JSON.stringify({ commands: mail.commands, smtpConnections: connections }));
        app.exit(connections ? 1 : 0);
      });
    }
  }, 150);
}

app.setName("veloom");
void app
  .whenReady()
  .then(start)
  .catch((e) => {
    console.error(String(e));
    app.exit(1);
  });
