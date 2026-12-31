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
const headerKey = "config/skills/monthly/SKILL.md";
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
