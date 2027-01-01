import assert from "node:assert/strict";
import { mkdtemp, realpath, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { compileFileAttachmentForPrompt } from "../apps/desktop/src/DocumentPromptCompiler.js";
import { assertProjectFileIdentities } from "../apps/desktop/src/ProjectFileIdentity.js";
import {
  projectFileIdentity,
  readEditableText,
  renameProjectItem,
  resolveProjectPath,
  saveEditableText,
} from "../packages/shared/src/ProjectFiles.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { movedAttachment } from "../packages/ui/src/app/ProjectPathChanges.js";

test("draft file follows app saves and rename, rejects missing and externally replaced names", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "veloom-draft-")));
  t.after(() => moveToSystemTrash(root).catch(() => {}));
  const from = join(root, "报价.md");
  await writeFile(from, "初稿");
  const initial = {
    id: "file:" + from,
    kind: "file" as const,
    name: "报价.md",
    path: from,
    relativePath: "报价.md",
    fileIdentity: await projectFileIdentity(from),
  };
  const context = {
    projectRoot: root,
    authorizedLocalPaths: new Set<string>(),
    assertInsideProject: (path: string, projectRoot: string) => resolveProjectPath(projectRoot, path),
  };
  const { revision } = await readEditableText(from);
  const second = await saveEditableText(root, from, "更新", revision);
  await saveEditableText(root, from, "报价待周五复核。", second);
  const to = await renameProjectItem(root, from, "青松最终报价.md");
  const attachment = movedAttachment(initial, { root, from, to, directory: false });
  assert.equal(initial.name, "报价.md");
  assert.equal(attachment.name, "青松最终报价.md");
  await assertProjectFileIdentities([attachment], context);
  const compiled = await compileFileAttachmentForPrompt({ ...context, attachment });
  assert.ok(compiled.textRef.includes("报价待周五复核。"));
  assert.ok(compiled.textRef.includes(to));
  assert.ok(!compiled.textRef.includes(from));
  await rename(to, join(root, "外部改名.md"));
  await assert.rejects(assertProjectFileIdentities([attachment], context), /重新选择/);
  await writeFile(to, "同名替代内容");
  await assert.rejects(assertProjectFileIdentities([attachment], context), /重新选择/);
  await assertProjectFileIdentities(
    [{ ...attachment, fileIdentity: await projectFileIdentity(to) }],
    context
  );
});
