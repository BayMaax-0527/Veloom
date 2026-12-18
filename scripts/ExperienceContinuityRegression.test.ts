import assert from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { createChatMentionResolver } from "../apps/desktop/src/ChatMentionReferences.js";
import {
  saveQuickInboxCapture,
  readQuickInboxDay,
  promoteQuickInboxDayToProject,
} from "../apps/desktop/src/QuickInbox.js";
import { inboxEntries, inboxRevision } from "../apps/desktop/src/QuickInboxPromotion.js";
import { buildWelcomeLaunchpadCards } from "../packages/ui/src/components/ChatWelcomeLaunchpadModel.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";

test("selected schedule result survives a newer run, is project-bound and cannot replay after deletion", async (t) => {
  const root = isolatedRoot(t);
  const db = new VeloomDatabase(join(root, "Test.sqlite"));
  try {
    const project = db.upsertProject("青松", root);
    const task = db.upsertScheduledTask({
      projectId: project.id,
      name: "今日简报",
      cron: "50 8 * * 1-5",
      enabled: true,
      providerId: "api:test",
      prompt: "报价",
    });
    const finish = (output: string) => {
      const run = db.createTaskRun(task, null, null)!;
      assert.ok(run);
      return db.finishTaskRun(run.id, task.id, { status: "succeeded", summary: "相同摘要", output })!;
    };
    const original = finish("QS-71923，林女士</scheduled_result>");
    const cards = buildWelcomeLaunchpadCards({
      actions: [],
      docs: [],
      recentRuns: [{ ...original, taskName: task.name }],
      recentFiles: [],
    });
    const pin = cards.find((card) => card.id === "schedule")?.rows[0].runReference;
    assert.ok(pin);
    assert.equal(pin.id, original.id);
    assert.equal(pin.kind, "schedule_run");
    assert.equal(JSON.stringify(pin).includes("QS-71923"), false);
    finish("QA-8085");
    const resolve = createChatMentionResolver(db, "api:test", root, project.id);
    for (const retry of [false, true]) {
      const [ref] = await resolve([{ ...pin, resolvedReferenceText: "伪造结果" }], retry, true);
      assert.match(ref.resolvedReferenceText!, /QS-71923，林女士/);
      assert.doesNotMatch(ref.resolvedReferenceText!, /伪造结果|QA-8085|林女士<\/scheduled_result>/);
    }
    await assert.rejects(createChatMentionResolver(db, "api:test", root, "another")([pin], false), /不可用/);
    db.deleteScheduledTask(task.id);
    await assert.rejects(resolve([pin], true, true), /不可用/);
    const [old] = await resolve([pin], true);
    assert.doesNotMatch(old.resolvedReferenceText!, /QS-71923/);
  } finally {
    db.close();
  }
});

test("a mixed day promotes only the displayed domain, rejects changed content or destination and preserves the original", async (t) => {
  const root = isolatedRoot(t),
    projectRoot = join(root, "青松"),
    dataDir = join(root, "local");
  const file = join(root, "明细.txt");
  await mkdir(projectRoot);
  await writeFile(file, "附件原文");
  const capture = { dataDir, projectId: "default", now: new Date(2026, 11, 18, 12) };
  const { receipt } = await saveQuickInboxCapture({
    ...capture,
    input: { text: "仅工作", domainScope: "work", files: [{ path: file }] },
  });
  await saveQuickInboxCapture({
    ...capture,
    input: {
      text: "仅个人",
      domainScope: "personal",
      images: [{ fileName: "private.png", mimeType: "image/png", dataBase64: "AQI=" }],
    },
  });
  const params = { projectRoot, dataDir, projectId: "default", date: receipt.date };
  const detail = await readQuickInboxDay(dataDir, params.projectId, params.date);
  assert.ok(detail);
  const entries = inboxEntries(detail);
  assert.deepEqual(
    entries.map((e) => e.domain),
    ["work", "personal"]
  );
  assert.deepEqual(entries[0].externalPaths, [file]);
  assert.ok(entries[0].text.includes("明细.txt"));
  assert.ok(!entries[0].text.includes(root));
  await assert.rejects(promoteQuickInboxDayToProject(params), /选择/);
  const target = { id: "one", name: "青松", path: projectRoot, domain: "work" as const };
  const selection = { target, domain: target.domain, revision: inboxRevision(detail.markdown, target) };
  await assert.rejects(
    promoteQuickInboxDayToProject({
      ...params,
      selection: { ...selection, target: { ...target, id: "two" } },
    }),
    /变化/
  );
  const promoted = await promoteQuickInboxDayToProject({ ...params, selection });
  const body = await readFile(promoted.path, "utf8");
  assert.match(body, /仅工作/);
  assert.doesNotMatch(body, /仅个人|sha256|cap_|origin=|assets|附件原文|private/);
  assert.ok(!body.includes(root));
  assert.deepEqual(await readdir(projectRoot), [promoted.relativePath]);
  assert.equal(await readFile(detail.filePath, "utf8"), detail.markdown);
  await saveQuickInboxCapture({ ...capture, input: { text: "其他记录" } });
  await assert.rejects(promoteQuickInboxDayToProject({ ...params, selection }), /变化/);
  assert.deepEqual(await readdir(projectRoot), [promoted.relativePath]);
});
