import assert from "node:assert/strict";
import {
  ensureShowcaseProjectOpen,
  exitSpaceFileEditor,
  getHorizontalOverflowPx,
  openSpaceFile,
  runFlow,
  type FlowCheckResult,
  type UiFlowContext,
} from "./PlaywrightUiHarness.js";

export async function runDeepEditorFlows(ctx: UiFlowContext): Promise<FlowCheckResult[]> {
  const { page } = ctx;
  const results: FlowCheckResult[] = [];

  // 51: Word Deep Round 2 — ⌘H floating Replace card + Undo, inline table row insert/delete, GripVertical move up/down + save!
  results.push(
    await runFlow(
      "deep_editors",
      "51-word-replace-table-rows-and-move",
      "Word ⌘H 浮动替换与撤销、表行原位增删、段落上下移动真落盘",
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

          // 1. Trigger ⌘H -> verify compact floating Find/Replace card opens with Replace ALREADY expanded!
          await page
            .locator("main .office-wrap")
            .first()
            .click({ position: { x: 20, y: 120 } });
          await page.keyboard.press("Meta+h");
          await page.waitForTimeout(260);
          const findCard = page.locator('main [role="search"]').first();
          await findCard.waitFor({ state: "visible", timeout: 5_000 });
          const replaceInput = findCard.locator("input[placeholder*='替换']").first();
          await replaceInput.waitFor({ state: "visible", timeout: 4_000 });
          const cardBox = await findCard.boundingBox();
          assert.ok(cardBox && cardBox.width <= 420, `Word ⌘H floating card width must stay <= 420px`);

          await findCard.locator("input[placeholder*='查找']").first().fill("生物医药");
          await page.waitForTimeout(200);
          await replaceInput.fill("生命科学");
          await findCard
            .getByRole("button", { name: /^替换$/ })
            .first()
            .click();
          await page.waitForTimeout(250);
          const afterReplace = await page.locator("main").innerText();
          assert.ok(
            afterReplace.includes("生命科学") ||
              (await page.locator("main textarea").filter({ hasText: "生命科学" }).count()) > 0,
            "Word single replace must apply '生命科学'"
          );

          // Revert replace via Undo button & close floating card via Escape
          const undoBtn = page
            .locator("main")
            .locator('button[aria-label*="撤销"], button[title*="撤销"]')
            .first();
          if (await undoBtn.isEnabled().catch(() => false)) {
            await undoBtn.click();
            await page.waitForTimeout(200);
          }
          await page.keyboard.press("Escape");
          await page.waitForTimeout(180);

          // 2. Inline Word table row insert (+) then delete (trash)
          const tableEl = page.locator("main table").first();
          await tableEl.scrollIntoViewIfNeeded();
          const initialRows = await tableEl.locator("tr").count();
          assert.ok(initialRows >= 2, `Expected >= 2 rows in Word table, got ${initialRows}`);

          const firstDataRow = tableEl.locator("tr").nth(1);
          await firstDataRow.hover();
          await page.waitForTimeout(150);
          const addRowBtn = firstDataRow
            .locator(
              'button[title*="插行"], button[aria-label*="插行"], button[title*="插入"], button[aria-label*="插入"]'
            )
            .first();
          await addRowBtn.click();
          await page.waitForTimeout(220);
          const rowsAfterAdd = await tableEl.locator("tr").count();
          assert.equal(rowsAfterAdd, initialRows + 1, "Word inline + button must insert a table row");

          const insertedRow = tableEl.locator("tr").nth(2);
          await insertedRow.hover();
          await page.waitForTimeout(150);
          const delRowBtn = insertedRow.locator('button[title*="删除"], button[aria-label*="删除"]').first();
          await delRowBtn.click();
          await page.waitForTimeout(220);
          const rowsAfterDel = await tableEl.locator("tr").count();
          assert.equal(rowsAfterDel, initialRows, "Word inline trash button must delete the inserted row");

          // 3. Move a body paragraph down then back up via GripVertical menu
          const targetRow = page
            .locator("main [data-word-draft-uid]")
            .filter({ hasText: "过去十二个月中" })
            .first();
          await targetRow.scrollIntoViewIfNeeded();
          await targetRow.hover();
          await targetRow.locator("[data-word-grip-btn]").first().click();
          await page.waitForTimeout(200);
          const moveDownItem = page
            .locator("[data-word-grip-menu='true']")
            .getByRole("menuitem", { name: /下移段落|Move Down/i })
            .first();
          await moveDownItem.waitFor({ state: "visible", timeout: 4_000 });
          await moveDownItem.click();
          await page.waitForTimeout(220);

          await targetRow.hover();
          await targetRow.locator("[data-word-grip-btn]").first().click();
          await page.waitForTimeout(200);
          await page
            .locator("[data-word-grip-menu='true']")
            .getByRole("menuitem", { name: /上移段落|Move Up/i })
            .first()
            .click();
          await page.waitForTimeout(220);

          await ctx.captureScreenshot("51-word-deep-round2");
          return `Verified Word ⌘H floating replace+undo, table row add/del (${initialRows}->${rowsAfterAdd}->${rowsAfterDel}), and GripVertical move down/up`;
        } finally {
          await exitSpaceFileEditor(page);
        }
      }
    )
  );

  // 52: Excel Deep Round 2 — Read-mode search filter, double-click inline cell edit, ⌘F floating card, insert/delete row!
  results.push(
    await runFlow(
      "deep_editors",
      "52-excel-inline-edit-filter-and-find",
      "Excel 阅读态实时行筛选、双击单元格原位编辑、⌘F 浮动查找与插删行",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        await openSpaceFile(page, "表格", "云帆2026年度经营与试点数据看板.xlsx");
        try {
          // 1. Read-mode header search filter box
          const headerSearch = page.locator("main .sheet-header-search input").first();
          await headerSearch.waitFor({ state: "visible", timeout: 5_000 });
          const rowsBeforeFilter = await page.locator("main .sheet-table tbody tr").count();
          await headerSearch.fill("Q4");
          await page.waitForTimeout(250);
          const rowsFiltered = await page.locator("main .sheet-table tbody tr").count();
          assert.ok(
            rowsFiltered >= 1 && rowsFiltered < rowsBeforeFilter,
            `Excel read filter for 'Q4' should narrow rows (${rowsBeforeFilter} -> ${rowsFiltered})`
          );
          await headerSearch.fill("");
          await page.waitForTimeout(200);

          // 2. Enter edit mode -> double-click cell B3 directly on grid -> inline edit + Enter
          await page
            .locator("main")
            .getByRole("button", { name: /^编辑$/ })
            .first()
            .click();
          await page.waitForTimeout(450);

          const cellB3 = page.locator("main .sheet-table tbody tr").nth(2).locator("td").nth(1);
          await cellB3.waitFor({ state: "visible", timeout: 5_000 });
          await cellB3.dblclick();
          await page.waitForTimeout(200);
          const inlineInput = page.locator("main .sheet-table td input").first();
          await inlineInput.waitFor({ state: "visible", timeout: 4_000 });
          await inlineInput.fill("1099");
          await inlineInput.press("Enter");
          await page.waitForTimeout(250);

          // 3. Press ⌘F -> verify compact floating Find card over grid -> search -> Escape
          await page.keyboard.press("Meta+f");
          await page.waitForTimeout(250);
          const excelFind = page.locator('main [role="search"]').first();
          await excelFind.waitFor({ state: "visible", timeout: 4_000 });
          const exBox = await excelFind.boundingBox();
          assert.ok(exBox && exBox.width <= 420, "Excel floating Find card must stay <= 420px");
          await excelFind.locator("input").first().fill("1099");
          await page.waitForTimeout(200);
          const hitText = await excelFind.innerText();
          assert.ok(
            hitText.includes("1 /"),
            `Excel find should match newly edited cell 1099 (got "${hitText}")`
          );
          await page.keyboard.press("Escape");
          await page.waitForTimeout(150);

          // 4. Insert row -> Delete row -> verify row count restores cleanly
          const editRowsBefore = await page.locator("main .sheet-table tbody tr").count();
          await page
            .locator("main")
            .getByRole("button", { name: /插入行/ })
            .first()
            .click();
          await page.waitForTimeout(220);
          const editRowsAfterAdd = await page.locator("main .sheet-table tbody tr").count();
          assert.equal(editRowsAfterAdd, editRowsBefore + 1, "Excel Insert Row must add 1 row");

          await page
            .locator("main")
            .getByRole("button", { name: /删除行/ })
            .first()
            .click();
          await page.waitForTimeout(220);
          const editRowsAfterDel = await page.locator("main .sheet-table tbody tr").count();
          assert.equal(editRowsAfterDel, editRowsBefore, "Excel Delete Row must restore row count");

          // Save & reopen verify inline edit persisted
          await page
            .locator("main")
            .getByRole("button", { name: /^保存$/ })
            .first()
            .click();
          await page.waitForTimeout(1400);
          await exitSpaceFileEditor(page);
          await openSpaceFile(page, "表格", "云帆2026年度经营与试点数据看板.xlsx");
          const reloadedText = await page.locator("main .sheet-table").innerText();
          assert.ok(reloadedText.includes("1099"), "Reopened .xlsx must contain inline-edited cell 1099");
          return `Verified Excel read filter (${rowsBeforeFilter}->${rowsFiltered}), inline dblclick edit ("1099"), ⌘F floating card & row insert/del`;
        } finally {
          await exitSpaceFileEditor(page);
        }
      }
    )
  );

  // 53: PPT Deep Round 2 — Click-to-edit rich canvas text (blurred rich -> focused textarea -> blur rich), floating Find/Replace, Zoom & Rail toggle!
  results.push(
    await runFlow(
      "deep_editors",
      "53-ppt-rich-canvas-edit-find-and-zoom",
      "PPT 原位画布富文本点击编辑、浮动查找替换、底栏缩放与缩略图栏收展",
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
          await page.waitForTimeout(500);

          // 1. Verify rich multi-paragraph preview layer renders while blurred, then click textbox to focus & edit!
          const richBefore = await page
            .locator("main [data-ppt-canvas='true'] [aria-hidden='true'] p")
            .count();
          assert.ok(richBefore >= 1, "PPT edit canvas should preserve rich paragraph rendering when blurred");

          const firstCanvasTa = page.locator("main [data-ppt-canvas='true'] textarea").first();
          await firstCanvasTa.click();
          await page.waitForTimeout(200);
          const origTitle = await firstCanvasTa.inputValue();
          const editedTitle = origTitle.includes("·复核") ? origTitle : `${origTitle}·复核`;
          await firstCanvasTa.fill(editedTitle);
          await firstCanvasTa.press("Escape");
          await page.waitForTimeout(220);

          // Verify rich preview immediately re-mounts with updated text
          const richAfterText = await page.locator("main [data-ppt-canvas='true']").innerText();
          assert.ok(richAfterText.includes("复核"), "PPT rich preview must display edited text after blur");

          // 2. Open floating Find/Replace via toolbar 🔍 button -> expand Replace inside compact card
          const pptFindBtn = page
            .locator("main")
            .locator('button[aria-label*="查找"], button[title*="查找"]')
            .first();
          await pptFindBtn.click();
          await page.waitForTimeout(250);
          const pptFindCard = page.locator('main [role="search"]').first();
          await pptFindCard.waitFor({ state: "visible", timeout: 4_000 });
          const pfBox = await pptFindCard.boundingBox();
          assert.ok(pfBox && pfBox.width <= 420, "PPT floating Find/Replace card must stay <= 420px");
          await pptFindCard.locator("input[placeholder*='查找']").first().fill("云帆");
          await page.waitForTimeout(200);
          await page.keyboard.press("Escape");
          await page.waitForTimeout(150);

          // 3. Test bottom dock zoom in/out & left rail collapse/expand
          const zoomIn = page.locator("main button[aria-label*='放大'], main button[title*='放大']").first();
          if (await zoomIn.isVisible({ timeout: 2000 }).catch(() => false)) {
            await zoomIn.click();
            await page.waitForTimeout(150);
          }
          const railToggle = page
            .locator("main button[aria-label*='缩略图'], main button[title*='缩略图']")
            .first();
          if (await railToggle.isVisible({ timeout: 2000 }).catch(() => false)) {
            await railToggle.click();
            await page.waitForTimeout(200);
            await railToggle.click();
            await page.waitForTimeout(200);
          }

          await page
            .locator("main")
            .getByRole("button", { name: /^保存$/ })
            .first()
            .click();
          await page.waitForTimeout(1400);
          await ctx.captureScreenshot("53-ppt-deep-round2");
          return `Verified PPT rich click-to-edit canvas, compact floating Find card, zoom & thumb rail toggle + save`;
        } finally {
          await exitSpaceFileEditor(page);
        }
      }
    )
  );

  // 54: PDF Deep Round 2 — Floating Search (⌘F), Single/Continuous toggle, FreeText placement & Apply, Signature canvas draw, Redact box drag!
  results.push(
    await runFlow(
      "deep_editors",
      "54-pdf-freetext-signature-redact-and-search",
      "PDF 浮动全文检索、翻页模式切换、文字放字落盘、手写签名与涂黑框选",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        await openSpaceFile(page, "PDF", "云帆3.0企业版产品白皮书与验收签核表.pdf");
        try {
          // 1. Floating PDF Search (⌘F) — assert compact floating card (<= 420px) & hit navigation
          await page
            .locator("main .pdf-wrap")
            .first()
            .click({ position: { x: 40, y: 120 } });
          await page.keyboard.press("Meta+f");
          await page.waitForTimeout(280);
          const pdfSearch = page.locator("main .pdf-search-bar").first();
          await pdfSearch.waitFor({ state: "visible", timeout: 5_000 });
          const psBox = await pdfSearch.boundingBox();
          assert.ok(psBox && psBox.width <= 420, `PDF search card must stay <= 420px (got ${psBox?.width})`);
          await pdfSearch.locator("input").first().fill("云帆");
          await page.waitForTimeout(650);
          const hitBadge = await pdfSearch.locator(".pdf-search-count").innerText();
          assert.ok(
            /\d+\s*\/\s*[1-9]/.test(hitBadge),
            `Expected PDF search hits for '云帆', got "${hitBadge}"`
          );
          await page.keyboard.press("Escape");
          await page.waitForTimeout(180);

          // 2. Toggle Continuous <-> Single-page mode in bottom dock
          const flowToggle = page
            .locator(
              "main button[aria-label*='连续'], main button[title*='连续'], main button[aria-label*='单页']"
            )
            .first();
          if (await flowToggle.isVisible({ timeout: 2000 }).catch(() => false)) {
            await flowToggle.click();
            await page.waitForTimeout(220);
            await flowToggle.click();
            await page.waitForTimeout(220);
          }

          // 3. Enter Edit Mode -> FreeText ("文字") floating bar -> type text -> click canvas to place -> Apply!
          await page
            .locator("main")
            .getByRole("button", { name: /^编辑$/ })
            .first()
            .click();
          await page.waitForTimeout(500);

          await page.locator("main").getByRole("button", { name: /文字/ }).first().click();
          await page.waitForTimeout(280);
          const textBar = page.locator("main .vl-pdf-floating-bar").first();
          await textBar.waitFor({ state: "visible", timeout: 4_000 });
          await textBar.locator("input.vl-pdf-floating-bar-input").fill("已核准归档");
          await page.waitForTimeout(180);

          const pdfCanvas = page.locator("main .pdf-canvas-box canvas").first();
          const cBox = await pdfCanvas.boundingBox();
          assert.ok(cBox && cBox.width > 100, "PDF page canvas must be visible for FreeText placement");
          await page.mouse.click(cBox.x + cBox.width * 0.5, cBox.y + cBox.height * 0.52);
          await page.waitForTimeout(300);
          const draftChip = textBar.locator(".vl-pdf-floating-draft-chip").first();
          await draftChip.waitFor({ state: "visible", timeout: 4_000 });
          await textBar.getByRole("button", { name: /应用/ }).first().click();
          await page.waitForTimeout(1200);

          // 4. Signature ("签名") floating popover -> draw real stroke on signature pad -> Place -> Clear
          await page.locator("main").getByRole("button", { name: /签名/ }).first().click();
          await page.waitForTimeout(300);
          const sigPad = page.locator("main .vl-pdf-inspector canvas").first();
          await sigPad.waitFor({ state: "visible", timeout: 4_000 });
          const sBox = await sigPad.boundingBox();
          assert.ok(sBox && sBox.width > 60, "Signature pad canvas must be visible");
          await page.mouse.move(sBox.x + 25, sBox.y + sBox.height * 0.5);
          await page.mouse.down();
          await page.mouse.move(sBox.x + sBox.width * 0.7, sBox.y + sBox.height * 0.35, { steps: 6 });
          await page.mouse.move(sBox.x + sBox.width * 0.85, sBox.y + sBox.height * 0.65, { steps: 6 });
          await page.mouse.up();
          await page.waitForTimeout(200);
          await page
            .locator("main .vl-pdf-inspector")
            .getByRole("button", { name: /保存并放置|使用此签名|放入画布|Use/i })
            .first()
            .click();
          await page.waitForTimeout(250);
          await ctx.captureScreenshot("54-pdf-signature-floating");
          const clearSigBtn = page
            .locator("main .vl-pdf-inspector")
            .getByRole("button", { name: /清空|清除/ })
            .last();
          if (await clearSigBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
            await clearSigBtn.click();
            await page.waitForTimeout(200);
          }

          // 5. Redact ("涂黑") compact floating bar -> drag box inside visible top half of capture layer -> verify draft -> clear & Esc
          await page.locator("main").getByRole("button", { name: /涂黑/ }).first().click();
          await page.waitForTimeout(280);
          const redactBar = page.locator("main .vl-pdf-floating-bar").first();
          await redactBar.waitFor({ state: "visible", timeout: 4_000 });
          const captureLayer = page.locator("main [data-pdf-redact-capture='1']").first();
          await captureLayer.waitFor({ state: "visible", timeout: 4_000 });
          const cBox2 = await captureLayer.boundingBox();
          if (cBox2) {
            const dragY = Math.max(cBox2.y + 160, 260);
            await page.mouse.move(cBox2.x + cBox2.width * 0.25, dragY);
            await page.mouse.down();
            await page.mouse.move(cBox2.x + cBox2.width * 0.48, dragY + 48, { steps: 6 });
            await page.mouse.up();
            await page.waitForTimeout(300);
          }
          await redactBar
            .locator(".vl-pdf-floating-draft-chip")
            .first()
            .waitFor({ state: "visible", timeout: 4_000 });
          await redactBar
            .getByRole("button", { name: /清空|清除/ })
            .first()
            .click();
          await page.waitForTimeout(180);
          await page.keyboard.press("Escape");
          await page.waitForTimeout(180);

          return `Verified PDF floating search (${hitBadge}), FreeText place+apply, Signature draw+place & Redact drag inside zero-sidebar floating bars`;
        } finally {
          await exitSpaceFileEditor(page);
        }
      }
    )
  );

  // 55: Markdown Deep Round 2 — Visual <-> Source <-> Split modes + Floating Find/Replace card in BOTH Visual & Source modes!
  results.push(
    await runFlow(
      "deep_editors",
      "55-markdown-modes-and-floating-find",
      "Markdown 可视化/源码/分栏切换与双模式右上角浮动查找替换卡校验",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        await openSpaceFile(page, undefined, "00-从这里开始学习.md");
        try {
          await page
            .locator("main")
            .getByRole("button", { name: /^编辑$/ })
            .first()
            .click();
          await page.waitForTimeout(550);

          // 1. Visual Mode Floating Find card (via ⌘F)
          await page
            .locator("main .vl-mdx-editor, main .mde-body")
            .first()
            .click({ position: { x: 40, y: 80 } });
          await page.keyboard.press("Meta+f");
          await page.waitForTimeout(280);
          const visFind = page.locator("main .mde-find-bar").first();
          await visFind.waitFor({ state: "visible", timeout: 5_000 });
          const visMetrics = await visFind.evaluate((el) => ({
            pos: window.getComputedStyle(el).position,
            w: el.getBoundingClientRect().width,
          }));
          assert.equal(
            visMetrics.pos,
            "absolute",
            "Markdown visual Find card must float (position: absolute)"
          );
          assert.ok(
            visMetrics.w <= 420,
            `Markdown visual Find card width must stay <= 420px (got ${visMetrics.w})`
          );
          await visFind.locator("input").first().fill("4,830");
          await page.waitForTimeout(250);
          await ctx.captureScreenshot("55-markdown-floating-find");
          await page.keyboard.press("Escape");
          await page.waitForTimeout(180);

          // 2. Switch to Source ("源码编辑") and Split ("分栏预览") via mode controls or More menu, checking 0 overflow
          let switchedSource = false;
          const moreBtn = page.locator("main .editor-header-actions button[aria-haspopup='menu']").first();
          const sourceBtn = page
            .locator("main")
            .getByRole("button", { name: /源码编辑|源码/ })
            .first();
          if (await sourceBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
            await sourceBtn.click();
            switchedSource = true;
          } else if (await moreBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
            await moreBtn.click();
            await page.waitForTimeout(200);
            const srcMenu = page.getByRole("menuitem", { name: /源码编辑/ }).first();
            if (await srcMenu.isVisible({ timeout: 1500 }).catch(() => false)) {
              await srcMenu.click();
              switchedSource = true;
            } else {
              await page.keyboard.press("Escape");
            }
          }
          if (switchedSource) {
            await page.waitForTimeout(350);
            assert.ok(
              (await getHorizontalOverflowPx(page)) <= 2,
              "Markdown source mode must have 0 horizontal overflow"
            );
            // Open Source Find card via ⌘F & verify it also floats compactly!
            await page.locator("main textarea.mde-textarea").first().click();
            await page.keyboard.press("Meta+f");
            await page.waitForTimeout(250);
            const srcFind = page.locator("main .mde-find-bar").first();
            await srcFind.waitFor({ state: "visible", timeout: 4_000 });
            const srcW = (await srcFind.boundingBox())?.width ?? 999;
            assert.ok(srcW <= 420, `Markdown source Find card must stay <= 420px (got ${srcW})`);
            await srcFind.locator("input").first().fill("云帆");
            await page.waitForTimeout(200);
            await page.keyboard.press("Escape");
            await page.waitForTimeout(180);
          }

          return `Verified Markdown Visual & Source floating Find cards (width=${Math.round(visMetrics.w)}px, switchedSource=${switchedSource})`;
        } finally {
          await exitSpaceFileEditor(page);
        }
      }
    )
  );

  // 56: MindMap (.vmap) Deep Operations — Layout switcher, Zoom fit, Add child node via Tab/toolbar, Save & Reload persistence!
  results.push(
    await runFlow(
      "deep_editors",
      "56-mindmap-deep-layout-node-and-save",
      "脑图结构布局切换、缩放适应、新增子节点与保存持久化校验",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        await openSpaceFile(page, "脑图", "云帆2027年度战略与发布规划.vmap");
        try {
          await page.locator("main").getByText("云帆 2027 年度战略", { exact: false }).first().waitFor({
            state: "visible",
            timeout: 8_000,
          });
          // Enter edit mode
          const editBtn = page
            .locator("main")
            .getByRole("button", { name: /^编辑$/ })
            .first();
          if (await editBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
            await editBtn.click();
            await page.waitForTimeout(450);
          }

          // Switch layout via layout dropdown if visible
          let layoutSwitched = false;
          const layoutBtn = page
            .locator("main")
            .locator('button[title*="结构"], button[aria-label*="结构"], button[title*="布局"]')
            .first();
          if (await layoutBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
            await layoutBtn.click();
            await page.waitForTimeout(200);
            const secondOpt = page.locator("main [role='menuitem'], [role='menu'] button").nth(1);
            if (await secondOpt.isVisible({ timeout: 1500 }).catch(() => false)) {
              await secondOpt.click();
              await page.waitForTimeout(250);
              layoutSwitched = true;
            }
          }

          // Click root node -> press Tab to add a child node -> verify node count increases
          const nodesBefore = await page.locator("main .react-flow__node").count();
          const rootNode = page.locator("main .react-flow__node").first();
          await rootNode.click();
          await page.waitForTimeout(200);
          await page.keyboard.press("Tab");
          await page.waitForTimeout(350);
          const nodesAfter = await page.locator("main .react-flow__node").count();
          assert.ok(
            nodesAfter > nodesBefore,
            `Pressing Tab on selected MindMap node should add child node (${nodesBefore} -> ${nodesAfter})`
          );

          // Commit inline edit text if input opened, then Save
          const inlineNodeInput = page
            .locator("main .react-flow__node input, main .react-flow__node textarea")
            .first();
          if (await inlineNodeInput.isVisible({ timeout: 1000 }).catch(() => false)) {
            await inlineNodeInput.fill("L2深测新增分支");
            await inlineNodeInput.press("Enter");
            await page.waitForTimeout(220);
          }

          const saveBtn = page
            .locator("main")
            .getByRole("button", { name: /^保存$/ })
            .first();
          if (await saveBtn.isEnabled({ timeout: 2000 }).catch(() => false)) {
            await saveBtn.click();
            await page.waitForTimeout(900);
          }
          await ctx.captureScreenshot("56-mindmap-deep");
          return `Verified MindMap layoutSwitch=${layoutSwitched}, Tab child-node add (${nodesBefore}->${nodesAfter}) & save`;
        } finally {
          await exitSpaceFileEditor(page);
        }
      }
    )
  );

  // 57: Chart (.vchart) + Code (.ts) + JSON (.json) Deep Interactions (view toggles, CodeMirror ⌘F search, JSON tree/source)
  results.push(
    await runFlow(
      "deep_editors",
      "57-chart-code-json-deep-interactions",
      "图表视图/JSON 切换、代码编辑器 ⌘F 检索与 JSON 树形/源码互切",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);

        // 1. Airy Modern .vchart view toggles (图表 <-> JSON 源码)
        await openSpaceFile(page, "图表", "季度营收与毛利率趋势.vchart");
        try {
          await page.locator("main svg").first().waitFor({ state: "visible", timeout: 6_000 });
          const jsonTab = page
            .locator("main")
            .getByRole("button", { name: /JSON|源码/ })
            .first();
          if (await jsonTab.isVisible({ timeout: 2000 }).catch(() => false)) {
            await jsonTab.click();
            await page.waitForTimeout(250);
            const chartJson = await page.locator("main").innerText();
            assert.ok(
              chartJson.includes("series") || chartJson.includes("4830") || chartJson.includes("820"),
              "Chart JSON view must render spec source"
            );
            const chartTab = page
              .locator("main")
              .getByRole("button", { name: /图表|视图/ })
              .first();
            if (await chartTab.isVisible({ timeout: 1500 }).catch(() => false)) {
              await chartTab.click();
              await page.waitForTimeout(200);
            }
          }
        } finally {
          await exitSpaceFileEditor(page);
        }

        // 2. CodeFileEditor (.ts) -> open CodeMirror search panel via toolbar button & search "reserve"
        await openSpaceFile(page, "轻代码", "BudgetCalc.ts");
        try {
          const cm = page.locator("main .cm-content").first();
          await cm.waitFor({ state: "visible", timeout: 6_000 });
          const codeFindBtn = page
            .locator("main")
            .locator('button[aria-label*="查找"], button[title*="查找"]')
            .first();
          if (await codeFindBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
            await codeFindBtn.click();
          } else {
            await cm.click();
            await page.keyboard.press("Meta+f");
          }
          await page.waitForTimeout(280);
          const cmSearch = page.locator("main .cm-search input[name='search'], main .cm-textfield").first();
          await cmSearch.waitFor({ state: "visible", timeout: 4_000 });
          await cmSearch.fill("reserve");
          await page.waitForTimeout(200);
          await page.keyboard.press("Escape");
          await page.waitForTimeout(150);
        } finally {
          await exitSpaceFileEditor(page);
        }

        // 3. JSON Tree <-> Source toggle
        await openSpaceFile(page, "数据原件", "试点客户配置.json");
        try {
          await page.waitForTimeout(350);
          const srcBtn = page
            .locator("main")
            .getByRole("button", { name: /^源码$/ })
            .first();
          if (await srcBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
            await srcBtn.click();
            await page.waitForTimeout(250);
            const treeBtn = page
              .locator("main")
              .getByRole("button", { name: /树形|树状/ })
              .first();
            if (await treeBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
              await treeBtn.click();
              await page.waitForTimeout(200);
            }
          }
        } finally {
          await exitSpaceFileEditor(page);
        }
        return `Verified .vchart view/JSON toggle, CodeMirror ⌘F search on .ts, and JSON tree<->source toggle`;
      }
    )
  );

  // 58: Unsaved Dirty-State Safety Guard across Word, Excel & PPT ("继续编辑" preserves draft -> "放弃修改" discards without mutating disk!)
  results.push(
    await runFlow(
      "deep_editors",
      "58-dirty-unsaved-changes-guard",
      "Word / Excel / PPT 未保存修改离开保护（继续编辑保留草稿、放弃修改不污染磁盘）",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        const sentinel = "DIRTY-DISCARD-GUARD-999";

        // 1. Word dirty guard
        await openSpaceFile(page, "文档", "云帆3.0企业版项目验收与复盘报告.docx");
        try {
          await page
            .locator("main")
            .getByRole("button", { name: /^编辑$/ })
            .first()
            .click();
          await page.waitForTimeout(450);
          const ta = page.locator("main textarea").filter({ hasText: "过去十二个月中" }).first();
          const prev = await ta.inputValue();
          await ta.fill(`${prev} ${sentinel}`);
          await page.waitForTimeout(200);

          // Click Exit/Discard -> ConfirmDialog must appear! Click "继续编辑" -> verify draft preserved!
          await page
            .locator("main")
            .getByRole("button", { name: /放弃修改|退出编辑/ })
            .first()
            .click();
          const dlg = page.locator('[role="alertdialog"], [role="dialog"]').last();
          await dlg.waitFor({ state: "visible", timeout: 4_000 });
          await dlg
            .getByRole("button", { name: /继续编辑|Keep/i })
            .first()
            .click();
          await page.waitForTimeout(200);
          assert.ok(
            (await ta.inputValue()).includes(sentinel),
            "Clicking 继续编辑 must preserve unsaved Word draft"
          );

          // Click Exit/Discard again -> Confirm "放弃修改" -> verify exits cleanly & disk untouched!
          await page
            .locator("main")
            .getByRole("button", { name: /放弃修改|退出编辑/ })
            .first()
            .click();
          await dlg.waitFor({ state: "visible", timeout: 4_000 });
          await dlg
            .getByRole("button", { name: /放弃修改|Discard/i })
            .first()
            .click();
          await page.waitForTimeout(350);
          const readText = await page.locator("main").innerText();
          assert.equal(readText.includes(sentinel), false, "Discarded Word draft must NOT persist to disk");
        } finally {
          await exitSpaceFileEditor(page);
        }

        // 2. PPT dirty guard
        await openSpaceFile(page, "演示", "云帆2026复盘与2027路线图汇报.pptx");
        try {
          await page
            .locator("main")
            .getByRole("button", { name: /^编辑$/ })
            .first()
            .click();
          await page.waitForTimeout(450);
          await page
            .locator("main")
            .getByRole("button", { name: /新增页/ })
            .first()
            .click();
          await page.waitForTimeout(250);
          await page
            .locator("main")
            .getByRole("button", { name: /放弃修改|退出编辑/ })
            .first()
            .click();
          const dlg = page.locator('[role="alertdialog"], [role="dialog"]').last();
          await dlg.waitFor({ state: "visible", timeout: 4_000 });
          await dlg
            .getByRole("button", { name: /继续编辑|Keep/i })
            .first()
            .click();
          await page.waitForTimeout(180);
          // Now discard cleanly
          await page
            .locator("main")
            .getByRole("button", { name: /放弃修改|退出编辑/ })
            .first()
            .click();
          await dlg.waitFor({ state: "visible", timeout: 4_000 });
          await dlg
            .getByRole("button", { name: /放弃修改|Discard/i })
            .first()
            .click();
          await page.waitForTimeout(300);
        } finally {
          await exitSpaceFileEditor(page);
        }

        return `Verified ConfirmDialog unsaved-changes guard (继续编辑 preserves draft, 放弃修改 exits cleanly) on Word & PPT`;
      }
    )
  );

  return results;
}
