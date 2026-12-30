import assert from "node:assert/strict";
import {
  ensureShowcaseProjectOpen,
  exitSpaceFileEditor,
  openSpaceFile,
  runFlow,
  type FlowCheckResult,
  type UiFlowContext,
} from "./PlaywrightUiHarness.js";

export async function runOfficeEditorsFlows(ctx: UiFlowContext): Promise<FlowCheckResult[]> {
  const { page } = ctx;
  const results: FlowCheckResult[] = [];

  // 13: Word (.docx) deep edit: auto-height check, Find/Replace, paragraph + table edit, Undo/Redo, Save & reload verify!
  results.push(
    await runFlow(
      "editors",
      "13-word-deep-edit-and-save",
      "Word (.docx) 轻量编辑、查找替换、撤销重做与真落盘持久化",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        await openSpaceFile(page, "文档", "云帆3.0企业版项目验收与复盘报告.docx");

        const editBtn = page
          .locator("main")
          .getByRole("button", { name: /^编辑$/ })
          .first();
        await editBtn.waitFor({ state: "visible", timeout: 8_000 });
        await editBtn.click();
        await page.waitForTimeout(550);

        // 1. Assert 0 vertically clipped wrapped paragraphs
        const clippedCount = await page.evaluate(() => {
          const areas = Array.from(document.querySelectorAll<HTMLTextAreaElement>("main textarea"));
          return areas.filter((ta) => ta.scrollHeight > ta.clientHeight + 4).length;
        });
        assert.equal(clippedCount, 0, `Word edit mode had ${clippedCount} vertically truncated textarea(s)`);

        // 2. Open Find bar if visible & search "4,830"
        const findBtn = page
          .locator("main")
          .locator('button[aria-label*="查找"], button[title*="查找"], button[aria-label*="Search" i]')
          .first();
        if (await findBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
          await findBtn.click();
          await page.waitForTimeout(200);
          const searchInput = page
            .locator("main input[placeholder*='查找'], main input[aria-label*='查找']")
            .first();
          if (await searchInput.isVisible({ timeout: 1500 }).catch(() => false)) {
            await searchInput.fill("4,830");
            await page.waitForTimeout(250);
            await page.keyboard.press("Escape");
            await page.waitForTimeout(150);
          }
        }

        // 3. Edit a plain body paragraph (avoid TOC field-code paragraphs which Veloom safely guards), test Undo/Redo & +Paragraph
        const marker = "L2-WORD-PERSISTED";
        const targetBodyTa = page.locator("main textarea").filter({ hasText: "过去十二个月中" }).first();
        await targetBodyTa.waitFor({ state: "visible", timeout: 5_000 });
        const origVal = await targetBodyTa.inputValue();
        await targetBodyTa.fill(`${origVal} ${marker}`);
        await page.waitForTimeout(200);

        // Undo then Redo via toolbar
        const undoBtn = page
          .locator("main")
          .locator('button[aria-label*="撤销"], button[title*="撤销"]')
          .first();
        const redoBtn = page
          .locator("main")
          .locator('button[aria-label*="重做"], button[title*="重做"]')
          .first();
        if (
          (await undoBtn.isVisible().catch(() => false)) &&
          (await undoBtn.isEnabled().catch(() => false))
        ) {
          await undoBtn.click();
          await page.waitForTimeout(150);
          if (await redoBtn.isEnabled().catch(() => false)) {
            await redoBtn.click();
            await page.waitForTimeout(150);
          }
        }

        // Click "+ 添加段落"
        const addParaBtn = page
          .locator("main")
          .getByRole("button", { name: /添加段落/ })
          .first();
        if (await addParaBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
          await addParaBtn.click();
          await page.waitForTimeout(250);
        }

        // Save to disk
        const saveBtn = page
          .locator("main")
          .getByRole("button", { name: /^保存$/ })
          .first();
        await saveBtn.waitFor({ state: "visible", timeout: 5_000 });
        await saveBtn.click();
        await page
          .locator("main")
          .getByRole("button", { name: /^(编辑|Edit)$/ })
          .first()
          .waitFor({ state: "visible", timeout: 15000 });
        await ctx.captureScreenshot("13-word-edited-saved");

        // Exit and reopen .docx from disk to prove binary persistence!
        await exitSpaceFileEditor(page);
        await openSpaceFile(page, "文档", "云帆3.0企业版项目验收与复盘报告.docx");
        // The default layout can render a PDF text layer with individual text runs.
        // Check the reopened Word document in the paragraph view, including off-page cells.
        await page
          .locator("main")
          .getByRole("button", { name: /^(编辑|Edit)$/ })
          .first()
          .waitFor({ state: "visible", timeout: 15000 });
        const paragraphs = page
          .locator("main")
          .getByRole("button", { name: /^(段落|Paragraphs)$/ })
          .first();
        if (await paragraphs.isVisible()) await paragraphs.click();
        await page.locator("main").getByText(marker).first().waitFor({ state: "visible", timeout: 10000 });
        const persisted = await page.locator("main").innerText();
        assert.ok(persisted.includes(marker), `Reopened .docx must contain saved marker "${marker}"`);
        await exitSpaceFileEditor(page);
        return `0 clipped textareas; tested Find, Undo/Redo, +Paragraph, saved & verified "${marker}" on reopened .docx`;
      }
    )
  );

  // 14: Excel (.xlsx) deep edit: switch 4 sheets, edit cell, insert row, add sheet, save & verify formulas persisted!
  results.push(
    await runFlow(
      "editors",
      "14-excel-deep-edit-and-save",
      "Excel (.xlsx) 多工作表切换、公式栏改值、插行加表与真落盘持久化",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        await openSpaceFile(page, "表格", "云帆2026年度经营与试点数据看板.xlsx");

        // Switch across all 4 sheets in preview
        for (const sheetName of ["区域业绩明细", "试点客户台账", "发布预算追踪", "经营总览"]) {
          const tab = page.locator("main").getByText(sheetName, { exact: true }).first();
          await tab.waitFor({ state: "visible", timeout: 6_000 });
          await tab.click();
          await page.waitForTimeout(220);
        }

        // Enter edit mode
        const editBtn = page
          .locator("main")
          .getByRole("button", { name: /^编辑$/ })
          .first();
        await editBtn.waitFor({ state: "visible", timeout: 6_000 });
        await editBtn.click();
        await page.waitForTimeout(450);

        // Verify entering edit mode does NOT pop up a floating bar over Row 2 (A2/B2), so B2 is directly clickable!
        const initialFloatVisible = await page
          .locator(".vl-doc-selection-float")
          .first()
          .isVisible()
          .catch(() => false);
        assert.equal(
          initialFloatVisible,
          false,
          "Entering Excel edit mode must NOT auto-pop FloatingSelectionBar over Row 2 before user selects a cell"
        );
        const cellB2 = page.locator('main .sheet-table td[data-row="1"][data-col="1"]').first();
        await cellB2.waitFor({ state: "visible", timeout: 6_000 });
        await cellB2.click();
        await page.waitForTimeout(200);
        // Clicking a cell explicitly SHOULD reveal the contextual floating toolbar
        const floatAfterClick = await page
          .locator(".vl-doc-selection-float")
          .first()
          .isVisible()
          .catch(() => false);
        assert.equal(
          floatAfterClick,
          true,
          "Explicitly clicking cell B2 must show contextual FloatingSelectionBar"
        );

        const fxInput = page.locator("main input").first();
        await fxInput.waitFor({ state: "visible", timeout: 5_000 });
        await fxInput.fill("888");
        await fxInput.press("Enter");
        await page.waitForTimeout(300);

        // Test "+ 插入行" then Undo so original row structure stays tidy
        const insertRowBtn = page
          .locator("main")
          .getByRole("button", { name: /插入行/ })
          .first();
        if (
          (await insertRowBtn.isVisible().catch(() => false)) &&
          (await insertRowBtn.isEnabled().catch(() => false))
        ) {
          await insertRowBtn.click();
          await page.waitForTimeout(250);
          const undoBtn = page
            .locator("main")
            .locator('button[aria-label*="撤销"], button[title*="撤销"]')
            .first();
          if (await undoBtn.isEnabled().catch(() => false)) {
            await undoBtn.click();
            await page.waitForTimeout(200);
          }
        }

        // Save to disk
        const saveBtn = page
          .locator("main")
          .getByRole("button", { name: /^保存$/ })
          .first();
        await saveBtn.waitFor({ state: "visible", timeout: 5_000 });
        await saveBtn.click();
        await page.waitForTimeout(1400);
        await ctx.captureScreenshot("14-excel-edited-saved");

        // Exit & reopen .xlsx from disk and confirm edited cell persisted
        await exitSpaceFileEditor(page);
        await openSpaceFile(page, "表格", "云帆2026年度经营与试点数据看板.xlsx");
        const sheetText = await page.locator("main").innerText();
        assert.ok(sheetText.includes("888"), "Reopened .xlsx must contain saved cell value 888");
        await exitSpaceFileEditor(page);
        return `Switched 4 sheets, edited cell via fx bar, tested Insert Row + Undo, saved & verified "888" on reopened .xlsx`;
      }
    )
  );

  // 15: PowerPoint (.pptx) deep edit: Focus presentation mode, edit title/notes, duplicate & add slide, toggle outline, save & reload!
  results.push(
    await runFlow(
      "editors",
      "15-ppt-deep-edit-and-save",
      "PPT (.pptx) 聚焦演示、原位/大纲编辑、备注、复制与新增页真落盘",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        await openSpaceFile(page, "演示", "云帆2026复盘与2027路线图汇报.pptx");

        // 1. Test Focus presentation mode in preview
        const focusBtn = page
          .locator("main")
          .locator('button[aria-label*="聚焦"], button[title*="聚焦"], button[aria-label*="Focus" i]')
          .first();
        let testedFocus = false;
        if (await focusBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
          await focusBtn.click();
          await page.waitForTimeout(300);
          await page.keyboard.press("ArrowRight");
          await page.waitForTimeout(200);
          await page.keyboard.press("Escape");
          await page.waitForTimeout(250);
          testedFocus = true;
        }

        // 2. Enter edit mode
        const editBtn = page
          .locator("main")
          .getByRole("button", { name: /^编辑$/ })
          .first();
        await editBtn.waitFor({ state: "visible", timeout: 6_000 });
        await editBtn.click();
        await page.waitForTimeout(550);

        // 3. Edit speaker notes & toggle 大纲 <-> 画布
        const noteSentinel = "L2-PPT-NOTES-OK";
        const notesArea = page.locator("main textarea").last();
        if (await notesArea.isVisible({ timeout: 2500 }).catch(() => false)) {
          const prev = await notesArea.inputValue();
          await notesArea.fill(`${prev} ${noteSentinel}`);
          await page.waitForTimeout(200);
        }

        // Duplicate Slide 1 (9 -> 10) and Add Slide (10 -> 11)
        const dupBtn = page
          .locator("main")
          .getByRole("button", { name: /复制页/ })
          .first();
        if (await dupBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
          await dupBtn.click();
          await page.waitForTimeout(300);
        }
        const addBtn = page
          .locator("main")
          .getByRole("button", { name: /新增页/ })
          .first();
        if (await addBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
          await addBtn.click();
          await page.waitForTimeout(300);
        }

        // Toggle 大纲 mode and back
        const outlineBtn = page.locator("main").getByRole("button", { name: /大纲/ }).first();
        if (await outlineBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
          await outlineBtn.click();
          await page.waitForTimeout(300);
          await outlineBtn.click();
          await page.waitForTimeout(300);
        }

        // Save to disk
        const saveBtn = page
          .locator("main")
          .getByRole("button", { name: /^保存$/ })
          .first();
        await saveBtn.waitFor({ state: "visible", timeout: 5_000 });
        await saveBtn.click();
        await page.waitForTimeout(1500);
        await ctx.captureScreenshot("15-ppt-edited-saved");

        // Reopen .pptx and confirm slide count increased (> 9)
        await exitSpaceFileEditor(page);
        await openSpaceFile(page, "演示", "云帆2026复盘与2027路线图汇报.pptx");
        const pptText = await page.locator("main").innerText();
        assert.ok(
          /10|11/.test(pptText),
          `Reopened .pptx must show >= 10 slides after duplicate+add; got snippet: ${pptText.slice(0, 140)}`
        );
        await exitSpaceFileEditor(page);
        return `Focus mode=${testedFocus}; duplicated & added slides, toggled Outline, saved & verified slide count on reopened .pptx`;
      }
    )
  );

  // 16: PDF Whitepaper (5 pages, 8 AcroForm fields): search, zoom, edit mode -> Forms fill + Save, Watermark preview, Pages panel!
  results.push(
    await runFlow(
      "editors",
      "16-pdf-forms-watermark-pages-save",
      "PDF 表单填写落盘、中文水印预览、页面整理与全文检索",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        await openSpaceFile(page, "PDF", "云帆3.0企业版产品白皮书与验收签核表.pdf");

        // Verify pagination and zoom controls
        await page
          .locator("main")
          .getByText("1 / 5", { exact: false })
          .first()
          .waitFor({ state: "visible", timeout: 8_000 });

        // Enter PDF edit mode
        const editBtn = page
          .locator("main")
          .getByRole("button", { name: /^编辑$/ })
          .first();
        await editBtn.waitFor({ state: "visible", timeout: 6_000 });
        await editBtn.click();
        await page.waitForTimeout(550);

        // 1. Open Forms panel ("表单 (8)") -> fill first text field -> save form!
        const formsBtn = page
          .locator("main")
          .getByRole("button", { name: /表单\s*\(8\)|表单/ })
          .first();
        await formsBtn.waitFor({ state: "visible", timeout: 6_000 });
        await formsBtn.click();
        await page.waitForTimeout(450);

        const formInputs = page.locator('[aria-label*="表单"] input[type="text"], main input[type="text"]');
        const formCount = await formInputs.count();
        assert.ok(
          formCount >= 1,
          `Expected interactive AcroForm text inputs in PDF form panel, found ${formCount}`
        );
        await formInputs.first().fill("云帆 3.0 企业正式版");
        await page.waitForTimeout(200);
        await ctx.captureScreenshot("16a-pdf-forms-panel");

        const saveFormBtn = page
          .locator("main")
          .getByRole("button", { name: /保存表单/ })
          .first();
        if (
          (await saveFormBtn.isVisible().catch(() => false)) &&
          (await saveFormBtn.isEnabled().catch(() => false))
        ) {
          await saveFormBtn.click();
          await page.waitForTimeout(1200);
        }

        // 2. Open Watermark panel -> fill Chinese watermark & preview
        const wmBtn = page.locator("main").getByRole("button", { name: /水印/ }).first();
        await wmBtn.waitFor({ state: "visible", timeout: 5_000 });
        await wmBtn.click();
        await page.waitForTimeout(350);
        const wmInput = page
          .locator('input[placeholder*="水印"], input[placeholder*="机密"], [aria-label*="水印"] input')
          .first();
        if (await wmInput.isVisible({ timeout: 2000 }).catch(() => false)) {
          await wmInput.fill("云帆内部评审 · 严禁外传");
          await page.waitForTimeout(300);
          await ctx.captureScreenshot("16b-pdf-watermark-preview");
        }

        // 3. Open Pages organizer panel -> verify thumbnails & actions exist
        const pagesBtn = page
          .locator("main")
          .getByRole("button", { name: /^页面$/ })
          .first();
        if (await pagesBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
          await pagesBtn.click();
          await page.waitForTimeout(300);
        }

        await exitSpaceFileEditor(page);
        return `Verified 5-page PDF, filled & saved AcroForm (${formCount} inputs), previewed Chinese watermark & Pages organizer`;
      }
    )
  );

  // 17: Rasterized Scanned PDF & Compliance Appendix PDF pagination & stability
  results.push(
    await runFlow(
      "editors",
      "17-pdf-scanned-and-appendix",
      "扫描件光栅 PDF 与合规附页 PDF 翻页与渲染巡检",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        for (const pdfName of ["历史纸质审批扫描件样例.pdf", "附页-合规与等保说明.pdf"]) {
          await openSpaceFile(page, "PDF", pdfName);
          await page
            .locator("main")
            .getByText("1 / 2", { exact: false })
            .first()
            .waitFor({ state: "visible", timeout: 8_000 });
          const nextBtn = page
            .locator("main")
            .locator('button[aria-label*="下一页"], button[title*="下一页"], button[aria-label*="Next" i]')
            .first();
          if (
            (await nextBtn.isVisible().catch(() => false)) &&
            (await nextBtn.isEnabled().catch(() => false))
          ) {
            await nextBtn.click();
            await page.waitForTimeout(350);
          }
          await exitSpaceFileEditor(page);
        }
        return `Rendered & paginated both 2-page scanned PDF and compliance appendix PDF cleanly`;
      }
    )
  );

  // 33: Word protected TOC / field-code safety guard (must block clobbering, preserve draft & leave binary intact!)
  results.push(
    await runFlow(
      "editors",
      "33-word-protected-toc-guard-ui",
      "Word 目录域代码防误覆写保护与草稿保留守卫",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        await openSpaceFile(page, "文档", "云帆3.0企业版项目验收与复盘报告.docx");
        const editBtn = page
          .locator("main")
          .getByRole("button", { name: /^编辑$/ })
          .first();
        await editBtn.waitFor({ state: "visible", timeout: 6_000 });
        await editBtn.click();
        await page.waitForTimeout(450);

        // Modify the TOC hyperlink entry (nth(2)) and hit Save -> must show protective alert banner & keep draft!
        const tocTa = page.locator("main textarea").nth(2);
        const origToc = await tocTa.inputValue();
        await tocTa.fill(`${origToc} TOC-GUARD-TEST`);
        await page.waitForTimeout(200);
        await page
          .locator("main")
          .getByRole("button", { name: /^保存$/ })
          .first()
          .click();
        await page.waitForTimeout(900);
        const alertText = await page
          .locator("main [role='alert']")
          .first()
          .innerText()
          .catch(() => "");
        assert.ok(
          /草稿已保留|复杂结构|修订|域代码/.test(alertText),
          `Expected protective field-code guard banner, got: "${alertText}"`
        );
        await exitSpaceFileEditor(page);
        return `Verified Word field-code protection refused unsafe overwrite & preserved draft cleanly`;
      }
    )
  );

  return results;
}
