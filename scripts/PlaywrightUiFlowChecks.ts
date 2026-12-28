import assert from "node:assert/strict";
import { join } from "node:path";
import type { ElectronApplication, Page } from "playwright-core";
import { SPACE_INBOX_DIR_NAME } from "../packages/shared/src/SpaceInbox.js";

export interface FlowCheckResult {
  id: string;
  title: string;
  passed: boolean;
  durationMs: number;
  detail: string;
  screenshot?: string;
}

export interface UiFlowContext {
  app: ElectronApplication;
  page: Page;
  showcaseDir: string;
  outDir: string;
  captureScreenshot: (name: string) => Promise<string>;
}

async function runFlow(
  id: string,
  title: string,
  ctx: UiFlowContext,
  fn: () => Promise<string>
): Promise<FlowCheckResult> {
  const started = Date.now();
  try {
    const detail = await fn();
    console.log(`[L2 PASS] ${id} (${Date.now() - started}ms): ${detail}`);
    return { id, title, passed: true, durationMs: Date.now() - started, detail };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const screenshot = await ctx.captureScreenshot(`fail-${id}`).catch(() => undefined);
    console.error(`[L2 FAIL] ${id} (${Date.now() - started}ms): ${msg.slice(0, 260)}`);
    return {
      id,
      title,
      passed: false,
      durationMs: Date.now() - started,
      detail: msg,
      ...(screenshot ? { screenshot } : {}),
    };
  }
}

async function dismissOnboardingIfOpen(page: Page, timeoutMs = 4500): Promise<boolean> {
  const skipBtn = page.getByRole("button", { name: /^跳过$|^Skip$/i }).first();
  if (await skipBtn.isVisible({ timeout: timeoutMs }).catch(() => false)) {
    await skipBtn.click();
    await page
      .locator(".vl-onboarding-overlay")
      .waitFor({ state: "hidden", timeout: 5_000 })
      .catch(() => {});
    await page.waitForTimeout(250);
    return true;
  }
  return false;
}

async function clickSidebarNav(page: Page, label: string): Promise<void> {
  const btn = page
    .locator("aside")
    .getByRole("button", { name: new RegExp(`^${label}(?:\\s|$)`) })
    .first();
  await btn.waitFor({ state: "visible", timeout: 10_000 });
  await btn.click();
}

export async function runAllUiFlowChecks(ctx: UiFlowContext): Promise<FlowCheckResult[]> {
  const { app, page, showcaseDir } = ctx;
  const results: FlowCheckResult[] = [];

  // Flow 1: Clean-room cold start -> OnboardingWizard -> Fresh empty welcome state (0 auto-created projects!)
  results.push(
    await runFlow("01-cold-start-welcome", "空仓冷启动向导、欢迎页与零自动建目录守卫", ctx, async () => {
      await page.locator("#root > *").first().waitFor({ state: "visible", timeout: 20_000 });
      const sawOnboarding = await dismissOnboardingIfOpen(page, 6000);
      const projects = await page.evaluate(async () => {
        const w = window as unknown as {
          veloom: { projects: { list: () => Promise<Array<{ id: string; path: string }>> } };
        };
        return w.veloom.projects.list();
      });
      assert.equal(
        projects.length,
        0,
        `Clean-room start must have 0 auto-created projects, got ${projects.length}`
      );
      await page
        .getByRole("button", { name: /打开项目文件夹|打开本地项目文件夹/ })
        .first()
        .waitFor({
          state: "visible",
          timeout: 8_000,
        });
      await page
        .getByRole("button", { name: /从备份恢复/ })
        .first()
        .waitFor({
          state: "visible",
          timeout: 8_000,
        });
      await ctx.captureScreenshot("01-cold-start-welcome");
      return `0 auto-created projects; onboarding=${sawOnboarding ? "verified & skipped" : "not shown"}; welcome CTAs visible`;
    })
  );

  // Flow 2: Stub native OS folder dialog once and click the REAL "打开项目文件夹" CTA in the UI!
  let projectId = "";
  results.push(
    await runFlow("02-open-showcase-project", "通过真实按钮打开云帆科技学习案例项目工作区", ctx, async () => {
      await app.evaluate(({ dialog }, targetDir) => {
        const orig = dialog.showOpenDialog.bind(dialog);
        (dialog as unknown as { __vlOrigOpen?: typeof orig }).__vlOrigOpen = orig;
        dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [targetDir] })) as typeof orig;
      }, showcaseDir);

      try {
        await page
          .getByRole("button", { name: /打开项目文件夹|打开本地项目文件夹/ })
          .first()
          .click();
        await page.waitForTimeout(800);
      } finally {
        await app.evaluate(({ dialog }) => {
          const orig = (dialog as unknown as { __vlOrigOpen?: typeof dialog.showOpenDialog }).__vlOrigOpen;
          if (orig) dialog.showOpenDialog = orig;
        });
      }

      const projects = await page.evaluate(async () => {
        const w = window as unknown as {
          veloom: { projects: { list: () => Promise<Array<{ id: string; name: string; path: string }>> } };
        };
        return w.veloom.projects.list();
      });
      assert.equal(projects.length, 1, `Expected 1 opened project, got ${projects.length}`);
      projectId = projects[0]!.id;
      await page
        .getByText(projects[0]!.name, { exact: false })
        .first()
        .waitFor({ state: "visible", timeout: 10_000 });
      await ctx.captureScreenshot("02-showcase-loaded");
      return `Opened project "${projects[0]!.name}" (${projectId}) via real UI button`;
    })
  );

  // Flow 3: Theme switch (Light <-> Dark <-> Light) & Lightweight Usage Popover
  results.push(
    await runFlow("03-theme-and-usage-popover", "亮暗主题切换与左下角极轻用量统计卡", ctx, async () => {
      await dismissOnboardingIfOpen(page, 1200);
      const initialTheme = await page.evaluate(() => document.documentElement.dataset.theme ?? "light");
      const themeBtn = page
        .locator("aside")
        .locator('button[aria-label*="主题"], button[title*="主题"], button[aria-label*="theme" i]')
        .first();
      await themeBtn.click();
      await page.waitForTimeout(250);
      const toggledTheme = await page.evaluate(() => document.documentElement.dataset.theme ?? "light");
      assert.notEqual(toggledTheme, initialTheme, "Theme toggle button must switch data-theme");
      await ctx.captureScreenshot("03-toggled-theme");
      await themeBtn.click();
      await page.waitForTimeout(200);

      const usageBtn = page
        .locator("aside")
        .locator('button[aria-label*="用量"], button[title*="用量"], button[aria-label*="usage" i]')
        .first();
      await usageBtn.waitFor({ state: "visible", timeout: 6_000 });
      await usageBtn.click();
      await page.waitForTimeout(300);
      await page
        .getByText(/用量|今日|本周|查看完整用量/)
        .first()
        .waitFor({ state: "visible", timeout: 5_000 });
      await ctx.captureScreenshot("03b-usage-popover");
      await page.keyboard.press("Escape");
      await page.waitForTimeout(150);
      return `Toggled theme (${initialTheme} -> ${toggledTheme} -> ${initialTheme}) and verified lightweight usage popover`;
    })
  );

  // Flow 4: Settings modal all sections & Storage/Backup native flat layout check
  results.push(
    await runFlow("04-settings-all-sections", "设置全分组遍历与「存储与备份」布局校验", ctx, async () => {
      await clickSidebarNav(page, "设置");
      const modal = page.locator('[role="dialog"]').first();
      await modal.waitFor({ state: "visible", timeout: 10_000 });
      try {
        const navButtons = modal.locator("aside button, nav button");
        const count = await navButtons.count();
        assert.ok(count >= 8, `Expected >= 8 settings sections, found ${count}`);

        let visited = 0;
        for (let i = 0; i < count; i += 1) {
          const btn = navButtons.nth(i);
          const label = (await btn.innerText()).trim();
          if (!label || label.includes("插件")) continue;
          await btn.click();
          await page.waitForTimeout(80);
          visited += 1;
        }

        const storageBtn = modal.getByRole("button", { name: /存储与备份/ }).first();
        await storageBtn.click();
        await page.waitForTimeout(250);
        const modalText = await modal.innerText();
        assert.ok(modalText.includes("手动导出"), "Storage section must show manual export controls");
        assert.ok(modalText.includes("从备份恢复"), "Storage section must show restore button");
        assert.ok(
          modalText.includes(".vbackup") && modalText.includes(".zip"),
          "Storage section must show standard .zip and encrypted .vbackup options"
        );
        await ctx.captureScreenshot("04-settings-storage");
        return `Visited ${visited} settings sections cleanly; verified Storage & Backup flat layout`;
      } finally {
        await page.keyboard.press("Escape").catch(() => {});
        await modal.waitFor({ state: "hidden", timeout: 3_000 }).catch(async () => {
          const closeBtn = modal.locator('button[aria-label*="关闭"], button[title*="关闭"]').first();
          if (await closeBtn.isVisible().catch(() => false)) await closeBtn.click();
        });
      }
    })
  );

  // Flow 5: Plugins — Built-in dedicated SVG icons (Surface / Calendar / Mail) + Marketplace remote icons
  results.push(
    await runFlow(
      "05-plugins-icons-audit",
      "插件市场图标真加载与「Veloom 交互面板」专属图标校验",
      ctx,
      async () => {
        await clickSidebarNav(page, "插件");
        await page.waitForTimeout(800);

        const commonBtn = page.getByRole("button", { name: /通用/ }).first();
        await commonBtn.waitFor({ state: "visible", timeout: 10_000 });
        await commonBtn.click();
        await page.waitForTimeout(450);

        const builtinAudit = await page.evaluate(() => {
          const cards = Array.from(document.querySelectorAll("article.vl-mp-card"));
          return cards.map((card) => {
            const title =
              card.getAttribute("aria-label") ||
              card.querySelector(".vl-mp-card-title")?.textContent?.trim() ||
              "";
            const img = card.querySelector<HTMLImageElement>(".vl-plugin-avatar img");
            return {
              title,
              hasImg: Boolean(img),
              complete: Boolean(img?.complete),
              naturalWidth: img?.naturalWidth ?? 0,
              srcPrefix: (img?.getAttribute("src") ?? "").slice(0, 32),
            };
          });
        });

        const surfaceCard = builtinAudit.find((c) => c.title.includes("交互面板"));
        const calendarCard = builtinAudit.find((c) => c.title.includes("日历"));
        const mailCard = builtinAudit.find((c) => c.title.includes("邮箱"));
        assert.ok(
          surfaceCard && surfaceCard.hasImg && surfaceCard.naturalWidth > 0,
          `Veloom 交互面板 missing dedicated loaded SVG icon: ${JSON.stringify(surfaceCard)}`
        );
        assert.ok(
          calendarCard && calendarCard.hasImg && calendarCard.naturalWidth > 0,
          `Calendar missing icon: ${JSON.stringify(calendarCard)}`
        );
        assert.ok(
          mailCard && mailCard.hasImg && mailCard.naturalWidth > 0,
          `Mail missing icon: ${JSON.stringify(mailCard)}`
        );
        await ctx.captureScreenshot("05a-plugins-installed");

        const marketBtn = page.getByRole("button", { name: /插件市场/ }).first();
        await marketBtn.click();
        // Cold-start clean-room catalog sync fetches the remote index on first open
        await page.locator("article.vl-mp-card").first().waitFor({ state: "visible", timeout: 25_000 });
        await page.waitForTimeout(3500);

        const marketStats = await page.evaluate(() => {
          const cards = Array.from(document.querySelectorAll("article.vl-mp-card"));
          let withLoadedImg = 0;
          let withFailedOrFallback = 0;
          const failedNames: string[] = [];
          for (const card of cards) {
            const img = card.querySelector<HTMLImageElement>(".vl-plugin-avatar img");
            const ok = Boolean(img && img.complete && img.naturalWidth > 0);
            if (ok) withLoadedImg += 1;
            else {
              withFailedOrFallback += 1;
              failedNames.push(card.getAttribute("aria-label") || "unknown");
            }
          }
          return {
            total: cards.length,
            withLoadedImg,
            withFailedOrFallback,
            failedNames: failedNames.slice(0, 8),
          };
        });
        await ctx.captureScreenshot("05b-plugins-marketplace");
        assert.ok(marketStats.total >= 6, `Expected >= 6 marketplace cards, got ${marketStats.total}`);
        assert.ok(
          marketStats.withLoadedImg >= Math.ceil(marketStats.total * 0.6),
          `Too many marketplace plugin icons failed to load (${marketStats.withLoadedImg}/${marketStats.total}; failed sample: ${marketStats.failedNames.join(", ")})`
        );
        return `Built-in icons 3/3 OK (交互面板/日历/邮箱); Marketplace icons ${marketStats.withLoadedImg}/${marketStats.total} loaded`;
      }
    )
  );

  // Flow 6: Space — 待整理文件 hidden by default in 项目文件, visible in 待整理文件 tab
  results.push(
    await runFlow(
      "06-space-inbox-isolation",
      "空间「项目文件」默认隐藏「待整理文件」与双标签校验",
      ctx,
      async () => {
        await clickSidebarNav(page, "空间");
        await page.waitForTimeout(700);
        const projectTab = page.getByRole("button", { name: /^项目文件$/ }).first();
        const inboxTab = page.getByRole("button", { name: new RegExp(`^${SPACE_INBOX_DIR_NAME}`) }).first();
        await projectTab.waitFor({ state: "visible", timeout: 10_000 });
        await inboxTab.waitFor({ state: "visible", timeout: 10_000 });

        const visibleNames = await page.evaluate(() =>
          Array.from(document.querySelectorAll("main .space-row-name, main .space-grid-name"))
            .map((el) => (el.textContent ?? "").trim())
            .filter(Boolean)
        );
        assert.ok(
          visibleNames.length >= 8,
          `Expected >= 8 showcase entries in 项目文件, got ${visibleNames.length}`
        );
        assert.equal(
          visibleNames.includes(SPACE_INBOX_DIR_NAME),
          false,
          `「${SPACE_INBOX_DIR_NAME}」 folder must be hidden by default inside 项目文件`
        );
        await ctx.captureScreenshot("06a-space-project-files");

        await inboxTab.click();
        await page.waitForTimeout(400);
        await page
          .getByText("未归档-华南区补录草稿.md", { exact: false })
          .first()
          .waitFor({ state: "visible", timeout: 8_000 });
        await ctx.captureScreenshot("06b-space-inbox-tab");
        await projectTab.click();
        await page.waitForTimeout(300);
        return `「${SPACE_INBOX_DIR_NAME}」 hidden by default in 项目文件 and visible in top inbox tab`;
      }
    )
  );

  // Flow 7: Open multi-format showcase files in Space
  results.push(
    await runFlow("07-space-multiformat-editors", "空间全格式文档预览与轻量编辑态巡检", ctx, async () => {
      const checks: Array<{ folder?: string; file: string; expectEdit?: boolean; screenshot?: string }> = [
        { file: "00-从这里开始学习.md", screenshot: "07a-markdown" },
        {
          folder: "文档",
          file: "云帆3.0企业版项目验收与复盘报告.docx",
          expectEdit: true,
          screenshot: "07b-word",
        },
        {
          folder: "表格",
          file: "云帆2026年度经营与试点数据看板.xlsx",
          expectEdit: true,
          screenshot: "07c-excel",
        },
        {
          folder: "演示",
          file: "云帆2026复盘与2027路线图汇报.pptx",
          expectEdit: true,
          screenshot: "07d-ppt",
        },
        {
          folder: "PDF",
          file: "云帆3.0企业版产品白皮书与验收签核表.pdf",
          expectEdit: true,
          screenshot: "07e-pdf",
        },
        { folder: "脑图", file: "云帆2027年度战略与发布规划.vmap", screenshot: "07f-mindmap" },
        { folder: "图表", file: "季度营收与毛利率趋势.vchart", screenshot: "07g-chart" },
        { folder: "交互与素材", file: "新品发布预算试算器.html" },
        { folder: "交互与素材", file: "数据看板预览.png" },
      ];

      let openedCount = 0;
      for (const item of checks) {
        // Return to Space root cleanly via top header breadcrumb ("空间") or sidebar nav
        const topSpaceCrumb = page
          .locator("header, .titlebar, .vl-header")
          .getByText("空间", { exact: true })
          .first();
        if (await topSpaceCrumb.isVisible().catch(() => false)) {
          await topSpaceCrumb.click();
          await page.waitForTimeout(300);
        } else {
          await clickSidebarNav(page, "空间");
          await page.waitForTimeout(300);
        }
        const projectTab = page.getByRole("button", { name: /^项目文件$/ }).first();
        if (await projectTab.isVisible().catch(() => false)) {
          await projectTab.click();
          await page.waitForTimeout(200);
        }

        if (item.folder) {
          const folderEl = page.locator("main").getByText(item.folder, { exact: true }).first();
          await folderEl.waitFor({ state: "visible", timeout: 8_000 });
          await folderEl.click();
          await page.waitForTimeout(350);
          // If single click only selected the row, double-click to enter directory
          const fileNowVisible = await page
            .locator("main")
            .getByText(item.file, { exact: false })
            .first()
            .isVisible()
            .catch(() => false);
          if (!fileNowVisible) {
            await folderEl.dblclick();
            await page.waitForTimeout(350);
          }
        }

        const fileEl = page.locator("main").getByText(item.file, { exact: false }).first();
        await fileEl.waitFor({ state: "visible", timeout: 8_000 });
        await fileEl.click();
        await page.waitForTimeout(900);

        if (item.expectEdit) {
          const editBtn = page
            .locator("main")
            .getByRole("button", { name: /^编辑$/ })
            .first();
          if (
            (await editBtn.isVisible().catch(() => false)) &&
            (await editBtn.isEnabled().catch(() => false))
          ) {
            await editBtn.click();
            await page.waitForTimeout(450);
            // Assert Word edit mode never vertically truncates long wrapped paragraphs to 1 line
            if (item.file.endsWith(".docx")) {
              const clippedCount = await page.evaluate(() => {
                const areas = Array.from(document.querySelectorAll<HTMLTextAreaElement>("main textarea"));
                return areas.filter((ta) => ta.scrollHeight > ta.clientHeight + 4).length;
              });
              assert.equal(
                clippedCount,
                0,
                `Word edit mode had ${clippedCount} vertically truncated paragraph textarea(s)`
              );
            }
          }
        }
        if (item.screenshot) {
          await ctx.captureScreenshot(item.screenshot);
        }
        openedCount += 1;

        // Exit file editor back to Space
        const exitEditBtn = page
          .locator("main")
          .getByRole("button", { name: /退出编辑|完成/ })
          .first();
        if (await exitEditBtn.isVisible().catch(() => false)) {
          await exitEditBtn.click();
          await page.waitForTimeout(250);
        }
        const editorBack = page
          .locator("main")
          .locator('button[aria-label*="返回"], button[title*="返回"]')
          .first();
        if (
          (await editorBack.isVisible().catch(() => false)) &&
          (await editorBack.isEnabled().catch(() => false))
        ) {
          await editorBack.click();
          await page.waitForTimeout(300);
        }
      }
      return `Opened and verified ${openedCount}/${checks.length} showcase formats cleanly`;
    })
  );

  // Flow 8: Per-session right-pane open/close isolation
  results.push(
    await runFlow("08-right-pane-session-isolation", "右栏开关按对话独立隔离校验", ctx, async () => {
      assert.ok(projectId, "projectId must exist from Flow 2");
      const created = await page.evaluate(async (pid: string) => {
        const w = window as unknown as {
          veloom: {
            sessions: {
              create: (
                projectId: string,
                providerId: string,
                title?: string,
                mode?: "fresh"
              ) => Promise<{ id: string }>;
            };
          };
        };
        const a = await w.veloom.sessions.create(pid, "codex", "右栏隔离测试-会话A", "fresh");
        const b = await w.veloom.sessions.create(pid, "codex", "右栏隔离测试-会话B", "fresh");
        return { aId: a.id, bId: b.id };
      }, projectId);
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.locator("#root > *").first().waitFor({ state: "visible", timeout: 15_000 });
      await dismissOnboardingIfOpen(page);

      await page.locator("aside").getByText("右栏隔离测试-会话A", { exact: false }).first().click();
      await page.waitForTimeout(350);
      const expandBtn = page.getByRole("button", { name: /展开右侧栏|Expand right/i }).first();
      await expandBtn.waitFor({ state: "visible", timeout: 6_000 });
      await expandBtn.click();
      await page.waitForTimeout(350);
      const isRightPaneOpen = async () => {
        const rp = page.locator("aside.right-pane").first();
        if ((await rp.count()) === 0) return false;
        const collapsed = await rp.getAttribute("data-collapsed");
        return collapsed !== "true";
      };
      const aOpen = await isRightPaneOpen();
      assert.equal(aOpen, true, "Right pane must be open in Session A after clicking expand button");
      await ctx.captureScreenshot("08a-right-pane-session-a");
      await page.locator("aside").getByText("右栏隔离测试-会话B", { exact: false }).first().click();
      await page.waitForTimeout(350);
      const bOpen = await isRightPaneOpen();
      assert.equal(bOpen, false, "Opening right pane in Session A must NOT leak open into Session B");
      await page.locator("aside").getByText("右栏隔离测试-会话A", { exact: false }).first().click();
      await page.waitForTimeout(350);
      const aRestored = await isRightPaneOpen();
      assert.equal(aRestored, true, "Switching back to Session A must keep its right pane open");
      return `Verified per-session right-pane isolation (A=${aOpen} -> B=${bOpen} -> A=${aRestored})`;
    })
  );

  // Flow 9: Encrypted .vbackup export + header inspect
  results.push(
    await runFlow(
      "09-encrypted-backup-export-inspect",
      "口令加密 .vbackup 备份导出与头校验",
      ctx,
      async () => {
        const backupOut = join(ctx.outDir, "showcase-e2e-test.vbackup");
        await app.evaluate(({ dialog }, targetFile) => {
          const orig = dialog.showSaveDialog.bind(dialog);
          (dialog as unknown as { __vlOrigSave?: typeof orig }).__vlOrigSave = orig;
          dialog.showSaveDialog = (async () => ({ canceled: false, filePath: targetFile })) as typeof orig;
        }, backupOut);

        let verify: {
          exp: { ok: boolean; savedPath?: string; encrypted?: boolean; error?: string };
          insp: { ok: boolean; encrypted?: boolean; schema?: string; error?: string } | null;
        };
        try {
          verify = await page.evaluate(async () => {
            const w = window as unknown as {
              veloom: {
                settings: {
                  exportBackup: (opts: {
                    scope?: "global" | "project";
                    encrypted?: boolean;
                    passphrase?: string;
                  }) => Promise<{ ok: boolean; savedPath?: string; encrypted?: boolean; error?: string }>;
                  inspectBackup: (filePath?: string) => Promise<{
                    ok: boolean;
                    encrypted?: boolean;
                    schema?: string;
                    error?: string;
                  }>;
                };
              };
            };
            const exp = await w.veloom.settings.exportBackup({
              scope: "global",
              encrypted: true,
              passphrase: "Veloom-E2E-Passphrase-2026!",
            });
            if (!exp.ok || !exp.savedPath) return { exp, insp: null };
            const insp = await w.veloom.settings.inspectBackup(exp.savedPath);
            return { exp, insp };
          });
        } finally {
          await app.evaluate(({ dialog }) => {
            const orig = (dialog as unknown as { __vlOrigSave?: typeof dialog.showSaveDialog }).__vlOrigSave;
            if (orig) dialog.showSaveDialog = orig;
          });
        }
        assert.equal(verify.exp.ok, true, `Encrypted backup export failed: ${verify.exp.error}`);
        assert.equal(verify.insp?.ok, true, `inspectBackup failed: ${verify.insp?.error}`);
        assert.equal(verify.insp?.encrypted, true, "inspectBackup must detect encrypted .vbackup envelope");
        return `Exported & inspected encrypted .vbackup (${verify.exp.savedPath})`;
      }
    )
  );

  return results;
}
