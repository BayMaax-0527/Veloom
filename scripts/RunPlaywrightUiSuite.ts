import { existsSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron } from "playwright-core";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { generateShowcaseProject } from "./BuildShowcaseSuite.js";
import { runAllUiFlowChecks, type FlowCheckResult } from "./PlaywrightUiFlowChecks.js";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");

interface TelemetryBuckets {
  consoleErrors: string[];
  pageErrors: string[];
  failedMediaRequests: Array<{ url: string; status: number }>;
  cspViolations: number;
}

function buildMarkdownReport(params: {
  startedAt: string;
  durationMs: number;
  results: FlowCheckResult[];
  telemetry: TelemetryBuckets;
  outDir: string;
}): string {
  const passed = params.results.filter((r) => r.passed).length;
  const failed = params.results.length - passed;
  const lines = [
    "# Veloom L2 Playwright 全链路 UI 自动化验收报告",
    "",
    `- 执行时间：${params.startedAt}`,
    `- 总耗时：${(params.durationMs / 1000).toFixed(1)}s`,
    `- 流程通过率：**${passed}/${params.results.length}**（失败 ${failed}）`,
    `- 全局遥测：Console Error ${params.telemetry.consoleErrors.length} 条 · Page Error ${params.telemetry.pageErrors.length} 条 · 资源 4xx/5xx ${params.telemetry.failedMediaRequests.length} 条 · CSP 违规 ${params.telemetry.cspViolations} 条`,
    `- 证据目录：\`${params.outDir}\``,
    "",
    "| 编号 | 流程 | 状态 | 耗时 | 详情 |",
    "| --- | --- | --- | --- | --- |",
    ...params.results.map(
      (r) =>
        `| \`${r.id}\` | ${r.title} | ${r.passed ? "PASS" : "FAIL"} | ${r.durationMs}ms | ${r.detail.replace(/\|/g, "\\|").slice(0, 140)} |`
    ),
  ];
  if (params.telemetry.consoleErrors.length > 0) {
    lines.push("", "## Console Errors", ...params.telemetry.consoleErrors.slice(0, 15).map((e) => `- ${e}`));
  }
  if (params.telemetry.pageErrors.length > 0) {
    lines.push(
      "",
      "## Uncaught Page Errors",
      ...params.telemetry.pageErrors.slice(0, 15).map((e) => `- ${e}`)
    );
  }
  if (params.telemetry.failedMediaRequests.length > 0) {
    lines.push(
      "",
      "## Failed Media/Protocol Responses",
      ...params.telemetry.failedMediaRequests.slice(0, 15).map((r) => `- [${r.status}] ${r.url}`)
    );
  }
  return lines.join("\n") + "\n";
}

async function closeElectronCleanly(app: Awaited<ReturnType<typeof electron.launch>> | null): Promise<void> {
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

async function verifyCleanRoomEncryptedRestore(
  electronBin: string,
  backupFilePath: string
): Promise<FlowCheckResult> {
  const started = Date.now();
  const restoreUserData = await mkdtemp(join(tmpdir(), "veloom-l2-restore-"));
  let app: Awaited<ReturnType<typeof electron.launch>> | null = null;
  try {
    app = await electron.launch({
      executablePath: electronBin,
      args: ["--use-mock-keychain", "--password-store=basic", repoRoot, `--user-data-dir=${restoreUserData}`],
      cwd: repoRoot,
      env: {
        ...process.env,
        VELOOM_HEADLESS: "1",
        ELECTRON_DISABLE_SECURITY_WARNINGS: "true",
      },
      timeout: 30_000,
    });
    const page = await app.firstWindow({ timeout: 30_000 });
    await page.locator("#root > *").first().waitFor({ state: "visible", timeout: 20_000 });

    const outcome = await page.evaluate(async (archivePath: string) => {
      const w = window as unknown as {
        veloom: {
          settings: {
            restoreBackup: (opts: {
              filePath?: string;
              passphrase?: string;
            }) => Promise<{ ok: boolean; error?: string }>;
          };
          projects: { list: () => Promise<Array<{ id: string; name: string }>> };
          sessions: { list: (projectId: string) => Promise<Array<{ id: string; title: string }>> };
        };
      };
      const badPass = await w.veloom.settings.restoreBackup({
        filePath: archivePath,
        passphrase: "Wrong-Passphrase-999!",
      });
      const goodPass = await w.veloom.settings.restoreBackup({
        filePath: archivePath,
        passphrase: "Veloom-E2E-Passphrase-2026!",
      });
      const projects = await w.veloom.projects.list();
      const sessions = projects[0] ? await w.veloom.sessions.list(projects[0].id) : [];
      return { badPass, goodPass, projects, sessions };
    }, backupFilePath);

    if (outcome.badPass.ok) {
      throw new Error("Wrong passphrase unexpectedly succeeded during clean-room restore");
    }
    if (!outcome.goodPass.ok) {
      throw new Error(`Clean-room encrypted restore failed: ${outcome.goodPass.error}`);
    }
    if (outcome.projects.length === 0 || outcome.sessions.length < 2) {
      throw new Error(
        `Restored state incomplete: projects=${outcome.projects.length}, sessions=${outcome.sessions.length}`
      );
    }
    return {
      id: "10-clean-room-restore",
      title: "全新空仓冷启动口令还原与数据无损核验",
      passed: true,
      durationMs: Date.now() - started,
      detail: `Rejected wrong passphrase; restored ${outcome.projects.length} project(s) & ${outcome.sessions.length} session(s) cleanly`,
    };
  } catch (err) {
    return {
      id: "10-clean-room-restore",
      title: "全新空仓冷启动口令还原与数据无损核验",
      passed: false,
      durationMs: Date.now() - started,
      detail: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await closeElectronCleanly(app);
    await moveToSystemTrash(restoreUserData).catch(() => {});
  }
}

async function main() {
  const requiredBundles = [
    join(repoRoot, "dist", "desktop", "main.js"),
    join(repoRoot, "dist", "desktop", "preload.cjs"),
    join(repoRoot, "dist", "ui", "index.html"),
  ];
  for (const file of requiredBundles) {
    if (!existsSync(file)) {
      throw new Error(`Missing built artifact: ${file}. Run "npm run build" first.`);
    }
  }

  const args = process.argv.slice(2);
  const getArg = (flag: string): string | undefined => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const outDir = resolve(getArg("--out") ?? (await mkdtemp(join(tmpdir(), "veloom-l2-report-"))));
  await mkdir(outDir, { recursive: true });

  const showcaseDir = resolve(getArg("--showcase") ?? join(repoRoot, "examples", "showcase"));
  if (!existsSync(join(showcaseDir, "00-从这里开始学习.md"))) {
    await generateShowcaseProject(showcaseDir);
  }

  const userDataDir = await mkdtemp(join(tmpdir(), "veloom-l2-userdata-"));
  const electronBin = createRequire(import.meta.url)("electron") as string;
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  const telemetry: TelemetryBuckets = {
    consoleErrors: [],
    pageErrors: [],
    failedMediaRequests: [],
    cspViolations: 0,
  };

  let app: Awaited<ReturnType<typeof electron.launch>> | null = null;
  let results: FlowCheckResult[] = [];
  try {
    app = await electron.launch({
      executablePath: electronBin,
      args: ["--use-mock-keychain", "--password-store=basic", repoRoot, `--user-data-dir=${userDataDir}`],
      cwd: repoRoot,
      env: {
        ...process.env,
        VELOOM_HEADLESS: "1",
        ELECTRON_DISABLE_SECURITY_WARNINGS: "true",
      },
      timeout: 30_000,
    });
    const page = await app.firstWindow({ timeout: 30_000 });
    await page.setViewportSize({ width: 1360, height: 860 });

    page.on("console", (msg) => {
      if (msg.type() === "error") {
        telemetry.consoleErrors.push(msg.text().slice(0, 320));
      }
    });
    page.on("pageerror", (err) => {
      telemetry.pageErrors.push(err.message.slice(0, 320));
    });
    page.on("response", (res) => {
      if (res.status() >= 400) {
        telemetry.failedMediaRequests.push({ url: res.url().slice(0, 200), status: res.status() });
      }
    });
    await page.evaluate(() => {
      document.addEventListener("securitypolicyviolation", () => {
        (window as unknown as { __vlCspCount?: number }).__vlCspCount =
          ((window as unknown as { __vlCspCount?: number }).__vlCspCount ?? 0) + 1;
      });
    });

    const captureScreenshot = async (name: string): Promise<string> => {
      const target = join(outDir, `${name}.png`);
      await page.screenshot({ path: target });
      return target;
    };

    results = await runAllUiFlowChecks({ app, page, showcaseDir, outDir, captureScreenshot });
    telemetry.cspViolations = await page
      .evaluate(() => (window as unknown as { __vlCspCount?: number }).__vlCspCount ?? 0)
      .catch(() => 0);
  } finally {
    await closeElectronCleanly(app);
    await moveToSystemTrash(userDataDir).catch(() => {});
  }

  // Flow 10: Clean-room restore in a fresh Electron instance using the encrypted backup from Flow 9
  const backupFilePath = join(outDir, "showcase-e2e-test.vbackup");
  if (existsSync(backupFilePath)) {
    results.push(await verifyCleanRoomEncryptedRestore(electronBin, backupFilePath));
  }

  const durationMs = Date.now() - t0;
  const reportMd = buildMarkdownReport({ startedAt, durationMs, results, telemetry, outDir });
  const reportPath = join(outDir, "L2Report.md");
  await writeFile(reportPath, reportMd, "utf8");
  await writeFile(
    join(outDir, "L2Report.json"),
    JSON.stringify({ startedAt, durationMs, results, telemetry }, null, 2),
    "utf8"
  );

  const failedFlows = results.filter((r) => !r.passed);
  console.log(
    JSON.stringify(
      {
        status:
          failedFlows.length === 0 && telemetry.pageErrors.length === 0 && telemetry.cspViolations === 0
            ? "ok"
            : "failed",
        passed: results.length - failedFlows.length,
        total: results.length,
        durationMs,
        reportPath,
        telemetry: {
          consoleErrors: telemetry.consoleErrors.length,
          pageErrors: telemetry.pageErrors.length,
          failedMediaRequests: telemetry.failedMediaRequests.length,
          cspViolations: telemetry.cspViolations,
        },
        failedFlows: failedFlows.map((f) => ({ id: f.id, detail: f.detail, screenshot: f.screenshot })),
      },
      null,
      2
    )
  );
  if (failedFlows.length > 0 || telemetry.pageErrors.length > 0 || telemetry.cspViolations > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
