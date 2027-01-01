import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { getSettingsSearchIndex } from "../packages/ui/src/components/SettingsSectionMeta.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_COMPONENTS_DIR = path.resolve(__dirname, "../packages/ui/src/components");

test("every SETTINGS_SEARCH_SPECS entry has a matching data-setting-id anchor in UI source", () => {
  const entries = getSettingsSearchIndex("zh-CN");
  assert.ok(entries.length >= 30);

  const componentFiles = fs
    .readdirSync(UI_COMPONENTS_DIR)
    .filter((f) => /^(Settings.*|LoomiShortcut)\.tsx$/.test(f))
    .map((f) => fs.readFileSync(path.join(UI_COMPONENTS_DIR, f), "utf8"))
    .join("\n");

  const missing = entries
    .map((entry) => entry.id)
    .filter((id) => !componentFiles.includes(`data-setting-id="${id}"`));

  assert.deepEqual(missing, []);

  const acp = entries.find((e) => e.id === "providers-acp");
  const api = entries.find((e) => e.id === "providers-api");
  assert.equal(acp?.modelsTab, "acp");
  assert.equal(api?.modelsTab, "api");
  assert.equal(
    entries.some((e) => e.id === "chat-privacy"),
    true
  );
  assert.equal(
    entries.some((e) => e.id === "loomi-memory"),
    true
  );
  assert.equal(
    entries.some((e) => e.id === "security-computer-use"),
    true
  );
});
