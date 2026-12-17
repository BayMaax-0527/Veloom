import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { DEFAULT_VELO_APPEARANCE } from "../packages/shared/src/Types.js";

test("ConfigStore persists partial Velo appearance patches and sanitizes invalid fields", async () => {
  const dir = await mkdtemp(join(tmpdir(), "veloom-velo-appearance-"));
  try {
    const store = new ConfigStore(dir, dir);
    const initial = await store.getAppPreferences();
    assert.deepEqual(initial.veloAppearance, DEFAULT_VELO_APPEARANCE);

    const afterSpecies = await store.setAppPreferences({
      veloAppearance: { species: "nori", palette: "mint" },
    });
    assert.deepEqual(afterSpecies.veloAppearance, {
      species: "nori",
      palette: "mint",
      mouth: "smile",
      iconStyle: "eyes",
    });

    const afterMouth = await store.setAppPreferences({
      veloAppearance: { mouth: "cat", iconStyle: "clean" },
    });
    assert.deepEqual(afterMouth.veloAppearance, {
      species: "nori",
      palette: "mint",
      mouth: "cat",
      iconStyle: "clean",
    });

    const reloaded = await new ConfigStore(dir, dir).getAppPreferences();
    assert.deepEqual(reloaded.veloAppearance, afterMouth.veloAppearance);

    const sanitized = await store.setAppPreferences({
      veloAppearance: { species: "unknown" as never, palette: "peach" },
    });
    assert.deepEqual(sanitized.veloAppearance, {
      species: "nori",
      palette: "peach",
      mouth: "cat",
      iconStyle: "clean",
    });
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
  }
});
