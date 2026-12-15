import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mailboxServer } from "../fixtures/CoreMailbox.js";
import { fixtureModel, replay } from "../fixtures/CoreReplay.js";
import { owner, samples } from "../fixtures/CoreSamples.js";
import type { Call } from "./PackageBrowser.js";

/** Synthetic data and servers live only for this test. No credentials are read from the environment. */
export async function withFixture(exercise: (fixture: Fixture) => Promise<void>) {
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
  const depths: string[] = [],
    calls: string[] = [];
  let refused = 0;
  const api = createServer(async (req, res) => {
    try {
      if (
        req.method !== "POST" ||
        req.url !== "/v1/chat/completions" ||
        req.headers.authorization !== "Bearer " + token
      ) {
        throw new Error("unexpected request");
      }
      let raw = "";
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 100000) throw new Error("overflow");
      }
      const body = JSON.parse(raw);
      const stage = body.messages[0].content.match(/\bS[1-4]\b/)?.[0];
      if (!stage || body.model !== fixtureModel || body.tools || body.stream || body.messages.length !== 2) {
        throw new Error("unexpected stage");
      }
      const input = body.messages[1].content;
      const content = JSON.stringify(replay({ stage, input }));
      calls.push(stage);
      if (stage === "S1") for (const block of JSON.parse(input).blocks) depths.push(block.depth);
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          model: fixtureModel,
          choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        })
      );
    } catch {
      refused++;
      res.writeHead(400).end();
    }
  });
  try {
    await new Promise<void>((done, reject) => {
      api.once("error", reject);
      api.listen(0, "127.0.0.1", done);
    });
    const baseUrl = "http://127.0.0.1:" + (api.address() as AddressInfo).port + "/v1";
    await exercise({
      calls,
      depths,
      answer() {
        mail.sent.push({
          id: "answer",
          title: "Re: " + title,
          body: samples.answer,
          reply: "ask",
          when: new Date(Date.now() - 1000).toISOString(),
        });
      },
      checkSecrets(text) {
        assert.ok(!text.includes(token) && !text.includes(mail.account.password!), "备份包含测试凭据");
      },
      async configure(call, project) {
        await call("providers.upsertApiProfile", {
          name: "离线回放",
          protocol: "openai-compatible",
          enabled: true,
          apiKey: token,
          id: "fixture",
          baseUrl,
          defaultModel: fixtureModel,
          models: [fixtureModel],
        });
        await call("settings.setPreferences", {
          onboardingCompleted: true,
          loomBackgroundProviderId: "api:fixture",
          loomBackgroundModelId: fixtureModel,
        });
        await call("extensions.upsertMailAccount", mail.account);
        await call("extensions.togglePlugin", "veloom.context-loom", true);
        const { options } = await call("overview");
        assert.ok(options.enabled && !options.unavailable);
        assert.equal(options.provider, "api:fixture");
        assert.equal(options.model, fixtureModel);
        assert.deepEqual(
          options.projects.map((p) => p.id),
          [project]
        );
        assert.deepEqual(
          options.mail.map((m) => m.id),
          [mail.account.id]
        );
        assert.ok(!options.mail[0].unavailable);
        await call(
          "configure",
          {
            ...owner,
            projectIds: [project],
            mailIds: [mail.account.id],
            automation: { cadence: "manual", events: false, independent: false, notifications: false },
          },
          options.revision
        );
      },
    });
    assert.equal(refused, 0, "回环服务收到意外请求");
    assert.ok(
      mail.commands.some((c) => c === 'EXAMINE "INBOX"') && mail.commands.some((c) => c === 'EXAMINE "Sent"')
    );
    assert.ok(
      mail.commands.every((c) => /^(?:LOGIN$|LIST |EXAMINE |UID SEARCH |UID FETCH .*BODY\.PEEK)/.test(c))
    );
    console.log(
      JSON.stringify({
        model: fixtureModel,
        calls: calls.length,
        imapReadOnly: mail.commands.length,
        refused,
      })
    );
  } finally {
    api.closeAllConnections();
    if (api.listening) await new Promise<void>((resolve) => api.close(() => resolve()));
    await mail.close();
  }
}

export interface Fixture {
  calls: string[];
  depths: string[];
  answer(): void;
  checkSecrets(text: string): void;
  configure(call: Call, project: string): Promise<void>;
}
