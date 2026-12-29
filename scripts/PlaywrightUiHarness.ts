import type { ElectronApplication, Page } from "playwright-core";

export type SuiteGroup =
  | "core"
  | "space"
  | "editors"
  | "deep"
  | "deep_editors"
  | "deep_shell"
  | "git_and_files"
  | "agent_collab_ui"
  | "resilience_and_a11y"
  | "deep_runtime"
  | "workbench_multi_window"
  | "chat"
  | "platform"
  | "recovery"
  | "visual";

export interface FlowCheckResult {
  id: string;
  suite: SuiteGroup;
  title: string;
  passed: boolean;
  durationMs: number;
  detail: string;
  screenshot?: string;
}

export interface UiFlowContext {
  app: ElectronApplication;
  page: Page;
  /** Writable isolated copy of the showcase project (safe for real CRUD / Office save tests). */
  showcaseDir: string;
  /** Original immutable showcase source directory (for uninstall/wipe integrity checks). */
  originalShowcaseDir: string;
  /** Writable isolated copy of 外置边界测试夹 (second project, external backup dir, corrupt/edge samples). */
  boundaryDir: string;
  /** Isolated Electron userData directory for this test run. */
  userDataDir: string;
  outDir: string;
  electronBin: string;
  repoRoot: string;
  /** Shared state carried across suites when running `all` (or lazily initialized per suite). */
  state: {
    projectId: string;
    secondProjectId: string;
    zipBackupPath: string;
    vbackupPath: string;
    projectBackupPath: string;
  };
  captureScreenshot: (name: string) => Promise<string>;
}

export async function runFlow(
  suite: SuiteGroup,
  id: string,
  title: string,
  ctx: UiFlowContext,
  fn: () => Promise<string>
): Promise<FlowCheckResult> {
  const started = Date.now();
  try {
    const detail = await fn();
    console.log(`[L2 PASS][${suite}] ${id} (${Date.now() - started}ms): ${detail}`);
    return { id, suite, title, passed: true, durationMs: Date.now() - started, detail };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const screenshot = await ctx.captureScreenshot(`fail-${id}`).catch(() => undefined);
    console.error(`[L2 FAIL][${suite}] ${id} (${Date.now() - started}ms): ${msg.slice(0, 280)}`);
    return {
      id,
      suite,
      title,
      passed: false,
      durationMs: Date.now() - started,
      detail: msg,
      ...(screenshot ? { screenshot } : {}),
    };
  }
}

export async function dismissOnboardingIfOpen(page: Page, timeoutMs = 1200): Promise<boolean> {
  const skipBtn = page
    .locator(".vl-onboarding-modal")
    .getByRole("button", { name: /^跳过$|^Skip$/i })
    .first();
  const visible = await skipBtn
    .waitFor({ state: "visible", timeout: timeoutMs })
    .then(() => true)
    .catch(() => false);
  if (visible) {
    await skipBtn.click();
    await page
      .locator(".vl-onboarding-overlay")
      .waitFor({ state: "hidden", timeout: 5_000 })
      .catch(() => {});
    await page.waitForTimeout(220);
    return true;
  }
  return false;
}

export async function closeAnyOpenModal(page: Page): Promise<void> {
  await dismissOnboardingIfOpen(page, 250);
  for (let i = 0; i < 3; i += 1) {
    const modal = page.locator('[role="dialog"]').first();
    if (!(await modal.isVisible().catch(() => false))) break;
    if (await dismissOnboardingIfOpen(page, 200)) continue;
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(180);
    if (await modal.isVisible().catch(() => false)) {
      const closeBtn = modal
        .locator('button[aria-label*="关闭"], button[title*="关闭"], button[aria-label*="Close" i]')
        .first();
      if (await closeBtn.isVisible().catch(() => false)) {
        await closeBtn.click().catch(() => {});
        await page.waitForTimeout(180);
      }
    }
  }
}

export async function clickSidebarNav(page: Page, labelPattern: string | RegExp): Promise<void> {
  await closeAnyOpenModal(page);
  const re = typeof labelPattern === "string" ? new RegExp(`^${labelPattern}(?:\\s|$)`) : labelPattern;
  const btn = page
    .locator("aside.vl-unified-sidebar, aside")
    .first()
    .getByRole("button", { name: re })
    .first();
  await btn.waitFor({ state: "visible", timeout: 10_000 });
  await btn.click();
  await page.waitForTimeout(280);
}

export async function withStubbedOpenDialog<T>(
  app: ElectronApplication,
  filePaths: string[],
  fn: () => Promise<T>
): Promise<T> {
  await app.evaluate(({ dialog }, paths) => {
    const orig = dialog.showOpenDialog.bind(dialog);
    (dialog as unknown as { __vlOrigOpen?: typeof orig }).__vlOrigOpen = orig;
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: paths })) as typeof orig;
  }, filePaths);
  try {
    return await fn();
  } finally {
    await app.evaluate(({ dialog }) => {
      const orig = (dialog as unknown as { __vlOrigOpen?: typeof dialog.showOpenDialog }).__vlOrigOpen;
      if (orig) dialog.showOpenDialog = orig;
    });
  }
}

export async function withStubbedSaveDialog<T>(
  app: ElectronApplication,
  filePath: string,
  fn: () => Promise<T>
): Promise<T> {
  await app.evaluate(({ dialog }, targetFile) => {
    const orig = dialog.showSaveDialog.bind(dialog);
    (dialog as unknown as { __vlOrigSave?: typeof orig }).__vlOrigSave = orig;
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath: targetFile })) as typeof orig;
  }, filePath);
  try {
    return await fn();
  } finally {
    await app.evaluate(({ dialog }) => {
      const orig = (dialog as unknown as { __vlOrigSave?: typeof dialog.showSaveDialog }).__vlOrigSave;
      if (orig) dialog.showSaveDialog = orig;
    });
  }
}

export async function ensureShowcaseProjectOpen(ctx: UiFlowContext): Promise<string> {
  if (ctx.state.projectId) return ctx.state.projectId;
  const existing = await ctx.page.evaluate(async (targetDir: string) => {
    const w = window as unknown as {
      veloom: { projects: { list: () => Promise<Array<{ id: string; path: string }>> } };
    };
    const list = await w.veloom.projects.list();
    return list.find((p) => p.path === targetDir)?.id ?? list[0]?.id ?? "";
  }, ctx.showcaseDir);
  if (existing) {
    ctx.state.projectId = existing;
    return existing;
  }
  await withStubbedOpenDialog(ctx.app, [ctx.showcaseDir], async () => {
    const opened = await ctx.page.evaluate(async () => {
      const w = window as unknown as {
        veloom: { projects: { pickAndOpen: () => Promise<{ id: string } | null> } };
      };
      return w.veloom.projects.pickAndOpen();
    });
    if (opened?.id) ctx.state.projectId = opened.id;
  });
  await ctx.page.reload({ waitUntil: "domcontentloaded" });
  await ctx.page.locator("#root > *").first().waitFor({ state: "visible", timeout: 15_000 });
  await dismissOnboardingIfOpen(ctx.page, 1500);
  if (!ctx.state.projectId) {
    ctx.state.projectId = await ctx.page.evaluate(async () => {
      const w = window as unknown as {
        veloom: { projects: { list: () => Promise<Array<{ id: string }>> } };
      };
      return (await w.veloom.projects.list())[0]?.id ?? "";
    });
  }
  return ctx.state.projectId;
}

export async function returnToSpaceRoot(page: Page, projectTab = true): Promise<void> {
  await closeAnyOpenModal(page);
  // Exit edit mode if currently editing a document
  const exitEditBtn = page
    .locator("main")
    .getByRole("button", { name: /^退出编辑$|^完成$|^Exit Edit$|^Done$/i })
    .first();
  if (await exitEditBtn.isVisible().catch(() => false)) {
    await exitEditBtn.click();
    await page.waitForTimeout(220);
  }
  const topSpaceCrumb = page
    .locator("header, .titlebar, .vl-header")
    .getByText(/^空间$|^Space$/)
    .first();
  if (await topSpaceCrumb.isVisible().catch(() => false)) {
    await topSpaceCrumb.click();
    await page.waitForTimeout(260);
  } else {
    await clickSidebarNav(page, /^空间$|^Space$/);
  }
  if (projectTab) {
    const tabBtn = page.getByRole("button", { name: /^项目文件$|^Project Files$/i }).first();
    if (await tabBtn.isVisible().catch(() => false)) {
      await tabBtn.click();
      await page.waitForTimeout(200);
    }
  }
}

export async function openSpaceFile(page: Page, folder: string | undefined, fileName: string): Promise<void> {
  await returnToSpaceRoot(page, true);
  if (folder) {
    const folderEl = page.locator("main").getByText(folder, { exact: true }).first();
    await folderEl.waitFor({ state: "visible", timeout: 8_000 });
    await folderEl.click();
    await page.waitForTimeout(350);
    const fileVisible = await page
      .locator("main")
      .getByText(fileName, { exact: false })
      .first()
      .isVisible()
      .catch(() => false);
    if (!fileVisible) {
      await folderEl.dblclick();
      await page.waitForTimeout(350);
    }
  }
  const fileEl = page.locator("main").getByText(fileName, { exact: false }).first();
  await fileEl.waitFor({ state: "visible", timeout: 8_000 });
  await fileEl.click();
  await page.waitForTimeout(850);
}

export async function selectProjectInSidebar(page: Page, projectNameFragment: string): Promise<void> {
  await closeAnyOpenModal(page);
  const row = page.locator("aside .vl-project-folder-row").filter({ hasText: projectNameFragment }).first();
  await row.waitFor({ state: "visible", timeout: 8_000 });
  const isActive = (await row.getAttribute("data-active")) === "true";
  const btn = row.locator("button.vl-project-folder-btn").first();
  if (!isActive) {
    await btn.click();
    await page.waitForTimeout(350);
  }
  const expanded = (await btn.getAttribute("aria-expanded")) === "true";
  if (!expanded) {
    await btn.click();
    await page.waitForTimeout(250);
  }
}

export async function exitSpaceFileEditor(page: Page): Promise<void> {
  const exitEditBtn = page
    .locator("main")
    .getByRole("button", { name: /^退出编辑$|^放弃修改$|^完成$|^Exit Edit$|^Discard$|^Done$/i })
    .first();
  if (await exitEditBtn.isVisible().catch(() => false)) {
    await exitEditBtn.click();
    await page.waitForTimeout(260);
  }
  // Dismiss any confirm-discard dialog if triggered ("放弃并离开" / "放弃" / "确定")
  const confirmDiscard = page
    .locator('[role="dialog"], [role="alertdialog"]')
    .getByRole("button", { name: /放弃并离开|放弃|不保存|确定|Discard/i })
    .first();
  if (await confirmDiscard.isVisible({ timeout: 500 }).catch(() => false)) {
    await confirmDiscard.click();
    await page.waitForTimeout(260);
  }
  const editorBack = page
    .locator("main")
    .locator('button[aria-label*="返回"], button[title*="返回"], button[aria-label*="Back" i]')
    .first();
  if (
    (await editorBack.isVisible().catch(() => false)) &&
    (await editorBack.isEnabled().catch(() => false))
  ) {
    await editorBack.click();
    await page.waitForTimeout(300);
  }
  // Dismiss unsaved confirmation if back button triggered one
  const confirmAfterBack = page
    .locator('[role="dialog"], [role="alertdialog"]')
    .getByRole("button", { name: /放弃并离开|放弃|不保存|Discard/i })
    .first();
  if (await confirmAfterBack.isVisible({ timeout: 400 }).catch(() => false)) {
    await confirmAfterBack.click();
    await page.waitForTimeout(260);
  }
}

export async function closeElectronCleanly(app: ElectronApplication | null): Promise<void> {
  if (!app) return;
  try {
    await app.evaluate(({ app: eApp }) => {
      eApp.exit(0);
    });
  } catch {
    // ignore if already exited
  }
  await Promise.race([
    app.close().catch(() => {}),
    new Promise<void>((resolveTimer) => setTimeout(resolveTimer, 2000)),
  ]);
  try {
    app.process().kill("SIGTERM");
  } catch {
    // ignore
  }
}

export async function getHorizontalOverflowPx(page: Page): Promise<number> {
  return page.evaluate(() => {
    const doc = document.documentElement;
    return Math.max(0, doc.scrollWidth - doc.clientWidth);
  });
}
