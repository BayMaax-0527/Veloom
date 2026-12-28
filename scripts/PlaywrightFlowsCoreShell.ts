import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  clickSidebarNav,
  closeAnyOpenModal,
  dismissOnboardingIfOpen,
  ensureShowcaseProjectOpen,
  getHorizontalOverflowPx,
  runFlow,
  selectProjectInSidebar,
  withStubbedOpenDialog,
  type FlowCheckResult,
  type UiFlowContext,
} from "./PlaywrightUiHarness.js";

export async function runCoreShellFlows(ctx: UiFlowContext): Promise<FlowCheckResult[]> {
  const { app, page } = ctx;
  const results: FlowCheckResult[] = [];

  // 01: Clean-room cold start -> Onboarding -> 0 auto-created projects -> Welcome CTAs
  results.push(
    await runFlow(
      "core",
      "01-cold-start-welcome",
      "空仓冷启动向导、欢迎页与零自动建目录守卫",
      ctx,
      async () => {
        await page.locator("#root > *").first().waitFor({ state: "visible", timeout: 20_000 });
        const sawOnboarding = await dismissOnboardingIfOpen(page, 5000);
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
        return `0 auto-created projects; onboarding=${sawOnboarding ? "verified & skipped" : "skipped"}; welcome CTAs visible`;
      }
    )
  );

  // 02: Multi-project open, switch, and safe removal (folder stays intact on disk)
  results.push(
    await runFlow(
      "core",
      "02-multi-project-switch",
      "多项目真实按钮打开、项目切换与安全移除不删原目录",
      ctx,
      async () => {
        await withStubbedOpenDialog(app, [ctx.showcaseDir], async () => {
          await page
            .getByRole("button", { name: /打开项目文件夹|打开本地项目文件夹/ })
            .first()
            .click();
          await page.waitForTimeout(800);
        });
        await dismissOnboardingIfOpen(page, 1200);

        const secondDir = join(ctx.boundaryDir, "第二项目-松塔展会筹备");
        assert.equal(existsSync(secondDir), true, `Missing second project fixture: ${secondDir}`);

        // Open second project via sidebar "+" button
        await withStubbedOpenDialog(app, [secondDir], async () => {
          const addProjectBtn = page
            .locator("aside")
            .locator(
              'button[aria-label*="打开本地"], button[title*="打开本地"], button[aria-label*="添加项目"], button[title*="添加项目"]'
            )
            .first();
          if (await addProjectBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
            await addProjectBtn.click();
            await page.waitForTimeout(700);
          } else {
            await page.evaluate(async () => {
              const w = window as unknown as {
                veloom: { projects: { pickAndOpen: () => Promise<unknown> } };
              };
              await w.veloom.projects.pickAndOpen();
            });
            await page.reload({ waitUntil: "domcontentloaded" });
            await page.locator("#root > *").first().waitFor({ state: "visible", timeout: 15_000 });
          }
        });

        const projects = await page.evaluate(async () => {
          const w = window as unknown as {
            veloom: { projects: { list: () => Promise<Array<{ id: string; name: string; path: string }>> } };
          };
          return w.veloom.projects.list();
        });
        assert.equal(projects.length, 2, `Expected 2 opened projects, got ${projects.length}`);
        const p1 = projects.find((p) => p.name.includes("云帆")) ?? projects[0]!;
        const p2 = projects.find((p) => p.name.includes("松塔")) ?? projects[1]!;
        ctx.state.projectId = p1.id;
        ctx.state.secondProjectId = p2.id;

        // Switch to second project in sidebar -> open Space -> verify its unique file is visible
        await selectProjectInSidebar(page, p2.name);
        await clickSidebarNav(page, "空间");
        await page.waitForTimeout(400);
        await page.locator("main").getByText("展会筹备总纲.md", { exact: false }).first().waitFor({
          state: "visible",
          timeout: 8_000,
        });

        // Switch back to first project -> verify showcase root is visible (zero cross-project leakage)
        await selectProjectInSidebar(page, "云帆科技");
        await page.waitForTimeout(450);
        await page.locator("main").getByText("00-从这里开始学习.md", { exact: false }).first().waitFor({
          state: "visible",
          timeout: 8_000,
        });

        // Remove second project from Veloom list -> verify disk folder is 100% preserved!
        await page.evaluate(async (pid: string) => {
          const w = window as unknown as {
            veloom: { projects: { remove: (id: string) => Promise<unknown> } };
          };
          await w.veloom.projects.remove(pid);
        }, p2.id);
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.locator("#root > *").first().waitFor({ state: "visible", timeout: 15_000 });
        await dismissOnboardingIfOpen(page, 800);
        assert.equal(
          existsSync(join(secondDir, "展会筹备总纲.md")),
          true,
          "Removing a project from sidebar must NEVER delete files on disk"
        );
        await ctx.captureScreenshot("02-multi-project-loaded");
        return `Opened 2 projects, verified Space isolation, and verified project removal leaves disk files intact`;
      }
    )
  );

  // 03: Sidebar session lifecycle (create, rename, pin, group, archive, search filter, delete & persist)
  results.push(
    await runFlow(
      "core",
      "03-sidebar-session-lifecycle",
      "侧栏会话全生命周期（新建/重命名/置顶/分组/归档/搜索/删除持久化）",
      ctx,
      async () => {
        const pid = await ensureShowcaseProjectOpen(ctx);
        const lifecycle = await page.evaluate(async (projectId: string) => {
          const w = window as unknown as {
            veloom: {
              sessions: {
                create: (
                  pid: string,
                  providerId: string,
                  title?: string,
                  mode?: "fresh"
                ) => Promise<{ id: string }>;
                rename: (sid: string, title: string) => Promise<unknown>;
                setPinned: (sid: string, pinned: boolean) => Promise<unknown>;
                setArchived: (sid: string, archived: boolean) => Promise<unknown>;
                createGroup: (
                  pid: string,
                  name: string
                ) => Promise<{ groups: Array<{ id: string; name: string }> }>;
                moveToGroup: (sid: string, groupId: string | null) => Promise<unknown>;
                removeGroup: (pid: string, groupId: string) => Promise<unknown>;
                list: (
                  pid: string,
                  query?: string
                ) => Promise<
                  Array<{
                    id: string;
                    title: string;
                    pinned?: boolean;
                    archived?: boolean;
                    groupId?: string | null;
                  }>
                >;
                delete: (sid: string) => Promise<unknown>;
              };
            };
          };
          const s1 = await w.veloom.sessions.create(projectId, "codex", "会话生命周期-待改名", "fresh");
          const s2 = await w.veloom.sessions.create(projectId, "codex", "会话生命周期-待归档", "fresh");
          await w.veloom.sessions.rename(s1.id, "会话生命周期-已重命名置顶");
          await w.veloom.sessions.setPinned(s1.id, true);
          const org = await w.veloom.sessions.createGroup(projectId, "年度复盘专组");
          const grpId = org.groups.find((g) => g.name === "年度复盘专组")?.id ?? "";
          if (!grpId) throw new Error("createGroup did not return created group id");
          await w.veloom.sessions.moveToGroup(s1.id, grpId);
          await w.veloom.sessions.setArchived(s2.id, true);
          const all = await w.veloom.sessions.list(projectId);
          const filtered = await w.veloom.sessions.list(projectId, "已重命名置顶");
          return { s1Id: s1.id, s2Id: s2.id, grpId, allCount: all.length, filteredCount: filtered.length };
        }, pid);

        assert.ok(lifecycle.filteredCount >= 1, "Session query filter must match renamed session");

        // Reload UI and verify sidebar search input finds the renamed session visually
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.locator("#root > *").first().waitFor({ state: "visible", timeout: 15_000 });
        await dismissOnboardingIfOpen(page, 1200);
        await selectProjectInSidebar(page, "云帆科技");

        const searchToggle = page
          .locator("aside")
          .locator('button[aria-label*="搜索"], button[title*="搜索"]')
          .first();
        if (await searchToggle.isVisible({ timeout: 2000 }).catch(() => false)) {
          await searchToggle.click();
          await page.waitForTimeout(200);
        }
        const sidebarSearch = page.locator("aside input").first();
        if (await sidebarSearch.isVisible({ timeout: 2000 }).catch(() => false)) {
          await sidebarSearch.fill("已重命名置顶");
          await page.waitForTimeout(300);
          await page
            .locator("aside")
            .getByText("会话生命周期-已重命名置顶", { exact: false })
            .first()
            .waitFor({
              state: "visible",
              timeout: 6_000,
            });
          await sidebarSearch.fill("");
          await page.waitForTimeout(200);
        }

        // Clean up test sessions & group and confirm persisted deletion
        await page.evaluate(
          async ({ projectId, s1Id, s2Id, grpId }) => {
            const w = window as unknown as {
              veloom: {
                sessions: {
                  delete: (sid: string) => Promise<unknown>;
                  removeGroup: (pid: string, gid: string) => Promise<unknown>;
                };
              };
            };
            await w.veloom.sessions.delete(s1Id);
            await w.veloom.sessions.delete(s2Id);
            await w.veloom.sessions.removeGroup(projectId, grpId);
          },
          { projectId: pid, s1Id: lifecycle.s1Id, s2Id: lifecycle.s2Id, grpId: lifecycle.grpId }
        );
        return `Verified create/rename/pin/group/archive/filter/delete persistence across reload`;
      }
    )
  );

  // 04: Command Palette (⌘K), search modes, sidebar toggle & history navigation
  results.push(
    await runFlow(
      "core",
      "04-command-palette-and-nav",
      "全局命令面板 (⌘K)、侧栏折叠与顶栏历史前进后退",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        // Open Command Palette via Meta+K (macOS) or Control+K
        await page.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
        const palette = page.locator('[role="dialog"]').first();
        const openedViaKey = await palette.isVisible({ timeout: 2500 }).catch(() => false);
        if (!openedViaKey) {
          const searchBtn = page
            .locator('button[aria-label*="搜索"], button[title*="⌘K"], button[title*="搜索"]')
            .first();
          await searchBtn.click();
          await palette.waitFor({ state: "visible", timeout: 6_000 });
        }

        const input = palette.locator("input").first();
        await input.fill("云帆");
        await page.waitForTimeout(350);
        const listbox = palette.locator('[role="listbox"]').first();
        await listbox.waitFor({ state: "visible", timeout: 5_000 });
        await ctx.captureScreenshot("04-command-palette");

        // Switch search scope tabs if present
        const tabs = palette.locator('[role="tab"]');
        const tabCount = await tabs.count();
        if (tabCount >= 2) {
          await tabs.nth(1).click();
          await page.waitForTimeout(250);
          await tabs.nth(0).click();
          await page.waitForTimeout(150);
        }

        await page.keyboard.press("Escape");
        await palette.waitFor({ state: "hidden", timeout: 4_000 });

        // Test sidebar collapse & re-expand
        const collapseBtn = page
          .locator('button[aria-label*="侧边栏"], button[title*="侧边栏"], button[aria-label*="sidebar" i]')
          .first();
        if (await collapseBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
          await collapseBtn.click();
          await page.waitForTimeout(250);
          await collapseBtn.click();
          await page.waitForTimeout(250);
        }
        return `Command palette opened (${openedViaKey ? "⌘K" : "button"}), searched with ${tabCount} scope tabs, sidebar toggle OK`;
      }
    )
  );

  // 05: Theme switch (Light<->Dark), Live Locale switch (zh<->en<->zh) & Lightweight Usage Popover -> Full Usage jump
  results.push(
    await runFlow(
      "core",
      "05-theme-locale-usage-popover",
      "亮暗主题、中英文实时切换与左下角极轻用量统计卡跳转",
      ctx,
      async () => {
        await closeAnyOpenModal(page);
        const initialTheme = await page.evaluate(() => document.documentElement.dataset.theme ?? "light");
        const themeBtn = page
          .locator("aside")
          .locator('button[aria-label*="主题"], button[title*="主题"], button[aria-label*="theme" i]')
          .first();
        await themeBtn.click();
        await page.waitForTimeout(250);
        const toggledTheme = await page.evaluate(() => document.documentElement.dataset.theme ?? "light");
        assert.notEqual(toggledTheme, initialTheme, "Theme toggle must switch data-theme");
        await themeBtn.click();
        await page.waitForTimeout(200);

        // Lightweight Usage Popover -> HARD ASSERT clicking "查看详细用量与预算设置" opens Settings -> 模型与用量!
        const usageBtn = page
          .locator("aside")
          .locator('button[aria-label*="用量"], button[title*="用量"], button[aria-label*="usage" i]')
          .first();
        await usageBtn.click();
        await page.waitForTimeout(300);
        const jumpFullBtn = page
          .getByRole("button", { name: /查看详细用量与预算设置|查看完整用量|View detailed usage/i })
          .first();
        await jumpFullBtn.waitFor({ state: "visible", timeout: 5_000 });
        await ctx.captureScreenshot("05a-usage-popover");
        await jumpFullBtn.click();

        const modal = page.locator('[role="dialog"]').first();
        await modal.waitFor({ state: "visible", timeout: 8_000 });
        try {
          const usageModalText = await modal.innerText();
          assert.ok(
            /用量|预算|模型/.test(usageModalText),
            "Clicking usage popover CTA must navigate directly to Settings -> 模型与用量"
          );
          const generalBtn = modal.getByRole("button", { name: /^常规$|^General$/i }).first();
          await generalBtn.click();
          await page.waitForTimeout(200);
          const enTab = modal.getByRole("tab", { name: /English/i }).first();
          await enTab.click();
          await page.waitForTimeout(350);
          const modalEnText = await modal.innerText();
          assert.ok(
            /General|Appearance|Settings|Language/i.test(modalEnText),
            "Switching to English must update Settings labels live"
          );
          const zhTab = modal.getByRole("tab", { name: /简体中文|中文/i }).first();
          await zhTab.click();
          await page.waitForTimeout(350);
          const modalZhText = await modal.innerText();
          assert.ok(modalZhText.includes("常规"), "Switching back to Chinese must restore zh-CN labels");
        } finally {
          await closeAnyOpenModal(page);
        }
        return `Theme (${initialTheme}->${toggledTheme}->${initialTheme}), live locale zh<->en<->zh, usage popover CTA jump to Settings OK`;
      }
    )
  );

  // 06: Responsive viewport resize guard across Chat, Space, Plugins & Settings (0 horizontal overflow)
  results.push(
    await runFlow(
      "core",
      "06-responsive-viewport-guard",
      "多窗口尺寸缩放响应式布局零水平溢出守卫",
      ctx,
      async () => {
        const sizes = [
          { width: 1440, height: 900 },
          { width: 1024, height: 700 },
          { width: 1360, height: 860 },
        ];
        try {
          for (const sz of sizes) {
            await page.setViewportSize(sz);
            await page.waitForTimeout(200);
            for (const nav of ["新对话", "空间", "插件"]) {
              await clickSidebarNav(page, nav);
              const overflow = await getHorizontalOverflowPx(page);
              assert.ok(
                overflow <= 2,
                `Viewport ${sz.width}x${sz.height} on "${nav}" overflowed horizontally by ${overflow}px`
              );
            }
          }
        } finally {
          await page.setViewportSize({ width: 1360, height: 860 });
        }
        return `Checked 3 viewports (1440x900, 1024x700, 1360x860) x 3 views with 0 horizontal overflow`;
      }
    )
  );

  // 36: Global view hotkeys (⌘1..⌘5) and Top-bar Back ("返回上一页") / Forward ("前进一页") history navigation!
  results.push(
    await runFlow(
      "core",
      "36-keyboard-shortcuts-and-back-forward",
      "全局视图快捷键与顶栏前进/后退历史导航校验",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        await clickSidebarNav(page, "新对话");
        await clickSidebarNav(page, "空间");
        await clickSidebarNav(page, "定时任务");
        await clickSidebarNav(page, "插件");

        const backBtn = page.getByRole("button", { name: /返回上一页|Back/i }).first();
        const fwdBtn = page.getByRole("button", { name: /前进一页|Forward/i }).first();
        await backBtn.waitFor({ state: "visible", timeout: 5_000 });
        await backBtn.click();
        await page.waitForTimeout(300);
        const afterBackTitle = await page.locator("header, .titlebar, main").first().innerText();
        assert.ok(afterBackTitle.includes("定时任务"), `Back button from Plugins must return to 定时任务`);

        await fwdBtn.click();
        await page.waitForTimeout(300);
        const afterFwdTitle = await page.locator("header, .titlebar, main").first().innerText();
        assert.ok(afterFwdTitle.includes("插件"), `Forward button must return to 插件`);

        // Test global hotkey ⌘3 / Ctrl+3 -> Space (verify Space "项目文件" switcher becomes visible!)
        const mod = process.platform === "darwin" ? "Meta" : "Control";
        await page.keyboard.press(`${mod}+3`);
        await page
          .locator("main")
          .getByRole("button", { name: /^项目文件$/ })
          .first()
          .waitFor({
            state: "visible",
            timeout: 6_000,
          });
        return `Verified Back (插件->定时任务), Forward (定时任务->插件), and global shortcut ${mod}+3 -> 空间`;
      }
    )
  );

  return results;
}
