import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  buildSpaceInboxRelativePath,
  isDirectChildOfSpaceInbox,
  isSpaceInboxRelativePath,
  isSpaceInboxRootDir,
  resolveGeneratedDeliverableRelPath,
  resolveSpaceInboxAbsPath,
  SPACE_INBOX_DIR_NAME,
} from "../packages/shared/src/SpaceInbox.js";

const repoRoot = process.cwd();

test("SpaceInbox helpers use 待整理文件 as unified disk & tab SSOT", () => {
  assert.equal(SPACE_INBOX_DIR_NAME, "待整理文件");
  assert.equal(resolveSpaceInboxAbsPath("/tmp/workspace"), "/tmp/workspace/待整理文件");
  assert.equal(resolveSpaceInboxAbsPath("C:\\work\\proj"), "C:\\work\\proj\\待整理文件");

  assert.equal(isSpaceInboxRelativePath("待整理文件"), true);
  assert.equal(isSpaceInboxRelativePath("待整理文件/报告.md"), true);
  assert.equal(isSpaceInboxRelativePath("办公文档/报告.md"), false);

  assert.equal(isDirectChildOfSpaceInbox("待整理文件/报告.md"), true);
  assert.equal(isDirectChildOfSpaceInbox("待整理文件/子集/报告.md"), false);
  assert.equal(
    isSpaceInboxRootDir({ name: "待整理文件", relativePath: "待整理文件", isDirectory: true }),
    true
  );
  assert.equal(
    isSpaceInboxRootDir({ name: "待整理文件", relativePath: "sub/待整理文件", isDirectory: true }),
    false
  );

  assert.equal(buildSpaceInboxRelativePath("预算.xlsx"), "待整理文件/预算.xlsx");
  assert.equal(buildSpaceInboxRelativePath("待整理文件/预算.xlsx"), "待整理文件/预算.xlsx");
});

test("resolveGeneratedDeliverableRelPath defaults omitted path to 待整理文件 while preserving explicit paths", () => {
  assert.equal(
    resolveGeneratedDeliverableRelPath("", "Q4 汇报", "deliverable", ".pptx"),
    "待整理文件/Q4 汇报.pptx"
  );
  assert.equal(
    resolveGeneratedDeliverableRelPath(undefined, "产品/路线:图", "deliverable", ".vmap"),
    "待整理文件/产品-路线-图.vmap"
  );
  assert.equal(resolveGeneratedDeliverableRelPath("result", "忽略标题", "fallback", ".docx"), "result.docx");
  assert.equal(
    resolveGeneratedDeliverableRelPath("reports/Q2.docx", "忽略标题", "fallback", ".docx"),
    "reports/Q2.docx"
  );
});

test("All app-generated space save entry points route default outputs to SPACE_INBOX_DIR_NAME", () => {
  for (const rel of [
    "apps/desktop/src/MainIpcCore.ts",
    "apps/desktop/src/MainIpcUsability.ts",
    "packages/ui/src/components/SchedulesView.tsx",
    "packages/ui/src/components/SpaceOfficeActions.ts",
  ]) {
    const src = readFileSync(join(repoRoot, rel), "utf8");
    assert.match(src, /\bSPACE_INBOX_DIR_NAME\b/, `${rel} should import and use SPACE_INBOX_DIR_NAME`);
  }
});
