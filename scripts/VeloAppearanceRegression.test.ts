import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import {
  DEFAULT_VELO_APPEARANCE,
  DEFAULT_VELO_NAME,
  getVeloDisplayName,
  MAX_VELO_NAME_LENGTH,
} from "../packages/shared/src/Types.js";

test("ConfigStore persists partial Velo appearance patches, custom names, and sanitizes invalid fields", async () => {
  const dir = await mkdtemp(join(tmpdir(), "veloom-velo-appearance-"));
  try {
    const store = new ConfigStore(dir, dir);
    const initial = await store.getAppPreferences();
    assert.deepEqual(initial.veloAppearance, DEFAULT_VELO_APPEARANCE);
    assert.equal(getVeloDisplayName(initial.veloAppearance), DEFAULT_VELO_NAME);

    const afterSpecies = await store.setAppPreferences({
      veloAppearance: { species: "nori", palette: "mint" },
    });
    assert.deepEqual(afterSpecies.veloAppearance, {
      species: "nori",
      palette: "mint",
      mouth: "smile",
      iconStyle: "eyes",
    });

    const afterRename = await store.setAppPreferences({
      veloAppearance: { name: "  BayMax \n 助手  " },
    });
    assert.deepEqual(afterRename.veloAppearance, {
      species: "nori",
      palette: "mint",
      mouth: "smile",
      iconStyle: "eyes",
      name: "BayMax 助手",
    });
    assert.equal(getVeloDisplayName(afterRename.veloAppearance), "BayMax 助手");

    const afterMouth = await store.setAppPreferences({
      veloAppearance: { mouth: "cat", iconStyle: "clean" },
    });
    assert.deepEqual(afterMouth.veloAppearance, {
      species: "nori",
      palette: "mint",
      mouth: "cat",
      iconStyle: "clean",
      name: "BayMax 助手",
    });

    const reloaded = await new ConfigStore(dir, dir).getAppPreferences();
    assert.deepEqual(reloaded.veloAppearance, afterMouth.veloAppearance);

    const clamped = await store.setAppPreferences({
      veloAppearance: { name: "一二三四五六七八九十一二三四五六七八九十超长尾巴" },
    });
    assert.equal(Array.from(clamped.veloAppearance?.name ?? "").length, MAX_VELO_NAME_LENGTH);

    const sanitized = await store.setAppPreferences({
      veloAppearance: { species: "unknown" as never, palette: "peach" },
    });
    assert.equal(sanitized.veloAppearance?.species, "nori");
    assert.equal(sanitized.veloAppearance?.palette, "peach");
    assert.equal(sanitized.veloAppearance?.name, clamped.veloAppearance?.name);

    const resetByEmpty = await store.setAppPreferences({
      veloAppearance: { name: "   " },
    });
    assert.deepEqual(resetByEmpty.veloAppearance, {
      species: "nori",
      palette: "peach",
      mouth: "cat",
      iconStyle: "clean",
    });
    assert.equal(getVeloDisplayName(resetByEmpty.veloAppearance), DEFAULT_VELO_NAME);

    const setThenResetByDefault = await store.setAppPreferences({
      veloAppearance: { name: "小云" },
    });
    assert.equal(setThenResetByDefault.veloAppearance?.name, "小云");
    const resetByDefault = await store.setAppPreferences({
      veloAppearance: { name: DEFAULT_VELO_NAME },
    });
    assert.equal("name" in (resetByDefault.veloAppearance ?? {}), false);
    assert.equal(getVeloDisplayName(resetByDefault.veloAppearance), DEFAULT_VELO_NAME);
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
  }
});
