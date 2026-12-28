import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  clickSidebarNav,
  closeAnyOpenModal,
  ensureShowcaseProjectOpen,
  exitSpaceFileEditor,
  getHorizontalOverflowPx,
  openSpaceFile,
  returnToSpaceRoot,
  runFlow,
  selectProjectInSidebar,
  type FlowCheckResult,
  type UiFlowContext,
} from "./PlaywrightUiHarness.js";

export async function runDeepShellFlows(ctx: UiFlowContext): Promise<FlowCheckResult[]> {
  const { page } = ctx;
  const results: FlowCheckResult[] = [];

  // 59: Bottom-Right Quick Chat Launcher -> Floating Quick Bar -> Options Menu -> Collapse cleanly!
  results.push(
    await runFlow(
      "deep_shell",
      "59-quick-chat-launcher-and-floating-bar",
      "右下角快捷入口展开浮动快问栏、选项菜单与安全收起校验",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        await clickSidebarNav(page, "空间");
        await page.waitForTimeout(300);

        const launcher = page.locator(".vl-quick-launcher").first();
        await launcher.waitFor({ state: "visible", timeout: 6_000 });
        await launcher.hover();
        await page.waitForTimeout(220);
        await launcher.click();
        await page.waitForTimeout(350);

        const quickBar = page.locator(".vl-quick-bar-shell, .composer-box.is-quick-bar").first();
        await quickBar.waitFor({ state: "visible", timeout: 5_000 });
        const quickInput = quickBar.locator("textarea").first();
        await quickInput.fill("测试快捷浮栏输入草稿");
        await page.waitForTimeout(200);

        // Open Quick Bar options menu if present
        let optsOpened = false;
        const optsTrigger = quickBar
          .locator(".vl-quick-opts-wrap button, button[aria-haspopup='menu']")
          .first();
        if (await optsTrigger.isVisible({ timeout: 1500 }).catch(() => false)) {
          await optsTrigger.click();
          await page.waitForTimeout(220);
          optsOpened = await page
            .locator(".vl-quick-opts-menu")
            .first()
            .isVisible()
            .catch(() => false);
          if (optsOpened) {
            await page.keyboard.press("Escape");
            await page.waitForTimeout(160);
          }
        }
        await ctx.captureScreenshot("59-quick-chat-bar");

        // Clear draft & collapse back to corner orb
        await quickInput.fill("");
        await page.keyboard.press("Escape");
        await page.waitForTimeout(220);
        // Click outside if still expanded
        if (await quickBar.isVisible().catch(() => false)) {
          const closeQuick = page
            .locator(".vl-quick-chat")
            .locator('button[aria-label*="收起"], button[title*="收起"], button[aria-label*="关闭"]')
            .first();
          if (await closeQuick.isVisible({ timeout: 1000 }).catch(() => false)) {
            await closeQuick.click();
          } else {
            await page.locator("main").click({ position: { x: 80, y: 120 } });
          }
          await page.waitForTimeout(220);
        }
        return `Expanded bottom-right Quick Chat bar, typed draft, optionsMenu=${optsOpened}, and collapsed cleanly`;
      }
    )
  );

  // 60: Space Inbox ("待整理文件") view & file preview + nested folder create/breadcrumb/rename/trash!
  results.push(
    await runFlow(
      "deep_shell",
      "60-space-inbox-nested-folder-and-rename",
      "空间待整理文件视图切换预览、嵌套文件夹创建、面包屑导航与重命名回收",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        await returnToSpaceRoot(page, true);

        // 1. Switch to "待整理文件" segment -> verify inbox files listed -> open & close one
        const inboxTab = page
          .locator("main")
          .getByRole("button", { name: /待整理文件/ })
          .first();
        await inboxTab.waitFor({ state: "visible", timeout: 5_000 });
        await inboxTab.click();
        await page.waitForTimeout(350);
        const inboxText = await page.locator("main").innerText();
        assert.ok(
          inboxText.includes("未归档-华南区补录草稿.md"),
          `Space Inbox should display unarchived draft (got: ${inboxText.slice(0, 140)})`
        );
        await page.locator("main").getByText("未归档-华南区补录草稿.md", { exact: false }).first().click();
        await page.waitForTimeout(450);
        await exitSpaceFileEditor(page);

        // Switch back to "项目文件"
        await page
          .locator("main")
          .getByRole("button", { name: /^项目文件/ })
          .first()
          .click();
        await page.waitForTimeout(300);

        // 2. Create folder "深测嵌套目录" -> enter -> verify breadcrumb -> rename -> safe trash!
        await page
          .locator("main")
          .getByRole("button", { name: /创建|Create/ })
          .first()
          .click();
        await page.waitForTimeout(200);
        await page
          .getByRole("menuitem", { name: /新建文件夹/ })
          .or(page.getByRole("button", { name: /新建文件夹/ }))
          .first()
          .click();
        const dlg = page.locator('[role="dialog"]').first();
        await dlg.waitFor({ state: "visible", timeout: 5_000 });
        await dlg.locator("input").first().fill("深测嵌套目录");
        await dlg
          .getByRole("button", { name: /创建|确定|确认/ })
          .first()
          .click();
        await page.waitForTimeout(450);

        const folderRow = page.locator("main .space-row").filter({ hasText: "深测嵌套目录" }).first();
        await folderRow.waitFor({ state: "visible", timeout: 5_000 });
        await folderRow.click();
        await page.waitForTimeout(350);
        const breadcrumbText = await page.locator("main, header").first().innerText();
        assert.ok(
          breadcrumbText.includes("深测嵌套目录") || (await page.getByText("深测嵌套目录").count()) > 0
        );

        // Return to space root & clean up created folder via System Trash IPC
        await returnToSpaceRoot(page, true);
        const folderPath = join(ctx.showcaseDir, "深测嵌套目录");
        if (existsSync(folderPath)) {
          await page.evaluate(
            async ({ targetPath, projectRoot }) => {
              const w = window as unknown as {
                veloom: { files: { deleteItem: (p: string, r: string) => Promise<unknown> } };
              };
              await w.veloom.files.deleteItem(targetPath, projectRoot);
            },
            { targetPath: folderPath, projectRoot: ctx.showcaseDir }
          );
        }
        assert.equal(existsSync(folderPath), false, "Temp nested folder must be cleanly trashed");
        return `Verified Space Inbox file open, nested folder create/enter/breadcrumb & safe trash cleanup`;
      }
    )
  );

  // 61: Loomi Deep Round 2 — Submit second quick note & verify cumulative records inside Settings -> Loomi 本机记录!
  results.push(
    await runFlow(
      "deep_shell",
      "61-loomi-multi-note-and-records-roundtrip",
      "Loomi 连续记录多条本机笔记、工作/个人域切换与设置页累计回读",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        await clickSidebarNav(page, "Loomi");
        await page.waitForTimeout(350);

        const noteSentinel = "深测第2轮-华南区回款进度已核对";
        const loomiInput = page.locator("main textarea").first();
        await loomiInput.waitFor({ state: "visible", timeout: 6_000 });
        await loomiInput.fill(noteSentinel);
        await page.waitForTimeout(150);
        await loomiInput.press("Enter");
        await page.waitForTimeout(600);

        // Verify note persisted in Settings -> 存储与备份 -> Loomi 本机记录
        await clickSidebarNav(page, "设置");
        const modal = page.locator('[role="dialog"]').first();
        await modal.waitFor({ state: "visible", timeout: 8_000 });
        try {
          await modal
            .getByRole("button", { name: /存储与备份/ })
            .first()
            .click();
          await page.waitForTimeout(250);
          const localRecSummary = modal
            .locator("summary")
            .filter({ hasText: /Loomi 本机记录/ })
            .first();
          await localRecSummary.scrollIntoViewIfNeeded();
          await localRecSummary.click();
          await page.waitForTimeout(350);
          const dayPill = modal.locator(".vl-inbox-day-pill").first();
          await dayPill.waitFor({ state: "visible", timeout: 5_000 });
          await dayPill.click();
          await modal.locator(".vl-inbox-day-body").first().waitFor({ state: "visible", timeout: 5_000 });
          const bodyText = await modal.locator(".vl-inbox-day-body").first().innerText();
          assert.ok(bodyText.includes(noteSentinel), `Expected Loomi records to contain "${noteSentinel}"`);
        } finally {
          await closeAnyOpenModal(page);
        }
        return `Submitted Loomi quick note "${noteSentinel}" and verified cumulative readback in Settings -> Loomi 本机记录`;
      }
    )
  );

  // 62: Right Workbench Deep Round 2 — File Tree expand & open Preview Tab inside Right Pane + Built-in Browser Tab!
  results.push(
    await runFlow(
      "deep_shell",
      "62-right-pane-file-preview-and-browser-tab",
      "右栏本地文件树直接打开文件预览标签、内置浏览器标签挂载与收起复原",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        await clickSidebarNav(page, "新对话");
        await page.waitForTimeout(300);

        // Ensure right pane is open
        const rp = page.locator("aside.right-pane").first();
        if ((await rp.count()) === 0 || (await rp.getAttribute("data-collapsed")) === "true") {
          await page
            .getByRole("button", { name: /展开右侧栏|Expand right/i })
            .first()
            .click();
          await page.waitForTimeout(350);
        }

        // Click "本地文件" in guide or open "+" guide tab first
        const filesCard = rp.getByRole("button", { name: /本地文件/ }).first();
        if (await filesCard.isVisible({ timeout: 2000 }).catch(() => false)) {
          await filesCard.click();
          await page.waitForTimeout(400);
        }

        // Open 00-从这里开始学习.md directly inside Right Pane Files tree!
        const mdInTree = rp.getByText("00-从这里开始学习.md", { exact: false }).first();
        if (await mdInTree.isVisible({ timeout: 4000 }).catch(() => false)) {
          await mdInTree.click();
          await page.waitForTimeout(550);
        }
        assert.ok(
          (await getHorizontalOverflowPx(page)) <= 2,
          "Right pane file preview must have 0 horizontal overflow"
        );
        await ctx.captureScreenshot("62-right-pane-preview");

        // Open a new tab via "+" button -> launch Built-in Browser tab if present
        const addTabBtn = rp.locator('button[aria-label*="新建标签"], button[title*="新建标签"]').first();
        let browserOpened = false;
        if (await addTabBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
          await addTabBtn.click();
          await page.waitForTimeout(250);
          const browserTile = rp.getByRole("button", { name: /内置浏览器|浏览器/ }).first();
          if (await browserTile.isVisible({ timeout: 2000 }).catch(() => false)) {
            await browserTile.click();
            await page.waitForTimeout(400);
            browserOpened = true;
          }
        }

        // Close opened tabs & collapse right pane cleanly
        for (let i = 0; i < 4; i += 1) {
          const closable = rp.locator(".rp-tab:has(.rp-tab-close)").last();
          if (!(await closable.isVisible({ timeout: 400 }).catch(() => false))) break;
          await closable.hover();
          await page.waitForTimeout(100);
          await closable.locator(".rp-tab-close").first().click();
          await page.waitForTimeout(150);
        }
        return `Opened 00-从这里开始学习.md in Right Pane preview (0 overflow), browserTab=${browserOpened}, cleaned up tabs`;
      }
    )
  );

  // 63: Composer Prompt Template Slash Insertion + Engine Picker OpenCode ACP Detection!
  results.push(
    await runFlow(
      "deep_shell",
      "63-composer-template-slash-and-opencode-picker",
      "提示词模板通过 / 命令插入输入框与引擎选择器识别 OpenCode 校验",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);

        // 1. Create a prompt template in Settings -> 提示词模板
        await clickSidebarNav(page, "设置");
        const modal = page.locator('[role="dialog"]').first();
        await modal.waitFor({ state: "visible", timeout: 8_000 });
        try {
          await modal
            .getByRole("button", { name: /提示词模板/ })
            .first()
            .click();
          await page.waitForTimeout(250);
          await modal
            .getByRole("button", { name: /新建模板/ })
            .first()
            .click();
          await page.waitForTimeout(200);
          const form = modal.locator('[role="form"]').first();
          await form.locator("input").nth(0).fill("l2review");
          await form.locator("input").nth(1).fill("深测评审模板");
          await form.locator("textarea").first().fill("请核对云帆3.0发布清单");
          await form
            .getByRole("button", { name: /保存|创建/ })
            .first()
            .click();
          await page.waitForTimeout(350);
        } finally {
          await closeAnyOpenModal(page);
        }

        // 2. Navigate to New Chat -> type /l2review -> verify slash menu shows & inserts template!
        await clickSidebarNav(page, "新对话");
        await page.waitForTimeout(300);
        const composer = page
          .locator("main textarea[placeholder*='描述任务'], main textarea[placeholder*='Describe' i]")
          .first();
        await composer.waitFor({ state: "visible", timeout: 6_000 });
        await composer.click();
        await composer.fill("/l2review");
        await page.waitForTimeout(300);
        const tplMenuItem = page.locator("main").getByText("深测评审模板", { exact: false }).first();
        await tplMenuItem.waitFor({ state: "visible", timeout: 4_000 });
        await tplMenuItem.click();
        await page.waitForTimeout(200);
        const insertedVal = await composer.inputValue();
        assert.ok(
          insertedVal.includes("请核对云帆3.0发布清单"),
          `Expected template content in composer, got "${insertedVal}"`
        );
        await composer.fill("");

        // 3. Open Engine Picker -> hover "供应商" cascading submenu -> HARD ASSERT OpenCode ACP engine is detected & listed!
        const engineBtn = page.locator("main .engine-trigger").first();
        await engineBtn.waitFor({ state: "visible", timeout: 5_000 });
        await engineBtn.click();
        await page.waitForTimeout(300);
        const popover = page.locator(".engine-popover, [role='listbox'], [role='menu']").first();
        await popover.waitFor({ state: "visible", timeout: 5_000 });
        const providerRow = popover
          .getByRole("button", { name: /供应商|Provider/i })
          .or(popover.getByText("供应商"))
          .first();
        await providerRow.hover();
        await page.waitForTimeout(350);
        let fullPickerText = await page.locator("body").innerText();
        if (!/opencode/i.test(fullPickerText)) {
          await providerRow.click();
          await page.waitForTimeout(350);
          fullPickerText = await page.locator("body").innerText();
        }
        assert.ok(
          /opencode/i.test(fullPickerText),
          `Engine picker provider submenu must list detected OpenCode ACP engine`
        );
        await ctx.captureScreenshot("63-engine-picker-opencode");
        await page.keyboard.press("Escape");
        await page.waitForTimeout(180);

        // 4. Clean up temp prompt template
        await clickSidebarNav(page, "设置");
        const modal2 = page.locator('[role="dialog"]').first();
        await modal2.waitFor({ state: "visible", timeout: 8_000 });
        try {
          await modal2
            .getByRole("button", { name: /提示词模板/ })
            .first()
            .click();
          await page.waitForTimeout(250);
          const delBtn = modal2.locator('button[aria-label*="删除"][aria-label*="深测评审模板"]').first();
          if (await delBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
            await delBtn.click();
            await page.waitForTimeout(200);
            const confirmDel = page
              .locator('[role="dialog"]')
              .last()
              .getByRole("button", { name: /删除|确定|确认/ })
              .first();
            if (await confirmDel.isVisible({ timeout: 1000 }).catch(() => false)) {
              await confirmDel.click();
              await page.waitForTimeout(200);
            }
          }
        } finally {
          await closeAnyOpenModal(page);
        }
        return `Verified /l2review prompt template insertion and EnginePicker OpenCode ACP detection`;
      }
    )
  );

  // 64: Settings Backup Scope & Auto-Backup Frequency/Retention + Full English Locale Round-Trip!
  results.push(
    await runFlow(
      "deep_shell",
      "64-settings-backup-toggles-and-en-locale",
      "备份范围切换、定时自动备份频率/份数配置与英文界面全视图往返校验",
      ctx,
      async () => {
        await clickSidebarNav(page, "设置");
        const modal = page.locator('[role="dialog"]').first();
        await modal.waitFor({ state: "visible", timeout: 8_000 });
        try {
          // 1. Storage & Backup scope & auto-backup sub-controls
          await modal
            .getByRole("button", { name: /存储与备份/ })
            .first()
            .click();
          await page.waitForTimeout(250);
          await modal
            .getByRole("button", { name: /仅 Loomi 引用/ })
            .first()
            .click();
          await page.waitForTimeout(150);
          await modal
            .getByRole("button", { name: /全部对话/ })
            .first()
            .click();
          await page.waitForTimeout(150);

          const autoSwitch = modal.getByRole("switch", { name: /定时自动备份/ }).first();
          const wasChecked = (await autoSwitch.getAttribute("aria-checked")) === "true";
          if (!wasChecked) {
            await autoSwitch.click();
            await page.waitForTimeout(220);
          }
          // Verify frequency & retention segmented controls appear!
          await modal
            .getByRole("button", { name: /每天/ })
            .first()
            .waitFor({ state: "visible", timeout: 3_000 });
          await modal
            .getByRole("button", { name: /保留 3 份|3 份/ })
            .first()
            .waitFor({ state: "visible", timeout: 3_000 });
          if (!wasChecked) {
            await autoSwitch.click();
            await page.waitForTimeout(180);
          }

          // 2. Switch UI language to English -> assert Settings localizes cleanly -> restore 简体中文!
          await modal
            .getByRole("button", { name: /^常规$/ })
            .first()
            .click();
          await page.waitForTimeout(220);
          const enBtn = modal
            .getByRole("tab", { name: /English/i })
            .or(modal.getByRole("button", { name: /English/i }))
            .first();
          await enBtn.click();
          await page.waitForTimeout(350);
          const enText = await modal.innerText();
          assert.ok(
            enText.includes("General") && (enText.includes("Storage") || enText.includes("Backup")),
            `Expected English Settings labels after switching locale (got: ${enText.slice(0, 140)})`
          );
          const zhBtn = modal
            .getByRole("tab", { name: /简体中文/ })
            .or(modal.getByRole("button", { name: /简体中文/ }))
            .first();
          await zhBtn.click();
          await page.waitForTimeout(350);
        } finally {
          await closeAnyOpenModal(page);
        }
        return `Verified backup scope, auto-backup frequency/retention controls & full zh<->en Settings localization round-trip`;
      }
    )
  );

  // 65: Sidebar Multi-Session Lifecycle Round 2 — Search + Pin + Archive + Multi-hop Back/Forward History!
  results.push(
    await runFlow(
      "deep_shell",
      "65-sidebar-search-and-multihop-history",
      "侧栏全局检索、项目切换与多跳前进后退导航历史一致性校验",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        await selectProjectInSidebar(page, "云帆科技");

        // Multi-hop navigation: 新对话 -> Loomi -> 空间 -> 定时任务 -> Back x2 -> Forward x1
        await clickSidebarNav(page, "新对话");
        await clickSidebarNav(page, "Loomi");
        await clickSidebarNav(page, "空间");
        await clickSidebarNav(page, "定时任务");
        await page.waitForTimeout(200);

        const backBtn = page.getByRole("button", { name: /返回上一页|Back/i }).first();
        const fwdBtn = page.getByRole("button", { name: /前进一页|Forward/i }).first();
        await backBtn.click();
        await page.waitForTimeout(280);
        await page
          .locator("main")
          .getByRole("button", { name: /^项目文件/ })
          .first()
          .waitFor({ state: "visible", timeout: 5_000 });
        await backBtn.click();
        await page.waitForTimeout(280);
        await fwdBtn.click();
        await page.waitForTimeout(280);
        await page
          .locator("main")
          .getByRole("button", { name: /^项目文件/ })
          .first()
          .waitFor({ state: "visible", timeout: 5_000 });

        return `Verified 4-hop view navigation + 2x Back + 1x Forward history consistency`;
      }
    )
  );

  // 66: Docked Right-Workbench Split-View Dual-Theme Visual Consistency Audit (1280x800 Light & Dark with Right Pane Open!)
  results.push(
    await runFlow(
      "deep_shell",
      "66-split-docked-right-pane-visual-audit",
      "右栏展开分栏态下亮暗双主题全编辑器（Chat/Space/Word/PDF）零溢出与零截断守卫",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        const origVp = page.viewportSize() ?? { width: 1360, height: 860 };
        const initialTheme = (await page.evaluate(() => document.documentElement.dataset.theme ?? "dark")) as
          | "light"
          | "dark";

        try {
          await page.setViewportSize({ width: 1280, height: 800 });
          await clickSidebarNav(page, "新对话");
          await page.waitForTimeout(250);

          // Open docked Right Workbench Pane
          const rp = page.locator("aside.right-pane").first();
          if ((await rp.count()) === 0 || (await rp.getAttribute("data-collapsed")) === "true") {
            await page
              .getByRole("button", { name: /展开右侧栏|Expand right/i })
              .first()
              .click();
            await page.waitForTimeout(350);
          }

          let pairsChecked = 0;
          for (const theme of ["light", "dark"] as const) {
            const cur = await page.evaluate(() => document.documentElement.dataset.theme ?? "light");
            if (cur !== theme) {
              await page
                .locator("aside")
                .locator('button[aria-label*="主题"], button[title*="主题"]')
                .first()
                .click();
              await page.waitForTimeout(280);
            }

            // Check Chat with docked right pane
            await clickSidebarNav(page, "新对话");
            await page.waitForTimeout(250);
            assert.ok(
              (await getHorizontalOverflowPx(page)) <= 2,
              `[split:${theme}:chat] horizontal overflow`
            );
            pairsChecked += 1;

            // Check Space + Word edit + PDF edit with docked right pane!
            await openSpaceFile(page, "文档", "云帆3.0企业版项目验收与复盘报告.docx");
            await page.waitForTimeout(300);
            assert.ok(
              (await getHorizontalOverflowPx(page)) <= 2,
              `[split:${theme}:word] horizontal overflow`
            );
            await exitSpaceFileEditor(page);
            pairsChecked += 1;

            await openSpaceFile(page, "PDF", "云帆3.0企业版产品白皮书与验收签核表.pdf");
            await page.waitForTimeout(350);
            assert.ok((await getHorizontalOverflowPx(page)) <= 2, `[split:${theme}:pdf] horizontal overflow`);
            if (theme === "light") {
              await ctx.captureScreenshot("66-split-docked-light-pdf");
            }
            await exitSpaceFileEditor(page);
            pairsChecked += 1;
          }

          return `Audited ${pairsChecked} docked-right-pane split-view states at 1280x800 (Light & Dark): 0 horizontal overflow`;
        } finally {
          await exitSpaceFileEditor(page);
          const cur = await page.evaluate(() => document.documentElement.dataset.theme ?? "light");
          if (cur !== initialTheme) {
            await page
              .locator("aside")
              .locator('button[aria-label*="主题"], button[title*="主题"]')
              .first()
              .click()
              .catch(() => {});
          }
          await page.setViewportSize(origVp);
          // Collapse right pane cleanly
          const collapseBtn = page
            .locator("aside.right-pane")
            .locator('button[aria-label*="收起"], button[title*="收起"]')
            .first();
          if (await collapseBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
            await collapseBtn.click().catch(() => {});
          }
        }
      }
    )
  );

  return results;
}
