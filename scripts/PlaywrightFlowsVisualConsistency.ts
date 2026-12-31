import assert from "node:assert/strict";
import {
  clickSidebarNav,
  closeAnyOpenModal,
  ensureShowcaseProjectOpen,
  exitSpaceFileEditor,
  getHorizontalOverflowPx,
  openSpaceFile,
  runFlow,
  type FlowCheckResult,
  type UiFlowContext,
} from "./PlaywrightUiHarness.js";

async function setThemeExplicitly(page: UiFlowContext["page"], desired: "light" | "dark"): Promise<void> {
  const current = await page.evaluate(() => document.documentElement.dataset.theme ?? "light");
  if (current === desired) return;
  const themeBtn = page
    .locator("aside")
    .locator('button[aria-label*="主题"], button[title*="主题"], button[aria-label*="theme" i]')
    .first();
  await themeBtn.click();
  await page.waitForTimeout(300);
  const after = await page.evaluate(() => document.documentElement.dataset.theme ?? "light");
  assert.equal(after, desired, `Failed to switch theme to ${desired} (got ${after})`);
}

async function auditCurrentScreenVisuals(
  page: UiFlowContext["page"],
  label: string
): Promise<{ overflowPx: number; brokenImages: number; clippedButtons: number; rawErrors: string[] }> {
  const overflowPx = await getHorizontalOverflowPx(page);
  const metrics = await page.evaluate(() => {
    const vw = window.innerWidth;
    const imgs = Array.from(document.querySelectorAll<HTMLImageElement>("img"));
    let brokenImages = 0;
    for (const img of imgs) {
      const rect = img.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0 && img.complete && img.naturalWidth === 0) {
        brokenImages += 1;
      }
    }
    const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>("button"));
    const clippedDetails: string[] = [];
    for (const btn of buttons) {
      const rect = btn.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      // Ignore intentionally off-screen scroll-strip items and intentionally half-peeking right-edge launcher
      if (
        btn.classList.contains("vl-quick-launcher") ||
        btn.closest(".rp-tabs-scroll, .sheet-tabs, .vl-mp-source-pills")
      ) {
        continue;
      }
      if (rect.right > vw + 4) {
        const desc =
          btn.getAttribute("aria-label") ||
          btn.getAttribute("title") ||
          btn.textContent?.trim().slice(0, 24) ||
          btn.className ||
          "button";
        clippedDetails.push(`${desc} (right=${Math.round(rect.right)} > vw=${vw})`);
      }
    }
    const visibleText = document.body.textContent ?? "";
    const badTokens = ["TypeError:", "ReferenceError:", "[object Object]", "The PDF file is empty"];
    const rawErrors = badTokens.filter((tok) => visibleText.includes(tok));
    return {
      brokenImages,
      clippedButtons: clippedDetails.length,
      clippedDetails: clippedDetails.slice(0, 6),
      rawErrors,
    };
  });

  assert.ok(overflowPx <= 2, `[${label}] Horizontal overflow detected: ${overflowPx}px`);
  assert.equal(metrics.brokenImages, 0, `[${label}] Found ${metrics.brokenImages} broken visible image(s)`);
  assert.equal(
    metrics.clippedButtons,
    0,
    `[${label}] Found ${metrics.clippedButtons} button(s) clipped past right viewport edge: ${metrics.clippedDetails.join("; ")}`
  );
  assert.equal(
    metrics.rawErrors.length,
    0,
    `[${label}] Leaked raw technical error tokens: ${metrics.rawErrors.join(", ")}`
  );
  return { overflowPx, ...metrics };
}

export async function runVisualConsistencyFlows(ctx: UiFlowContext): Promise<FlowCheckResult[]> {
  const { page } = ctx;
  const results: FlowCheckResult[] = [];

  // 47: Dual-Theme (Light + Dark) Visual Consistency Audit across all 6 core views!
  results.push(
    await runFlow(
      "visual",
      "47-visual-dual-theme-all-views-audit",
      "亮暗双主题全视图视觉统一性巡检（零溢出/零破图/零按钮截断/零英文技术报错）",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        const initialTheme = (await page.evaluate(() => document.documentElement.dataset.theme ?? "dark")) as
          | "light"
          | "dark";

        let checksPassed = 0;
        try {
          for (const theme of ["light", "dark"] as const) {
            await setThemeExplicitly(page, theme);
            for (const nav of [
              { label: "新对话", shot: `47-${theme}-chat` },
              { label: "Loomi", shot: `47-${theme}-loomi` },
              { label: "空间", shot: `47-${theme}-space` },
              { label: "定时任务", shot: `47-${theme}-schedules` },
              { label: "插件", shot: `47-${theme}-plugins` },
            ]) {
              await clickSidebarNav(page, nav.label);
              await page.waitForTimeout(350);
              await auditCurrentScreenVisuals(page, `${theme}:${nav.label}`);
              if (theme === "light") {
                await ctx.captureScreenshot(nav.shot);
              }
              checksPassed += 1;
            }

            // Also audit Settings modal in both themes
            await clickSidebarNav(page, "设置");
            const modal = page.locator('[role="dialog"]').first();
            await modal.waitFor({ state: "visible", timeout: 8_000 });
            await auditCurrentScreenVisuals(page, `${theme}:设置`);
            if (theme === "light") {
              await ctx.captureScreenshot("47-light-settings");
            }
            await closeAnyOpenModal(page);
            checksPassed += 1;
          }
        } finally {
          await exitSpaceFileEditor(page);
          await setThemeExplicitly(page, initialTheme);
        }
        return `Audited ${checksPassed} view-theme pairs (Light & Dark x 6 views): 0 overflow, 0 broken images, 0 clipped buttons`;
      }
    )
  );

  // 48: Light-Mode Office & PDF Editors Visual Consistency Audit (Word / Excel / PPT / PDF watermark + footer)
  results.push(
    await runFlow(
      "visual",
      "48-visual-office-editors-light-theme",
      "亮色主题下 Word / Excel / PPT / PDF 编辑态视觉统一与边界巡检",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        const initialTheme = (await page.evaluate(() => document.documentElement.dataset.theme ?? "dark")) as
          | "light"
          | "dark";
        try {
          await setThemeExplicitly(page, "light");

          // 1. Word edit mode in Light theme + HARD GUARD: Find/Replace must be a compact floating card, NEVER full-width top bar!
          await openSpaceFile(page, "文档", "云帆3.0企业版项目验收与复盘报告.docx");
          await page
            .locator("main")
            .getByRole("button", { name: /^编辑$/ })
            .first()
            .click();
          await page.waitForTimeout(450);
          await auditCurrentScreenVisuals(page, "light:word-edit");
          await ctx.captureScreenshot("48-light-word");

          const wordFindBtn = page
            .locator("main")
            .locator('button[aria-label*="查找"], button[title*="查找"], button[aria-label*="Search" i]')
            .first();
          await wordFindBtn.click();
          await page.waitForTimeout(250);
          const findMetrics = await page.evaluate(() => {
            const bar = document.querySelector<HTMLElement>('main [role="search"]');
            const mainEl = document.querySelector<HTMLElement>("main");
            if (!bar || !mainEl) return null;
            const cs = window.getComputedStyle(bar);
            return {
              position: cs.position,
              width: bar.getBoundingClientRect().width,
              mainWidth: mainEl.getBoundingClientRect().width,
            };
          });
          assert.ok(findMetrics, "Word floating Find/Replace card must mount on Find click");
          assert.equal(
            findMetrics.position,
            "absolute",
            `Word Find/Replace must float (position: absolute), got ${findMetrics.position}`
          );
          assert.ok(
            findMetrics.width <= 420 && findMetrics.width < findMetrics.mainWidth * 0.55,
            `Word Find/Replace must stay compact floating card, NOT full-width top bar (width=${Math.round(findMetrics.width)}px vs main=${Math.round(findMetrics.mainWidth)}px)`
          );
          await ctx.captureScreenshot("48-light-word-find");
          await page.keyboard.press("Escape");
          await page.waitForTimeout(150);
          await exitSpaceFileEditor(page);

          // 2. Excel edit mode in Light theme
          await openSpaceFile(page, "表格", "云帆2026年度经营与试点数据看板.xlsx");
          await page
            .locator("main")
            .getByRole("button", { name: /^编辑$/ })
            .first()
            .click();
          await page.waitForTimeout(450);
          await auditCurrentScreenVisuals(page, "light:excel-edit");
          await ctx.captureScreenshot("48-light-excel");
          await exitSpaceFileEditor(page);

          // 3. PPT edit mode in Light theme
          await openSpaceFile(page, "演示", "云帆2026复盘与2027路线图汇报.pptx");
          await page
            .locator("main")
            .getByRole("button", { name: /^编辑$/ })
            .first()
            .click();
          await page.waitForTimeout(450);
          await auditCurrentScreenVisuals(page, "light:ppt-edit");
          await ctx.captureScreenshot("48-light-ppt");
          await exitSpaceFileEditor(page);

          // 4. PDF edit mode in Light theme + HARD GUARD: ZERO docked right sidebar (floating popovers & compact tool bars only!)
          await openSpaceFile(page, "PDF", "云帆3.0企业版产品白皮书与验收签核表.pdf");
          await page
            .locator("main")
            .getByRole("button", { name: /^编辑$/ })
            .first()
            .click();
          await page.waitForTimeout(450);
          const stageWidthBefore = await page.evaluate(() => {
            const stage = document.querySelector<HTMLElement>(".pdf-stage");
            return stage ? stage.getBoundingClientRect().width : 0;
          });

          // 4a. Watermark popover card: floats cleanly without shrinking .pdf-stage or stretching full-height
          await page.locator("main").getByRole("button", { name: /水印/ }).first().click();
          await page.waitForTimeout(300);
          const wmInput = page.locator('input[placeholder*="水印"], input[placeholder*="机密"]').first();
          if (await wmInput.isVisible({ timeout: 2000 }).catch(() => false)) {
            await wmInput.fill("云帆内部评审");
            await page.waitForTimeout(250);
          }
          const pdfPopoverMetrics = await page.evaluate(() => {
            const panel = document.querySelector<HTMLElement>(".vl-pdf-inspector");
            const stage = document.querySelector<HTMLElement>(".pdf-stage");
            const footer = document.querySelector<HTMLElement>(".vl-pdf-inspector-footer");
            if (!panel || !stage) return null;
            const cs = window.getComputedStyle(panel);
            const pr = panel.getBoundingClientRect();
            const sr = stage.getBoundingClientRect();
            return {
              position: cs.position,
              stageWidthAfter: sr.width,
              panelHeight: pr.height,
              stageHeight: sr.height,
              footerFits: footer ? footer.getBoundingClientRect().bottom <= window.innerHeight + 2 : true,
            };
          });
          assert.ok(pdfPopoverMetrics, "PDF floating Watermark popover card must mount");
          assert.equal(
            pdfPopoverMetrics.position,
            "absolute",
            `PDF tool panel must float (position: absolute), NEVER a docked right column (got ${pdfPopoverMetrics.position})`
          );
          assert.ok(
            Math.abs(pdfPopoverMetrics.stageWidthAfter - stageWidthBefore) <= 2,
            `PDF tool popover must NOT squeeze .pdf-stage width (before=${Math.round(stageWidthBefore)}, after=${Math.round(pdfPopoverMetrics.stageWidthAfter)})`
          );
          assert.ok(
            pdfPopoverMetrics.panelHeight < pdfPopoverMetrics.stageHeight * 0.9,
            `PDF floating popover must shrink-wrap, NOT stretch full-height right sidebar (${Math.round(pdfPopoverMetrics.panelHeight)}px vs stage ${Math.round(pdfPopoverMetrics.stageHeight)}px)`
          );
          assert.equal(
            pdfPopoverMetrics.footerFits,
            true,
            "PDF popover footer must stay completely inside viewport height"
          );
          await auditCurrentScreenVisuals(page, "light:pdf-edit");
          await ctx.captureScreenshot("48-light-pdf");

          // 4b. FreeText ("文字") & Redact ("涂黑") compact floating top-center tool bar guard
          await page.locator("main").getByRole("button", { name: /文字/ }).first().click();
          await page.waitForTimeout(260);
          const textBarMetrics = await page.evaluate(() => {
            const bar = document.querySelector<HTMLElement>(".vl-pdf-floating-bar");
            if (!bar) return null;
            const cs = window.getComputedStyle(bar);
            return { position: cs.position, height: bar.getBoundingClientRect().height };
          });
          assert.ok(textBarMetrics, "PDF 文字 tool must mount compact floating bar (.vl-pdf-floating-bar)");
          assert.equal(textBarMetrics.position, "absolute");
          assert.ok(
            textBarMetrics.height <= 110,
            `PDF floating text bar must stay compact (${Math.round(textBarMetrics.height)}px)`
          );
          await ctx.captureScreenshot("48-light-pdf-textbar");
          await page.keyboard.press("Escape");
          await page.waitForTimeout(150);
          await exitSpaceFileEditor(page);
        } finally {
          await exitSpaceFileEditor(page);
          await setThemeExplicitly(page, initialTheme);
        }
        return `Audited Word/Excel/PPT/PDF edit modes in Light theme: compact floating Find card, 0 PDF right sidebar, 0 overflow`;
      }
    )
  );

  // 49: Floating Toast Non-Occlusion Guard — toast must NEVER collide with top toolbars or Settings header!
  results.push(
    await runFlow(
      "visual",
      "49-visual-toast-non-occlusion-guard",
      "全局浮窗提示（FloatingToast）底部避让不遮挡顶部工具栏守卫",
      ctx,
      async () => {
        await clickSidebarNav(page, "设置");
        const modal = page.locator('[role="dialog"]').first();
        await modal.waitFor({ state: "visible", timeout: 8_000 });
        try {
          // Trigger a real toast by creating & deleting a quick template, then inspect viewport bounding box!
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
          await form.locator("input").nth(0).fill("l2toastcheck");
          await form.locator("input").nth(1).fill("浮窗位置检测");
          await form.locator("textarea").first().fill("检测浮窗不遮挡顶部工具栏");
          await form
            .getByRole("button", { name: /保存|创建/ })
            .first()
            .click();
          await page.waitForTimeout(350);

          const geometry = await page.evaluate(() => {
            const toast = document.querySelector<HTMLElement>(".vl-toast-viewport.is-app");
            if (!toast) return null;
            const tr = toast.getBoundingClientRect();
            return { top: tr.top, bottom: tr.bottom, vh: window.innerHeight };
          });
          assert.ok(geometry, "Expected .vl-toast-viewport.is-app to mount on template save");
          assert.ok(
            geometry.top >= 44 && geometry.bottom < geometry.vh * 0.35,
            `Global toast should float in top lane below titlebar without overlapping composer (top=${geometry.top}px, bottom=${geometry.bottom}px of ${geometry.vh}px)`
          );
          await ctx.captureScreenshot("49-toast-top-clean");

          // Clean up test template
          const delBtn = modal.locator('button[aria-label*="删除"][aria-label*="浮窗位置检测"]').first();
          if (await delBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
            await delBtn.click();
            await page.waitForTimeout(250);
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
          return `Verified FloatingToast positioned cleanly in top lane below titlebar (top=${Math.round(geometry.top)}px / vh=${geometry.vh}px), zero titlebar or composer occlusion`;
        } finally {
          await closeAnyOpenModal(page);
        }
      }
    )
  );

  // 50: Content Font Scale switching (Small / Standard / Large) zero-overflow & restore guard!
  results.push(
    await runFlow(
      "visual",
      "50-visual-font-scale-consistency",
      "正文字号多档位切换零溢出与还原守卫",
      ctx,
      async () => {
        await clickSidebarNav(page, "设置");
        const modal = page.locator('[role="dialog"]').first();
        await modal.waitFor({ state: "visible", timeout: 8_000 });
        try {
          await modal
            .getByRole("button", { name: /^常规$/ })
            .first()
            .click();
          await page.waitForTimeout(250);
          const fontTabs = modal.locator(
            '[aria-label*="正文字号"] [role="tab"], [aria-label*="字号"] [role="tab"]'
          );
          const count = await fontTabs.count();
          assert.ok(count >= 3, `Expected >= 3 content font size choices, found ${count}`);
          // Cycle through all font sizes and restore to index 1 (standard)
          for (let i = 0; i < count; i += 1) {
            await fontTabs.nth(i).click();
            await page.waitForTimeout(180);
            const overflow = await getHorizontalOverflowPx(page);
            assert.ok(overflow <= 2, `Font size preset #${i} caused ${overflow}px horizontal overflow`);
          }
          await fontTabs.nth(1).click();
          await page.waitForTimeout(180);
          return `Verified ${count} content font scale presets with 0 horizontal overflow & restored standard preset`;
        } finally {
          await closeAnyOpenModal(page);
        }
      }
    )
  );

  return results;
}
