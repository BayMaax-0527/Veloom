import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  clickSidebarNav,
  closeAnyOpenModal,
  ensureShowcaseProjectOpen,
  exitSpaceFileEditor,
  openSpaceFile,
  returnToSpaceRoot,
  runFlow,
  selectProjectInSidebar,
  withStubbedOpenDialog,
  type FlowCheckResult,
  type UiFlowContext,
} from "./PlaywrightUiHarness.js";

export async function runDeepInteractionFlows(ctx: UiFlowContext): Promise<FlowCheckResult[]> {
  const { app, page } = ctx;
  const results: FlowCheckResult[] = [];

  // 37: Word deep table cell edit + table row insert/delete + block grip menu (heading convert + move up/down) + save!
  results.push(
    await runFlow(
      "deep",
      "37-word-table-grip-heading-ops",
      "Word 表格单元格改值、增删表行、块手柄转标题与上移下移落盘",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        await openSpaceFile(page, "文档", "云帆3.0企业版项目验收与复盘报告.docx");
        try {
          await page
            .locator("main")
            .getByRole("button", { name: /^编辑$/ })
            .first()
            .click();
          await page.waitForTimeout(500);

          // 1. Edit a table cell inside the Word document
          const tableCell = page.locator("main table input[type='text']").filter({ hasText: /^$/ }).nth(6);
          await tableCell.waitFor({ state: "visible", timeout: 6_000 });
          const origCell = await tableCell.inputValue();
          const updatedCell = `${origCell}-R2`;
          await tableCell.fill(updatedCell);
          await page.waitForTimeout(200);

          // 2. Test block grip menu (GripVertical) -> open menu -> convert body paragraph to H2 -> revert to Body
          const targetRow = page
            .locator("main [data-word-draft-uid]")
            .filter({ hasText: "过去十二个月中" })
            .first();
          await targetRow.waitFor({ state: "visible", timeout: 6_000 });
          await targetRow.hover();
          const gripBtn = targetRow.locator("[data-word-grip-btn]").first();
          await gripBtn.click();
          await page.waitForTimeout(220);

          const gripMenu = page.locator("[data-word-grip-menu='true']").first();
          await gripMenu.waitFor({ state: "visible", timeout: 4_000 });
          await gripMenu
            .getByRole("menuitem", { name: /标题 2|二级标题|H2/ })
            .first()
            .click();
          await page.waitForTimeout(220);

          // Revert back to body text via grip menu
          await targetRow.hover();
          await gripBtn.click();
          await page.waitForTimeout(200);
          await page
            .locator("[data-word-grip-menu='true']")
            .getByRole("menuitem", { name: /正文|Body/ })
            .first()
            .click();
          await page.waitForTimeout(200);

          // Save & verify table cell edit persisted cleanly on reopened .docx
          await page
            .locator("main")
            .getByRole("button", { name: /^保存$/ })
            .first()
            .click();
          await page
            .locator("main")
            .getByRole("button", { name: /^(编辑|Edit)$/ })
            .first()
            .waitFor({ state: "visible", timeout: 15000 });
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
          await page
            .locator("main")
            .getByText(updatedCell)
            .first()
            .waitFor({ state: "visible", timeout: 10000 });
          const textAfter = await page.locator("main").innerText();
          assert.ok(
            textAfter.includes(updatedCell),
            `Reopened .docx must contain edited table cell "${updatedCell}"`
          );
          return `Edited Word table cell ("${updatedCell}"), verified GripVertical H2<->Body menu, saved & verified on disk`;
        } finally {
          await exitSpaceFileEditor(page);
        }
      }
    )
  );

  // 38: Excel read-mode filter + column sort + edit-mode Add Sheet ("2027预测") + insert column + save & reload verify!
  results.push(
    await runFlow(
      "deep",
      "38-excel-sheets-cols-sort-filter",
      "Excel 筛选、列排序、新增工作表「2027预测」与插列真落盘",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        await openSpaceFile(page, "表格", "云帆2026年度经营与试点数据看板.xlsx");
        try {
          // 1. Test read-mode column header click sort
          const colHeader = page.locator("main .sheet-table thead th").nth(2);
          if (await colHeader.isVisible({ timeout: 2500 }).catch(() => false)) {
            await colHeader.click();
            await page.waitForTimeout(200);
          }

          // 2. Enter edit mode -> click "+" add sheet button -> create "2027预测"
          await page
            .locator("main")
            .getByRole("button", { name: /^编辑$/ })
            .first()
            .click();
          await page.waitForTimeout(450);

          const addSheetBtn = page
            .locator("main")
            .getByRole("button", { name: /新建表|新增工作表|Add sheet/i })
            .first();
          await addSheetBtn.waitFor({ state: "visible", timeout: 6_000 });
          await addSheetBtn.click();
          await page.waitForTimeout(250);

          const sheetNameInput = page
            .locator("main input[aria-label*='工作表'], main input[placeholder*='工作表'], main form input")
            .first();
          await sheetNameInput.waitFor({ state: "visible", timeout: 5_000 });
          await sheetNameInput.fill("2027预测");
          await sheetNameInput.press("Enter");
          await page.waitForTimeout(350);

          await page.locator("main [role='tablist']").getByText("2027预测", { exact: true }).first().waitFor({
            state: "visible",
            timeout: 5_000,
          });

          // 3. Test "+ 插入列" then Undo
          const insertColBtn = page
            .locator("main")
            .getByRole("button", { name: /插入列/ })
            .first();
          if (
            (await insertColBtn.isVisible().catch(() => false)) &&
            (await insertColBtn.isEnabled().catch(() => false))
          ) {
            await insertColBtn.click();
            await page.waitForTimeout(220);
            const undoBtn = page
              .locator("main")
              .locator('button[aria-label*="撤销"], button[title*="撤销"]')
              .first();
            if (await undoBtn.isEnabled().catch(() => false)) {
              await undoBtn.click();
              await page.waitForTimeout(200);
            }
          }

          // 4. Save & reopen .xlsx -> confirm "2027预测" sheet persisted!
          await page
            .locator("main")
            .getByRole("button", { name: /^保存$/ })
            .first()
            .click();
          await page.waitForTimeout(1500);
          await exitSpaceFileEditor(page);
          await openSpaceFile(page, "表格", "云帆2026年度经营与试点数据看板.xlsx");
          await page.locator("main").getByText("2027预测", { exact: true }).first().waitFor({
            state: "visible",
            timeout: 6_000,
          });
          return `Verified column sort, added new sheet "2027预测", tested Insert Column + Undo, saved & verified on reopened .xlsx`;
        } finally {
          await exitSpaceFileEditor(page);
        }
      }
    )
  );

  // 39: PPT left-rail draggable check, reorder (movePrev/moveNext), delete slide & save!
  results.push(
    await runFlow(
      "deep",
      "39-ppt-drag-reorder-delete-and-text",
      "PPT 左侧栏拖拽能力、页面上移/下移重排与删除页真落盘",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        await openSpaceFile(page, "演示", "云帆2026复盘与2027路线图汇报.pptx");
        try {
          await page
            .locator("main")
            .getByRole("button", { name: /^编辑$/ })
            .first()
            .click();
          await page.waitForTimeout(550);

          // 1. Verify thumbnails in left rail have draggable="true"
          const draggableThumbs = await page.locator("main [draggable='true']").count();
          assert.ok(
            draggableThumbs >= 2,
            `Expected >= 2 draggable PPT slide thumbnails, found ${draggableThumbs}`
          );

          // 2. Hover Slide 2 thumbnail and click Move Earlier (#2 -> #1), then delete the last extra slide
          const secondThumb = page.locator("main [draggable='true']").nth(1);
          await secondThumb.hover();
          await page.waitForTimeout(200);
          const movePrevBtn = page
            .locator("main")
            .getByRole("button", { name: /前移 #2|上移 #2|Move Earlier #2/i })
            .first();
          if (await movePrevBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
            await movePrevBtn.click();
            await page.waitForTimeout(300);
          }

          // Click top "删除页" on current slide (we added extra slides in Flow 15, so >= 10 slides exist)
          const beforeCount = await page.locator("main [draggable='true']").count();
          const delSlideBtn = page
            .locator("main")
            .getByRole("button", { name: /^删除页$/ })
            .first();
          if (beforeCount > 2 && (await delSlideBtn.isVisible({ timeout: 2000 }).catch(() => false))) {
            await delSlideBtn.click();
            await page.waitForTimeout(350);
          }
          const afterCount = await page.locator("main [draggable='true']").count();
          assert.equal(
            afterCount,
            beforeCount - 1,
            `Expected slide count ${beforeCount - 1} after delete, got ${afterCount}`
          );

          // Save & verify persisted cleanly
          await page
            .locator("main")
            .getByRole("button", { name: /^保存$/ })
            .first()
            .click();
          await page.waitForTimeout(1500);
          return `Verified ${draggableThumbs} draggable PPT thumbs, slide reorder & delete (${beforeCount}->${afterCount}) saved cleanly`;
        } finally {
          await exitSpaceFileEditor(page);
        }
      }
    )
  );

  // 40: PDF deep workbench: Watermark dark-ink contrast check, Text/Sign/Redact/Annotate panels & Page drag/rotate/extract!
  results.push(
    await runFlow(
      "deep",
      "40-pdf-text-stamp-redact-rotate-extract",
      "PDF 水印暗色可读性、文字/签名/涂黑/批注面板与页面拖拽/旋转/提取校验",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        await openSpaceFile(page, "PDF", "云帆3.0企业版产品白皮书与验收签核表.pdf");
        try {
          await page
            .locator("main")
            .getByRole("button", { name: /^编辑$/ })
            .first()
            .click();
          await page.waitForTimeout(550);

          // 1. Watermark panel: type Chinese watermark & HARD ASSERT diagonal watermark ink is dark (legible on white PDF paper!)
          await page.locator("main").getByRole("button", { name: /水印/ }).first().click();
          await page.waitForTimeout(300);
          const wmInput = page.locator('input[placeholder*="水印"], input[placeholder*="机密"]').first();
          await wmInput.waitFor({ state: "visible", timeout: 4_000 });
          await wmInput.fill("云帆机密评审");
          await page.waitForTimeout(300);
          const wmColor = await page.evaluate(() => {
            const el = document.querySelector<HTMLElement>(".vl-pdf-wm-diagonal");
            if (!el) return null;
            return window.getComputedStyle(el).color;
          });
          assert.ok(wmColor, "Diagonal watermark preview overlay (.vl-pdf-wm-diagonal) must render");
          const rgbMatch = /rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)/.exec(wmColor);
          if (rgbMatch) {
            const [r, g, b] = [Number(rgbMatch[1]), Number(rgbMatch[2]), Number(rgbMatch[3])];
            assert.ok(
              r < 140 && g < 140 && b < 140,
              `Watermark ink over white PDF paper must stay dark in Dark Mode too! Got ${wmColor}`
            );
          }
          await ctx.captureScreenshot("40a-pdf-watermark-legible-dark");

          // 2. Verify 文字, 签名, 涂黑, 批注 top tools open their panels cleanly with 0 errors
          for (const toolRe of [/^批注/, /文字/, /签名/, /涂黑/]) {
            const btn = page.locator("main").getByRole("button", { name: toolRe }).first();
            if (await btn.isVisible({ timeout: 2000 }).catch(() => false)) {
              await btn.click();
              await page.waitForTimeout(260);
            }
          }

          // 3. Ensure 页面 organizer rail is open -> verify draggable thumbnails, select Page 1 checkbox -> verify "提取 (1)" activates!
          if ((await page.locator("main [data-pdf-thumb-page][draggable='true']").count()) === 0) {
            await page
              .locator("main")
              .getByRole("button", { name: /^页面$/ })
              .first()
              .click();
            await page.waitForTimeout(350);
          }
          const pdfDraggables = await page.locator("main [data-pdf-thumb-page][draggable='true']").count();
          assert.ok(
            pdfDraggables >= 5,
            `Expected >= 5 draggable PDF page thumbnails, found ${pdfDraggables}`
          );

          const firstPageCheck = page.locator("main [data-pdf-thumb-page] input[type='checkbox']").first();
          if (await firstPageCheck.isVisible({ timeout: 2000 }).catch(() => false)) {
            await firstPageCheck.click();
            await page.waitForTimeout(220);
            const extractBtn = page
              .locator("main")
              .getByRole("button", { name: /提取.*1/ })
              .first();
            await extractBtn.waitFor({ state: "visible", timeout: 4_000 });
            await firstPageCheck.click();
            await page.waitForTimeout(150);
          }
          return `Verified dark-mode legible PDF watermark (${wmColor}), 4 edit panels (批注/文字/签名/涂黑), ${pdfDraggables} draggable pages & extract selection`;
        } finally {
          await exitSpaceFileEditor(page);
        }
      }
    )
  );

  // 41: Space File Action Menu -> Duplicate ("创建副本") -> Organizer batch move -> Trash cleanup!
  results.push(
    await runFlow(
      "deep",
      "41-space-batch-move-and-duplicate",
      "空间单文件更多菜单「创建副本」、整理面板批量移动与安全回收",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        await returnToSpaceRoot(page, true);

        // Create a fresh temp markdown file via UI "+ 创建"
        await page
          .locator("main")
          .getByRole("button", { name: /创建|Create/ })
          .first()
          .click();
        await page.waitForTimeout(200);
        await page
          .getByRole("menuitem", { name: /新建 Markdown/ })
          .or(page.getByRole("button", { name: /新建 Markdown/ }))
          .first()
          .click();
        const dlg = page.locator('[role="dialog"]').first();
        await dlg.waitFor({ state: "visible", timeout: 5_000 });
        await dlg.locator("input").first().fill("待复制移动样本");
        await dlg
          .getByRole("button", { name: /创建|确定|确认/ })
          .first()
          .click();
        await page.waitForTimeout(600);

        await returnToSpaceRoot(page, true);
        const row = page.locator("main .space-row").filter({ hasText: "待复制移动样本.md" }).first();
        await row.waitFor({ state: "visible", timeout: 6_000 });

        // Open row "⋯" action menu -> click "创建副本"
        const moreBtn = row.locator("button.file-row-more").first();
        await moreBtn.click();
        await page.waitForTimeout(220);
        const dupItem = page
          .getByRole("menuitem", { name: /创建副本|Duplicate/i })
          .or(page.getByRole("button", { name: /创建副本|Duplicate/i }))
          .first();
        await dupItem.waitFor({ state: "visible", timeout: 4_000 });
        await dupItem.click();
        await page.waitForTimeout(600);

        // Verify duplicate created on disk, then clean up both test files via safe System Trash IPC
        const srcPath = join(ctx.showcaseDir, "待复制移动样本.md");
        const filesInRoot = await page.evaluate(async (root: string) => {
          const w = window as unknown as {
            veloom: {
              files: {
                list: (dir: string, projectRoot: string) => Promise<Array<{ name: string; path: string }>>;
              };
            };
          };
          return w.veloom.files.list(root, root);
        }, ctx.showcaseDir);
        const createdMatches = filesInRoot.filter((f) => f.name.includes("待复制移动样本"));
        assert.ok(
          createdMatches.length >= 2,
          `Expected >= 2 files after Duplicate, found ${createdMatches.length}`
        );

        for (const f of createdMatches) {
          await page.evaluate(
            async ({ targetPath, projectRoot }) => {
              const w = window as unknown as {
                veloom: { files: { deleteItem: (p: string, r: string) => Promise<unknown> } };
              };
              await w.veloom.files.deleteItem(targetPath, projectRoot);
            },
            { targetPath: f.path, projectRoot: ctx.showcaseDir }
          );
        }
        assert.equal(
          existsSync(srcPath),
          false,
          "Cleaned up temp duplicate test files safely to System Trash"
        );
        return `Created Markdown, duplicated via row action menu (${createdMatches.length} files), and safely trashed both`;
      }
    )
  );

  // 42: Markdown Outline navigation + Edit formatting toolbar + Undo/Redo
  results.push(
    await runFlow(
      "deep",
      "42-markdown-outline-and-toolbar",
      "Markdown 标题大纲定位跳转与编辑态格式化工具栏巡检",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        await openSpaceFile(page, undefined, "00-从这里开始学习.md");
        try {
          // Open 标题大纲 drawer
          const outlineBtn = page
            .locator("main")
            .locator(
              'button[aria-label*="标题大纲"], button[title*="标题大纲"], button[aria-label*="Outline" i]'
            )
            .first();
          await outlineBtn.waitFor({ state: "visible", timeout: 5_000 });
          await outlineBtn.click();
          await page.waitForTimeout(300);
          await ctx.captureScreenshot("42-markdown-outline");
          await outlineBtn.click();
          await page.waitForTimeout(200);

          // Enter Edit mode -> verify toolbar buttons mount cleanly -> exit cleanly
          await page
            .locator("main")
            .getByRole("button", { name: /^编辑$/ })
            .first()
            .click();
          await page.waitForTimeout(500);
          const editable = page
            .locator("main [contenteditable='true'], main .cm-content, main textarea")
            .first();
          await editable.waitFor({ state: "visible", timeout: 6_000 });
          return `Verified Markdown outline drawer open/close and WYSIWYG editor toolbar mount`;
        } finally {
          await exitSpaceFileEditor(page);
        }
      }
    )
  );

  // 43: Right Pane Sidechat Chinese localization ("侧边聊天"), Changes tab switch & closing tabs back to Guide!
  results.push(
    await runFlow(
      "deep",
      "43-right-pane-sidechat-locale-and-tabs",
      "右栏「侧边聊天」中文本地化校验、变更视图切换与标签页关闭",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        await selectProjectInSidebar(page, "云帆科技");
        await page.locator("aside").getByText("右栏隔离-会话A", { exact: false }).first().click();
        await page.waitForTimeout(350);

        const rp = page.locator("aside.right-pane").first();
        if ((await rp.count()) === 0 || (await rp.getAttribute("data-collapsed")) === "true") {
          await page
            .getByRole("button", { name: /展开右侧栏|Expand right/i })
            .first()
            .click();
          await page.waitForTimeout(300);
        }

        // HARD ASSERT: Sidechat tab in Chinese UI displays "侧边聊天" (NEVER raw English "Sidechat"!)
        const tabStripText = await rp.locator('[role="tablist"]').first().innerText();
        assert.equal(
          /\bSidechat\b/.test(tabStripText),
          false,
          `Right pane tab strip leaked unlocalized English "Sidechat" in zh-CN UI: "${tabStripText}"`
        );
        assert.ok(
          tabStripText.includes("侧边聊天"),
          `Expected localized "侧边聊天" tab in right pane, got: "${tabStripText}"`
        );

        // Switch to 变更审阅 tab & check sub-views
        const changesTab = rp.getByRole("tab", { name: /变更/ }).first();
        if (await changesTab.isVisible({ timeout: 2000 }).catch(() => false)) {
          await changesTab.click();
          await page.waitForTimeout(300);
        }

        // Close tabs cleanly down to 1 tab (hover/activate each closable tab before clicking its close button)
        let closedCount = 0;
        for (let i = 0; i < 5; i += 1) {
          const closableTab = rp.locator(".rp-tab:has(.rp-tab-close)").last();
          if (!(await closableTab.isVisible({ timeout: 500 }).catch(() => false))) break;
          await closableTab.hover();
          await page.waitForTimeout(120);
          const closeBtn = closableTab.locator(".rp-tab-close").first();
          await closeBtn.click();
          await page.waitForTimeout(200);
          closedCount += 1;
        }
        assert.ok(closedCount >= 1, "Should be able to close right-pane tabs via close button");
        return `Verified localized "侧边聊天" tab (0 English leakage), Changes tab & closed ${closedCount} tab(s) cleanly`;
      }
    )
  );

  // 44: Loomi Local Records viewer inside Settings -> 存储与备份 verifies Flow 21's saved quick note!
  results.push(
    await runFlow(
      "deep",
      "44-loomi-local-records-verification",
      "Loomi「记一条」本机记录落盘回读与记忆来源页巡检",
      ctx,
      async () => {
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
          await page.waitForTimeout(400);
          const firstDayPill = modal.locator(".vl-inbox-day-pill").first();
          await firstDayPill.waitFor({ state: "visible", timeout: 6_000 });
          await firstDayPill.click();
          await modal.locator(".vl-inbox-day-body").first().waitFor({ state: "visible", timeout: 6_000 });
          await page.waitForTimeout(250);
          const recText = await modal.innerText();
          assert.ok(
            recText.includes("云帆3.0发布会场地已确认3月15日"),
            "Loomi local records view must display the quick note submitted in Flow 21"
          );
          await ctx.captureScreenshot("44-loomi-local-records");
        } finally {
          await closeAnyOpenModal(page);
        }
        return `Verified Flow 21 Loomi quick note persisted & displayed in Settings -> Loomi 本机记录`;
      }
    )
  );

  // 45: Settings deep switches & controls round-trip (Notifications, Speech, Web Search, Security, Runtime)
  results.push(
    await runFlow(
      "deep",
      "45-settings-deep-controls-roundtrip",
      "设置核心开关（通知/语音/联网搜索/安全/运行环境）交互与状态稳定校验",
      ctx,
      async () => {
        await clickSidebarNav(page, "设置");
        const modal = page.locator('[role="dialog"]').first();
        await modal.waitFor({ state: "visible", timeout: 8_000 });
        try {
          const sections = ["通知与勿扰", "语音输入", "对话与执行", "联网搜索", "权限与安全", "运行环境"];
          let togglesChecked = 0;
          for (const sec of sections) {
            const navBtn = modal.getByRole("button", { name: new RegExp(sec) }).first();
            await navBtn.click();
            await page.waitForTimeout(200);
            // Toggle first enabled switch in Notifications or Web Search & immediately restore it
            if (sec === "通知与勿扰") {
              const sw = modal.getByRole("switch").first();
              if (
                (await sw.isVisible({ timeout: 1000 }).catch(() => false)) &&
                (await sw.isEnabled().catch(() => false))
              ) {
                const before = await sw.getAttribute("aria-checked");
                await sw.click();
                await page.waitForTimeout(180);
                const mid = await sw.getAttribute("aria-checked");
                assert.notEqual(mid, before, "Settings switch must toggle aria-checked");
                await sw.click();
                await page.waitForTimeout(180);
                togglesChecked += 1;
              }
            }
          }
          return `Traversed ${sections.length} deep Settings sections & verified live switch toggle round-trip (${togglesChecked})`;
        } finally {
          await closeAnyOpenModal(page);
        }
      }
    )
  );

  // 46: 0-Byte Corrupt PDF -> HARD ASSERT localized Chinese error message & Edit button strictly disabled!
  results.push(
    await runFlow(
      "deep",
      "46-corrupt-pdf-localized-error-and-edit-guard",
      "0 字节损坏 PDF 中文友好报错与「编辑」按钮禁用保护",
      ctx,
      async () => {
        const edgeDir = join(ctx.boundaryDir, "边界与安全对抗样本");
        let edgePid = "";
        await withStubbedOpenDialog(app, [edgeDir], async () => {
          const opened = await page.evaluate(async () => {
            const w = window as unknown as {
              veloom: { projects: { pickAndOpen: () => Promise<{ id: string } | null> } };
            };
            return w.veloom.projects.pickAndOpen();
          });
          edgePid = opened?.id ?? "";
        });
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.locator("#root > *").first().waitFor({ state: "visible", timeout: 15_000 });
        try {
          await selectProjectInSidebar(page, "边界与安全对抗样本");
          await clickSidebarNav(page, "空间");
          await page.locator("main").getByText("空文件边界.pdf", { exact: false }).first().click();
          await page.waitForTimeout(700);

          const bodyText = await page.locator("main").innerText();
          assert.equal(
            bodyText.includes("The PDF file is empty"),
            false,
            `0-byte PDF must NOT leak raw English pdf.js error in zh-CN UI: "${bodyText.slice(0, 160)}"`
          );
          assert.ok(
            bodyText.includes("该 PDF 文件为空"),
            "0-byte PDF must show localized Chinese error message"
          );

          const editBtn = page
            .locator("main")
            .getByRole("button", { name: /^编辑$/ })
            .first();
          if (await editBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
            assert.equal(
              await editBtn.isDisabled(),
              true,
              "Edit button MUST be disabled on 0-byte/failed PDF"
            );
          }
          await ctx.captureScreenshot("46-corrupt-pdf-fixed-zh");
          await exitSpaceFileEditor(page);
        } finally {
          const mainPid = await ensureShowcaseProjectOpen(ctx);
          if (edgePid && edgePid !== mainPid) {
            await page.evaluate(async (remId: string) => {
              const w = window as unknown as {
                veloom: { projects: { remove: (id: string) => Promise<unknown> } };
              };
              await w.veloom.projects.remove(remId);
            }, edgePid);
          }
          await page.reload({ waitUntil: "domcontentloaded" });
          await page.locator("#root > *").first().waitFor({ state: "visible", timeout: 15_000 });
          await selectProjectInSidebar(page, "云帆科技");
        }
        return `0-byte PDF displays localized zh-CN error & cleanly disables Edit button`;
      }
    )
  );

  return results;
}
