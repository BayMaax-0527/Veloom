import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ElectronApplication, _electron as electron, type Page } from "playwright-core";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";

// Supply only the model's responses. Both commands, tool calls, question and
// reply use the built renderer, preload and the isolated desktop session.
export async function runReplicationChatSmoke(root: string) {
  const folder = await mkdtemp(join(tmpdir(), "veloom-replication-"));
  let app: ElectronApplication | undefined;
  let page: Page;
  let session = "";
  let calls = 0;
  let failure: unknown;
  const server = createServer(async (req, res) => {
    try {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const request = JSON.parse(raw);
      const tools = request.tools?.map((tool: { function: { name: string } }) => tool.function.name) ?? [];
      let delta: object = { content: "Summarize the monthly report." };
      if (tools.includes("veloom_ask_user")) {
        const current = await page.evaluate((id) => window.veloom.agent.getGoal(id), session);
        assert.ok(current?.replication);
        const update = (status: string) => ({
          expectedRevision: current.revision,
          status,
          progressSummary: "Checked monthly totals",
        });
        calls++;
        const call = (name: string, args: object) => ({
          tool_calls: [
            {
              index: 0,
              id: "call_" + calls,
              type: "function",
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        });
        if (calls === 1) delta = call("veloom_update_goal", update("waiting_user"));
        else if (calls === 2)
          delta = call("veloom_ask_user", {
            mode: "blocking",
            header: "Reporting period",
            question: "Use **posting month** or transaction month?",
          });
        else if (calls === 3) {
          assert.ok(raw.includes("Use posting month."));
          delta = call("veloom_update_goal", update("active"));
        } else if (calls === 4) {
          assert.equal(current.status, "active");
          assert.equal(current.activation, "armed");
          delta = call("veloom_update_goal", update("complete"));
        } else {
          assert.equal(calls, 5);
          delta = { content: "Monthly report checked." };
        }
      }
      const frame = (delta: object, finish_reason: string | null = null) =>
        "data: " +
        JSON.stringify({
          id: "fixture",
          object: "chat.completion.chunk",
          model: request.model,
          choices: [{ index: 0, delta, finish_reason }],
        }) +
        "\n\n";
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        frame({ role: "assistant" }) +
          frame(delta) +
          frame({}, "tool_calls" in delta ? "tool_calls" : "stop") +
          "data: [DONE]\n\n"
      );
    } catch (error) {
      failure = error;
      res.writeHead(400);
      res.end("Unexpected fixture request");
    }
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const project = join(folder, "Project");
    await mkdir(project);
    app = await electron.launch({
      executablePath: createRequire(import.meta.url)("electron") as string,
      args: [
        "--use-mock-keychain",
        "--password-store=basic",
        "--disable-background-networking",
        root,
        "--user-data-dir=" + join(folder, "profile"),
      ],
      cwd: root,
      env: {
        ...process.env,
        HOME: folder,
        CFFIXED_USER_HOME: folder,
        VELOOM_SMOKE_TEST: "1",
        VELOOM_INTERACTIVE_SMOKE: "1",
        VELOOM_HEADLESS: "1",
        ELECTRON_DISABLE_SECURITY_WARNINGS: "true",
      },
    });
    page = await app.firstWindow();
    page.setDefaultTimeout(12000);
    await page.locator("#root > *").first().waitFor({ state: "attached" });
    await app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = (async () => ({
        canceled: false,
        filePaths: [dir],
      })) as typeof dialog.showOpenDialog;
    }, project);
    const sessions = await page.evaluate(async (port) => {
      const client = window.veloom;
      const profile = {
        id: "replication-fixture",
        name: "Monthly fixture",
        protocol: "openai-compatible" as const,
        baseUrl: "http://127.0.0.1:" + port + "/v1",
        apiKey: "fixture",
        models: ["gpt-4o-mini"],
        defaultModel: "gpt-4o-mini",
        enabled: true,
      };
      await client.providers.upsertApiProfile(profile);
      const providerId = "api:" + profile.id;
      await client.settings.setPreferences({
        onboardingCompleted: true,
        defaultProviderId: providerId,
        enterKeyMode: "enter",
      });
      const project = await client.projects.pickAndOpen();
      if (!project) throw new Error("Failed to open smoke project");
      const saved = await client.extensions.savePersonalSkill?.({
        name: "Monthly close",
        description: "Check report against the selected period",
        kind: "replication",
        targetFormat: "xlsx",
        body: "Check the reporting period and reconcile totals.",
      });
      if (!saved?.ok) throw new Error(saved?.error || "Failed to seed replay skill");
      return {
        replicate: await client.sessions.create(project.id, providerId, "Learn monthly report", "fresh"),
        replay: await client.sessions.create(project.id, providerId, "Run monthly report", "fresh"),
      };
    }, address.port);
    await page.reload();
    for (const mode of ["replicate", "replay"] as const) {
      const target = sessions[mode];
      session = target.id;
      calls = 0;
      await page.getByText(target.title, { exact: true }).first().click();
      const box = page.locator(".composer-box textarea.composer-textarea").last();
      if (mode === "replay") {
        await box.fill("/replay ");
        await page.getByRole("option", { name: /Monthly close/ }).click();
        assert.equal((await box.inputValue()).trim(), "/replay Monthly close");
        await box.press("End");
        await box.pressSequentially(" Run this month");
      } else await box.fill("/replicate Learn this workflow");
      await box.press("Enter");
      const card = page.locator("[data-question-id]");
      await card.locator("strong").waitFor();
      assert.equal(await card.count(), 1);
      assert.equal(await card.locator("strong").textContent(), "posting month");
      const goal = await page.evaluate((id) => window.veloom.agent.getGoal(id), session);
      assert.equal(goal?.replication?.mode, mode);
      assert.equal(goal?.status, "waiting_user");
      assert.equal(goal.activation, "disarmed");
      assert.equal(calls, 2);
      const answer = card.locator("textarea");
      await answer.fill("Use posting month.");
      await answer.press("Enter");
      await page.getByText("Monthly report checked.", { exact: true }).first().waitFor();
      await card.waitFor({ state: "detached" });
      const settled = await page.evaluate((id) => window.veloom.agent.getGoal(id), session);
      assert.equal(settled?.id, goal.id);
      assert.equal(settled.status, "complete");
      assert.equal(calls, 5);
    }
  } catch (error) {
    if (failure) throw failure;
    console.warn(
      "Workflow fixture",
      calls,
      session &&
        (await page!
          .evaluate(
            async (id) => ({
              state: await window.veloom.agent.getGoal(id),
              ui: document.body.textContent?.slice(-550),
            }),
            session
          )
          .catch(() => null))
    );
    throw error;
  } finally {
    if (app) {
      await app.evaluate(({ app: host }) => host.exit(0)).catch(() => {});
      await app.close().catch(() => {});
    }
    server.close();
    server.closeAllConnections();
    await moveToSystemTrash(folder).catch(() => {});
  }
}
