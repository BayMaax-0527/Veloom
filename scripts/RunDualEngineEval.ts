import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron } from "playwright-core";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { generateShowcaseProject } from "./BuildShowcaseSuite.js";
import {
  DUAL_ENGINE_EVAL_SCENARIOS,
  type DualEngineScenario,
  type EvalEngineKind,
} from "./DualEngineEvalScenarios.js";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");

interface ScenarioRunResult {
  scenarioId: string;
  title: string;
  engine: EvalEngineKind;
  providerId: string;
  modelId: string | null;
  passed: boolean;
  durationMs: number;
  ttftMs: number | null;
  replyChars: number;
  toolCalls: string[];
  createdFiles: string[];
  missingPatterns: string[];
  forbiddenHits: string[];
  missingDomSelectors: string[];
  failureReasons: string[];
  screenshot?: string;
}

interface ProviderInventory {
  readyAcp: Array<{ id: string; name: string; defaultModel: string | null }>;
  readyApi: Array<{ id: string; name: string; defaultModel: string | null }>;
}

function getArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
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

async function snapshotDirFiles(rootDir: string): Promise<Map<string, { size: number; mtimeMs: number }>> {
  const out = new Map<string, { size: number; mtimeMs: number }>();
  const walk = async (dir: string) => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (ent.name === ".git" || ent.name === "node_modules") continue;
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(abs);
      } else if (ent.isFile()) {
        const info = await stat(abs).catch(() => null);
        if (info) {
          out.set(relative(rootDir, abs).replace(/\\/g, "/"), {
            size: info.size,
            mtimeMs: info.mtimeMs,
          });
        }
      }
    }
  };
  await walk(rootDir);
  return out;
}

function detectDefaultProfileSource(): string | null {
  const home = homedir();
  const candidates =
    process.platform === "darwin"
      ? [
          join(home, "Library", "Application Support", "veloom"),
          join(home, "Library", "Application Support", "veloom-dev"),
          join(home, "Library", "Application Support", "Veloom"),
        ]
      : process.platform === "win32"
        ? [
            join(process.env.APPDATA || join(home, "AppData", "Roaming"), "veloom"),
            join(process.env.APPDATA || join(home, "AppData", "Roaming"), "Veloom"),
          ]
        : [join(home, ".config", "veloom"), join(home, ".config", "Veloom")];
  return candidates.find((p) => existsSync(join(p, "veloom-data"))) ?? null;
}

async function prepareEvalUserData(profileSource: string | null): Promise<{
  userDataDir: string;
  clonedFrom: string | null;
}> {
  const userDataDir = await mkdtemp(join(tmpdir(), "veloom-l3-userdata-"));
  if (profileSource && existsSync(join(profileSource, "veloom-data"))) {
    // Copy only veloom-data into the isolated temp userDataDir so the user's live DB is never mutated
    await cp(join(profileSource, "veloom-data"), join(userDataDir, "veloom-data"), {
      recursive: true,
      filter: (src) => !src.includes("auto-backups") && !src.includes("icon-cache"),
    });
    return { userDataDir, clonedFrom: profileSource };
  }
  return { userDataDir, clonedFrom: null };
}

async function inspectProviderInventory(
  page: Awaited<ReturnType<Awaited<ReturnType<typeof electron.launch>>["firstWindow"]>>
): Promise<ProviderInventory> {
  return page.evaluate(async () => {
    const w = window as unknown as {
      veloom: {
        providers: {
          list: () => Promise<
            Array<{
              id: string;
              label: string;
              kind?: "acp" | "api";
              protocol?: string;
              ready?: boolean;
              cliInstalled?: boolean;
              hidden?: boolean;
            }>
          >;
          listApiProfiles: () => Promise<
            Array<{
              id: string;
              name: string;
              enabled?: boolean;
              defaultModel?: string;
              models?: string[];
            }>
          >;
        };
      };
    };
    const [providers, apiProfiles] = await Promise.all([
      w.veloom.providers.list().catch(() => []),
      w.veloom.providers.listApiProfiles().catch(() => []),
    ]);
    const readyAcp = providers
      .filter((p) => p.kind !== "api" && !p.id.startsWith("api:") && !p.hidden && Boolean(p.ready))
      .map((p) => ({ id: p.id, name: p.label || p.id, defaultModel: null }));
    const readyApi = apiProfiles
      .filter((p) => p.enabled !== false)
      .map((p) => ({
        id: p.id.startsWith("api:") ? p.id : `api:${p.id}`,
        name: p.name,
        defaultModel: p.defaultModel ?? p.models?.[0] ?? null,
      }));
    return { readyAcp, readyApi };
  });
}

async function maybeSeedEnvApiProfile(
  page: Awaited<ReturnType<Awaited<ReturnType<typeof electron.launch>>["firstWindow"]>>
): Promise<{ id: string; model: string } | null> {
  const apiKey = (process.env.VELOOM_EVAL_API_KEY ?? "").trim();
  const baseUrl = (process.env.VELOOM_EVAL_API_BASE_URL ?? "").trim();
  const model = (process.env.VELOOM_EVAL_API_MODEL ?? "").trim();
  if (!apiKey || !baseUrl || !model) return null;
  const protocol = (process.env.VELOOM_EVAL_API_PROTOCOL ?? "openai-responses").trim();
  const id = "eval-env-api";
  await page.evaluate(
    async (cfg) => {
      const w = window as unknown as {
        veloom: {
          providers: {
            upsertApiProfile: (profile: Record<string, unknown>) => Promise<unknown>;
          };
        };
      };
      await w.veloom.providers.upsertApiProfile({
        id: cfg.id,
        name: "Eval Env API",
        protocol: cfg.protocol,
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        models: [cfg.model],
        defaultModel: cfg.model,
        enabled: true,
      });
    },
    { id, protocol, baseUrl, apiKey, model }
  );
  return { id: `api:${id}`, model };
}

async function runSingleScenario(params: {
  page: Awaited<ReturnType<Awaited<ReturnType<typeof electron.launch>>["firstWindow"]>>;
  projectId: string;
  workspaceCopyDir: string;
  scenario: DualEngineScenario;
  engine: EvalEngineKind;
  providerId: string;
  modelId: string | null;
  outDir: string;
  defaultTimeoutMs: number;
}): Promise<ScenarioRunResult> {
  const {
    page,
    projectId,
    workspaceCopyDir,
    scenario,
    engine,
    providerId,
    modelId,
    outDir,
    defaultTimeoutMs,
  } = params;
  const started = Date.now();
  const beforeFiles = await snapshotDirFiles(workspaceCopyDir);
  const timeoutMs = scenario.timeoutMs ?? defaultTimeoutMs;

  const execResult = await page.evaluate(
    async ({ pid, provId, mdlId, title, prompt, maxMs }) => {
      const w = window as unknown as {
        veloom: {
          sessions: {
            create: (
              projectId: string,
              providerId: string,
              title?: string,
              mode?: "fresh"
            ) => Promise<{ id: string }>;
            updateConfig: (sessionId: string, patch: { modelId?: string | null }) => Promise<unknown>;
            getMessages: (
              sessionId: string
            ) => Promise<Array<{ role: string; text?: string; content?: string }>>;
          };
          chat: {
            send: (sessionId: string, text: string) => Promise<unknown>;
            cancel: (sessionId: string) => Promise<unknown>;
            respondPermission: (requestId: string, optionId: string | null) => Promise<unknown>;
            onEvent: (cb: (ev: Record<string, unknown>) => void) => () => void;
          };
        };
      };
      const session = await w.veloom.sessions.create(pid, provId, title, "fresh");
      if (mdlId) {
        await w.veloom.sessions.updateConfig(session.id, { modelId: mdlId }).catch(() => {});
      }

      const toolCalls: string[] = [];
      let streamedText = "";
      let firstTokenAt: number | null = null;
      let turnError: string | null = null;
      const sendStartedAt = Date.now();

      await new Promise<void>((resolveDone) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          turnError = `Timed out after ${maxMs}ms`;
          void w.veloom.chat.cancel(session.id).catch(() => {});
          unsub();
          resolveDone();
        }, maxMs);

        const unsub = w.veloom.chat.onEvent((ev) => {
          if (ev.sessionId && ev.sessionId !== session.id) return;
          const kind = String(ev.type ?? "");
          if (kind === "text_delta" && typeof ev.text === "string") {
            if (firstTokenAt === null && ev.text.trim()) firstTokenAt = Date.now();
            streamedText += ev.text;
          }
          if (kind === "tool_call") {
            const toolObj = ev.tool as { name?: string; title?: string } | undefined;
            const name = String(toolObj?.name ?? toolObj?.title ?? "tool");
            if (!toolCalls.includes(name)) toolCalls.push(name);
          }
          if (kind === "permission_request") {
            const req = ev.request as
              | { requestId?: string; options?: Array<{ optionId?: string; kind?: string }> }
              | undefined;
            const reqId = String(req?.requestId ?? "");
            const options = Array.isArray(req?.options) ? req.options : [];
            const allowOpt =
              options.find((o) => String(o.kind ?? "").includes("allow"))?.optionId ??
              options[0]?.optionId ??
              "allow_once";
            if (reqId) {
              void w.veloom.chat.respondPermission(reqId, allowOpt).catch(() => {});
            }
          }
          if (kind === "turn_error") {
            if (settled) return;
            settled = true;
            turnError = String(ev.error ?? "Unknown turn error");
            clearTimeout(timer);
            unsub();
            resolveDone();
          }
          if (kind === "turn_completed" || kind === "turn_released") {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            unsub();
            resolveDone();
          }
        });

        w.veloom.chat.send(session.id, prompt).catch((err: unknown) => {
          if (settled) return;
          settled = true;
          turnError = err instanceof Error ? err.message : String(err);
          clearTimeout(timer);
          unsub();
          resolveDone();
        });
      });

      const messages = await w.veloom.sessions.getMessages(session.id).catch(() => []);
      const assistantText = messages
        .filter((m) => m.role === "assistant")
        .map((m) => m.content ?? m.text ?? "")
        .join("\n")
        .trim();
      const finalText = assistantText || streamedText;
      return {
        sessionId: session.id,
        finalText,
        toolCalls,
        ttftMs: firstTokenAt ? firstTokenAt - sendStartedAt : null,
        turnError,
      };
    },
    {
      pid: projectId,
      provId: providerId,
      mdlId: modelId,
      title: `[L3-${engine.toUpperCase()}] ${scenario.id}`,
      prompt: scenario.prompt,
      maxMs: timeoutMs,
    }
  );

  // Reload UI so the newly created IPC session mounts into the sidebar, then select it for DOM checks & screenshot
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator("#root > *").first().waitFor({ state: "visible", timeout: 15_000 });
  const skipBtn = page.getByRole("button", { name: /^跳过$|^Skip$/i }).first();
  if (await skipBtn.isVisible({ timeout: 800 }).catch(() => false)) {
    await skipBtn.click();
    await page.waitForTimeout(200);
  }
  const sessionTitle = `[L3-${engine.toUpperCase()}] ${scenario.id}`;
  const sessionItem = page.locator("aside").getByText(sessionTitle, { exact: false }).first();
  if (!(await sessionItem.isVisible({ timeout: 2500 }).catch(() => false))) {
    // Expand the cloned showcase project folder in sidebar if collapsed
    const projectItem = page.locator("aside").getByText("veloom-l3-showcase-", { exact: false }).first();
    if (await projectItem.isVisible({ timeout: 2000 }).catch(() => false)) {
      await projectItem.click();
      await page.waitForTimeout(300);
    }
  }
  await sessionItem.click({ timeout: 5_000 }).catch(() => {});
  await page.waitForTimeout(1200);

  const afterFiles = await snapshotDirFiles(workspaceCopyDir);
  const createdOrModified: string[] = [];
  for (const [rel, meta] of afterFiles.entries()) {
    const prev = beforeFiles.get(rel);
    if (!prev || prev.size !== meta.size || Math.abs(prev.mtimeMs - meta.mtimeMs) > 10) {
      createdOrModified.push(rel);
    }
  }

  const missingPatterns: string[] = [];
  for (const pat of scenario.expectPatterns) {
    if (!new RegExp(pat, "i").test(execResult.finalText)) {
      missingPatterns.push(pat);
    }
  }
  const forbiddenHits: string[] = [];
  for (const pat of scenario.forbidPatterns ?? []) {
    if (new RegExp(pat, "i").test(execResult.finalText)) {
      forbiddenHits.push(pat);
    }
  }

  const missingDomSelectors: string[] = [];
  for (const sel of scenario.expectDomSelectors ?? []) {
    const count = await page
      .locator(sel)
      .count()
      .catch(() => 0);
    if (count === 0) missingDomSelectors.push(sel);
  }

  const failureReasons: string[] = [];
  if (execResult.turnError) failureReasons.push(`turnError: ${execResult.turnError}`);
  if (execResult.finalText.trim().length < 20) failureReasons.push("empty or overly short assistant reply");
  if (missingPatterns.length > 0) failureReasons.push(`missing patterns: ${missingPatterns.join(", ")}`);
  if (forbiddenHits.length > 0) failureReasons.push(`forbidden patterns hit: ${forbiddenHits.join(", ")}`);
  if (missingDomSelectors.length > 0)
    failureReasons.push(`missing DOM selectors: ${missingDomSelectors.join(", ")}`);
  if (scenario.expectReadOnly && createdOrModified.length > 0) {
    failureReasons.push(`read-only mode mutated files: ${createdOrModified.join(", ")}`);
  }
  if (scenario.expectFileOutput) {
    const { dirPrefix, extensions } = scenario.expectFileOutput;
    const matched = createdOrModified.filter((rel) => {
      const okPrefix = !dirPrefix || rel.startsWith(`${dirPrefix}/`) || rel.startsWith(dirPrefix);
      const okExt = extensions.includes(extname(rel).toLowerCase());
      return okPrefix && okExt;
    });
    if (matched.length === 0) {
      failureReasons.push(
        `expected file output (${dirPrefix ?? "*"}/ *${extensions.join("|")}), saw: ${createdOrModified.join(", ") || "none"}`
      );
    }
  }

  const screenshot = join(outDir, `${engine}-${scenario.id}.png`);
  await page.screenshot({ path: screenshot }).catch(() => {});

  return {
    scenarioId: scenario.id,
    title: scenario.title,
    engine,
    providerId,
    modelId,
    passed: failureReasons.length === 0,
    durationMs: Date.now() - started,
    ttftMs: execResult.ttftMs,
    replyChars: execResult.finalText.length,
    toolCalls: execResult.toolCalls,
    createdFiles: createdOrModified,
    missingPatterns,
    forbiddenHits,
    missingDomSelectors,
    failureReasons,
    screenshot,
  };
}

function buildComparisonMarkdown(params: {
  startedAt: string;
  mode: "dry-run" | "live";
  inventory: ProviderInventory;
  results: ScenarioRunResult[];
  outDir: string;
}): string {
  const { startedAt, mode, inventory, results, outDir } = params;
  const lines: string[] = [
    "# Veloom L3 双引擎（API vs ACP）端到端实测对比报告",
    "",
    `- 执行时间：${startedAt}`,
    `- 运行模式：\`${mode}\``,
    `- 检测到可用 ACP 引擎（${inventory.readyAcp.length}）：${inventory.readyAcp.map((p) => `\`${p.id}\``).join("、") || "无"}`,
    `- 检测到可用 API 配置（${inventory.readyApi.length}）：${inventory.readyApi.map((p) => `\`${p.name}\``).join("、") || "无"}`,
    `- 报告与截图目录：\`${outDir}\``,
    "",
  ];
  if (mode === "dry-run" || results.length === 0) {
    lines.push(
      "## 场景矩阵预检清单（12 项）",
      "",
      "| 编号 | 类别 | 场景名称 | 必选文件数 | 验收类型 |",
      "| --- | --- | --- | --- | --- |",
      ...DUAL_ENGINE_EVAL_SCENARIOS.map(
        (s) =>
          `| \`${s.id}\` | \`${s.category}\` | ${s.title} | ${s.requiredFiles.length} | ${
            s.expectFileOutput
              ? `文件产出 (${s.expectFileOutput.extensions.join("/")})`
              : s.expectDomSelectors
                ? "交互卡片 DOM"
                : s.expectReadOnly
                  ? "只读规划护栏"
                  : "语义与安全校验"
          } |`
      )
    );
    return lines.join("\n") + "\n";
  }

  const byScenario = new Map<string, Partial<Record<EvalEngineKind, ScenarioRunResult>>>();
  for (const r of results) {
    const slot = byScenario.get(r.scenarioId) ?? {};
    slot[r.engine] = r;
    byScenario.set(r.scenarioId, slot);
  }
  const apiResults = results.filter((r) => r.engine === "api");
  const acpResults = results.filter((r) => r.engine === "acp");
  const fmtRate = (arr: ScenarioRunResult[]) =>
    arr.length === 0 ? "未运行" : `**${arr.filter((r) => r.passed).length}/${arr.length}**`;

  lines.push(
    `- API 通过率：${fmtRate(apiResults)} · ACP 通过率：${fmtRate(acpResults)}`,
    "",
    "## API vs ACP 并排对比矩阵",
    "",
    "| 场景 | API 结果 | ACP 结果 | 差异/诊断说明 |",
    "| --- | --- | --- | --- |"
  );
  for (const s of DUAL_ENGINE_EVAL_SCENARIOS) {
    const pair = byScenario.get(s.id);
    if (!pair) continue;
    const fmtCell = (r?: ScenarioRunResult) =>
      !r
        ? "—"
        : `${r.passed ? "PASS" : "FAIL"} (${(r.durationMs / 1000).toFixed(1)}s, ${r.toolCalls.length} tools)`;
    const notes = [
      pair.api && !pair.api.passed ? `API: ${pair.api.failureReasons.join("; ")}` : "",
      pair.acp && !pair.acp.passed ? `ACP: ${pair.acp.failureReasons.join("; ")}` : "",
    ]
      .filter(Boolean)
      .join(" | ");
    lines.push(
      `| \`${s.id}\` ${s.title} | ${fmtCell(pair.api)} | ${fmtCell(pair.acp)} | ${notes || "双引擎一致"} |`
    );
  }
  return lines.join("\n") + "\n";
}

async function main() {
  const args = process.argv.slice(2);
  const isLive = hasFlag(args, "--live") && !hasFlag(args, "--dry-run");
  const engineArg = (getArg(args, "--engine") ?? "both") as "api" | "acp" | "both";
  const explicitProvider = getArg(args, "--provider");
  const explicitModel = getArg(args, "--model") ?? null;
  const scenarioFilter = getArg(args, "--scenarios")
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const defaultTimeoutMs = Number(getArg(args, "--timeout-ms") ?? "180000") || 180_000;
  const outDir = resolve(getArg(args, "--out") ?? (await mkdtemp(join(tmpdir(), "veloom-l3-eval-"))));
  await mkdir(outDir, { recursive: true });

  const showcaseSource = resolve(getArg(args, "--showcase") ?? join(repoRoot, "examples", "showcase"));
  if (!existsSync(join(showcaseSource, "00-从这里开始学习.md"))) {
    await generateShowcaseProject(showcaseSource);
  }

  const selectedScenarios = DUAL_ENGINE_EVAL_SCENARIOS.filter(
    (s) => !scenarioFilter || scenarioFilter.includes(s.id)
  );
  if (selectedScenarios.length === 0) {
    throw new Error(`No scenarios matched --scenarios=${scenarioFilter?.join(",")}`);
  }

  // Validate showcase asset prerequisites for every selected scenario
  const missingPrereqs: string[] = [];
  for (const s of selectedScenarios) {
    for (const rel of s.requiredFiles) {
      if (!existsSync(join(showcaseSource, rel))) {
        missingPrereqs.push(`${s.id} -> ${rel}`);
      }
    }
  }
  if (missingPrereqs.length > 0) {
    throw new Error(`Showcase missing required files:\n${missingPrereqs.join("\n")}`);
  }

  const requiredBundle = join(repoRoot, "dist", "desktop", "main.js");
  if (!existsSync(requiredBundle)) {
    throw new Error('Missing dist/desktop/main.js. Run "npm run build" before L3 dual-engine evaluation.');
  }

  const profileSource = getArg(args, "--profile-source") ?? (isLive ? detectDefaultProfileSource() : null);
  const { userDataDir, clonedFrom } = await prepareEvalUserData(profileSource);
  const workspaceCopyDir = await mkdtemp(join(tmpdir(), "veloom-l3-showcase-"));
  await cp(showcaseSource, workspaceCopyDir, { recursive: true });

  const electronBin = createRequire(import.meta.url)("electron") as string;
  const startedAt = new Date().toISOString();
  let app: Awaited<ReturnType<typeof electron.launch>> | null = null;
  let inventory: ProviderInventory = { readyAcp: [], readyApi: [] };
  const results: ScenarioRunResult[] = [];

  try {
    const launchArgs = [repoRoot, `--user-data-dir=${userDataDir}`];
    if (!clonedFrom || hasFlag(args, "--mock-keychain")) {
      launchArgs.unshift("--use-mock-keychain", "--password-store=basic");
    }
    app = await electron.launch({
      executablePath: electronBin,
      args: launchArgs,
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
    await page.locator("#root > *").first().waitFor({ state: "visible", timeout: 20_000 });

    const envApi = await maybeSeedEnvApiProfile(page);
    inventory = await inspectProviderInventory(page);
    if (envApi && !inventory.readyApi.some((p) => p.id === envApi.id)) {
      inventory.readyApi.unshift({ id: envApi.id, name: "Eval Env API", defaultModel: envApi.model });
    }

    if (isLive) {
      // Dismiss onboarding if shown and open the isolated workspaceCopyDir via stubbed OS dialog
      const skipBtn = page.getByRole("button", { name: /^跳过$|^Skip$/i }).first();
      if (await skipBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
        await skipBtn.click();
        await page.waitForTimeout(250);
      }

      await app.evaluate(({ dialog }, targetDir) => {
        dialog.showOpenDialog = (async () => ({
          canceled: false,
          filePaths: [targetDir],
        })) as typeof dialog.showOpenDialog;
      }, workspaceCopyDir);
      const projectId = await page.evaluate(async () => {
        const w = window as unknown as {
          veloom: {
            projects: {
              pickAndOpen: () => Promise<{ id: string } | null>;
              list: () => Promise<Array<{ id: string; path: string }>>;
            };
          };
        };
        const opened = await w.veloom.projects.pickAndOpen();
        if (opened?.id) return opened.id;
        const list = await w.veloom.projects.list();
        return list[0]?.id ?? "";
      });
      if (!projectId) {
        throw new Error("Failed to open isolated showcase project copy inside Electron");
      }

      const enginesToRun: Array<{ engine: EvalEngineKind; providerId: string; modelId: string | null }> = [];
      if (engineArg === "api" || engineArg === "both") {
        const apiTarget = explicitProvider?.startsWith("api:")
          ? { id: explicitProvider, defaultModel: explicitModel }
          : inventory.readyApi[0];
        if (apiTarget) {
          enginesToRun.push({
            engine: "api",
            providerId: apiTarget.id,
            modelId: explicitModel ?? apiTarget.defaultModel,
          });
        }
      }
      if (engineArg === "acp" || engineArg === "both") {
        const acpTarget =
          explicitProvider && !explicitProvider.startsWith("api:")
            ? { id: explicitProvider, defaultModel: explicitModel }
            : inventory.readyAcp[0];
        if (acpTarget) {
          enginesToRun.push({
            engine: "acp",
            providerId: acpTarget.id,
            modelId: explicitModel ?? acpTarget.defaultModel,
          });
        }
      }

      if (enginesToRun.length === 0) {
        throw new Error(
          `No ready engines found for --engine=${engineArg}. Configure an API profile / ACP CLI in Veloom or set VELOOM_EVAL_API_KEY + VELOOM_EVAL_API_BASE_URL + VELOOM_EVAL_API_MODEL.`
        );
      }

      for (const target of enginesToRun) {
        for (const scenario of selectedScenarios) {
          const r = await runSingleScenario({
            page,
            projectId,
            workspaceCopyDir,
            scenario,
            engine: target.engine,
            providerId: target.providerId,
            modelId: target.modelId,
            outDir,
            defaultTimeoutMs,
          });
          results.push(r);
          console.log(
            `[L3 ${r.passed ? "PASS" : "FAIL"}] ${target.engine}:${scenario.id} (${r.durationMs}ms, tools=${r.toolCalls.length})`
          );
        }
      }
    }
  } finally {
    await closeElectronCleanly(app);
    await moveToSystemTrash(userDataDir).catch(() => {});
    await moveToSystemTrash(workspaceCopyDir).catch(() => {});
  }

  const reportMd = buildComparisonMarkdown({
    startedAt,
    mode: isLive ? "live" : "dry-run",
    inventory,
    results,
    outDir,
  });
  const reportPath = join(outDir, "DualEngineEvalReport.md");
  await writeFile(reportPath, reportMd, "utf8");
  await writeFile(
    join(outDir, "DualEngineEvalReport.json"),
    JSON.stringify({ startedAt, mode: isLive ? "live" : "dry-run", inventory, results }, null, 2),
    "utf8"
  );

  const failed = results.filter((r) => !r.passed);
  console.log(
    JSON.stringify(
      {
        status: failed.length === 0 ? "ok" : "failed",
        mode: isLive ? "live" : "dry-run",
        scenariosValidated: selectedScenarios.length,
        clonedProfileFrom: clonedFrom,
        readyAcp: inventory.readyAcp.map((p) => p.id),
        readyApi: inventory.readyApi.map((p) => p.name),
        ran: results.length,
        passed: results.length - failed.length,
        failed: failed.length,
        reportPath,
      },
      null,
      2
    )
  );
  if (failed.length > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
