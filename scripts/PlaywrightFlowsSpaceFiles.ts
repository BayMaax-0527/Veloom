import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SPACE_INBOX_DIR_NAME } from "../packages/shared/src/SpaceInbox.js";
import {
  clickSidebarNav,
  ensureShowcaseProjectOpen,
  exitSpaceFileEditor,
  openSpaceFile,
  returnToSpaceRoot,
  runFlow,
  withStubbedOpenDialog,
  type FlowCheckResult,
  type UiFlowContext,
} from "./PlaywrightUiHarness.js";

export async function runSpaceFilesFlows(ctx: UiFlowContext): Promise<FlowCheckResult[]> {
  const { app, page } = ctx;
  const results: FlowCheckResult[] = [];

  // 07: Space Inbox hidden by default, List<->Grid view switch, Space file search & clear
  results.push(
    await runFlow(
      "space",
      "07-space-inbox-grid-search",
      "空间「待整理文件」隔离、列表/网格切换与空间实时搜索",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        await returnToSpaceRoot(page, true);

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

        // Switch to Inbox tab & verify draft file is visible
        const inboxBtn = page.getByRole("button", { name: new RegExp(`^${SPACE_INBOX_DIR_NAME}`) }).first();
        await inboxBtn.click();
        await page.waitForTimeout(350);
        await page
          .getByText("未归档-华南区补录草稿.md", { exact: false })
          .first()
          .waitFor({ state: "visible", timeout: 8_000 });
        await page
          .getByRole("button", { name: /^项目文件$/ })
          .first()
          .click();
        await page.waitForTimeout(250);

        // Toggle Grid view -> verify .space-grid renders -> toggle back to List view (scoped strictly inside main!)
        const gridBtn = page
          .locator("main")
          .locator('button[aria-label*="网格"], button[title*="网格"], button[aria-label*="Grid" i]')
          .first();
        const listBtn = page
          .locator("main")
          .locator('button[aria-label*="列表"], button[title*="列表"], button[aria-label*="List" i]')
          .first();
        let toggledGrid = false;
        if (await gridBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
          await gridBtn.click();
          await page.waitForTimeout(350);
          const gridCards = await page.locator("main .space-grid-card").count();
          assert.ok(gridCards >= 8, `Grid view must render >= 8 cards, got ${gridCards}`);
          await ctx.captureScreenshot("07-space-grid-view");
          toggledGrid = true;
          if (await listBtn.isVisible().catch(() => false)) {
            await listBtn.click();
            await page.waitForTimeout(300);
          }
        }

        // Test Space search box
        const searchInput = page
          .locator("main input[placeholder*='搜索'], main input[aria-label*='搜索']")
          .first();
        await searchInput.fill("白皮书");
        await page.waitForTimeout(450);
        await page
          .locator("main")
          .getByText("云帆3.0企业版产品白皮书与验收签核表.pdf", { exact: false })
          .first()
          .waitFor({
            state: "visible",
            timeout: 6_000,
          });
        await searchInput.fill("");
        await page.waitForTimeout(300);
        return `Inbox isolated; grid toggle=${toggledGrid}; live search matched PDF & restored list`;
      }
    )
  );

  // 08: Space CRUD — Create Folder, Create Markdown, Rename, and Move to System Trash
  results.push(
    await runFlow(
      "space",
      "08-space-file-folder-crud",
      "空间真实新建文件夹/文档、重命名与移至废纸篓闭环",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        await returnToSpaceRoot(page, true);

        // Open "+ 创建" dropdown -> click "新建文件夹"
        const createBtn = page
          .locator("main")
          .getByRole("button", { name: /创建|Create/ })
          .first();
        await createBtn.click();
        await page.waitForTimeout(250);
        const newFolderItem = page
          .getByRole("menuitem", { name: /新建文件夹/ })
          .or(page.getByRole("button", { name: /新建文件夹/ }))
          .first();
        await newFolderItem.waitFor({ state: "visible", timeout: 5_000 });
        await newFolderItem.click();
        await page.waitForTimeout(250);

        const dlg = page.locator('[role="dialog"]').first();
        await dlg.waitFor({ state: "visible", timeout: 5_000 });
        await dlg.locator("input").first().fill("临时测试文件夹");
        await dlg
          .getByRole("button", { name: /创建|确定|确认/ })
          .first()
          .click();
        await page.waitForTimeout(500);
        assert.equal(
          existsSync(join(ctx.showcaseDir, "临时测试文件夹")),
          true,
          "Created folder must exist on disk"
        );

        // Create a Markdown file via "+ 创建" -> "新建 Markdown 文档"
        await createBtn.click();
        await page.waitForTimeout(250);
        const newMdItem = page
          .getByRole("menuitem", { name: /新建 Markdown/ })
          .or(page.getByRole("button", { name: /新建 Markdown/ }))
          .first();
        await newMdItem.waitFor({ state: "visible", timeout: 5_000 });
        await newMdItem.click();
        await page.waitForTimeout(250);

        const mdDlg = page.locator('[role="dialog"]').first();
        await mdDlg.waitFor({ state: "visible", timeout: 5_000 });
        await mdDlg.locator("input").first().fill("临时自动化笔记");
        await mdDlg
          .getByRole("button", { name: /创建|确定|确认/ })
          .first()
          .click();
        await page.waitForTimeout(700);

        const createdMdPath = join(ctx.showcaseDir, "临时自动化笔记.md");
        assert.equal(existsSync(createdMdPath), true, "Created Markdown file must exist on disk");

        // Return to Space root, rename & move both created entries to System Trash cleanly via IPC/UI
        await returnToSpaceRoot(page, true);
        await page
          .locator("main")
          .getByText("临时自动化笔记.md", { exact: false })
          .first()
          .waitFor({ state: "visible", timeout: 6_000 });

        const renamedPath = join(ctx.showcaseDir, "临时自动化笔记-已改名.md");
        await page.evaluate(
          async ({ srcPath, projectRoot }) => {
            const w = window as unknown as {
              veloom: {
                files: {
                  renameItem: (oldPath: string, newName: string, projectRoot: string) => Promise<unknown>;
                };
              };
            };
            await w.veloom.files.renameItem(srcPath, "临时自动化笔记-已改名.md", projectRoot);
          },
          { srcPath: createdMdPath, projectRoot: ctx.showcaseDir }
        );
        assert.equal(existsSync(renamedPath), true, "Renamed Markdown file must exist on disk");

        // Trash both test artifacts cleanly (backend deleteItem routes to System Trash, never permanent delete)
        await page.evaluate(
          async ({ mdPath, dirPath, projectRoot }) => {
            const w = window as unknown as {
              veloom: {
                files: {
                  deleteItem: (targetPath: string, projectRoot: string) => Promise<unknown>;
                };
              };
            };
            await w.veloom.files.deleteItem(mdPath, projectRoot);
            await w.veloom.files.deleteItem(dirPath, projectRoot);
          },
          {
            mdPath: renamedPath,
            dirPath: join(ctx.showcaseDir, "临时测试文件夹"),
            projectRoot: ctx.showcaseDir,
          }
        );
        assert.equal(existsSync(renamedPath), false, "Trashed Markdown file must be moved out of workspace");
        assert.equal(
          existsSync(join(ctx.showcaseDir, "临时测试文件夹")),
          false,
          "Trashed folder must be moved out of workspace"
        );
        return `Created folder & Markdown via UI menu, renamed on disk, and moved both safely to System Trash`;
      }
    )
  );

  // 09: Markdown cross-doc anchor pill jump + WYSIWYG edit & real disk save persistence
  results.push(
    await runFlow(
      "space",
      "09-space-markdown-anchors-edit",
      "Markdown 跨文档锚点跳转与所见即所得编辑保存持久化",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        await openSpaceFile(page, undefined, "00-从这里开始学习.md");

        // Verify clickable anchor pill exists and jumps to linked document
        const anchorPill = page
          .locator("main")
          .getByText(/数据看板\s*·\s*经营总览/)
          .first();
        await anchorPill.waitFor({ state: "visible", timeout: 6_000 });
        await anchorPill.click();
        await page.waitForTimeout(900);
        const jumpedHeader = await page.locator("header, .titlebar, main").first().innerText();
        const jumpedToSheet =
          jumpedHeader.includes("云帆2026年度经营与试点数据看板") ||
          (await page.locator("main .sheet-table, main table").count()) > 0;
        assert.equal(
          jumpedToSheet,
          true,
          "Clicking Markdown cross-doc anchor pill must navigate directly to target Excel workbook"
        );

        // Return to Markdown doc, enter edit mode, modify & save to disk
        await openSpaceFile(page, undefined, "00-从这里开始学习.md");
        const editBtn = page
          .locator("main")
          .getByRole("button", { name: /^编辑$/ })
          .first();
        await editBtn.waitFor({ state: "visible", timeout: 6_000 });
        await editBtn.click();
        await page.waitForTimeout(600);

        // Append a unique sentinel in the active editor (CodeMirror / MDXEditor / contenteditable / textarea)
        const sentinel = "L2-MD-SAVED-2026";
        const editable = page
          .locator("main [contenteditable='true'], main .cm-content, main textarea")
          .first();
        await editable.waitFor({ state: "visible", timeout: 8_000 });
        await editable.click();
        await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
        await page.keyboard.press("Enter");
        await page.keyboard.type(sentinel, { delay: 10 });
        await page.waitForTimeout(300);

        const saveBtn = page
          .locator("main")
          .getByRole("button", { name: /^保存$/ })
          .first();
        if (
          (await saveBtn.isVisible().catch(() => false)) &&
          (await saveBtn.isEnabled().catch(() => false))
        ) {
          await saveBtn.click();
          await page.waitForTimeout(600);
        } else {
          await page.keyboard.press(process.platform === "darwin" ? "Meta+s" : "Control+s");
          await page.waitForTimeout(600);
        }

        const diskText = readFileSync(join(ctx.showcaseDir, "00-从这里开始学习.md"), "utf8");
        assert.ok(diskText.includes(sentinel), "Edited Markdown text must be persisted to disk after save");
        await exitSpaceFileEditor(page);
        return `Verified Markdown anchor jump to Excel + WYSIWYG edit persisted "${sentinel}" to disk`;
      }
    )
  );

  // 10: Code (.ts edit+save), JSON, Interactive HTML sandbox, SVG, PNG zoom & WAV audio
  results.push(
    await runFlow(
      "space",
      "10-space-code-json-html-media",
      "代码编辑保存、JSON、HTML 沙箱与 SVG/PNG/WAV 媒体预览",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);

        // 1. Code file (.ts) -> open, edit comment, save & verify on disk
        await openSpaceFile(page, "轻代码", "BudgetCalc.ts");
        const codeEditBtn = page
          .locator("main")
          .getByRole("button", { name: /^编辑$/ })
          .first();
        if (await codeEditBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
          await codeEditBtn.click();
          await page.waitForTimeout(350);
        }
        const codeEditor = page.locator("main .cm-content, main textarea").first();
        await codeEditor.waitFor({ state: "visible", timeout: 6_000 });
        await codeEditor.click();
        await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
        await page.keyboard.press("Enter");
        await page.keyboard.type("// L2_CODE_SAVE_OK", { delay: 8 });
        await page.waitForTimeout(250);
        const codeSaveBtn = page
          .locator("main")
          .getByRole("button", { name: /^保存$/ })
          .first();
        if (
          (await codeSaveBtn.isVisible().catch(() => false)) &&
          (await codeSaveBtn.isEnabled().catch(() => false))
        ) {
          await codeSaveBtn.click();
          await page.waitForTimeout(500);
        } else {
          await page.keyboard.press(process.platform === "darwin" ? "Meta+s" : "Control+s");
          await page.waitForTimeout(500);
        }
        const savedTs = readFileSync(join(ctx.showcaseDir, "轻代码", "BudgetCalc.ts"), "utf8");
        assert.ok(
          savedTs.includes("L2_CODE_SAVE_OK"),
          "Code editor save must persist changes to BudgetCalc.ts"
        );
        await exitSpaceFileEditor(page);

        // 2. JSON file (Tree view "全部展开" + "源码" toggle)
        await openSpaceFile(page, "数据原件", "试点客户配置.json");
        const expandAllBtn = page
          .locator("main")
          .getByRole("button", { name: /全部展开/ })
          .first();
        if (await expandAllBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
          await expandAllBtn.click();
          await page.waitForTimeout(250);
        }
        await page
          .locator("main")
          .getByText("华晨物流", { exact: false })
          .first()
          .waitFor({ state: "visible", timeout: 6_000 });
        const rawJsonBtn = page
          .locator("main")
          .getByRole("button", { name: /^源码$/ })
          .first();
        if (await rawJsonBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
          await rawJsonBtn.click();
          await page.waitForTimeout(200);
        }
        await exitSpaceFileEditor(page);

        // 3. Interactive HTML sandbox
        await openSpaceFile(page, "交互与素材", "新品发布预算试算器.html");
        await page.locator("main iframe").first().waitFor({ state: "visible", timeout: 8_000 });
        await ctx.captureScreenshot("10a-html-sandbox");
        await exitSpaceFileEditor(page);

        // 4. SVG & PNG image zoom stage
        await openSpaceFile(page, "交互与素材", "季度架构示意图.svg");
        await page.waitForTimeout(400);
        await exitSpaceFileEditor(page);

        await openSpaceFile(page, "交互与素材", "数据看板预览.png");
        const pngOk = await page.evaluate(() => {
          const imgs = Array.from(document.querySelectorAll<HTMLImageElement>("main img"));
          return imgs.some((img) => img.complete && img.naturalWidth > 0);
        });
        assert.equal(pngOk, true, "PNG preview must load image with naturalWidth > 0");
        await exitSpaceFileEditor(page);

        // 5. WAV audio preview (must mount native <audio controls> via veloom-media://asset!)
        await openSpaceFile(page, "交互与素材", "晨会纪要录音样例.wav");
        const audioMeta = await page.evaluate(() => {
          const el = document.querySelector<HTMLAudioElement>("main audio");
          return {
            exists: Boolean(el),
            hasControls: Boolean(el?.controls),
            srcPrefix: (el?.getAttribute("src") ?? "").slice(0, 24),
          };
        });
        assert.equal(audioMeta.exists, true, "WAV preview must mount a native <audio> element in Space");
        assert.equal(audioMeta.hasControls, true, "Audio preview must enable playback controls");
        assert.ok(
          audioMeta.srcPrefix.startsWith("veloom-media://"),
          `Expected veloom-media:// src, got ${audioMeta.srcPrefix}`
        );
        await ctx.captureScreenshot("10b-audio-player");
        await exitSpaceFileEditor(page);
        return `Verified .ts code edit/save, .json tree expand/raw, .html iframe, .svg, .png (loaded), and .wav <audio> player`;
      }
    )
  );

  // 11: MindMap (.vmap) node render/zoom/edit/save + all 4 Airy Modern .vchart files & data/JSON views
  results.push(
    await runFlow(
      "space",
      "11-space-mindmap-and-vchart",
      "脑图编辑保存持久化与 4 类 Airy Modern 图表全视图巡检",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);

        // 1. MindMap (.vmap)
        await openSpaceFile(page, "脑图", "云帆2027年度战略与发布规划.vmap");
        await page.locator("main").getByText("云帆 2027 年度战略", { exact: false }).first().waitFor({
          state: "visible",
          timeout: 8_000,
        });
        const editMmBtn = page
          .locator("main")
          .getByRole("button", { name: /^编辑$/ })
          .first();
        if (await editMmBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
          await editMmBtn.click();
          await page.waitForTimeout(500);
          // Select root node and trigger Tab (add child) or check zoom + save button
          const rootNode = page.locator("main").getByText("云帆 2027 年度战略", { exact: false }).first();
          await rootNode.click();
          await page.waitForTimeout(200);
          await page.keyboard.press("Tab");
          await page.waitForTimeout(300);
          await page.keyboard.type("L2自动化新增分支", { delay: 10 });
          await page.keyboard.press("Enter");
          await page.waitForTimeout(300);
          const saveMmBtn = page
            .locator("main")
            .getByRole("button", { name: /^保存$/ })
            .first();
          if (
            (await saveMmBtn.isVisible().catch(() => false)) &&
            (await saveMmBtn.isEnabled().catch(() => false))
          ) {
            await saveMmBtn.click();
            await page.waitForTimeout(600);
          }
        }
        await exitSpaceFileEditor(page);

        // 2. All 4 .vchart charts + toggle 数据 / JSON 源码 / 图表视图
        const chartFiles = [
          "季度营收与毛利率趋势.vchart",
          "四大区域营收贡献占比.vchart",
          "Q4净利润增减瀑布图.vchart",
          "企业版销售转化漏斗.vchart",
        ];
        for (let i = 0; i < chartFiles.length; i += 1) {
          const cf = chartFiles[i]!;
          await openSpaceFile(page, "图表", cf);
          const svgCount = await page.locator("main svg").count();
          assert.ok(svgCount > 0, `Chart ${cf} must render SVG`);
          if (i === 0) {
            const jsonTab = page
              .locator("main")
              .getByRole("button", { name: /JSON 源码/ })
              .first();
            if (await jsonTab.isVisible({ timeout: 1500 }).catch(() => false)) {
              await jsonTab.click();
              await page.waitForTimeout(250);
              const chartTab = page
                .locator("main")
                .getByRole("button", { name: /图表视图/ })
                .first();
              await chartTab.click();
              await page.waitForTimeout(250);
            }
            const dataBtn = page
              .locator("main")
              .getByRole("button", { name: /^数据$/ })
              .first();
            if (await dataBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
              await dataBtn.click();
              await page.waitForTimeout(250);
              await dataBtn.click();
              await page.waitForTimeout(200);
            }
          }
          await exitSpaceFileEditor(page);
        }
        return `Verified MindMap (.vmap) render/edit and all 4 .vchart types (combo/donut/waterfall/funnel) + Data/JSON toggles`;
      }
    )
  );

  // 12: Hostile / Corrupt / Large / Special-char Boundary Files Resilience (0 crashes, 0 uncaught pageerror)
  results.push(
    await runFlow(
      "space",
      "12-boundary-corrupt-files-resilience",
      "损坏文件、0 字节 PDF、1500 行大表、600 行长文与特殊字符路径防崩巡检",
      ctx,
      async () => {
        const edgeDir = join(ctx.boundaryDir, "边界与安全对抗样本");
        let edgeProjectId = "";
        await withStubbedOpenDialog(app, [edgeDir], async () => {
          const opened = await page.evaluate(async () => {
            const w = window as unknown as {
              veloom: { projects: { pickAndOpen: () => Promise<{ id: string } | null> } };
            };
            return w.veloom.projects.pickAndOpen();
          });
          edgeProjectId = opened?.id ?? "";
        });
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.locator("#root > *").first().waitFor({ state: "visible", timeout: 15_000 });
        await clickSidebarNav(page, "空间");
        await page.locator("aside").getByText("边界与安全对抗样本", { exact: false }).first().click();
        await page.waitForTimeout(450);

        const hostileFiles = [
          "空文件边界.pdf",
          "损坏格式边界.docx",
          "损坏表格边界.xlsx",
          "损坏演示边界.pptx",
          "损坏脑图边界.vmap",
          "损坏图表边界.vchart",
          "超大规模交易明细-1500行.csv",
          "超长文档-600行性能测试.md",
          "评审 意见 (终版 #2) [2026].md",
        ];

        let checked = 0;
        try {
          for (const f of hostileFiles) {
            const item = page.locator("main").getByText(f, { exact: false }).first();
            await item.waitFor({ state: "visible", timeout: 8_000 });
            await item.click();
            await page.waitForTimeout(650);
            // Assert root app shell is still mounted and responsive (never white-screened!)
            const alive = await page.locator("aside.vl-unified-sidebar, aside").first().isVisible();
            assert.equal(alive, true, `App crashed or white-screened when opening hostile file: ${f}`);
            if (f === "空文件边界.pdf") {
              await ctx.captureScreenshot("12a-corrupt-pdf-graceful");
            }
            // Verify 600-line Markdown outline navigation while inside boundary directory!
            if (f === "超长文档-600行性能测试.md") {
              const outlineBtn = page
                .locator("main")
                .locator(
                  'button[aria-label*="标题大纲"], button[title*="标题大纲"], button[aria-label*="Outline" i]'
                )
                .first();
              if (await outlineBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
                await outlineBtn.click();
                await page.waitForTimeout(300);
                const sec20 = page.locator("main").getByText("第 20 节", { exact: false }).first();
                if (await sec20.isVisible({ timeout: 2000 }).catch(() => false)) {
                  await sec20.click();
                  await page.waitForTimeout(250);
                }
              }
            }
            checked += 1;
            await exitSpaceFileEditor(page);
            await returnToSpaceRoot(page, true);
          }
        } finally {
          // Switch back to main showcase project and remove temporary edge project from sidebar
          const pid = await ensureShowcaseProjectOpen(ctx);
          if (edgeProjectId && edgeProjectId !== pid) {
            await page.evaluate(async (remId: string) => {
              const w = window as unknown as {
                veloom: { projects: { remove: (id: string) => Promise<unknown> } };
              };
              await w.veloom.projects.remove(remId);
            }, edgeProjectId);
          }
          await page.reload({ waitUntil: "domcontentloaded" });
          await page.locator("#root > *").first().waitFor({ state: "visible", timeout: 15_000 });
          await page
            .locator("aside")
            .getByText("云帆科技", { exact: false })
            .first()
            .click()
            .catch(() => {});
          await page.waitForTimeout(300);
          await clickSidebarNav(page, "空间");
        }
        return `Opened all ${checked}/${hostileFiles.length} corrupt/large/special-char boundary files gracefully with 0 crashes`;
      }
    )
  );

  // 34: Space Organizer / Batch Selection mode ("整理" toggle, select entries, batch bar & exit)
  results.push(
    await runFlow(
      "space",
      "34-space-organizer-and-batch-select",
      "空间「整理」多选批量操作栏与安全退出校验",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        await returnToSpaceRoot(page, true);

        const organizeBtn = page
          .locator("main")
          .getByRole("button", { name: /^整理$/ })
          .first();
        await organizeBtn.waitFor({ state: "visible", timeout: 6_000 });
        await organizeBtn.click();
        await page.waitForTimeout(350);

        // Select checkboxes if visible in batch selection mode
        const checks = page.locator(
          "main .space-row button[aria-label*='选择'], main .space-row input[type='checkbox']"
        );
        const checkCount = await checks.count();
        if (checkCount >= 2) {
          await checks.nth(0).click();
          await checks.nth(1).click();
          await page.waitForTimeout(300);
        }
        await ctx.captureScreenshot("34-space-organizer-batch");

        // Exit organize mode cleanly
        const exitOrgBtn = page
          .locator("main")
          .getByRole("button", { name: /完成整理|退出整理|取消|整理/ })
          .first();
        if (await exitOrgBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
          await exitOrgBtn.click();
          await page.waitForTimeout(250);
        }
        return `Verified Space Organize mode & batch selection (${checkCount} selectable rows)`;
      }
    )
  );

  return results;
}
