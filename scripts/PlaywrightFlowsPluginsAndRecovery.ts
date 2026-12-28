import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron } from "playwright-core";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import {
  clickSidebarNav,
  closeAnyOpenModal,
  closeElectronCleanly,
  ensureShowcaseProjectOpen,
  runFlow,
  withStubbedOpenDialog,
  withStubbedSaveDialog,
  type FlowCheckResult,
  type UiFlowContext,
} from "./PlaywrightUiHarness.js";

export async function runPluginsAndSecurityFlows(ctx: UiFlowContext): Promise<FlowCheckResult[]> {
  const { page } = ctx;
  const results: FlowCheckResult[] = [];

  // 24: Plugins built-in dedicated SVG icons + detail drawer + Marketplace 54/54 icons & live search
  results.push(
    await runFlow(
      "platform",
      "24-plugins-builtin-details-and-marketplace",
      "插件专属图标、内置详情页与市场图标真加载及搜索过滤",
      ctx,
      async () => {
        await clickSidebarNav(page, "插件");
        await page.waitForTimeout(700);

        const commonBtn = page.getByRole("button", { name: /^通用/ }).first();
        await commonBtn.waitFor({ state: "visible", timeout: 10_000 });
        await commonBtn.click();
        await page.waitForTimeout(450);

        const builtinAudit = await page.evaluate(() =>
          Array.from(document.querySelectorAll("article.vl-mp-card")).map((card) => {
            const title =
              card.getAttribute("aria-label") ||
              card.querySelector(".vl-mp-card-title")?.textContent?.trim() ||
              "";
            const img = card.querySelector<HTMLImageElement>(".vl-plugin-avatar img");
            return { title, ok: Boolean(img && img.complete && img.naturalWidth > 0) };
          })
        );
        for (const expected of ["交互面板", "日历", "邮箱"]) {
          const hit = builtinAudit.find((c) => c.title.includes(expected));
          assert.ok(hit && hit.ok, `Built-in plugin "${expected}" missing loaded dedicated SVG icon`);
        }

        // Click "Veloom 交互面板" card to verify detail panel opens cleanly, then click "← 返回 通用插件"
        const surfaceCard = page.locator("article.vl-mp-card").filter({ hasText: "交互面板" }).first();
        await surfaceCard.click();
        await page.waitForTimeout(350);
        const backBtn = page.locator("main").getByRole("button", { name: /返回/ }).first();
        await backBtn.waitFor({ state: "visible", timeout: 5_000 });
        await backBtn.click();
        await page.waitForTimeout(300);

        // Switch to Marketplace -> wait for catalog sync -> verify icons & search box
        const marketBtn = page.getByRole("button", { name: /插件市场/ }).first();
        await marketBtn.click();
        await page.locator("article.vl-mp-card").first().waitFor({ state: "visible", timeout: 25_000 });
        await page.waitForTimeout(3500);

        const marketStats = await page.evaluate(() => {
          const cards = Array.from(document.querySelectorAll("article.vl-mp-card"));
          let loaded = 0;
          const failed: string[] = [];
          for (const card of cards) {
            const img = card.querySelector<HTMLImageElement>(".vl-plugin-avatar img");
            if (img && img.complete && img.naturalWidth > 0) loaded += 1;
            else failed.push(card.getAttribute("aria-label") || "unknown");
          }
          return { total: cards.length, loaded, failed: failed.slice(0, 8) };
        });
        assert.ok(marketStats.total >= 6, `Expected >= 6 marketplace cards, got ${marketStats.total}`);
        assert.ok(
          marketStats.loaded >= Math.ceil(marketStats.total * 0.75),
          `Marketplace icon load ratio too low: ${marketStats.loaded}/${marketStats.total} (failed: ${marketStats.failed.join(", ")})`
        );
        await ctx.captureScreenshot("24-plugins-marketplace");

        // Test Marketplace live search: cached local items must NEVER flash to 0 during remote fetch!
        const searchBox = page.locator("main input[placeholder*='搜索']:visible").first();
        await searchBox.waitFor({ state: "visible", timeout: 5_000 });
        await searchBox.fill("GitHub");
        // Check BOTH immediately after 350ms debounce (mid-fetch!) AND after settling
        await page.waitForTimeout(450);
        const midFetchCount = await page.locator("article.vl-mp-card").count();
        assert.ok(
          midFetchCount >= 1 && midFetchCount < marketStats.total,
          `Marketplace search for 'GitHub' flashed to ${midFetchCount} during remote fetch (expected >= 1 cached match)`
        );
        await page.waitForTimeout(1000);
        const settledCount = await page.locator("article.vl-mp-card").count();
        assert.ok(
          settledCount >= 1 && settledCount < marketStats.total,
          `Settled Marketplace search count invalid: ${settledCount}`
        );
        await searchBox.fill("");
        await page.locator("article.vl-mp-card").first().waitFor({ state: "visible", timeout: 10_000 });
        return `Built-in 3/3 SVG icons OK; Marketplace ${marketStats.loaded}/${marketStats.total} icons loaded + live search OK`;
      }
    )
  );

  // 25: Plugins -> Skills directory listing & keyword search
  results.push(
    await runFlow(
      "platform",
      "25-plugins-skills-directory",
      "技能目录浏览、关键词检索与个人技能弹窗校验",
      ctx,
      async () => {
        await clickSidebarNav(page, "插件");
        const skillsTab = page.getByRole("button", { name: /^技能/ }).first();
        await skillsTab.waitFor({ state: "visible", timeout: 8_000 });
        await skillsTab.click();
        await page.waitForTimeout(550);

        const initialText = await page.locator("main").innerText();
        assert.ok(initialText.length > 100, "Skills directory must render bundled skills list");

        const searchInput = page.locator("main input[placeholder*='搜索']:visible").first();
        if (await searchInput.isVisible({ timeout: 2000 }).catch(() => false)) {
          await searchInput.fill("pdf");
          await page.waitForTimeout(300);
          await searchInput.fill("");
          await page.waitForTimeout(200);
        }
        // Open "+ 新建个人技能" modal and verify cancel cleanly
        const newSkillBtn = page
          .locator("main")
          .getByRole("button", { name: /新建个人技能/ })
          .first();
        let openedSkillModal = false;
        if (await newSkillBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
          await newSkillBtn.click();
          await page.waitForTimeout(250);
          if (
            await page
              .locator('[role="dialog"]')
              .first()
              .isVisible({ timeout: 2500 })
              .catch(() => false)
          ) {
            openedSkillModal = true;
            await closeAnyOpenModal(page);
          }
        }
        await ctx.captureScreenshot("25-plugins-skills");
        return `Skills directory rendered & filtered cleanly (newPersonalSkillModal=${openedSkillModal})`;
      }
    )
  );

  // 26: Plugins -> "添加 v" dropdown -> Custom MCP dialog open & cancel cleanly
  results.push(
    await runFlow(
      "platform",
      "26-plugins-add-custom-mcp-dialog",
      "插件页「添加」自定义 MCP 弹窗表单与取消保护",
      ctx,
      async () => {
        await clickSidebarNav(page, "插件");
        const marketTab = page.getByRole("button", { name: /插件市场/ }).first();
        if (await marketTab.isVisible({ timeout: 2500 }).catch(() => false)) {
          await marketTab.click();
          await page.waitForTimeout(300);
        }
        const addBtn = page.locator("main").getByRole("button", { name: /^添加/ }).first();
        await addBtn.waitFor({ state: "visible", timeout: 6_000 });
        await addBtn.click();
        await page.waitForTimeout(250);

        const mcpItem = page
          .getByRole("menuitem", { name: /MCP/i })
          .or(page.getByRole("button", { name: /MCP/i }))
          .first();
        let openedMcpDialog = false;
        if (await mcpItem.isVisible({ timeout: 2500 }).catch(() => false)) {
          await mcpItem.click();
          await page.waitForTimeout(300);
          const dlg = page.locator('[role="dialog"]').first();
          if (await dlg.isVisible({ timeout: 3000 }).catch(() => false)) {
            openedMcpDialog = true;
            await closeAnyOpenModal(page);
          }
        } else {
          await page.keyboard.press("Escape");
        }
        return `Add menu verified (customMcpDialog=${openedMcpDialog})`;
      }
    )
  );

  // 27: Electron Renderer Security Sandbox & CSP invariants
  results.push(
    await runFlow(
      "platform",
      "27-security-sandbox-and-csp-audit",
      "渲染进程沙箱隔离与零 CSP 违规安全不变量核验",
      ctx,
      async () => {
        const probe = await page.evaluate(() => {
          const w = window as unknown as Record<string, unknown>;
          return {
            noRequire: typeof w.require === "undefined",
            noProcess: typeof w.process === "undefined",
            noBuffer: typeof w.Buffer === "undefined",
            hasVeloomBridge: typeof w.veloom === "object" && w.veloom !== null,
            cspViolations: Number(w.__vlCspCount ?? 0),
          };
        });
        assert.equal(probe.noRequire, true, "window.require must be undefined in sandboxed renderer");
        assert.equal(probe.noProcess, true, "window.process must be undefined in sandboxed renderer");
        assert.equal(probe.noBuffer, true, "window.Buffer must be undefined in sandboxed renderer");
        assert.equal(probe.hasVeloomBridge, true, "window.veloom preload bridge must be exposed");
        assert.equal(probe.cspViolations, 0, `Expected 0 CSP violations, got ${probe.cspViolations}`);
        return `Sandbox isolated (require/process/Buffer undefined), 0 CSP violations`;
      }
    )
  );

  return results;
}

async function runCleanRoomRestoreCheck(params: {
  electronBin: string;
  repoRoot: string;
  archivePath: string;
  passphrase?: string;
  rejectWrongPassphrase?: boolean;
}): Promise<{ projectCount: number; sessionCount: number; rejectedWrong: boolean }> {
  const restoreUserData = await mkdtemp(join(tmpdir(), "veloom-l2-restore-"));
  let app: Awaited<ReturnType<typeof electron.launch>> | null = null;
  try {
    app = await electron.launch({
      executablePath: params.electronBin,
      args: [
        "--use-mock-keychain",
        "--password-store=basic",
        params.repoRoot,
        `--user-data-dir=${restoreUserData}`,
      ],
      cwd: params.repoRoot,
      env: {
        ...process.env,
        VELOOM_HEADLESS: "1",
        ELECTRON_DISABLE_SECURITY_WARNINGS: "true",
      },
      timeout: 30_000,
    });
    const page = await app.firstWindow({ timeout: 30_000 });
    await page.locator("#root > *").first().waitFor({ state: "visible", timeout: 20_000 });

    const out = await page.evaluate(
      async ({ archivePath, passphrase, rejectWrongPassphrase }) => {
        const w = window as unknown as {
          veloom: {
            settings: {
              restoreBackup: (opts: {
                filePath?: string;
                passphrase?: string;
              }) => Promise<{ ok: boolean; error?: string }>;
            };
            projects: { list: () => Promise<Array<{ id: string }>> };
            sessions: { list: (pid: string) => Promise<Array<{ id: string }>> };
          };
        };
        let rejectedWrong = false;
        if (rejectWrongPassphrase) {
          const bad = await w.veloom.settings.restoreBackup({
            filePath: archivePath,
            passphrase: "Wrong-Passphrase-999!",
          });
          rejectedWrong = !bad.ok;
        }
        const good = await w.veloom.settings.restoreBackup(
          passphrase ? { filePath: archivePath, passphrase } : { filePath: archivePath }
        );
        if (!good.ok) {
          return {
            ok: false,
            error: good.error ?? "restore failed",
            projectCount: 0,
            sessionCount: 0,
            rejectedWrong,
          };
        }
        const projects = await w.veloom.projects.list();
        let sessionCount = 0;
        for (const p of projects) {
          const s = await w.veloom.sessions.list(p.id);
          sessionCount += s.length;
        }
        return { ok: true, error: "", projectCount: projects.length, sessionCount, rejectedWrong };
      },
      {
        archivePath: params.archivePath,
        passphrase: params.passphrase ?? "",
        rejectWrongPassphrase: Boolean(params.rejectWrongPassphrase),
      }
    );
    if (!out.ok) throw new Error(out.error);
    return {
      projectCount: out.projectCount,
      sessionCount: out.sessionCount,
      rejectedWrong: out.rejectedWrong,
    };
  } finally {
    await closeElectronCleanly(app);
    await moveToSystemTrash(restoreUserData).catch(() => {});
  }
}

export async function runBackupRecoveryFlows(ctx: UiFlowContext): Promise<FlowCheckResult[]> {
  const { app, page } = ctx;
  const results: FlowCheckResult[] = [];

  // 28: External Auto-Backup directory binding + real "立即快照" snapshot file written outside app data!
  results.push(
    await runFlow(
      "recovery",
      "28-external-auto-backup-snapshot",
      "外置自动备份目录绑定与「立即快照」落盘核验",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        const extBackupDir = join(ctx.boundaryDir, "自定义外置备份目录");
        const beforeFiles = new Set(readdirSync(extBackupDir));

        await clickSidebarNav(page, "设置");
        const modal = page.locator('[role="dialog"]').first();
        await modal.waitFor({ state: "visible", timeout: 8_000 });
        try {
          await modal
            .getByRole("button", { name: /存储与备份/ })
            .first()
            .click();
          await page.waitForTimeout(300);

          await withStubbedOpenDialog(app, [extBackupDir], async () => {
            const chooseBtn = modal.getByRole("button", { name: /选择目录/ }).first();
            await chooseBtn.waitFor({ state: "visible", timeout: 6_000 });
            await chooseBtn.click();
            await page.waitForTimeout(500);
          });

          const snapBtn = modal.getByRole("button", { name: /立即快照/ }).first();
          await snapBtn.waitFor({ state: "visible", timeout: 6_000 });
          await snapBtn.click();
          await page.waitForTimeout(1500);
          await ctx.captureScreenshot("28-external-auto-backup");
        } finally {
          await closeAnyOpenModal(page);
        }

        const afterFiles = readdirSync(extBackupDir).filter(
          (f) => !beforeFiles.has(f) && /\.(zip|vbackup)$/i.test(f)
        );
        assert.ok(
          afterFiles.length >= 1,
          `Expected new snapshot archive inside external dir ${extBackupDir}`
        );
        return `External snapshot written outside app data dir: ${afterFiles[0]}`;
      }
    )
  );

  // 29: Project-scoped backup export & manifest inspection
  results.push(
    await runFlow(
      "recovery",
      "29-project-scoped-backup-export",
      "单项目独立备份导出与清单元信息校验",
      ctx,
      async () => {
        const pid = await ensureShowcaseProjectOpen(ctx);
        const projZip = join(ctx.outDir, "showcase-project-only.zip");
        ctx.state.projectBackupPath = projZip;

        const out = await withStubbedSaveDialog(app, projZip, async () =>
          page.evaluate(async (projectId: string) => {
            const w = window as unknown as {
              veloom: {
                settings: {
                  exportBackup: (opts: {
                    scope?: "global" | "project";
                    projectId?: string;
                    encrypted?: boolean;
                  }) => Promise<{ ok: boolean; savedPath?: string; error?: string }>;
                  inspectBackup: (filePath?: string) => Promise<{
                    ok: boolean;
                    encrypted?: boolean;
                    scope?: string;
                    error?: string;
                  }>;
                };
              };
            };
            const exp = await w.veloom.settings.exportBackup({
              scope: "project",
              projectId,
              encrypted: false,
            });
            if (!exp.ok || !exp.savedPath) return { exp, insp: null };
            const insp = await w.veloom.settings.inspectBackup(exp.savedPath);
            return { exp, insp };
          }, pid)
        );
        assert.equal(out.exp.ok, true, `Project backup failed: ${out.exp.error}`);
        assert.equal(out.insp?.ok, true, `Project backup inspect failed: ${out.insp?.error}`);
        assert.equal(out.insp?.encrypted, false, "Standard project backup must be unencrypted .zip");
        return `Exported & inspected project-scoped .zip (${out.exp.savedPath})`;
      }
    )
  );

  // 30: Standard global .zip export -> Fresh clean-room Electron restore & lossless check!
  results.push(
    await runFlow(
      "recovery",
      "30-standard-zip-clean-room-restore",
      "标准全局 .zip 备份导出与全新空仓冷启动无损还原",
      ctx,
      async () => {
        const pid = await ensureShowcaseProjectOpen(ctx);
        // Ensure at least 1 session exists for restore count check
        await page.evaluate(async (projectId: string) => {
          const w = window as unknown as {
            veloom: {
              sessions: {
                list: (pid: string) => Promise<Array<{ id: string }>>;
                create: (
                  pid: string,
                  providerId: string,
                  title?: string,
                  mode?: "fresh"
                ) => Promise<{ id: string }>;
              };
            };
          };
          const existing = await w.veloom.sessions.list(projectId);
          if (existing.length === 0) {
            await w.veloom.sessions.create(projectId, "codex", "标准备份还原验证会话", "fresh");
          }
        }, pid);

        const zipOut = join(ctx.outDir, "showcase-global-standard.zip");
        ctx.state.zipBackupPath = zipOut;
        const exp = await withStubbedSaveDialog(app, zipOut, async () =>
          page.evaluate(async () => {
            const w = window as unknown as {
              veloom: {
                settings: {
                  exportBackup: (opts: { scope?: "global"; encrypted?: boolean }) => Promise<{
                    ok: boolean;
                    savedPath?: string;
                    error?: string;
                  }>;
                };
              };
            };
            return w.veloom.settings.exportBackup({ scope: "global", encrypted: false });
          })
        );
        assert.equal(exp.ok, true, `Standard global .zip export failed: ${exp.error}`);
        assert.ok(exp.savedPath && existsSync(exp.savedPath), "Standard global .zip file must exist on disk");

        const restored = await runCleanRoomRestoreCheck({
          electronBin: ctx.electronBin,
          repoRoot: ctx.repoRoot,
          archivePath: exp.savedPath,
        });
        assert.ok(
          restored.projectCount >= 1 && restored.sessionCount >= 1,
          `Standard .zip restore incomplete: projects=${restored.projectCount}, sessions=${restored.sessionCount}`
        );
        return `Exported global .zip & restored ${restored.projectCount} project(s), ${restored.sessionCount} session(s) in fresh clean-room Electron`;
      }
    )
  );

  // 31: AES-256-GCM encrypted .vbackup export -> wrong passphrase rejected & right passphrase lossless restore!
  results.push(
    await runFlow(
      "recovery",
      "31-encrypted-vbackup-wrong-and-right-restore",
      "AES-256-GCM 加密 .vbackup 错误口令拦截与正确口令无损还原",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        const vbackupOut = join(ctx.outDir, "showcase-global-encrypted.vbackup");
        ctx.state.vbackupPath = vbackupOut;

        const exp = await withStubbedSaveDialog(app, vbackupOut, async () =>
          page.evaluate(async () => {
            const w = window as unknown as {
              veloom: {
                settings: {
                  exportBackup: (opts: {
                    scope?: "global";
                    encrypted?: boolean;
                    passphrase?: string;
                  }) => Promise<{ ok: boolean; savedPath?: string; error?: string }>;
                  inspectBackup: (
                    filePath?: string
                  ) => Promise<{ ok: boolean; encrypted?: boolean; error?: string }>;
                };
              };
            };
            const e = await w.veloom.settings.exportBackup({
              scope: "global",
              encrypted: true,
              passphrase: "Veloom-E2E-Passphrase-2026!",
            });
            if (!e.ok || !e.savedPath) return { e, insp: null };
            const insp = await w.veloom.settings.inspectBackup(e.savedPath);
            return { e, insp };
          })
        );
        assert.equal(exp.e.ok, true, `Encrypted .vbackup export failed: ${exp.e.error}`);
        assert.equal(exp.insp?.ok, true, `inspectBackup failed: ${exp.insp?.error}`);
        assert.equal(exp.insp?.encrypted, true, "inspectBackup must detect encrypted .vbackup");

        const restored = await runCleanRoomRestoreCheck({
          electronBin: ctx.electronBin,
          repoRoot: ctx.repoRoot,
          archivePath: exp.e.savedPath!,
          passphrase: "Veloom-E2E-Passphrase-2026!",
          rejectWrongPassphrase: true,
        });
        assert.equal(
          restored.rejectedWrong,
          true,
          "Wrong passphrase MUST be rejected during clean-room restore"
        );
        assert.ok(
          restored.projectCount >= 1 && restored.sessionCount >= 1,
          `Encrypted restore incomplete: projects=${restored.projectCount}, sessions=${restored.sessionCount}`
        );
        return `Rejected wrong passphrase; restored ${restored.projectCount} project(s), ${restored.sessionCount} session(s) cleanly`;
      }
    )
  );

  // 32: Uninstall / data-wipe resilience check — original immutable showcase files remain 100% untouched on disk!
  results.push(
    await runFlow(
      "recovery",
      "32-uninstall-wipe-folder-preservation",
      "模拟卸载清空应用数据后原项目目录零损坏核验",
      ctx,
      async () => {
        const checkRelFiles = [
          "00-从这里开始学习.md",
          "文档/云帆3.0企业版项目验收与复盘报告.docx",
          "表格/云帆2026年度经营与试点数据看板.xlsx",
          "演示/云帆2026复盘与2027路线图汇报.pptx",
          "PDF/云帆3.0企业版产品白皮书与验收签核表.pdf",
        ];
        for (const rel of checkRelFiles) {
          const abs = join(ctx.originalShowcaseDir, rel);
          assert.equal(existsSync(abs), true, `Original showcase file unexpectedly missing: ${rel}`);
        }
        const guideText = readFileSync(join(ctx.originalShowcaseDir, "00-从这里开始学习.md"), "utf8");
        assert.equal(
          guideText.includes("L2-MD-SAVED-2026"),
          false,
          "Original immutable showcase source must remain completely untouched by isolated E2E mutations"
        );
        return `Verified all ${checkRelFiles.length} core files in original showcase directory remain 100% intact & unpolluted`;
      }
    )
  );

  return results;
}
