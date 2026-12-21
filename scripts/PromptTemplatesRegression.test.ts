import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import {
  DEFAULT_PROMPT_TEMPLATES,
  detectPromptTemplateConflicts,
  expandPromptTemplate,
  formatLocalIsoDate,
  normalizePromptTemplateTrigger,
  type PromptTemplateItem,
} from "../packages/shared/src/PromptTemplates.js";
import { backupConfigFiles, sanitizeConfig } from "../apps/desktop/src/BackupConfig.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";

test("B3-04 prompt template CRUD persists across ConfigStore restarts, deleted built-ins stay deleted, and backup/restore roundtrips definitions cleanly", async (t) => {
  const configDir = isolatedRoot(t);
  const pluginsDir = join(configDir, "bundled-plugins");
  const store1 = new ConfigStore(configDir, pluginsDir);

  // 1. Fresh install exposes editable built-in weekly / polish-email / contract-review defaults
  const initial = await store1.getAppPreferences();
  assert.equal(initial.promptTemplatesCustomized, false);
  const initialTriggers = (initial.promptTemplates ?? []).map((item) => item.trigger);
  assert.deepEqual(initialTriggers, ["weekly", "polish-email", "contract-review"]);

  // 2. Edit built-in weekly, delete contract-review, and add a custom procurement template
  const editedList: PromptTemplateItem[] = [
    {
      ...initial.promptTemplates![0]!,
      title: "采购周报",
      body: "日期 {{date}} 项目 {{project}}\n重点：{{selection}}",
      updatedAt: "2026-05-15T10:00:00.000Z",
    },
    initial.promptTemplates![1]!,
    {
      id: "tpl-custom-rfq",
      trigger: "rfq-check",
      title: "比价核验",
      description: "检查三家供应商报价差异",
      body: "请核对 {{project}}（{{date}}）的三家报价：\n{{selection}}",
      updatedAt: "2026-05-15T10:05:00.000Z",
    },
  ];
  await store1.setAppPreferences({ promptTemplates: editedList });

  // 3. Restart ConfigStore: edits persist and deleted built-in contract-review does NOT resurrect
  const store2 = new ConfigStore(configDir, pluginsDir);
  const reloaded = await store2.getAppPreferences();
  assert.equal(reloaded.promptTemplatesCustomized, true);
  assert.deepEqual(
    (reloaded.promptTemplates ?? []).map((item) => item.trigger),
    ["weekly", "polish-email", "rfq-check"]
  );
  assert.equal(reloaded.promptTemplates![0]!.title, "采购周报");

  // 4. Deleting ALL templates persists empty list across restart
  const emptyDir = isolatedRoot(t);
  const emptyStore1 = new ConfigStore(emptyDir, pluginsDir);
  await emptyStore1.setAppPreferences({ promptTemplates: [] });
  const emptyStore2 = new ConfigStore(emptyDir, pluginsDir);
  const emptyPrefs = await emptyStore2.getAppPreferences();
  assert.equal(emptyPrefs.promptTemplatesCustomized, true);
  assert.deepEqual(emptyPrefs.promptTemplates, []);

  // 5. Expanding a template with project & explicit selection NEVER mutates the stored definition
  const snapshotBefore = JSON.stringify(reloaded.promptTemplates);
  const expanded = expandPromptTemplate(reloaded.promptTemplates![2]!, {
    projectName: "2026 Q2 采购专案",
    explicitSelection: "华东云盾报价 38 万元",
    trailingText: "补充核验质保条款",
    now: new Date(2026, 4, 18, 9, 0, 0),
  });
  assert.equal(expanded.text.includes("2026-05-18"), true);
  assert.equal(expanded.text.includes("2026 Q2 采购专案"), true);
  assert.equal(expanded.text.includes("华东云盾报价 38 万元"), true);
  assert.equal(expanded.text.endsWith("补充核验质保条款"), true);
  assert.equal(expanded.unfilledSlots.length, 0);
  assert.equal(JSON.stringify(reloaded.promptTemplates), snapshotBefore);

  // 6. Backup & restore roundtrip preserves template definitions without expanded content
  assert.ok(backupConfigFiles.has("preferences.json"));
  const rawPrefsJson = JSON.parse(await readFile(join(configDir, "preferences.json"), "utf8"));
  const backedUp = sanitizeConfig("preferences.json", rawPrefsJson);
  const restoredDir = isolatedRoot(t);
  await mkdir(restoredDir, { recursive: true });
  await writeFile(join(restoredDir, "preferences.json"), JSON.stringify(backedUp, null, 2), "utf8");
  const restoredStore = new ConfigStore(restoredDir, pluginsDir);
  const restoredPrefs = await restoredStore.getAppPreferences();
  assert.deepEqual(
    (restoredPrefs.promptTemplates ?? []).map((item) => ({
      id: item.id,
      trigger: item.trigger,
      title: item.title,
      body: item.body,
    })),
    (reloaded.promptTemplates ?? []).map((item) => ({
      id: item.id,
      trigger: item.trigger,
      title: item.title,
      body: item.body,
    }))
  );
  assert.doesNotMatch(JSON.stringify(restoredPrefs.promptTemplates), /2026 Q2 采购专案|华东云盾报价/);
});

test("B3-04 expansion uses local date, leaves editable slots when project/selection missing, and conflict detector flags builtin/engine/skill/template collisions", () => {
  const localDay = new Date(2026, 11, 21, 23, 30, 0);
  assert.equal(formatLocalIsoDate(localDay), "2026-12-21");

  const weekly = DEFAULT_PROMPT_TEMPLATES.find((item) => item.trigger === "weekly")!;
  const missingBoth = expandPromptTemplate(weekly, {
    projectName: null,
    explicitSelection: null,
    trailingText: "重点突出风险",
    now: localDay,
  });
  assert.match(missingBoth.text, /2026-12-21/);
  assert.match(missingBoth.text, /【项目名称】/);
  assert.match(missingBoth.text, /【待补充内容】/);
  assert.match(missingBoth.text, /重点突出风险$/);
  assert.equal(missingBoth.unfilledSlots.length, 2);
  assert.equal(missingBoth.text.slice(missingBoth.selectionStart, missingBoth.selectionEnd), "【项目名称】");

  const withProjectOnly = expandPromptTemplate(weekly, {
    projectName: "星海项目",
    explicitSelection: "",
    now: localDay,
  });
  assert.match(withProjectOnly.text, /星海项目/);
  assert.equal(
    withProjectOnly.text.slice(withProjectOnly.selectionStart, withProjectOnly.selectionEnd),
    "【待补充内容】"
  );

  assert.equal(normalizePromptTemplateTrigger(" /Weekly "), "weekly");
  assert.equal(normalizePromptTemplateTrigger("bad space"), "");

  // Conflict detection covers built-in commands, engine commands, installed skills, and existing templates
  const builtinConflicts = detectPromptTemplateConflicts("compact", {
    templates: DEFAULT_PROMPT_TEMPLATES,
  });
  assert.ok(builtinConflicts.some((c) => c.kind === "builtin"));

  const multiConflicts = detectPromptTemplateConflicts("weekly", {
    engineCommands: [{ name: "weekly" }],
    skills: [{ name: "weekly", scope: "plugin" }],
    templates: DEFAULT_PROMPT_TEMPLATES,
  });
  assert.ok(multiConflicts.some((c) => c.kind === "engine_command"));
  assert.ok(multiConflicts.some((c) => c.kind === "skill" && c.sourceLabel === "插件技能"));
  assert.ok(multiConflicts.some((c) => c.kind === "template"));

  // Editing an existing template excludes itself from template duplicate conflict
  const selfExcluded = detectPromptTemplateConflicts("weekly", {
    skills: [{ name: "weekly", scope: "plugin" }],
    templates: DEFAULT_PROMPT_TEMPLATES,
    excludeTemplateId: weekly.id,
  });
  assert.equal(
    selfExcluded.some((c) => c.kind === "template"),
    false
  );
  assert.equal(
    selfExcluded.some((c) => c.kind === "skill"),
    true
  );
});
