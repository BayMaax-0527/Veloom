import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import JSZip from "jszip";
import { exportBackupBuffer, restoreBackupBuffer } from "../apps/desktop/src/BackupArchive.js";
import { encryptBackupBuffer } from "../apps/desktop/src/BackupCrypto.js";
import {
  approveRestoredPersonalSkillOp,
  type PersonalSkillsContext,
  readPersonalSkillOp,
  readPersonalSkillShard,
  savePersonalSkillOp,
} from "../packages/config-store/src/StorePersonalSkills.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";

const summary = {
  name: "monthly",
  description: "集团月报",
  kind: "replication",
  targetFormat: "xlsx",
  body: "按入账月份汇总，依次读取各片。",
} as const;
const shards = [
  { name: "sources", title: "凭证", contentMarkdown: "核对归属部门。\n" },
  { name: "deduct", title: "内部抵销", contentMarkdown: "按固定比例抵销。" },
  { name: "skill", title: "图表", contentMarkdown: "图表覆盖本期末行。" },
  { name: "tokens", title: "主题色", contentMarkdown: "采用 #007D77。" },
];
const updated = "按实际金额抵销。";
const passphrase = "replication backup fixture";
const config = (root: string): PersonalSkillsContext => ({
  configDir: join(root, "config"),
  serialize: (op) => op(),
});
const shardKey = "config/skills/monthly/shards/deduct.md";
const headerKey = "config/skills/monthly/REFERENCE.md";
const legacyHeaderKey = "config/skills/monthly/SKILL.md";
const registryKey = "config/personal-skills.json";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
async function setup(t: TestContext) {
  const root = isolatedRoot(t);
  const src = join(root, "source"),
    dst = join(root, "target");
  const original = await savePersonalSkillOp(config(src), { ...summary, shards });
  await cp(src, dst, { recursive: true });
  return { src, dst, id: original.id };
}
async function exportPayload(src: string, encrypted = false) {
  return (await exportBackupBuffer({ dataDir: src, encrypted, passphrase })).buffer;
}
async function restore(dst: string, zipBuffer: Buffer) {
  const result = await restoreBackupBuffer({ dataDir: dst, zipBuffer, passphrase });
  assert.equal(result.ok, true, result.error);
}
async function editArchive(src: string, edit: (zip: JSZip) => void, encrypted = false) {
  const zip = await JSZip.loadAsync(await exportPayload(src));
  edit(zip);
  // Regenerate the outer inventory so completeness is checked against the skill catalog.
  const files = Object.values(zip.files)
    .filter((f) => !f.dir && f.name !== "manifest.json")
    .map((f) => f.name)
    .reverse();
  zip.file("manifest.json", JSON.stringify({ schema: "veloom-backup-v3", files, fileCount: files.length }));
  const plain = await zip.generateAsync({ type: "nodebuffer" });
  return encrypted ? encryptBackupBuffer(plain, passphrase, { scope: "global" }) : plain;
}
for (const encrypted of [false, true]) {
  const mode = encrypted ? "encrypted" : "sanitized";
  test(
    mode + " name isolation: keep both same-name entries when restoring their shared backup",
    async (t) => {
      const { src, id } = await setup(t);
      const ordinary = await savePersonalSkillOp(config(src), {
        name: summary.name,
        description: "普通说明",
        body: "普通技能原文",
      });
      const fresh = join(src, "..", "empty");
      await restore(fresh, await exportPayload(src, encrypted));
      const normal = await readPersonalSkillOp(config(fresh).configDir, ordinary.id);
      const table = await readPersonalSkillOp(config(fresh).configDir, id);
      assert.equal(normal.skill.kind, undefined);
      assert.equal(normal.body, "普通技能原文");
      assert.equal(table.skill.kind, "replication");
      assert.equal(table.body, summary.body);
      assert.deepEqual(table.shards, shards);
      assert.equal(normal.skill.pendingRestoreApproval, !encrypted);
      assert.equal(table.skill.pendingRestoreApproval, !encrypted);
    }
  );
  test(
    mode + " name isolation: importing a reference cannot displace an unrelated local ordinary skill",
    async (t) => {
      const { src, id } = await setup(t);
      const fresh = join(src, "..", "other-profile");
      const ordinary = await savePersonalSkillOp(config(fresh), {
        name: summary.name,
        description: "普通说明",
        body: "普通技能原文",
      });
      const incoming = await exportPayload(src, encrypted);
      const outgoing = await exportPayload(fresh, encrypted);
      await restore(fresh, incoming);
      const normal = await readPersonalSkillOp(config(fresh).configDir, ordinary.id);
      assert.equal(normal.body, "普通技能原文");
      assert.equal(normal.skill.enabled, true);
      const table = await readPersonalSkillOp(config(fresh).configDir, id);
      assert.equal(table.skill.kind, "replication");
      assert.equal(table.body, summary.body);
      assert.deepEqual(table.shards, shards);
      assert.notEqual(normal.skill.slug, table.skill.slug);
      assert.equal(table.skill.pendingRestoreApproval, !encrypted);
      if (!encrypted) await approveRestoredPersonalSkillOp(config(fresh), id);
      await restore(fresh, incoming);
      const again = await readPersonalSkillOp(config(fresh).configDir, id);
      assert.equal(again.skill.path, table.skill.path);
      assert.equal(again.skill.enabled, true);
      // Reverse the import direction. A local reference must retain its identity and shards too.
      await restore(src, outgoing);
      const kept = await readPersonalSkillOp(config(src).configDir, id);
      assert.equal(kept.skill.enabled, true);
      assert.deepEqual(kept.shards, shards);
      const added = await readPersonalSkillOp(config(src).configDir, ordinary.id);
      assert.equal(added.body, "普通技能原文");
      assert.equal(added.skill.pendingRestoreApproval, !encrypted);
    }
  );
  test(
    mode +
      " restores legacy replication entries and current references in the same profile without changing their identity",
    async (t) => {
      const { src, dst, id } = await setup(t);
      const current = await exportPayload(src, encrypted);
      const registry = JSON.parse(await readFile(join(src, registryKey), "utf8"));
      delete registry.skills[0].entryFile;
      await writeFile(join(src, registryKey), JSON.stringify(registry));
      await rename(join(src, headerKey), join(src, legacyHeaderKey));
      const old = await exportPayload(src, encrypted);
      const fresh = join(src, "..", "fresh");
      await restore(fresh, current);
      const record = await readPersonalSkillOp(config(fresh).configDir, id);
      assert.equal(record.skill.path, join(fresh, headerKey));
      assert.equal(record.skill.enabled, encrypted);
      assert.equal(record.skill.pendingRestoreApproval, !encrypted);
      assert.deepEqual(record.shards, shards);
      await assert.rejects(readFile(join(fresh, legacyHeaderKey)), { code: "ENOENT" });
      // A local reference is already present. Restoring an older backup must select the archived entry.
      await restore(dst, old);
      const legacy = await readPersonalSkillOp(config(dst).configDir, id);
      assert.equal(legacy.skill.path, join(dst, legacyHeaderKey));
      assert.equal(legacy.skill.pendingRestoreApproval, !encrypted);
      assert.equal(legacy.skill.externallyModified, false);
      assert.deepEqual(legacy.shards, shards);
      if (!encrypted) await approveRestoredPersonalSkillOp(config(dst), id);
      assert.equal(
        await readPersonalSkillShard(config(dst).configDir, id, "deduct"),
        shards[1].contentMarkdown
      );
      await restore(dst, current);
      const again = await readPersonalSkillOp(config(dst).configDir, id);
      assert.equal(again.skill.path, join(dst, headerKey));
      assert.equal(again.skill.pendingRestoreApproval, !encrypted);
      assert.equal(again.skill.externallyModified, false);
      assert.deepEqual(again.shards, shards);
    }
  );
  test(
    mode + " rejects a reference whose primary file is missing even if an old SKILL.md exists",
    async (t) => {
      const { src, dst } = await setup(t);
      const zipBuffer = await editArchive(
        src,
        (z) => {
          z.remove(headerKey);
          z.file(legacyHeaderKey, "stale");
        },
        encrypted
      );
      const result = await restoreBackupBuffer({ dataDir: dst, zipBuffer, passphrase });
      assert.equal(result.ok, false);
      assert.match(result.error ?? "", /REFERENCE\.md/);
      assert.deepEqual(await readFile(join(dst, headerKey)), await readFile(join(src, headerKey)));
    }
  );
  test(
    mode + " backup restores a one-shard change and retains the full skill and approval policy",
    async (t) => {
      const { src, dst, id } = await setup(t);
      const before = await readFile(join(dst, headerKey));
      await savePersonalSkillOp(config(src), {
        ...summary,
        overwriteManagedId: id,
        shards: [{ name: "deduct", contentMarkdown: updated }],
      });
      const payload = await exportPayload(src, encrypted);
      await restore(dst, payload);
      assert.deepEqual(await readFile(join(dst, headerKey)), before);
      const { skill, shards: restored } = await readPersonalSkillOp(config(dst).configDir, id);
      assert.equal(skill.kind, "replication");
      assert.equal(skill.targetFormat, "xlsx");
      assert.equal(skill.pendingRestoreApproval, !encrypted);
      assert.equal(skill.enabled, encrypted);
      assert.equal(skill.externallyModified, false);
      const expected = shards.map((s) => (s.name === "deduct" ? { ...s, contentMarkdown: updated } : s));
      assert.deepEqual(restored, expected);
      assert.deepEqual(
        skill.shards,
        expected.map(({ contentMarkdown, ...other }) => ({
          ...other,
          sizeBytes: Buffer.byteLength(contentMarkdown),
          sha256: digest(contentMarkdown),
        }))
      );
      if (!encrypted) {
        await assert.rejects(readPersonalSkillShard(config(dst).configDir, id, "deduct"));
        await approveRestoredPersonalSkillOp(config(dst), id);
      }
      assert.equal(await readPersonalSkillShard(config(dst).configDir, id, "deduct"), updated);
      await restore(dst, payload);
      const same = await readPersonalSkillOp(config(dst).configDir, id);
      assert.equal(same.skill.enabled, true);
      assert.equal(same.skill.pendingRestoreApproval, false);
    }
  );
  test(mode + " archive cannot fill a missing declared shard with the local copy", async (t) => {
    const { src, dst } = await setup(t);
    const prior = await readFile(join(dst, registryKey));
    const zipBuffer = await editArchive(
      src,
      (z) => {
        z.remove(shardKey);
        z.file(headerKey, "Unrelated changes must not be partially published");
      },
      encrypted
    );
    let pauses = 0;
    const result = await restoreBackupBuffer({ dataDir: dst, zipBuffer, passphrase }, async (apply) => {
      pauses++;
      return apply();
    });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /deduct\.md/);
    assert.equal(pauses, 0);
    assert.deepEqual(await readFile(join(dst, registryKey)), prior);
    assert.deepEqual(await readFile(join(dst, headerKey)), await readFile(join(src, headerKey)));
  });
  test(mode + " archive with a stale catalog cannot reactivate a changed shard", async (t) => {
    const { src, dst, id } = await setup(t);
    const changed = "按固定数额抵销。";
    assert.equal(Buffer.byteLength(changed), Buffer.byteLength(shards[1]!.contentMarkdown));
    const payload = await editArchive(
      src,
      (z) => {
        z.file(shardKey, changed);
      },
      encrypted
    );
    await restore(dst, payload);
    const { skill } = await readPersonalSkillOp(config(dst).configDir, id);
    assert.equal(skill.enabled, false);
    assert.equal(skill.pendingRestoreApproval, true);
    assert.equal(skill.externallyModified, true);
    assert.equal(skill.shards?.[1]?.sha256, digest(shards[1]!.contentMarkdown));
    await assert.rejects(readPersonalSkillShard(config(dst).configDir, id, "deduct"));
    await approveRestoredPersonalSkillOp(config(dst), id);
    assert.equal(await readPersonalSkillShard(config(dst).configDir, id, "deduct"), changed);
  });
}
test("fresh sanitized restore preserves replication metadata and requires one approval", async (t) => {
  const { src, id } = await setup(t);
  const fresh = join(src, "..", "new");
  await restore(fresh, await exportPayload(src));
  const result = await readPersonalSkillOp(config(fresh).configDir, id);
  assert.equal(result.skill.kind, "replication");
  assert.equal(result.skill.targetFormat, "xlsx");
  assert.equal(result.skill.pendingRestoreApproval, true);
  assert.equal(result.skill.enabled, false);
  assert.deepEqual(result.shards, shards);
  await approveRestoredPersonalSkillOp(config(fresh), id);
  assert.equal(
    await readPersonalSkillShard(config(fresh).configDir, id, "skill"),
    shards[2]!.contentMarkdown
  );
});
test("an unsigned shard-only archive without a registry still revokes local approval", async (t) => {
  const { src, dst, id } = await setup(t);
  const payload = await editArchive(src, (z) => {
    for (const key of Object.keys(z.files)) if (!z.files[key]!.dir) z.remove(key);
    z.file(shardKey, updated);
  });
  await restore(dst, payload);
  const { skill } = await readPersonalSkillOp(config(dst).configDir, id);
  assert.equal(skill.enabled, false);
  assert.equal(skill.pendingRestoreApproval, true);
  assert.equal(skill.externallyModified, true);
});
test("restore checks local bytes as well as matching manifests", async (t) => {
  const { src, dst, id } = await setup(t);
  await writeFile(join(dst, shardKey), updated);
  await restore(dst, await exportPayload(src));
  const { skill } = await readPersonalSkillOp(config(dst).configDir, id);
  assert.equal(skill.pendingRestoreApproval, true);
  assert.equal(skill.externallyModified, false);
});
test("only declared reserved names are portable, with the usual unencrypted redaction", async (t) => {
  const { src, dst } = await setup(t);
  const root = join(src, "config/skills/monthly/shards");
  await writeFile(join(root, "secrets.md"), "outside");
  await writeFile(join(root, "tokens.md"), "password=synthetic-secret");
  const archive = await JSZip.loadAsync(await exportPayload(src));
  assert.equal(archive.file("config/skills/monthly/shards/secrets.md"), null);
  const redacted = await archive.file("config/skills/monthly/shards/tokens.md")!.async("string");
  assert.doesNotMatch(redacted, /synthetic-secret/);
  for (const path of ["nested/SKILL.md", "shards/secrets.md", "shards/SKILL.md"]) {
    const zipBuffer = await editArchive(src, (z) => {
      z.file("config/skills/monthly/" + path, "nested");
    });
    const result = await restoreBackupBuffer({ dataDir: dst, zipBuffer });
    assert.equal(result.ok, false, path);
  }
});
test("legacy single-file backup stays readable and cannot bypass approval", async (t) => {
  const root = isolatedRoot(t);
  const src = join(root, "src"),
    dst = join(root, "dst");
  await mkdir(join(src, "config/skills/legacy"), { recursive: true });
  await writeFile(join(src, "config/skills/legacy/SKILL.md"), "# Plain body\n");
  await restore(dst, await exportPayload(src));
  const restored = JSON.parse(await readFile(join(dst, registryKey), "utf8")).skills[0];
  assert.equal(restored.pendingRestoreApproval, true);
  assert.equal(restored.enabled, false);
  assert.equal(restored.shards, undefined);
  assert.equal((await readPersonalSkillOp(config(dst).configDir, restored.id)).body, "# Plain body");
});

test("export identifies a missing managed shard rather than creating an incomplete archive", async (t) => {
  const { src } = await setup(t);
  await rename(join(src, shardKey), join(src, "missing.md"));
  for (const encrypted of [false, true]) {
    await assert.rejects(exportPayload(src, encrypted), /monthly\/shards\/deduct\.md/);
  }
});
test("restoring an existing unsharded managed skill preserves the ID and pending review", async (t) => {
  const root = isolatedRoot(t);
  const src = join(root, "source"),
    dst = join(root, "target");
  const { id } = await savePersonalSkillOp(config(src), summary);
  await restore(dst, await exportPayload(src));
  const { skill, body } = await readPersonalSkillOp(config(dst).configDir, id);
  assert.equal(body, summary.body);
  assert.equal(skill.kind, summary.kind);
  assert.equal(skill.targetFormat, summary.targetFormat);
  assert.equal(skill.pendingRestoreApproval, true);
  assert.equal(skill.shards, undefined);
});
