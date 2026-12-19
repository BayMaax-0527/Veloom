import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import {
  DEFAULT_LOOMI_APPEARANCE,
  DEFAULT_LOOMI_NAME,
  getLoomiDisplayName,
  MAX_LOOMI_NAME_LENGTH,
} from "../packages/shared/src/Types.js";

test("ConfigStore persists partial Loomi appearance patches, custom names, and sanitizes invalid fields", async () => {
  const dir = await mkdtemp(join(tmpdir(), "veloom-loomi-appearance-"));
  try {
    const store = new ConfigStore(dir, dir);
    const initial = await store.getAppPreferences();
    assert.deepEqual(initial.loomiAppearance, DEFAULT_LOOMI_APPEARANCE);
    assert.equal(getLoomiDisplayName(initial.loomiAppearance), DEFAULT_LOOMI_NAME);

    const afterSpecies = await store.setAppPreferences({
      loomiAppearance: { species: "nori", palette: "mint" },
    });
    assert.deepEqual(afterSpecies.loomiAppearance, {
      species: "nori",
      palette: "mint",
      mouth: "smile",
      iconStyle: "eyes",
    });

    const afterRename = await store.setAppPreferences({
      loomiAppearance: { name: "  BayMax \n 助手  " },
    });
    assert.deepEqual(afterRename.loomiAppearance, {
      species: "nori",
      palette: "mint",
      mouth: "smile",
      iconStyle: "eyes",
      name: "BayMax 助手",
    });
    assert.equal(getLoomiDisplayName(afterRename.loomiAppearance), "BayMax 助手");

    const afterMouth = await store.setAppPreferences({
      loomiAppearance: { mouth: "cat", iconStyle: "clean" },
    });
    assert.deepEqual(afterMouth.loomiAppearance, {
      species: "nori",
      palette: "mint",
      mouth: "cat",
      iconStyle: "clean",
      name: "BayMax 助手",
    });

    const reloaded = await new ConfigStore(dir, dir).getAppPreferences();
    assert.deepEqual(reloaded.loomiAppearance, afterMouth.loomiAppearance);

    const clamped = await store.setAppPreferences({
      loomiAppearance: { name: "一二三四五六七八九十一二三四五六七八九十超长尾巴" },
    });
    assert.equal(Array.from(clamped.loomiAppearance?.name ?? "").length, MAX_LOOMI_NAME_LENGTH);

    const sanitized = await store.setAppPreferences({
      loomiAppearance: { species: "unknown" as never, palette: "peach" },
    });
    assert.equal(sanitized.loomiAppearance?.species, "nori");
    assert.equal(sanitized.loomiAppearance?.palette, "peach");
    assert.equal(sanitized.loomiAppearance?.name, clamped.loomiAppearance?.name);

    const resetByEmpty = await store.setAppPreferences({
      loomiAppearance: { name: "   " },
    });
    assert.deepEqual(resetByEmpty.loomiAppearance, {
      species: "nori",
      palette: "peach",
      mouth: "cat",
      iconStyle: "clean",
    });
    assert.equal(getLoomiDisplayName(resetByEmpty.loomiAppearance), DEFAULT_LOOMI_NAME);

    const setThenResetByDefault = await store.setAppPreferences({
      loomiAppearance: { name: "小云" },
    });
    assert.equal(setThenResetByDefault.loomiAppearance?.name, "小云");
    const resetByDefault = await store.setAppPreferences({
      loomiAppearance: { name: DEFAULT_LOOMI_NAME },
    });
    assert.equal("name" in (resetByDefault.loomiAppearance ?? {}), false);
    assert.equal(getLoomiDisplayName(resetByDefault.loomiAppearance), DEFAULT_LOOMI_NAME);
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
  }
});

test("ConfigStore migrates legacy veloAppearance persisted in preferences.json into loomiAppearance", async () => {
  const dir = await mkdtemp(join(tmpdir(), "veloom-loomi-legacy-appearance-"));
  try {
    await writeFile(
      join(dir, "preferences.json"),
      JSON.stringify({
        veloAppearance: {
          species: "koko",
          palette: "iris",
          mouth: "cat",
          iconStyle: "clean",
          name: "小团子",
        },
      }),
      "utf8"
    );
    const store = new ConfigStore(dir, dir);
    const loaded = await store.getAppPreferences();
    assert.deepEqual(loaded.loomiAppearance, {
      species: "koko",
      palette: "iris",
      mouth: "cat",
      iconStyle: "clean",
      name: "小团子",
    });
    assert.equal(getLoomiDisplayName(loaded.loomiAppearance), "小团子");
    const updated = await store.setAppPreferences({ loomiAppearance: { palette: "peach" } });
    assert.deepEqual(updated.loomiAppearance, {
      species: "koko",
      palette: "peach",
      mouth: "cat",
      iconStyle: "clean",
      name: "小团子",
    });
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
  }
});
