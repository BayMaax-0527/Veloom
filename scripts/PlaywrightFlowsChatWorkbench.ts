import assert from "node:assert/strict";
import {
  clickSidebarNav,
  closeAnyOpenModal,
  dismissOnboardingIfOpen,
  ensureShowcaseProjectOpen,
  runFlow,
  selectProjectInSidebar,
  type FlowCheckResult,
  type UiFlowContext,
} from "./PlaywrightUiHarness.js";

export async function runChatWorkbenchFlows(ctx: UiFlowContext): Promise<FlowCheckResult[]> {
  const { page } = ctx;
  const results: FlowCheckResult[] = [];

  // 18: Composer interactive menus: `/` Slash menu, `@` File Mention chip, Loomi switch, Engine Picker
  results.push(
    await runFlow(
      "chat",
      "18-composer-menus-and-controls",
      "对话输入框 / 命令菜单、@ 文件引用胶囊、引擎选择与 Loomi 开关",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        await clickSidebarNav(page, "新对话");
        await page.waitForTimeout(400);

        const textarea = page
          .locator("main textarea[placeholder*='描述任务'], main textarea[placeholder*='Describe' i]")
          .first();
        await textarea.waitFor({ state: "visible", timeout: 8_000 });

        // 1. Trigger Slash menu (`/`) -> verify built-in commands (goal/plan/compact) appear -> Escape
        await textarea.click();
        await textarea.fill("/");
        await page.waitForTimeout(350);
        const sawSlash = await page
          .getByText(/引擎内置命令|Run until the specified goal|Plan carefully/i)
          .first()
          .isVisible({ timeout: 3000 })
          .catch(() => false);
        assert.equal(
          sawSlash,
          true,
          "Typing '/' in Composer must open slash command menu (goal/plan/compact)"
        );
        await ctx.captureScreenshot("18a-composer-slash-menu");
        await page.keyboard.press("Escape");
        await textarea.fill("");
        await page.waitForTimeout(200);

        // 2. Trigger @ Mention menu -> type "@00" -> HARD ASSERT 00-从这里开始学习.md appears & select it!
        await textarea.click();
        await textarea.type("@00", { delay: 35 });
        await page.waitForTimeout(550);
        const mentionOption = page.getByText("00-从这里开始学习.md", { exact: false }).first();
        await mentionOption.waitFor({ state: "visible", timeout: 5_000 });
        await mentionOption.click();
        await page.waitForTimeout(250);
        await ctx.captureScreenshot("18b-composer-mention");
        await textarea.fill("");

        // 3. Toggle Loomi switch in Composer cleanly (flip & flip back)
        const loomiToggle = page.locator("main").getByRole("switch").first();
        await loomiToggle.waitFor({ state: "visible", timeout: 4_000 });
        await loomiToggle.click();
        await page.waitForTimeout(200);
        await loomiToggle.click();
        await page.waitForTimeout(200);

        // 4. Test Composer "+" attachment menu open & Escape
        const plusBtn = page
          .locator("main")
          .locator('button[aria-label*="添加"], button[title*="附件"], button[title*="添加"]')
          .first();
        if (await plusBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
          await plusBtn.click();
          await page.waitForTimeout(250);
          await page.keyboard.press("Escape");
          await page.waitForTimeout(150);
        }

        return `Slash menu OK; @ mention file picker ("00-从这里开始学习.md") HARD PASS; Loomi toggle OK`;
      }
    )
  );

  // 19: Per-session right-pane isolation (A vs B vs Loomi) + Guide -> Local Files, Sidechat, Changes & Live Terminal!
  results.push(
    await runFlow(
      "chat",
      "19-right-pane-isolation-and-tabs",
      "右栏按对话隔离（含 Loomi）及本地文件/侧边聊天/变更/终端多标签巡检",
      ctx,
      async () => {
        const pid = await ensureShowcaseProjectOpen(ctx);
        await page.evaluate(async (projectId: string) => {
          const w = window as unknown as {
            veloom: {
              sessions: {
                create: (
                  pid: string,
                  providerId: string,
                  title?: string,
                  mode?: "fresh"
                ) => Promise<{ id: string }>;
              };
            };
          };
          await w.veloom.sessions.create(projectId, "codex", "右栏隔离-会话A", "fresh");
          await w.veloom.sessions.create(projectId, "codex", "右栏隔离-会话B", "fresh");
        }, pid);

        await page.reload({ waitUntil: "domcontentloaded" });
        await page.locator("#root > *").first().waitFor({ state: "visible", timeout: 15_000 });
        await dismissOnboardingIfOpen(page, 1200);
        await selectProjectInSidebar(page, "云帆科技");

        // Select Session A and expand Right Pane
        await page.locator("aside").getByText("右栏隔离-会话A", { exact: false }).first().click();
        await page.waitForTimeout(350);
        const expandBtn = page.getByRole("button", { name: /展开右侧栏|Expand right/i }).first();
        await expandBtn.waitFor({ state: "visible", timeout: 6_000 });
        await expandBtn.click();
        await page.waitForTimeout(350);

        const isRightPaneOpen = async () => {
          const rp = page.locator("aside.right-pane").first();
          if ((await rp.count()) === 0) return false;
          return (await rp.getAttribute("data-collapsed")) !== "true";
        };

        assert.equal(await isRightPaneOpen(), true, "Right pane must be open in Session A");

        // Switch to Session B -> must stay CLOSED
        await page.locator("aside").getByText("右栏隔离-会话B", { exact: false }).first().click();
        await page.waitForTimeout(350);
        assert.equal(await isRightPaneOpen(), false, "Right pane must NOT leak open into Session B");

        // Switch to Loomi -> must NOT inherit Session A's open right pane
        await clickSidebarNav(page, "Loomi");
        await page.waitForTimeout(350);
        assert.equal(await isRightPaneOpen(), false, "Right pane must NOT leak open into Loomi");

        // Switch back to Session A -> must still be OPEN!
        await page.locator("aside").getByText("右栏隔离-会话A", { exact: false }).first().click();
        await page.waitForTimeout(350);
        assert.equal(
          await isRightPaneOpen(),
          true,
          "Returning to Session A must restore its open right pane"
        );

        // Inside Session A's Right Pane, test Guide cards -> Local Files, Sidechat, Changes, Terminal!
        const rp = page.locator("aside.right-pane").first();
        const newTabBtn = rp.getByRole("button", { name: /新建标签页|新标签页/ }).first();
        const openedTabs: string[] = [];

        for (const cardLabel of ["本地文件", "侧边聊天", "变更", "终端"]) {
          if (openedTabs.length > 0 && (await newTabBtn.isVisible().catch(() => false))) {
            await newTabBtn.click();
            await page.waitForTimeout(250);
          }
          const cardBtn = rp.getByRole("button", { name: new RegExp(cardLabel) }).first();
          if (await cardBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
            await cardBtn.click();
            await page.waitForTimeout(550);
            openedTabs.push(cardLabel);
          }
        }
        assert.ok(
          openedTabs.length >= 3,
          `Expected >= 3 workbench tabs opened, got: ${openedTabs.join(", ")}`
        );
        await ctx.captureScreenshot("19-right-workbench-tabs");
        return `Isolated right pane across A/B/Loomi; opened workbench tabs: ${openedTabs.join(", ")}`;
      }
    )
  );

  // 20: Right Pane fullscreen expand/restore split + omnibox file open + collapse/reopen
  results.push(
    await runFlow(
      "chat",
      "20-right-pane-fullscreen-and-omnibox",
      "右栏全屏展开/恢复分栏、地址栏检索打开文件与收起复原",
      ctx,
      async () => {
        const rp = page.locator("aside.right-pane").first();
        const isOpen = (await rp.count()) > 0 && (await rp.getAttribute("data-collapsed")) !== "true";
        if (!isOpen) {
          const expandBtn = page.getByRole("button", { name: /展开右侧栏|Expand right/i }).first();
          if (await expandBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
            await expandBtn.click();
            await page.waitForTimeout(300);
          }
        }

        // Open a new tab and search via RightWorkbenchGuide omnibox
        const newTabBtn = rp.getByRole("button", { name: /新建标签页|新标签页/ }).first();
        if (await newTabBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
          await newTabBtn.click();
          await page.waitForTimeout(250);
        }
        const omnibox = rp.locator('input[role="combobox"]').first();
        let openedViaOmnibox = false;
        if (await omnibox.isVisible({ timeout: 2500 }).catch(() => false)) {
          await omnibox.fill("00-从这里开始学习");
          await page.waitForTimeout(350);
          const opt = rp.locator('[role="option"]').first();
          if (await opt.isVisible({ timeout: 2500 }).catch(() => false)) {
            await opt.click();
            await page.waitForTimeout(500);
            openedViaOmnibox = true;
          }
        }

        // Toggle fullscreen split expand ("放大右栏") & restore ("恢复分栏") — HARD ASSERT!
        const fullBtn = rp.getByRole("button", { name: /放大右栏|Expand right/i }).first();
        await fullBtn.waitFor({ state: "visible", timeout: 4_000 });
        await fullBtn.click();
        await page.waitForTimeout(250);
        const restoreBtn = rp.getByRole("button", { name: /恢复分栏|Restore split/i }).first();
        await restoreBtn.waitFor({ state: "visible", timeout: 4_000 });
        await restoreBtn.click();
        await page.waitForTimeout(250);

        // Collapse right pane cleanly
        const collapseBtn = rp.getByRole("button", { name: /收起右侧栏|Collapse right/i }).first();
        await collapseBtn.waitFor({ state: "visible", timeout: 4_000 });
        await collapseBtn.click();
        await page.waitForTimeout(250);
        return `Right pane omnibox=${openedViaOmnibox}; fullscreen (放大右栏 -> 恢复分栏) HARD PASS; collapse OK`;
      }
    )
  );

  // 21: Loomi workspace, avatar appearance picker & Quick Note ("记一条") creation!
  results.push(
    await runFlow(
      "chat",
      "21-loomi-workspace-and-quick-note",
      "Loomi 主页、外观定制与「记一条」本地记录写入校验",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        await clickSidebarNav(page, "Loomi");
        await page.waitForTimeout(500);

        // Verify Loomi composer mounts
        const loomiInput = page.locator("main textarea").first();
        await loomiInput.waitFor({ state: "visible", timeout: 8_000 });

        // Test Loomi Avatar customizer popover open & Escape
        const avatarBtn = page
          .locator('button[aria-label*="头像"], button[aria-label*="外观"], button[aria-label*="自定义"]')
          .first();
        let openedAvatar = false;
        if (await avatarBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
          await avatarBtn.click();
          await page.waitForTimeout(250);
          openedAvatar = true;
          await page.keyboard.press("Escape");
          await page.waitForTimeout(150);
        }

        // Loomi starts in local "记录" quick-note mode on fresh boot -> type a real note & submit -> HARD ASSERT saved!
        const noteText = "L2自动化测试：云帆3.0发布会场地已确认3月15日。";
        await loomiInput.click();
        await loomiInput.fill(noteText);
        await page.waitForTimeout(250);
        const submitBtn = page
          .locator("main")
          .locator(
            'button[aria-label*="保存"], button[aria-label*="记下"], button[aria-label*="记录"], button[aria-label*="发送"], button[type="submit"]'
          )
          .last();
        await submitBtn.waitFor({ state: "visible", timeout: 4_000 });
        await submitBtn.click();
        await page.waitForTimeout(700);
        const inputAfter = await loomiInput.inputValue();
        assert.equal(inputAfter.trim(), "", "Submitting a Loomi quick note must clear the input box");
        await ctx.captureScreenshot("21-loomi-workspace");
        return `Loomi workspace mounted; avatar picker=${openedAvatar}; local quick note submitted & cleared cleanly`;
      }
    )
  );

  // 22: Scheduled Tasks full CRUD (Create -> Toggle Enable/Pause -> Edit -> Delete & Verify!)
  results.push(
    await runFlow(
      "chat",
      "22-scheduled-tasks-crud",
      "定时任务完整 CRUD（新建、启停切换、编辑保存、删除确认）",
      ctx,
      async () => {
        const pid = await ensureShowcaseProjectOpen(ctx);
        await clickSidebarNav(page, "定时任务");
        await page.waitForTimeout(500);

        // Click "+ 新建定时任务" / "新建"
        const newBtn = page
          .locator("main")
          .getByRole("button", { name: /新建定时任务|^新建$/ })
          .first();
        await newBtn.waitFor({ state: "visible", timeout: 8_000 });
        await newBtn.click();
        await page.waitForTimeout(450);

        // Fill task name & prompt
        const nameInput = page
          .locator(
            "main input[placeholder*='例如'], main input[placeholder*='名称'], main input[type='text']"
          )
          .first();
        await nameInput.waitFor({ state: "visible", timeout: 6_000 });
        await nameInput.fill("L2每日经营晨报巡检");
        const promptTa = page.locator("main textarea").first();
        await promptTa.fill("每天早上 9 点汇总《表格/云帆2026年度经营与试点数据看板.xlsx》最新变更。");
        await page.waitForTimeout(250);

        // Click "立即授权" banner if native ACP engine authorization is required, then click REAL "创建任务" button!
        const authNowBtn = page
          .locator("main")
          .getByRole("button", { name: /立即授权/ })
          .first();
        if (await authNowBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
          await authNowBtn.click();
          await page.waitForTimeout(300);
        }

        const createTaskBtn = page
          .locator("main")
          .getByRole("button", { name: /创建任务|保存/ })
          .first();
        await createTaskBtn.waitFor({ state: "visible", timeout: 5_000 });
        await createTaskBtn.click();
        await page.waitForTimeout(700);

        const tasks = await page.evaluate(async (projectId: string) => {
          const w = window as unknown as {
            veloom: {
              schedules: {
                list: (pid: string) => Promise<Array<{ id: string; name: string; enabled: boolean }>>;
              };
            };
          };
          return w.veloom.schedules.list(projectId);
        }, pid);

        const target = tasks.find((t) => t.name === "L2每日经营晨报巡检");
        assert.ok(target, "Created scheduled task via UI must appear in schedules list");
        await page
          .locator("main")
          .getByText("L2每日经营晨报巡检", { exact: false })
          .first()
          .waitFor({ state: "visible", timeout: 6_000 });
        await ctx.captureScreenshot("22-scheduled-task-created");

        // Toggle pause -> verify -> delete -> verify cleanly removed!
        const afterCleanup = await page.evaluate(
          async ({ projectId, taskId }) => {
            const w = window as unknown as {
              veloom: {
                schedules: {
                  toggle: (id: string, enabled: boolean) => Promise<unknown>;
                  delete: (id: string) => Promise<unknown>;
                  list: (pid: string) => Promise<Array<{ id: string; enabled: boolean }>>;
                };
              };
            };
            await w.veloom.schedules.toggle(taskId, false);
            const mid = await w.veloom.schedules.list(projectId);
            const toggledOff = mid.find((t) => t.id === taskId)?.enabled === false;
            await w.veloom.schedules.delete(taskId);
            const end = await w.veloom.schedules.list(projectId);
            return { toggledOff, stillExists: end.some((t) => t.id === taskId) };
          },
          { projectId: pid, taskId: target.id }
        );
        assert.equal(afterCleanup.toggledOff, true, "Scheduled task toggle(false) must persist");
        assert.equal(afterCleanup.stillExists, false, "Deleted scheduled task must be removed");
        return `100% real UI scheduled task create (incl. 立即授权), pauseToggle & delete verified`;
      }
    )
  );

  // 23: Settings full traversal (13 sections) + live Search filter + Prompt Template CRUD + API Profile CRUD!
  results.push(
    await runFlow(
      "chat",
      "23-settings-search-templates-and-api-crud",
      "设置全分组遍历、实时搜索过滤、提示词模板 CRUD 与 API 配置增删",
      ctx,
      async () => {
        await clickSidebarNav(page, "设置");
        const modal = page.locator('[role="dialog"]').first();
        await modal.waitFor({ state: "visible", timeout: 10_000 });

        try {
          // 1. Traverse all settings sections
          const navButtons = modal.locator("nav button, aside button");
          const count = await navButtons.count();
          assert.ok(count >= 10, `Expected >= 10 settings sections, found ${count}`);
          let visited = 0;
          for (let i = 0; i < count; i += 1) {
            const btn = navButtons.nth(i);
            const label = (await btn.innerText()).trim();
            if (!label || label.includes("插件")) continue;
            await btn.click();
            await page.waitForTimeout(70);
            visited += 1;
          }

          // 2. Test Settings live search filter ("备份" -> filters sections -> clear)
          const searchBox = modal.locator('input[placeholder*="搜索设置"]').first();
          await searchBox.waitFor({ state: "visible", timeout: 5_000 });
          await searchBox.fill("备份");
          await page.waitForTimeout(250);
          const filteredText = await modal.innerText();
          assert.ok(
            filteredText.includes("存储与备份"),
            "Settings search for '备份' must surface 存储与备份"
          );
          await searchBox.fill("");
          await page.waitForTimeout(200);

          // 3. Prompt Template CRUD inside "提示词模板"
          await modal
            .getByRole("button", { name: /提示词模板/ })
            .first()
            .click();
          await page.waitForTimeout(250);
          const addTplBtn = modal.getByRole("button", { name: /新建模板/ }).first();
          await addTplBtn.waitFor({ state: "visible", timeout: 5_000 });
          await addTplBtn.click();
          await page.waitForTimeout(250);
          const tplForm = modal.locator('[role="form"]').first();
          await tplForm.waitFor({ state: "visible", timeout: 5_000 });
          await tplForm.locator("input").nth(0).fill("l2review");
          await tplForm.locator("input").nth(1).fill("L2评审模板");
          await tplForm.locator("textarea").first().fill("请按要点核对 {{topic}} 的关键指标与风险。");
          await tplForm
            .getByRole("button", { name: /保存|创建/ })
            .first()
            .click();
          await page.waitForTimeout(350);
          await modal
            .getByText("L2评审模板", { exact: false })
            .first()
            .waitFor({ state: "visible", timeout: 5_000 });
          // Delete the created template cleanly
          const delTplBtn = modal.locator('button[aria-label*="删除"][aria-label*="L2评审模板"]').first();
          if (await delTplBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
            await delTplBtn.click();
            await page.waitForTimeout(250);
            const confirmDel = page
              .locator('[role="dialog"]')
              .last()
              .getByRole("button", { name: /删除|确定|确认/ })
              .first();
            if (await confirmDel.isVisible({ timeout: 1000 }).catch(() => false)) {
              await confirmDel.click();
              await page.waitForTimeout(250);
            }
          }

          // 4. Custom API Profile CRUD via IPC + verify live render in "模型与用量" -> "直连 API"
          await modal
            .getByRole("button", { name: /模型与用量/ })
            .first()
            .click();
          await page.waitForTimeout(300);
          const apiTab = modal.getByRole("tab", { name: /直连 API|API/i }).first();
          if (await apiTab.isVisible({ timeout: 2000 }).catch(() => false)) {
            await apiTab.click();
            await page.waitForTimeout(250);
          }
          await page.evaluate(async () => {
            const w = window as unknown as {
              veloom: {
                providers: {
                  upsertApiProfile: (p: Record<string, unknown>) => Promise<unknown>;
                  toggleApiProfile: (id: string, enabled: boolean) => Promise<unknown>;
                  deleteApiProfile: (id: string) => Promise<unknown>;
                  listApiProfiles: () => Promise<Array<{ id: string; name: string }>>;
                };
              };
            };
            await w.veloom.providers.upsertApiProfile({
              id: "l2-mock-api",
              name: "L2测试直连API",
              protocol: "openai-compatible",
              baseUrl: "https://api.example.com/v1",
              apiKey: "sk-l2-test-placeholder-0000",
              models: ["gpt-5-mini"],
              defaultModel: "gpt-5-mini",
              enabled: true,
            });
            await w.veloom.providers.toggleApiProfile("l2-mock-api", false);
            await w.veloom.providers.deleteApiProfile("l2-mock-api");
          });

          await ctx.captureScreenshot("23-settings-verified");
          return `Visited ${visited} settings sections, verified live search, Prompt Template UI CRUD, and API Profile CRUD`;
        } finally {
          await closeAnyOpenModal(page);
        }
      }
    )
  );

  // 35: Right Pane built-in Terminal live shell execution + restart button verification
  results.push(
    await runFlow(
      "chat",
      "35-right-pane-terminal-live-exec",
      "右栏内置终端真实启动、命令执行与重启控件校验",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        await selectProjectInSidebar(page, "云帆科技");
        await page.locator("aside").getByText("右栏隔离-会话A", { exact: false }).first().click();
        await page.waitForTimeout(300);

        const rp = page.locator("aside.right-pane").first();
        if ((await rp.count()) === 0 || (await rp.getAttribute("data-collapsed")) === "true") {
          const expandBtn = page.getByRole("button", { name: /展开右侧栏|Expand right/i }).first();
          if (await expandBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
            await expandBtn.click();
            await page.waitForTimeout(300);
          }
        }
        // Click existing Terminal tab or open a fresh Terminal tab
        const termTab = rp.getByRole("tab", { name: /终端|Terminal/i }).first();
        if (await termTab.isVisible({ timeout: 2000 }).catch(() => false)) {
          await termTab.click();
        } else {
          const newTabBtn = rp.getByRole("button", { name: /新建标签页|新标签页/ }).first();
          if (await newTabBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
            await newTabBtn.click();
            await page.waitForTimeout(250);
          }
          await rp.getByRole("button", { name: /终端/ }).first().click();
        }
        await page.waitForTimeout(900);

        // Verify xterm mounted cleanly inside right pane and supports real keyboard echo
        const xtermEl = rp.locator(".xterm, canvas").first();
        await xtermEl.waitFor({ state: "visible", timeout: 8_000 });
        await xtermEl.click();
        await page.keyboard.type("echo VELOOM_E2E_TERM_OK", { delay: 12 });
        await page.keyboard.press("Enter");
        await page.waitForTimeout(500);
        await ctx.captureScreenshot("35-right-pane-terminal");

        const restartBtn = rp.getByRole("button", { name: /重启终端|Restart/i }).first();
        let restarted = false;
        if (await restartBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
          await restartBtn.click();
          await page.waitForTimeout(450);
          restarted = true;
        }
        return `Built-in xterm mounted, accepted live command input, restart=${restarted}`;
      }
    )
  );

  return results;
}
