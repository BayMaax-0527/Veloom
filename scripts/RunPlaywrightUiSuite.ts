import { existsSync, realpathSync } from "node:fs";
import { cp, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron } from "playwright-core";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { generateBoundaryFixtures, generateShowcaseProject } from "./BuildShowcaseSuite.js";
import { runAgentAndSettingsFlows } from "./PlaywrightFlowsAgentAndSettings.js";
import { runChatWorkbenchFlows } from "./PlaywrightFlowsChatWorkbench.js";
import { runCoreShellFlows } from "./PlaywrightFlowsCoreShell.js";
import { runDeepEditorFlows } from "./PlaywrightFlowsDeepEditors.js";
import { runDeepInteractionFlows } from "./PlaywrightFlowsDeepInteractions.js";
import { runDeepRuntimeFlows } from "./PlaywrightFlowsDeepRuntime.js";
import { runDeepShellFlows } from "./PlaywrightFlowsDeepShell.js";
import { runGitAndFilesFlows } from "./PlaywrightFlowsGitAndFiles.js";
import { runOfficeEditorsFlows } from "./PlaywrightFlowsOfficeEditors.js";
import { runBackupRecoveryFlows, runPluginsAndSecurityFlows } from "./PlaywrightFlowsPluginsAndRecovery.js";
import { runResilienceAndA11yFlows } from "./PlaywrightFlowsResilienceAndA11y.js";
import { runSpaceFilesFlows } from "./PlaywrightFlowsSpaceFiles.js";
import { runVisualConsistencyFlows } from "./PlaywrightFlowsVisualConsistency.js";
import { runWorkbenchExtraFlows } from "./PlaywrightFlowsWorkbenchExtra.js";
import { runWorkbenchMultiWindowFlows } from "./PlaywrightFlowsWorkbenchMultiWindow.js";
import {
  closeElectronCleanly,
  type FlowCheckResult,
  type SuiteGroup,
  type UiFlowContext,
} from "./PlaywrightUiHarness.js";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");

const ALL_SUITES: readonly SuiteGroup[] = [
  "core",
  "space",
  "editors",
  "chat",
  "deep",
  "deep_editors",
  "deep_shell",
  "git_and_files",
  "agent_collab_ui",
  "resilience_and_a11y",
  "deep_runtime",
  "workbench_multi_window",
  "platform",
  "recovery",
  "visual",
];

interface TelemetryBuckets {
  consoleErrors: string[];
  pageErrors: string[];
  failedMediaRequests: Array<{ url: string; status: number }>;
  cspViolations: number;
}

function parseRequestedSuites(raw: string | undefined): SuiteGroup[] {
  if (!raw || raw.trim() === "" || raw.trim().toLowerCase() === "all") {
    return [...ALL_SUITES];
  }
  const tokens = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const out: SuiteGroup[] = [];
  for (const tok of tokens) {
    if ((ALL_SUITES as readonly string[]).includes(tok)) {
      if (!out.includes(tok as SuiteGroup)) out.push(tok as SuiteGroup);
    } else {
      throw new Error(`Unknown --suite value "${tok}". Expected one of: all, ${ALL_SUITES.join(", ")}`);
    }
  }
  return out;
}

function buildMarkdownReport(params: {
  startedAt: string;
  durationMs: number;
  suites: SuiteGroup[];
  results: FlowCheckResult[];
  telemetry: TelemetryBuckets;
  outDir: string;
}): string {
  const passed = params.results.filter((r) => r.passed).length;
  const failed = params.results.length - passed;
  const lines = [
    "# Veloom L2 Playwright 真实用户全场景自动化验收报告",
    "",
    `- 执行时间：${params.startedAt}`,
    `- 执行分组：${params.suites.map((s) => `\`${s}\``).join(" · ")}`,
    `- 总耗时：${(params.durationMs / 1000).toFixed(1)}s`,
    `- 流程通过率：**${passed}/${params.results.length}**（失败 ${failed}）`,
    `- 全局遥测：Console Error ${params.telemetry.consoleErrors.length} 条 · Page Error ${params.telemetry.pageErrors.length} 条 · 资源 4xx/5xx ${params.telemetry.failedMediaRequests.length} 条 · CSP 违规 ${params.telemetry.cspViolations} 条`,
    `- 证据目录：\`${params.outDir}\``,
    "",
    "| 分组 | 编号 | 流程 | 状态 | 耗时 | 详情 |",
    "| --- | --- | --- | --- | --- | --- |",
    ...params.results.map(
      (r) =>
        `| \`${r.suite}\` | \`${r.id}\` | ${r.title} | ${r.passed ? "PASS" : "FAIL"} | ${r.durationMs}ms | ${r.detail.replace(/\|/g, "\\|").slice(0, 140)} |`
    ),
  ];
  if (params.telemetry.consoleErrors.length > 0) {
    lines.push("", "## Console Errors", ...params.telemetry.consoleErrors.slice(0, 20).map((e) => `- ${e}`));
  }
  if (params.telemetry.pageErrors.length > 0) {
    lines.push(
      "",
      "## Uncaught Page Errors",
      ...params.telemetry.pageErrors.slice(0, 20).map((e) => `- ${e}`)
    );
  }
  if (params.telemetry.failedMediaRequests.length > 0) {
    lines.push(
      "",
      "## Failed Media/Protocol Responses",
      ...params.telemetry.failedMediaRequests.slice(0, 20).map((r) => `- [${r.status}] ${r.url}`)
    );
  }
  return `${lines.join("\n")}\n`;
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
  const suites = parseRequestedSuites(getArg("--suite"));
  const outDir = resolve(getArg("--out") ?? (await mkdtemp(join(tmpdir(), "veloom-l2-report-"))));
  await mkdir(outDir, { recursive: true });

  const originalShowcaseDir = resolve(getArg("--showcase") ?? join(repoRoot, "examples", "showcase"));
  if (!existsSync(join(originalShowcaseDir, "00-从这里开始学习.md"))) {
    await generateShowcaseProject(originalShowcaseDir);
  }

  // Create writable isolated temp copies of BOTH showcase and boundary fixtures so real CRUD & Office saves
  // never pollute the repository or ~/Documents/Veloom!
  const scratchRoot = realpathSync(await mkdtemp(join(tmpdir(), "veloom-l2-workspaces-")));
  const showcaseDir = join(scratchRoot, "云帆科技-2026年度复盘与新品发布");
  const boundaryDir = join(scratchRoot, "外置边界测试夹");
  await cp(originalShowcaseDir, showcaseDir, { recursive: true });
  await generateBoundaryFixtures(boundaryDir);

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
  const results: FlowCheckResult[] = [];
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
    page.setDefaultTimeout(12_000);
    await page.setViewportSize({ width: 1360, height: 860 });

    page.on("console", (msg) => {
      if (msg.type() === "error") {
        telemetry.consoleErrors.push(msg.text().slice(0, 320));
      }
    });
    page.on("pageerror", (err) => {
      const summary = `${err.message} | ${(err.stack ?? "").split("\n").slice(0, 4).join(" <- ")}`.slice(
        0,
        400
      );
      telemetry.pageErrors.push(summary);
      console.error("[L2 PAGEERROR]", summary);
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

    const ctx: UiFlowContext = {
      app,
      page,
      showcaseDir,
      originalShowcaseDir,
      boundaryDir,
      userDataDir,
      outDir,
      electronBin,
      repoRoot,
      state: {
        projectId: "",
        secondProjectId: "",
        zipBackupPath: "",
        vbackupPath: "",
        projectBackupPath: "",
      },
      captureScreenshot,
    };

    const runners: Record<SuiteGroup, () => Promise<FlowCheckResult[]>> = {
      core: () => runCoreShellFlows(ctx),
      space: () => runSpaceFilesFlows(ctx),
      editors: () => runOfficeEditorsFlows(ctx),
      deep: () => runDeepInteractionFlows(ctx),
      deep_editors: () => runDeepEditorFlows(ctx),
      deep_shell: () => runDeepShellFlows(ctx),
      git_and_files: () => runGitAndFilesFlows(ctx),
      agent_collab_ui: () => runAgentAndSettingsFlows(ctx),
      resilience_and_a11y: () => runResilienceAndA11yFlows(ctx),
      deep_runtime: () => runDeepRuntimeFlows(ctx),
      workbench_multi_window: async () => [
        ...(await runWorkbenchMultiWindowFlows(ctx)),
        ...(await runWorkbenchExtraFlows(ctx)),
      ],
      chat: () => runChatWorkbenchFlows(ctx),
      platform: () => runPluginsAndSecurityFlows(ctx),
      recovery: () => runBackupRecoveryFlows(ctx),
      visual: () => runVisualConsistencyFlows(ctx),
    };

    for (const suite of suites) {
      const suiteResults = await runners[suite]();
      results.push(...suiteResults);
    }

    telemetry.cspViolations = await page
      .evaluate(() => (window as unknown as { __vlCspCount?: number }).__vlCspCount ?? 0)
      .catch(() => 0);
  } finally {
    await closeElectronCleanly(app);
    await moveToSystemTrash(userDataDir).catch(() => {});
    await moveToSystemTrash(scratchRoot).catch(() => {});
  }

  const durationMs = Date.now() - t0;
  const reportMd = buildMarkdownReport({ startedAt, durationMs, suites, results, telemetry, outDir });
  const reportPath = join(outDir, "L2Report.md");
  await writeFile(reportPath, reportMd, "utf8");
  await writeFile(
    join(outDir, "L2Report.json"),
    JSON.stringify({ startedAt, durationMs, suites, results, telemetry }, null, 2),
    "utf8"
  );

  const failedFlows = results.filter((r) => !r.passed);
  const ok =
    failedFlows.length === 0 &&
    telemetry.pageErrors.length === 0 &&
    telemetry.cspViolations === 0 &&
    telemetry.consoleErrors.length === 0 &&
    telemetry.failedMediaRequests.length === 0;
  console.log(
    JSON.stringify(
      {
        status: ok ? "ok" : "failed",
        suites,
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
        failedFlows: failedFlows.map((f) => ({
          id: f.id,
          suite: f.suite,
          detail: f.detail,
          screenshot: f.screenshot,
        })),
      },
      null,
      2
    )
  );
  if (!ok) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
