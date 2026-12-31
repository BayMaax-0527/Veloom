import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LoomiReplicationScope } from "@veloom/shared/LoomLite.js";
import ExcelJS from "exceljs";
import { type ElectronApplication, _electron as electron, type Locator, type Page } from "playwright-core";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";

async function createMonthlyFiles(folder: string) {
  // Outside the selected project. Repeated names and immediate parents must not collide.
  const sources = join(await realpath(folder), "Monthly");
  const files: string[] = [];
  for (let i = 0; i < 33; i++) {
    const branch = join(sources, "Branch" + i, "Export");
    await mkdir(branch, { recursive: true });
    const path = join(branch, "Ledger.xlsx");
    const book = new ExcelJS.Workbook();
    book.addWorksheet("Ledger").addRows([
      ["Branch", "Amount"],
      [i, i + 20],
    ]);
    await book.xlsx.writeFile(path);
    files.push(path);
  }
  await mkdir(join(sources, ".cache"));
  await writeFile(join(sources, ".cache", "Ledger.csv"), "ignore");
  await writeFile(join(sources, "~$Ledger.xlsx"), "ignore");
  const extra = join(await realpath(folder), "Adjustments.csv");
  await writeFile(extra, "Branch,Amount\n8,30");
  return { sources, files, extra, target: files[19] };
}

// Chromium supplies real native paths to Electron's webUtils.getPathForFile.
async function dropFiles(page: Page, box: Locator, files: string[]) {
  const rect = await box.boundingBox();
  assert.ok(rect);
  const session = await page.context().newCDPSession(page);
  try {
    for (const type of ["dragEnter", "dragOver", "drop"] as const) {
      await session.send("Input.dispatchDragEvent", {
        type,
        x: rect.x + rect.width / 2,
        y: rect.y + rect.height / 2,
        data: { items: [], files, dragOperationsMask: 1 },
      });
    }
  } finally {
    await session.detach();
  }
}

function assertModelFiles(messages: { content: unknown }[], expected: Map<string, string | undefined>) {
  const lines = messages.flatMap(({ content }) => (typeof content === "string" ? content.split("\n") : []));
  const inventory = lines.find((line) => line.startsWith('{"files":[') && line.includes('"unreadable"'));
  assert.ok(inventory, "The model did not receive the attachment inventory");
  const { files, unreadable } = JSON.parse(inventory);
  assert.deepEqual(unreadable, []);
  assert.equal(files.length, expected.size);
  assert.deepEqual(
    new Map(files.map((file: { path: string; role?: string }) => [file.path, file.role])),
    expected
  );
}

async function openPopup(app: ElectronApplication, main: Page) {
  await main.evaluate(() => window.veloom.loom2.core.setEnabled(true));
  const created = app.waitForEvent("window", { timeout: 12000 });
  await app.evaluate(({ app, BrowserWindow }) => {
    for (const win of BrowserWindow.getAllWindows()) win.hide();
    app.emit("second-instance", {}, ["veloom://loomi?mode=popup"]);
  });
  const popup = await created;
  popup.setDefaultTimeout(12000);
  await popup.waitForURL("**#loomi");
  await popup.locator("#agent-input").waitFor();
  const scope = await popup.evaluate(async () => {
    const ctx = await window.veloom.loomiPopup.context();
    if (!ctx.enabled) throw new Error("Loomi did not start");
    return { projectId: ctx.project?.id, domain: ctx.domain };
  });
  assert.equal(
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.isVisible())),
    false
  );
  return { popup, scope };
}

async function attachPopupFolders(page: Page, batch: Awaited<ReturnType<typeof createMonthlyFiles>>) {
  const box = page.locator("#agent-input");
  const files = batch.files.slice(0, 32);
  const targetPath = files[31];
  await box.fill("/replicate Learn this workflow");
  await dropFiles(
    page,
    box,
    files.map((_, i) => join(batch.sources, "Branch" + i))
  );
  const buttons = page.locator("footer span[title] + button[aria-pressed]");
  await buttons.nth(files.length - 1).waitFor({ state: "attached" });
  const target = page.getByTitle(targetPath, { exact: true });
  assert.ok((await target.innerText()).includes("Branch31/Export"));
  const toggle = target.locator("..").locator("button[aria-pressed]");
  assert.equal(await toggle.getAttribute("aria-pressed"), "false");
  await toggle.click();
  assert.equal(await toggle.getAttribute("aria-pressed"), "true");
  assert.equal(await buttons.count(), files.length);
  assert.equal(await page.locator('footer span[title] + button[aria-pressed="true"]').count(), 1);
  return { box, files, targetPath };
}

// Supply only the model's responses. Both commands, tool calls, question and
// reply use the built renderer, preload and the isolated desktop session.
export async function runReplicationChatSmoke(root: string) {
  const folder = await mkdtemp(join(tmpdir(), "veloom-replication-"));
  let app: ElectronApplication | undefined;
  let page: Page;
  let session = "";
  let popupScope: LoomiReplicationScope | undefined;
  const reply = () => (popupScope ? "Use transaction month for this batch." : "Use posting month.");
  const readGoal = () =>
    popupScope
      ? page.evaluate(
          async (scope) => (await window.veloom.loomiPopup.getReplication(scope)).goal,
          popupScope
        )
      : page.evaluate((id) => window.veloom.agent.getGoal(id), session);
  let calls = 0;
  const expectedFiles = new Map<string, string | undefined>();
  let chineseSkillId = "";
  let failure: unknown;
  const server = createServer(async (req, res) => {
    try {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const request = JSON.parse(raw);
      const tools = request.tools?.map((tool: { function: { name: string } }) => tool.function.name) ?? [];
      let delta: object = { content: "Summarize the monthly report." };
      if (tools.includes("veloom_ask_user")) {
        const current = await readGoal();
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
        if (expectedFiles.size && (calls === 1 || calls === 3))
          assertModelFiles(request.messages, expectedFiles);
        if (calls === 1) {
          if (chineseSkillId) {
            assert.equal(current.replication.skillId, chineseSkillId);
            assert.ok(raw.includes("/replay 集团 经营月报 保留本期调整"));
            assert.ok(raw.includes("Verify the chosen branch totals."));
            assert.ok(raw.includes("reconciliation_rules"));
            assert.ok(!raw.includes("Read these private shard details on demand."));
          }
          delta = call("veloom_update_goal", update("waiting_user"));
        } else if (calls === 2)
          delta = call("veloom_ask_user", {
            mode: "blocking",
            header: "Reporting period",
            question: "Use **posting month** or transaction month?",
          });
        else if (calls === 3) {
          assert.ok(raw.includes(reply()));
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
    const batch = await createMonthlyFiles(folder);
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
        defaultModelId: profile.defaultModel,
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
      const chinese = await client.extensions.savePersonalSkill?.({
        name: "集团 经营月报",
        description: "Reconcile monthly branch totals",
        kind: "replication",
        targetFormat: "xlsx",
        body: "Verify the chosen branch totals.",
        shards: [
          { name: "reconciliation_rules", contentMarkdown: "Read these private shard details on demand." },
        ],
      });
      if (!chinese?.ok || !chinese.skill) throw new Error(chinese?.error || "Failed to seed Chinese skill");
      return {
        chineseSkillId: chinese.skill.id,
        replicate: await client.sessions.create(project.id, providerId, "Learn monthly report", "fresh"),
        replay: await client.sessions.create(project.id, providerId, "Run monthly report", "fresh"),
        pinyin: await client.sessions.create(project.id, providerId, "Run branch report", "fresh"),
      };
    }, address.port);
    await page.reload();
    const main = page;
    for (const scenario of ["replicate", "replay", "pinyin", "popup"] as const) {
      const mode = scenario === "pinyin" || scenario === "replay" ? "replay" : "replicate";
      expectedFiles.clear();
      chineseSkillId = "";
      calls = 0;
      page = main;
      popupScope = undefined;
      let box: Locator;
      if (scenario === "popup") {
        const { popup, scope } = await openPopup(app, main);
        page = popup;
        popupScope = scope;
        const attached = await attachPopupFolders(popup, batch);
        box = attached.box;
        for (const path of attached.files)
          expectedFiles.set(path, path === attached.targetPath ? "target" : "source");
      } else {
        const target = sessions[scenario];
        session = target.id;
        await page.getByText(target.title, { exact: true }).first().click();
        box = page.locator(".composer-box textarea.composer-textarea").last();
      }
      const cards = page.locator(".composer-box .vl-att-file-card");
      if (scenario === "pinyin") {
        chineseSkillId = sessions.chineseSkillId;
        await dropFiles(page, box, [batch.extra]);
        await cards.first().waitFor();
        await box.fill("/replay jituanjingyingyuebao 保留本期调整");
        await page.getByRole("option", { name: /集团 经营月报/ }).click();
        assert.equal(await box.inputValue(), "/replay 集团 经营月报 保留本期调整");
        assert.equal(await cards.first().getAttribute("title"), batch.extra);
        expectedFiles.set(batch.extra, undefined);
      } else if (mode === "replay") {
        await box.fill("/replay ");
        await page.getByRole("option", { name: /Monthly close/ }).click();
        assert.equal((await box.inputValue()).trim(), "/replay Monthly close");
        await box.press("End");
        await box.pressSequentially(" Run this month");
      } else if (scenario === "replicate") {
        await box.fill("/replicate Learn this workflow");
        await dropFiles(page, box, [batch.sources]);
        await cards.nth(batch.files.length - 1).waitFor({ state: "attached" });
        const card = page.getByTitle(batch.target, { exact: true });
        assert.ok((await card.locator(".vl-att-file-meta").innerText()).includes("Branch19/Export"));
        const selected = card.locator("button[aria-pressed]");
        assert.equal(await selected.getAttribute("aria-pressed"), "false");
        await selected.click();
        await dropFiles(page, box, [batch.files[0], batch.extra]);
        await page.getByTitle(batch.extra, { exact: true }).waitFor({ state: "attached" });
        for (const path of [...batch.files, batch.extra])
          expectedFiles.set(path, path === batch.target ? "target" : "source");
        const roles = await cards.evaluateAll((items) =>
          items.map(
            (item) =>
              [
                item.getAttribute("title"),
                item.querySelector("button[aria-pressed]")?.getAttribute("aria-pressed"),
              ] as const
          )
        );
        assert.equal(roles.length, expectedFiles.size);
        assert.deepEqual(
          new Map(roles),
          new Map([...expectedFiles].map(([path, role]) => [path, String(role === "target")]))
        );
      }
      await box.press("Enter");
      const card = page.locator("[data-question-id]");
      await card.locator("strong").waitFor();
      assert.equal(await card.count(), 1);
      assert.equal(await card.locator("strong").textContent(), "posting month");
      const goal = await readGoal();
      assert.equal(goal?.replication?.mode, mode);
      assert.equal(goal?.status, "waiting_user");
      assert.equal(goal.activation, "disarmed");
      assert.equal(goal.question?.id, await card.getAttribute("data-question-id"));
      if (scenario === "popup") assert.ok(goal.sessionId.startsWith("loomi:replication:"));
      assert.equal(calls, 2);
      const answer = card.locator("textarea");
      await answer.fill(reply());
      await answer.press("Enter");
      await page.getByText("Monthly report checked.", { exact: true }).first().waitFor();
      await card.waitFor({ state: "detached" });
      const settled = await readGoal();
      assert.equal(settled?.id, goal.id);
      assert.equal(settled.status, "complete");
      assert.ok(settled.questionAnswers?.some((answer) => answer.includes(reply())));
      assert.equal(calls, 5);
    }
  } catch (error) {
    if (failure) throw failure;
    console.warn(
      "Workflow fixture",
      calls,
      session && {
        state: await readGoal().catch(() => null),
        ui: await page!.evaluate(() => document.body.textContent?.slice(-550)).catch(() => null),
      }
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
