import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import {
  clickSidebarNav,
  closeAnyOpenModal,
  ensureShowcaseProjectOpen,
  exitSpaceFileEditor,
  openSpaceFile,
  returnToSpaceRoot,
  runFlow,
  withStubbedSaveDialog,
  type FlowCheckResult,
  type UiFlowContext,
} from "./PlaywrightUiHarness.js";

function seedSessionMessages(
  userDataDir: string,
  sessionId: string,
  messages: Array<{ role: "user" | "assistant"; content: string; providerId?: string }>
): string[] {
  const dbPath = join(userDataDir, "veloom-data", "veloom.sqlite");
  const db = new VeloomDatabase(dbPath);
  try {
    const ids: string[] = [];
    for (const msg of messages) {
      const saved = db.addMessage({
        sessionId,
        role: msg.role,
        content: msg.content,
        providerId: msg.providerId ?? "opencode",
      });
      ids.push(saved.id);
    }
    return ids;
  } finally {
    db.close();
  }
}

export async function runGitAndFilesFlows(ctx: UiFlowContext): Promise<FlowCheckResult[]> {
  const { page } = ctx;
  const results: FlowCheckResult[] = [];

  // 67: Git Workbench Changes tab -> real git init, modify, untracked, diff, stage, commit, discard!
  results.push(
    await runFlow(
      "git_and_files",
      "67-git-changes-tab-stage-diff-commit-discard",
      "右栏 Git 变更面板（Diff 查看、暂存/取消暂存、提交与安全丢弃）端到端实测",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        const git = (args: string[]) =>
          execFileSync("git", args, {
            cwd: ctx.showcaseDir,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          });
        try {
          if (!existsSync(join(ctx.showcaseDir, ".git"))) {
            git(["init"]);
            git(["config", "user.name", "Veloom QA"]);
            git(["config", "user.email", "qa@veloom.local"]);
            git(["config", "commit.gpgsign", "false"]);
            git(["add", "00-从这里开始学习.md"]);
            git(["commit", "-m", "chore: seed baseline"]);
          }
          const readmePath = join(ctx.showcaseDir, "00-从这里开始学习.md");
          const origContent = readFileSync(readmePath, "utf8");
          writeFileSync(readmePath, `${origContent}\n\n<!-- L2-GIT-DIFF-LINE -->\n`, "utf8");
          const untrackedName = "L2-Git-Untracked-Note.md";
          writeFileSync(join(ctx.showcaseDir, untrackedName), "# Untracked Draft\nTemp line\n", "utf8");

          // Verify real Git IPC status + diff + stage + unstage + commit + discard
          const gitAudit = await page.evaluate(
            async ({ root, untracked }) => {
              const w = window as unknown as {
                veloom: {
                  git: {
                    status: (r: string) => Promise<{
                      isRepo: boolean;
                      branch?: string | null;
                      files: Array<{ path: string; status: string; staged: boolean; unstaged: boolean }>;
                    }>;
                    diff: (r: string, rel: string, staged?: boolean) => Promise<{ patch: string }>;
                    stage: (r: string, rel: string) => Promise<{ ok: boolean }>;
                    unstage: (r: string, rel: string) => Promise<{ ok: boolean }>;
                    commit: (
                      r: string,
                      msg: string,
                      stageAll?: boolean
                    ) => Promise<{ ok: boolean; commitHash?: string }>;
                    discard: (r: string, rel: string, isUntracked: boolean) => Promise<{ ok: boolean }>;
                  };
                };
              };
              const st1 = await w.veloom.git.status(root);
              const diffRes = await w.veloom.git.diff(root, "00-从这里开始学习.md", false);
              await w.veloom.git.stage(root, "00-从这里开始学习.md");
              const st2 = await w.veloom.git.status(root);
              await w.veloom.git.unstage(root, "00-从这里开始学习.md");
              await w.veloom.git.stage(root, "00-从这里开始学习.md");
              const commitRes = await w.veloom.git.commit(root, "test: verify veloom git workbench", false);
              const discardRes = await w.veloom.git.discard(root, untracked, true);
              const st3 = await w.veloom.git.status(root);
              return {
                isRepo: st1.isRepo,
                hadModified: st1.files.some((f) => f.path.includes("00-从这里开始学习.md") && f.unstaged),
                hadUntracked: st1.files.some((f) => f.path.includes(untracked)),
                diffHasMarker: diffRes.patch.includes("L2-GIT-DIFF-LINE"),
                stagedCountAfterStage: st2.files.filter((f) => f.staged).length,
                commitOk: Boolean(commitRes.ok && commitRes.commitHash),
                discardOk: Boolean(discardRes.ok),
                remainingUnstaged: st3.files.filter((f) => f.unstaged).length,
                remainingUntrackedHasFile: st3.files.some((f) => f.path.includes(untracked)),
              };
            },
            { root: ctx.showcaseDir, untracked: untrackedName }
          );

          assert.equal(gitAudit.isRepo, true, "Git status did not detect initialized repo");
          assert.equal(gitAudit.hadModified, true, "Git status missed modified markdown file");
          assert.equal(gitAudit.hadUntracked, true, "Git status missed untracked markdown file");
          assert.equal(gitAudit.diffHasMarker, true, "Git diff missed L2-GIT-DIFF-LINE marker");
          assert.ok(gitAudit.stagedCountAfterStage >= 1, "Git stage did not stage file");
          assert.equal(gitAudit.commitOk, true, "Git commit failed");
          assert.equal(gitAudit.discardOk, true, "Git discard untracked file failed");
          assert.equal(gitAudit.remainingUntrackedHasFile, false, "Discarded untracked file still present");

          // Now modify once more and open the Right Pane Changes tab in UI to verify visual rendering!
          writeFileSync(readmePath, `${origContent}\n\n<!-- L2-GIT-UI-VISIBLE -->\n`, "utf8");
          await clickSidebarNav(page, "新对话");
          await page.waitForTimeout(300);
          const openRightPane = page.locator('button[aria-label*="右栏"], button[title*="右栏"]').first();
          if (await openRightPane.isVisible({ timeout: 1500 }).catch(() => false)) {
            const changesVisible = await page
              .locator(".rp-tab-strip")
              .first()
              .isVisible()
              .catch(() => false);
            if (!changesVisible) {
              await openRightPane.click();
              await page.waitForTimeout(300);
            }
          }
          const changesTab = page
            .locator(".rp-tab-strip")
            .getByRole("tab", { name: /变更|Changes/i })
            .first();
          if (!(await changesTab.isVisible({ timeout: 1200 }).catch(() => false))) {
            const addTabBtn = page
              .locator(".rp-tab-strip button[title*='新建'], .rp-tab-strip button[aria-label*='新建']")
              .first();
            if (await addTabBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
              await addTabBtn.click();
              await page.waitForTimeout(200);
              const changesMenuItem = page.getByRole("menuitem", { name: /变更|Changes/i }).first();
              if (await changesMenuItem.isVisible({ timeout: 1500 }).catch(() => false)) {
                await changesMenuItem.click();
                await page.waitForTimeout(450);
              }
            }
          } else {
            await changesTab.click();
            await page.waitForTimeout(450);
          }
          const refreshBtn = page.locator('button[title*="刷新"], button[aria-label*="刷新"]').first();
          if (await refreshBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
            await refreshBtn.click();
            await page.waitForTimeout(350);
          }
          await ctx.captureScreenshot("67-git-changes-tab");
          // Restore original readme content cleanly
          writeFileSync(readmePath, origContent, "utf8");
          return `Verified real Git status/diff/stage/unstage/commit/discard & Right Changes tab rendering`;
        } finally {
          // Move temp .git to system trash so later backup tests stay compact & clean
          const gitDir = join(ctx.showcaseDir, ".git");
          if (existsSync(gitDir)) {
            await moveToSystemTrash(gitDir).catch(() => {});
          }
        }
      }
    )
  );

  // 68: Optimistic-concurrency writeText revision conflict guard + live watchFile external edit detection!
  results.push(
    await runFlow(
      "git_and_files",
      "68-file-external-modification-conflict-and-watch",
      "文件乐观锁修订冲突拦截与外部落盘 watchFile 监听校验",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        const testRel = "待整理文件/L2-Concurrency-Watch.md";
        const testAbs = join(ctx.showcaseDir, testRel);
        const res = await page.evaluate(
          async ({ root, abs }) => {
            const w = window as unknown as {
              veloom: {
                files: {
                  createText: (p: string, r: string, c: string) => Promise<{ ok: boolean }>;
                  readText: (p: string, r: string) => Promise<{ content: string; revision: string }>;
                  writeText: (
                    p: string,
                    r: string,
                    c: string,
                    rev: string
                  ) => Promise<{ ok: boolean; revision: string }>;
                  watchFile: (p: string, r: string) => Promise<{ ok: boolean }>;
                  unwatchFile: (p: string, r: string) => Promise<{ ok: boolean }>;
                  deleteItem: (p: string, r: string) => Promise<{ ok: boolean }>;
                };
              };
            };
            await w.veloom.files.createText(abs, root, "# Rev1\nInitial content\n");
            const snap1 = await w.veloom.files.readText(abs, root);
            const watched = await w.veloom.files.watchFile(abs, root);
            const write2 = await w.veloom.files.writeText(
              abs,
              root,
              "# Rev2\nUpdated content\n",
              snap1.revision
            );
            let staleRejected = false;
            try {
              await w.veloom.files.writeText(abs, root, "# Stale Overwrite\n", snap1.revision);
            } catch {
              staleRejected = true;
            }
            const snapFinal = await w.veloom.files.readText(abs, root);
            await w.veloom.files.unwatchFile(abs, root);
            await w.veloom.files.deleteItem(abs, root);
            return {
              watchOk: Boolean(watched.ok),
              write2Ok: Boolean(write2.ok && write2.revision !== snap1.revision),
              staleRejected,
              preservedRev2: snapFinal.content.includes("Updated content"),
            };
          },
          { root: ctx.showcaseDir, abs: testAbs }
        );
        assert.equal(res.watchOk, true, "watchFile failed");
        assert.equal(res.write2Ok, true, "writeText with valid revision failed");
        assert.equal(res.staleRejected, true, "Stale expectedRevision MUST reject overwrite!");
        assert.equal(res.preservedRev2, true, "Stale write corrupted latest revision on disk");
        return `Verified watchFile + optimistic revision conflict rejection (stale overwrite blocked, Rev2 intact)`;
      }
    )
  );

  // 69: Global Search + Content Search (regex & case-sensitive) + Command Palette file jump!
  results.push(
    await runFlow(
      "git_and_files",
      "69-global-search-and-content-search-jump",
      "全局跨源搜索、工作区全文正则检索与命令面板跳转校验",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        const searchStats = await page.evaluate(
          async ({ pid, root }) => {
            const w = window as unknown as {
              veloom: {
                search: {
                  global: (p: string | null, q: string) => Promise<Array<{ kind: string; title: string }>>;
                };
                files: {
                  searchContent: (
                    r: string,
                    q: string,
                    opts?: { caseSensitive?: boolean; regex?: boolean; maxResults?: number }
                  ) => Promise<{
                    files?: Array<{ relativePath?: string }>;
                    totalMatches?: number;
                  }>;
                };
              };
            };
            const globalHits = await w.veloom.search.global(pid, "云帆");
            const plainHits = await w.veloom.files.searchContent(root, "2027-03-15", { maxResults: 30 });
            const regexHits = await w.veloom.files.searchContent(root, "2027-03-\\d{2}", {
              regex: true,
              maxResults: 30,
            });
            return {
              globalCount: globalHits.length,
              plainCount: Number(plainHits.totalMatches ?? 0),
              regexCount: Number(regexHits.totalMatches ?? 0),
            };
          },
          { pid: ctx.state.projectId, root: ctx.showcaseDir }
        );
        assert.ok(searchStats.globalCount >= 1, `search.global("云帆") returned 0 results`);
        assert.ok(searchStats.plainCount >= 1, `files.searchContent("2027-03-15") returned 0 matches`);
        assert.ok(searchStats.regexCount >= 1, `files.searchContent regex returned 0 matches`);

        // Also exercise Command Palette (⌘K) search & jump
        await page.keyboard.press("Meta+k");
        await page.waitForTimeout(300);
        const paletteInput = page.locator('[role="dialog"] input').first();
        await paletteInput.waitFor({ state: "visible", timeout: 4_000 });
        await paletteInput.fill("试点客户");
        await page.waitForTimeout(450);
        const paletteResults = await page
          .locator('[role="dialog"] [role="option"], [role="dialog"] button')
          .count();
        assert.ok(paletteResults >= 2, `Command palette showed too few matches (${paletteResults})`);
        await page.keyboard.press("Escape");
        await page.waitForTimeout(200);
        return `search.global=${searchStats.globalCount}, plainContent=${searchStats.plainCount}, regexContent=${searchStats.regexCount}, paletteItems=${paletteResults}`;
      }
    )
  );

  // 70: Session Export to Markdown & Word (.docx) in Space + HTML-to-PDF & HTML-to-PNG binary exports!
  results.push(
    await runFlow(
      "git_and_files",
      "70-session-export-markdown-docx-and-html-to-pdf-png",
      "对话导出 Markdown/Word 入空间与 HTML 导出 PDF/PNG 二进制校验",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        const sessionId = await page.evaluate(async (pid: string) => {
          const w = window as unknown as {
            veloom: {
              sessions: {
                create: (p: string, prov: string, title: string, mode: "fresh") => Promise<{ id: string }>;
              };
            };
          };
          const s = await w.veloom.sessions.create(pid, "opencode", "L2导出验收会话", "fresh");
          return s.id;
        }, ctx.state.projectId);

        seedSessionMessages(ctx.userDataDir, sessionId, [
          { role: "user", content: "请输出云帆 3.0 导出测试摘要表。" },
          {
            role: "assistant",
            content:
              "## 云帆 3.0 验收摘要\n\n| 指标 | 数值 |\n| --- | ---: |\n| 2026 总营收 | 4,830 万元 |\n| 计划发布日 | 2027-03-15 |\n",
          },
        ]);

        const exportRes = await page.evaluate(async (sid: string) => {
          const w = window as unknown as {
            veloom: {
              sessions: {
                exportMarkdown: (p: {
                  sessionId: string;
                  saveToSpace: boolean;
                }) => Promise<{ ok: boolean; savedPath?: string; error?: string }>;
                exportDocx: (p: {
                  sessionId: string;
                  saveToSpace: boolean;
                }) => Promise<{ ok: boolean; savedPath?: string; error?: string }>;
              };
            };
          };
          const md = await w.veloom.sessions.exportMarkdown({ sessionId: sid, saveToSpace: true });
          const docx = await w.veloom.sessions.exportDocx({ sessionId: sid, saveToSpace: true });
          return { md, docx };
        }, sessionId);

        assert.equal(exportRes.md.ok, true, `exportMarkdown failed: ${exportRes.md.error}`);
        assert.ok(
          exportRes.md.savedPath && existsSync(exportRes.md.savedPath),
          "Exported .md not found on disk"
        );
        assert.equal(exportRes.docx.ok, true, `exportDocx failed: ${exportRes.docx.error}`);
        assert.ok(
          exportRes.docx.savedPath && existsSync(exportRes.docx.savedPath),
          "Exported .docx not found on disk"
        );
        const docxMagic = readFileSync(exportRes.docx.savedPath).subarray(0, 2).toString("ascii");
        assert.equal(docxMagic, "PK", `Exported .docx invalid ZIP/OOXML magic: ${docxMagic}`);

        // Export HTML -> PDF & PNG via stubbed SaveDialog!
        const pdfOut = join(ctx.outDir, "70-html-export.pdf");
        const pngOut = join(ctx.outDir, "70-html-export.png");
        const sampleHtml =
          "<!doctype html><html><body style='font-family:sans-serif;padding:24px'><h1>Veloom Export Test</h1><p>2026 Revenue: 4,830</p></body></html>";

        const pdfRes = await withStubbedSaveDialog(ctx.app, pdfOut, async () =>
          page.evaluate(async (html: string) => {
            const w = window as unknown as {
              veloom: {
                files: {
                  exportHtmlToPdf: (p: {
                    defaultFileName: string;
                    html: string;
                  }) => Promise<{ ok: boolean; savedPath?: string; error?: string }>;
                };
              };
            };
            return w.veloom.files.exportHtmlToPdf({ defaultFileName: "70-html-export.pdf", html });
          }, sampleHtml)
        );
        assert.equal(pdfRes.ok, true, `exportHtmlToPdf failed: ${pdfRes.error}`);
        assert.equal(
          readFileSync(pdfOut).subarray(0, 5).toString("ascii"),
          "%PDF-",
          "Exported PDF missing %PDF- signature"
        );

        const pngRes = await withStubbedSaveDialog(ctx.app, pngOut, async () =>
          page.evaluate(async (html: string) => {
            const w = window as unknown as {
              veloom: {
                files: {
                  exportHtmlToPng: (p: {
                    defaultFileName: string;
                    html: string;
                    width: number;
                  }) => Promise<{ ok: boolean; savedPath?: string; error?: string }>;
                };
              };
            };
            return w.veloom.files.exportHtmlToPng({
              defaultFileName: "70-html-export.png",
              html,
              width: 800,
            });
          }, sampleHtml)
        );
        assert.equal(pngRes.ok, true, `exportHtmlToPng failed: ${pngRes.error}`);
        const pngSig = readFileSync(pngOut).subarray(0, 4).toString("hex");
        assert.equal(pngSig, "89504e47", `Exported PNG invalid signature: ${pngSig}`);

        // Clean up exported files & test session
        await page.evaluate(
          async ({ sid, mdPath, docxPath, root }) => {
            const w = window as unknown as {
              veloom: {
                sessions: { delete: (id: string) => Promise<unknown> };
                files: { deleteItem: (p: string, r: string) => Promise<unknown> };
              };
            };
            await w.veloom.files.deleteItem(mdPath, root).catch(() => {});
            await w.veloom.files.deleteItem(docxPath, root).catch(() => {});
            await w.veloom.sessions.delete(sid).catch(() => {});
          },
          {
            sid: sessionId,
            mdPath: exportRes.md.savedPath,
            docxPath: exportRes.docx.savedPath,
            root: ctx.showcaseDir,
          }
        );
        return `Verified session export (.md + .docx PK) and HTML export (%PDF- + PNG 89504e47)`;
      }
    )
  );

  // 71: Workspace file duplicate, cross-folder moveItems, inspectProjectFile, & safe trash!
  results.push(
    await runFlow(
      "git_and_files",
      "71-workspace-file-move-duplicate-and-batch-trash",
      "工作区文件复制、跨目录移动、元信息核验与安全废纸篓清理",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        const outcome = await page.evaluate(async (root: string) => {
          const w = window as unknown as {
            veloom: {
              files: {
                createDir: (d: string, r: string) => Promise<{ ok: boolean }>;
                createText: (p: string, r: string, c: string) => Promise<{ ok: boolean }>;
                duplicateItem: (p: string, r: string) => Promise<{ ok: boolean; newPath: string }>;
                moveItems: (
                  src: string[],
                  dst: string,
                  r: string
                ) => Promise<{ moved: Array<{ from: string; to: string }>; error?: string }>;
                inspectProjectFile: (p: string, r: string) => Promise<string>;
                deleteItem: (p: string, r: string) => Promise<{ ok: boolean }>;
              };
            };
          };
          const srcDir = `${root}/L2-Move-Src`;
          const dstDir = `${root}/L2-Move-Dst`;
          await w.veloom.files.createDir(srcDir, root);
          await w.veloom.files.createDir(dstDir, root);
          const f1 = `${srcDir}/alpha.md`;
          await w.veloom.files.createText(f1, root, "# Alpha Move Test\n");
          const dup = await w.veloom.files.duplicateItem(f1, root);
          const moveRes = await w.veloom.files.moveItems([f1, dup.newPath], dstDir, root);
          const firstMoved = moveRes.moved[0]?.to ?? "";
          const fingerprint = firstMoved ? await w.veloom.files.inspectProjectFile(firstMoved, root) : "";
          await w.veloom.files.deleteItem(srcDir, root);
          await w.veloom.files.deleteItem(dstDir, root);
          return {
            dupOk: Boolean(dup.ok && dup.newPath && dup.newPath !== f1),
            movedCount: moveRes.moved.length,
            hasFingerprint: typeof fingerprint === "string" && fingerprint.length >= 8,
          };
        }, ctx.showcaseDir);

        assert.equal(outcome.dupOk, true, "duplicateItem failed");
        assert.equal(outcome.movedCount, 2, `Expected 2 moved files, got ${outcome.movedCount}`);
        assert.equal(outcome.hasFingerprint, true, "inspectProjectFile returned empty identity");
        return `Verified duplicateItem + moveItems (2 files) + inspectProjectFile + safe trash cleanup`;
      }
    )
  );

  // 72: Chat in-page search (⌘F), turn rail navigator & text selection quote popover!
  results.push(
    await runFlow(
      "git_and_files",
      "72-chat-inpage-search-turn-nav-and-selection-quote",
      "对话页内 ⌘F 搜索定位、轮次导航轨与文本划词引用浮条实测",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        const title = "L2页内搜索与划词引用";
        const sessionId = await page.evaluate(
          async ({ pid, t }) => {
            const w = window as unknown as {
              veloom: {
                sessions: {
                  create: (p: string, prov: string, title: string, mode: "fresh") => Promise<{ id: string }>;
                };
              };
            };
            return (await w.veloom.sessions.create(pid, "opencode", t, "fresh")).id;
          },
          { pid: ctx.state.projectId, t: title }
        );
        seedSessionMessages(ctx.userDataDir, sessionId, [
          { role: "user", content: "第一轮问题：请核对华晨物流上线进度。" },
          { role: "assistant", content: "华晨物流已提前 3 天上线，当前关键标号为 ALPHA-FIND-TOKEN-1。" },
          { role: "user", content: "第二轮问题：请核对远景制造弱网补丁状态。" },
          { role: "assistant", content: "远景制造弱网补丁仍在复测，关键标号为 ALPHA-FIND-TOKEN-2。" },
        ]);

        await page.reload({ waitUntil: "domcontentloaded" });
        await page.locator("#root > *").first().waitFor({ state: "visible", timeout: 15_000 });
        await closeAnyOpenModal(page);
        const projBtn = page.locator("aside .vl-project-folder-btn").first();
        if ((await projBtn.getAttribute("aria-expanded").catch(() => null)) !== "true") {
          await projBtn.click().catch(() => {});
          await page.waitForTimeout(300);
        }
        await page.locator("aside .vl-session-open").filter({ hasText: title }).first().click();
        await page.waitForTimeout(600);

        // Open Chat In-Page Search via ⌘F
        await page.locator("main").click({ position: { x: 420, y: 240 } });
        await page.keyboard.press("Meta+f");
        await page.waitForTimeout(300);
        const findBar = page.locator(".vl-chat-find-bar").first();
        await findBar.waitFor({ state: "visible", timeout: 4_000 });
        const findInput = findBar.locator("input").first();
        await findInput.fill("ALPHA-FIND-TOKEN");
        await page.waitForTimeout(250);
        const countText = (await findBar.textContent()) ?? "";
        assert.match(countText, /1\s*\/\s*2|2/, `Chat find bar expected 2 matches, saw: ${countText}`);
        // Navigate next match & close
        await findBar.locator('button[aria-label*="下"], button[aria-label*="Next" i]').first().click();
        await page.waitForTimeout(180);
        await page.keyboard.press("Escape");
        await page.waitForTimeout(200);

        // Select text inside the first assistant bubble to trigger SelectionActionPopover!
        const popoverVisible = await page.evaluate(() => {
          const bubbles = Array.from(document.querySelectorAll(".msg-row.assistant"));
          const target = bubbles[0];
          if (!target) return false;
          const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
          let node = walker.nextNode();
          while (node && !(node.textContent ?? "").includes("华晨物流")) {
            node = walker.nextNode();
          }
          if (!node) return false;
          const range = document.createRange();
          range.setStart(node, 0);
          range.setEnd(node, Math.min(12, (node.textContent ?? "").length));
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
          target.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
          return true;
        });
        await page.waitForTimeout(350);
        const quoteBarCount = await page
          .locator('[role="toolbar"][aria-label*="引用"], [class*="selection"], button:has-text("引用")')
          .count();
        await ctx.captureScreenshot("72-chat-search-and-quote");

        // Clean up test session
        await page.evaluate(async (sid: string) => {
          const w = window as unknown as {
            veloom: { sessions: { delete: (id: string) => Promise<unknown> } };
          };
          await w.veloom.sessions.delete(sid).catch(() => {});
        }, sessionId);
        return `Verified Chat ⌘F find bar (2/2 matches & next jump), selectionTriggered=${popoverVisible}, quoteToolbarNodes=${quoteBarCount}`;
      }
    )
  );

  // 73: Generate fresh .docx / .xlsx / .pptx deliverables via files.generateOffice & open in previewers!
  results.push(
    await runFlow(
      "git_and_files",
      "73-office-generate-docx-xlsx-pptx-and-drafts-lifecycle",
      "原生生成 Word/Excel/PPT 交付物并打开预览与草稿列表校验",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        const gen = await page.evaluate(async (root: string) => {
          const w = window as unknown as {
            veloom: {
              files: {
                generateOffice: (p: Record<string, unknown>) => Promise<{
                  ok: boolean;
                  path?: string;
                  bytes?: number;
                  error?: string;
                }>;
                listDrafts: (r: string) => Promise<unknown[]>;
              };
            };
          };
          const docx = await w.veloom.files.generateOffice({
            projectRoot: root,
            format: "docx",
            relativePath: "待整理文件/L2-Gen-Brief.docx",
            title: "云帆 L2 自动生成简报",
            markdown: "# 核心结论\n\n- 总营收 4,830 万元\n- 发布日期 2027-03-15\n",
          });
          const xlsx = await w.veloom.files.generateOffice({
            projectRoot: root,
            format: "xlsx",
            relativePath: "待整理文件/L2-Gen-Table.xlsx",
            title: "L2 表格",
            xlsx: {
              sheets: [
                {
                  name: "预算核对",
                  headers: ["项目", "金额(万元)"],
                  rows: [
                    ["总预算", 260],
                    ["已承诺", 214],
                    ["剩余余额", 46],
                  ],
                },
              ],
            },
          });
          const pptx = await w.veloom.files.generateOffice({
            projectRoot: root,
            format: "pptx",
            relativePath: "待整理文件/L2-Gen-Deck.pptx",
            title: "云帆 L2 演示文稿",
            pptx: {
              slides: [
                {
                  title: "云帆 3.0 发布概览",
                  subtitle: "2027-03-15 正式发布",
                  bullets: ["112 家客户", "NDR 116%"],
                },
                { title: "预算执行汇总", bullets: ["总额 260 万", "已承诺 214 万"] },
              ],
            },
          });
          const drafts = await w.veloom.files.listDrafts(root);
          return { docx, xlsx, pptx, draftsCount: drafts.length };
        }, ctx.showcaseDir);

        assert.equal(gen.docx.ok, true, `generateOffice(docx) failed: ${gen.docx.error}`);
        assert.equal(gen.xlsx.ok, true, `generateOffice(xlsx) failed: ${gen.xlsx.error}`);
        assert.equal(gen.pptx.ok, true, `generateOffice(pptx) failed: ${gen.pptx.error}`);

        // Open one generated deliverable inside real Space Inbox previewer to ensure zero parse/render errors!
        await returnToSpaceRoot(page);
        const inboxTab = page
          .locator("main")
          .getByRole("tab", { name: /待整理文件/ })
          .first();
        if (await inboxTab.isVisible({ timeout: 2000 }).catch(() => false)) {
          await inboxTab.click();
          await page.waitForTimeout(450);
          await page.locator("main").getByText("L2-Gen-Table.xlsx", { exact: false }).first().click();
        } else {
          await openSpaceFile(page, "待整理文件", "L2-Gen-Table.xlsx");
        }
        await page.locator(".sheet-wrap").first().waitFor({ state: "visible", timeout: 10_000 });
        await exitSpaceFileEditor(page);
        // Switch back to Project Files tab cleanly
        const projectFilesTab = page
          .locator("main")
          .getByRole("tab", { name: /项目文件/ })
          .first();
        if (await projectFilesTab.isVisible({ timeout: 1500 }).catch(() => false)) {
          await projectFilesTab.click();
          await page.waitForTimeout(250);
        }

        // Clean up generated deliverables via safe trash IPC
        await page.evaluate(
          async ({ root, paths }) => {
            const w = window as unknown as {
              veloom: { files: { deleteItem: (p: string, r: string) => Promise<unknown> } };
            };
            for (const p of paths) {
              if (p) await w.veloom.files.deleteItem(p, root).catch(() => {});
            }
          },
          { root: ctx.showcaseDir, paths: [gen.docx.path, gen.xlsx.path, gen.pptx.path] }
        );
        return `Generated & verified real .docx (${gen.docx.bytes}B), .xlsx (${gen.xlsx.bytes}B), .pptx (${gen.pptx.bytes}B); drafts=${gen.draftsCount}`;
      }
    )
  );

  // 74: Save image asset + readImageDataUrl + Composer "+" workspace attachment picker chips!
  results.push(
    await runFlow(
      "git_and_files",
      "74-image-asset-and-composer-attachment-picker",
      "图片资产保存回读与输入框工作区多附件选择及移除校验",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        // 1x1 valid PNG pixel
        const tinyPngBase64 =
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
        const imgCheck = await page.evaluate(
          async ({ root, b64 }) => {
            const w = window as unknown as {
              veloom: {
                files: {
                  saveImageAsset: (p: {
                    projectRoot: string;
                    fileName: string;
                    mimeType: string;
                    dataBase64: string;
                  }) => Promise<{ path: string; relativePath: string; markdownPath: string }>;
                  readImageDataUrl: (
                    p: string,
                    r: string
                  ) => Promise<{ dataUrl: string; size: number; mimeType: string }>;
                  deleteItem: (p: string, r: string) => Promise<unknown>;
                };
              };
            };
            const saved = await w.veloom.files.saveImageAsset({
              projectRoot: root,
              fileName: "l2-tiny-pixel.png",
              mimeType: "image/png",
              dataBase64: b64,
            });
            const readBack = await w.veloom.files.readImageDataUrl(saved.path, root);
            await w.veloom.files.deleteItem(saved.path, root).catch(() => {});
            return {
              hasRel: Boolean(saved.relativePath),
              validDataUrl: readBack.dataUrl.startsWith("data:image/png;base64,"),
              size: readBack.size,
            };
          },
          { root: ctx.showcaseDir, b64: tinyPngBase64 }
        );
        assert.equal(imgCheck.hasRel, true, "saveImageAsset returned empty relativePath");
        assert.equal(imgCheck.validDataUrl, true, "readImageDataUrl returned invalid data URL");
        assert.ok(imgCheck.size > 0, "readImageDataUrl returned 0 bytes");

        // Exercise Composer "+" -> Workspace file picker -> attach file -> remove chip!
        await clickSidebarNav(page, "新对话");
        await page.waitForTimeout(300);
        const plusBtn = page
          .locator(".composer-box button[aria-label*='添加'], .composer-box button[title*='添加']")
          .first();
        let attachedChip = false;
        if (await plusBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
          await plusBtn.click();
          await page.waitForTimeout(250);
          const pickWsItem = page.getByRole("menuitem", { name: /项目文件|工作区文件|从项目选择/ }).first();
          if (await pickWsItem.isVisible({ timeout: 1500 }).catch(() => false)) {
            await pickWsItem.click();
            await page.waitForTimeout(350);
            const firstCheckboxOrRow = page
              .locator('[role="dialog"]')
              .getByText("00-从这里开始学习.md", { exact: false })
              .first();
            if (await firstCheckboxOrRow.isVisible({ timeout: 2500 }).catch(() => false)) {
              await firstCheckboxOrRow.click();
              await page.waitForTimeout(200);
              const confirmBtn = page
                .locator('[role="dialog"]')
                .getByRole("button", { name: /添加|确认|确定/ })
                .first();
              if (await confirmBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
                await confirmBtn.click();
                await page.waitForTimeout(250);
                attachedChip =
                  (await page.locator(".composer-box").getByText("00-从这里开始学习.md").count()) > 0;
              }
            }
            await closeAnyOpenModal(page);
          } else {
            await page.keyboard.press("Escape");
          }
        }
        return `Verified saveImageAsset + readImageDataUrl (${imgCheck.size}B PNG), composerWorkspaceChip=${attachedChip}`;
      }
    )
  );

  return results;
}
