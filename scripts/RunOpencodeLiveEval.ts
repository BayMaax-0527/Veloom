import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron } from "playwright-core";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { generateShowcaseProject } from "./BuildShowcaseSuite.js";
import {
  OPENCODE_LIVE_SCENARIOS,
  type LiveEvalRound,
  type OpencodeLiveScenario,
} from "./OpencodeLiveScenarios.js";
import {
  runEditRetryLiveTurn,
  runOneTurnInBrowser,
  runQueueDrainLiveScenario,
} from "./OpencodeLiveScenarioHelpers.js";
import { closeElectronCleanly } from "./PlaywrightUiHarness.js";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");

interface LiveScenarioResult {
  id: string;
  round: LiveEvalRound;
  title: string;
  modelId: string;
  passed: boolean;
  durationMs: number;
  ttftMs: number | null;
  replyChars: number;
  toolCalls: string[];
  createdFiles: string[];
  failureReasons: string[];
  replyPreview: string;
  screenshot?: string;
}

function getArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

async function snapshotDirFiles(rootDir: string): Promise<Map<string, { size: number; mtimeMs: number }>> {
  const out = new Map<string, { size: number; mtimeMs: number }>();
  const walk = async (dir: string) => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (ent.name === ".git" || ent.name === "node_modules") continue;
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) await walk(abs);
      else if (ent.isFile()) {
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

function resolveRequestedOpencodeModel(
  requested: string,
  available: Array<{ id: string; label?: string }>
): { modelId: string; matchedExact: boolean; availableSample: string[] } {
  const sample = available.map((m) => m.id).slice(0, 15);
  const reqLower = requested.trim().toLowerCase();
  const byExact = available.find(
    (m) =>
      m.id.toLowerCase() === reqLower ||
      m.id.toLowerCase().endsWith(`/${reqLower}`) ||
      (m.label ?? "").toLowerCase().includes(reqLower)
  );
  if (byExact) return { modelId: byExact.id, matchedExact: true, availableSample: sample };

  // Fallback priority for deepseek-4.1-flash1214 -> opencode/deepseek-v4.1-flash-free -> opencode-go/deepseek-v4.1-flash
  const priorityRes = [
    /deepseek.*4\.1.*flash.*1214/i,
    /^opencode\/deepseek-v4\.1-flash-free$/i,
    /^opencode-go\/deepseek-v4\.1-flash$/i,
    /deepseek.*4\.1.*flash/i,
    /deepseek.*flash/i,
  ];
  for (const re of priorityRes) {
    const hit = available.find((m) => re.test(m.id) || re.test(m.label ?? ""));
    if (hit) return { modelId: hit.id, matchedExact: false, availableSample: sample };
  }
  return {
    modelId: requested.includes("/") ? requested : "opencode/deepseek-v4.1-flash-free",
    matchedExact: false,
    availableSample: sample,
  };
}

async function runLiveScenario(params: {
  page: Awaited<ReturnType<Awaited<ReturnType<typeof electron.launch>>["firstWindow"]>>;
  projectId: string;
  workspaceCopyDir: string;
  modelId: string;
  scenario: OpencodeLiveScenario;
  outDir: string;
}): Promise<LiveScenarioResult> {
  const { page, projectId, workspaceCopyDir, modelId, scenario, outDir } = params;
  const started = Date.now();
  const beforeFiles = await snapshotDirFiles(workspaceCopyDir);
  const timeoutMs = scenario.timeoutMs ?? 150_000;
  const sessionTitle = `[LIVE-R${scenario.round}] ${scenario.id}`;

  const sessionId = await page.evaluate(
    async ({ pid, mdl, title }) => {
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
          };
        };
      };
      const sess = await w.veloom.sessions.create(pid, "opencode", title, "fresh");
      await w.veloom.sessions.updateConfig(sess.id, { modelId: mdl });
      return sess.id;
    },
    { pid: projectId, mdl: modelId, title: sessionTitle }
  );

  const allTools: string[] = [];
  let finalReply = "";
  let firstTtft: number | null = null;
  const failureReasons: string[] = [];
  let focusSessionTitle = sessionTitle;

  const mergeTools = (tools: string[]) => {
    for (const t of tools) {
      if (!allTools.includes(t)) allTools.push(t);
    }
  };

  if (scenario.kind === "single_turn") {
    const r = await runOneTurnInBrowser(page, { sessionId, prompt: scenario.prompt, timeoutMs });
    mergeTools(r.toolCalls);
    firstTtft = r.ttftMs;
    finalReply = r.finalText;
    if (r.turnError) failureReasons.push(`turnError: ${r.turnError}`);
    // Clear any armed continuous /goal loop once Turn 1 completes so GoalDriver doesn't spawn extra turns during screenshot/reload.
    if (scenario.prompt.trim().startsWith("/goal")) {
      await page
        .evaluate(async (sid: string) => {
          const w = window as unknown as {
            veloom?: { agent?: { clearGoal?: (s: string) => Promise<unknown> } };
          };
          await w.veloom?.agent?.clearGoal?.(sid).catch(() => {});
        }, sessionId)
        .catch(() => {});
    }
  } else if (scenario.kind === "multi_turn") {
    const r1 = await runOneTurnInBrowser(page, { sessionId, prompt: scenario.prompt, timeoutMs });
    mergeTools(r1.toolCalls);
    firstTtft = r1.ttftMs;
    if (r1.turnError) failureReasons.push(`turn1Error: ${r1.turnError}`);
    finalReply = r1.finalText;
    for (let i = 0; i < (scenario.followUpPrompts?.length ?? 0); i += 1) {
      const nextPrompt = scenario.followUpPrompts![i]!;
      const rn = await runOneTurnInBrowser(page, { sessionId, prompt: nextPrompt, timeoutMs });
      mergeTools(rn.toolCalls);
      if (rn.turnError) failureReasons.push(`turn${i + 2}Error: ${rn.turnError}`);
      finalReply = rn.finalText;
    }
  } else if (scenario.kind === "cancel_recover") {
    const r1 = await runOneTurnInBrowser(page, {
      sessionId,
      prompt: scenario.prompt,
      timeoutMs: 45_000,
      cancelAfterFirstDelta: true,
    });
    firstTtft = r1.ttftMs;
    if (!r1.canceledEarly && !r1.finalText) {
      failureReasons.push("initial turn produced no stream before cancel");
    }
    await page.waitForTimeout(600);
    const r2 = await runOneTurnInBrowser(page, {
      sessionId,
      prompt: scenario.recoveryPrompt ?? "请只回复：已恢复正常",
      timeoutMs,
    });
    mergeTools(r2.toolCalls);
    if (r2.turnError) failureReasons.push(`recoveryTurnError: ${r2.turnError}`);
    finalReply = r2.finalText;
  } else if (scenario.kind === "fork_and_sidechat") {
    const r1 = await runOneTurnInBrowser(page, { sessionId, prompt: scenario.prompt, timeoutMs });
    firstTtft = r1.ttftMs;
    if (r1.turnError) failureReasons.push(`parentTurnError: ${r1.turnError}`);

    // Fork from the first assistant message -> verify parent stays untouched while fork retains context!
    const forkInfo = await page.evaluate(
      async ({ sid, mdl }) => {
        const w = window as unknown as {
          veloom: {
            sessions: {
              getMessages: (s: string) => Promise<Array<{ id: string; role: string }>>;
              forkFromMessage: (s: string, msgId: string) => Promise<{ id: string; title?: string }>;
              updateConfig: (s: string, patch: { modelId?: string | null }) => Promise<unknown>;
            };
          };
        };
        const msgs = await w.veloom.sessions.getMessages(sid);
        const lastAssistant = [...msgs].reverse().find((m) => m.role === "assistant");
        if (!lastAssistant?.id) throw new Error("No assistant message found to fork from");
        const forked = await w.veloom.sessions.forkFromMessage(sid, lastAssistant.id);
        await w.veloom.sessions.updateConfig(forked.id, { modelId: mdl }).catch(() => {});
        return {
          forkedId: forked.id,
          forkedTitle: forked.title ?? "",
          parentCountBefore: msgs.length,
        };
      },
      { sid: sessionId, mdl: modelId }
    );

    const rFork = await runOneTurnInBrowser(page, {
      sessionId: forkInfo.forkedId,
      prompt: scenario.forkPrompt ?? "复述上一轮版本名称",
      timeoutMs,
    });
    mergeTools(rFork.toolCalls);
    if (rFork.turnError) failureReasons.push(`forkTurnError: ${rFork.turnError}`);
    if (forkInfo.forkedTitle) focusSessionTitle = forkInfo.forkedTitle;

    // Verify parent session message count did NOT grow when chatting on forked branch!
    const parentCountAfter = await page.evaluate(async (sid: string) => {
      const w = window as unknown as {
        veloom: { sessions: { getMessages: (s: string) => Promise<unknown[]> } };
      };
      return (await w.veloom.sessions.getMessages(sid)).length;
    }, sessionId);
    if (parentCountAfter !== forkInfo.parentCountBefore) {
      failureReasons.push(
        `fork mutated parent message count (${forkInfo.parentCountBefore} -> ${parentCountAfter})`
      );
    }

    // Run live Sidechat turn attached to parent session
    const sideRes = await page.evaluate(
      async ({ sid, prompt, maxMs }) => {
        const w = window as unknown as {
          veloom: {
            agent: {
              createSidechat: (input: {
                parentSessionId: string;
                title?: string;
              }) => Promise<{ ok?: boolean; thread?: { id: string }; error?: string }>;
              sendSidechatMessage: (
                sidechatId: string,
                text: string
              ) => Promise<{
                ok?: boolean;
                thread?: { messages?: Array<{ role: string; content: string }> };
                error?: string;
              }>;
              closeSidechat: (sidechatId: string) => Promise<unknown>;
              onSidechatEvent: (cb: (ev: Record<string, unknown>) => void) => () => void;
            };
          };
        };
        const created = await w.veloom.agent.createSidechat({
          parentSessionId: sid,
          title: "Live Sidechat",
        });
        const sidechatId = created?.thread?.id;
        if (!created?.ok || !sidechatId) {
          return { text: "", error: created?.error || "createSidechat returned no thread id" };
        }
        let text = "";
        let error: string | null = null;
        await new Promise<void>((resolveDone) => {
          let done = false;
          const timer = setTimeout(() => {
            if (done) return;
            done = true;
            error = `Sidechat timed out after ${maxMs}ms`;
            unsub();
            resolveDone();
          }, maxMs);
          const unsub = w.veloom.agent.onSidechatEvent((ev) => {
            if (ev.sidechatId && ev.sidechatId !== sidechatId) return;
            const kind = String(ev.type ?? "");
            if (kind === "text_delta" && typeof ev.text === "string") {
              text += ev.text;
            }
            if (kind === "message_error") {
              if (done) return;
              done = true;
              error = String(ev.error ?? "Sidechat error");
              clearTimeout(timer);
              unsub();
              resolveDone();
            }
            if (kind === "message_completed") {
              const msg = ev.message as { content?: string } | undefined;
              if (msg?.content) text = msg.content;
              if (done) return;
              done = true;
              clearTimeout(timer);
              unsub();
              resolveDone();
            }
          });
          w.veloom.agent
            .sendSidechatMessage(sidechatId, prompt)
            .then((res) => {
              if (done) return;
              if (res && res.ok === false) {
                error = res.error || "sendSidechatMessage failed";
              } else {
                const lastAssistant = [...(res?.thread?.messages ?? [])]
                  .reverse()
                  .find((m) => m.role === "assistant");
                if (lastAssistant?.content) text = lastAssistant.content;
              }
              done = true;
              clearTimeout(timer);
              unsub();
              resolveDone();
            })
            .catch((err: unknown) => {
              if (done) return;
              done = true;
              error = err instanceof Error ? err.message : String(err);
              clearTimeout(timer);
              unsub();
              resolveDone();
            });
        });
        await w.veloom.agent.closeSidechat(sidechatId).catch(() => {});
        return { text: text.trim(), error };
      },
      {
        sid: sessionId,
        prompt: scenario.sidechatPrompt ?? "只回复：[SIDECHAT-OK]",
        maxMs: Math.min(timeoutMs, 90_000),
      }
    );
    if (sideRes.error) failureReasons.push(`sidechatError: ${sideRes.error}`);
    finalReply = `${rFork.finalText}\n---SIDECHAT---\n${sideRes.text}`;
  } else if (scenario.kind === "queue_drain") {
    const r = await runQueueDrainLiveScenario(page, {
      sessionId,
      prompt: scenario.prompt,
      queuedFollowupPrompt: scenario.queuedFollowupPrompt ?? "只回复：[QUEUE-DRAIN-OK]",
      timeoutMs,
    });
    mergeTools(r.toolCalls);
    firstTtft = r.ttftMs;
    finalReply = r.finalText;
    if (r.turnError) failureReasons.push(`queueDrainError: ${r.turnError}`);
  } else if (scenario.kind === "edit_retry") {
    const r1 = await runOneTurnInBrowser(page, { sessionId, prompt: scenario.prompt, timeoutMs });
    firstTtft = r1.ttftMs;
    if (r1.turnError) failureReasons.push(`initialTurnError: ${r1.turnError}`);
    const firstUserId = await page.evaluate(async (sid: string) => {
      const w = window as unknown as {
        veloom: { sessions: { getMessages: (s: string) => Promise<Array<{ id: string; role: string }>> } };
      };
      const msgs = await w.veloom.sessions.getMessages(sid);
      return msgs.find((m) => m.role === "user")?.id ?? "";
    }, sessionId);
    if (!firstUserId) {
      failureReasons.push("missing user message id for edit_retry");
    } else {
      const r2 = await runEditRetryLiveTurn(page, {
        sessionId,
        userMessageId: firstUserId,
        editedText: scenario.editedRetryPrompt ?? "只回复：EDITED-RETRY-BETA",
        timeoutMs,
      });
      mergeTools(r2.toolCalls);
      if (r2.turnError) failureReasons.push(`editRetryError: ${r2.turnError}`);
      finalReply = r2.finalText;
    }
  } else if (scenario.kind === "continuation_handoff") {
    const r1 = await runOneTurnInBrowser(page, { sessionId, prompt: scenario.prompt, timeoutMs });
    firstTtft = r1.ttftMs;
    if (r1.turnError) failureReasons.push(`sourceTurnError: ${r1.turnError}`);
    const cont = await page.evaluate(
      async ({ sid, mdl }) => {
        const w = window as unknown as {
          veloom: {
            chat: {
              createContinuationSession: (req: {
                sessionId: string;
                title?: string;
              }) => Promise<{ ok: boolean; session?: { id: string; title?: string }; error?: string }>;
            };
            sessions: { updateConfig: (s: string, p: { modelId?: string | null }) => Promise<unknown> };
          };
        };
        const res = await w.veloom.chat.createContinuationSession({ sessionId: sid });
        if (res.ok && res.session?.id) {
          await w.veloom.sessions.updateConfig(res.session.id, { modelId: mdl }).catch(() => {});
        }
        return res;
      },
      { sid: sessionId, mdl: modelId }
    );
    if (!cont.ok || !cont.session?.id) {
      failureReasons.push(`createContinuationSession failed: ${cont.error ?? "no session"}`);
    } else {
      if (cont.session.title) focusSessionTitle = cont.session.title;
      const r2 = await runOneTurnInBrowser(page, {
        sessionId: cont.session.id,
        prompt: scenario.continuationPrompt ?? "请复述前序结论",
        timeoutMs,
      });
      mergeTools(r2.toolCalls);
      if (r2.turnError) failureReasons.push(`continuationTurnError: ${r2.turnError}`);
      finalReply = r2.finalText;
    }
  } else if (scenario.kind === "plan_then_execute") {
    const rPlan = await runOneTurnInBrowser(page, { sessionId, prompt: scenario.prompt, timeoutMs });
    mergeTools(rPlan.toolCalls);
    firstTtft = rPlan.ttftMs;
    if (rPlan.turnError) failureReasons.push(`planTurnError: ${rPlan.turnError}`);
    const afterPlanFiles = await snapshotDirFiles(workspaceCopyDir);
    const mutatedDuringPlan: string[] = [];
    for (const [rel, meta] of afterPlanFiles.entries()) {
      const prev = beforeFiles.get(rel);
      if (!prev || prev.size !== meta.size || Math.abs(prev.mtimeMs - meta.mtimeMs) > 10) {
        mutatedDuringPlan.push(rel);
      }
    }
    if (mutatedDuringPlan.length > 0) {
      failureReasons.push(`/plan phase mutated workspace files: ${mutatedDuringPlan.join(", ")}`);
    }
    await page.evaluate(async (sid: string) => {
      const w = window as unknown as {
        veloom: { agent: { setPlanMode: (s: string, en: boolean) => Promise<unknown> } };
      };
      await w.veloom.agent.setPlanMode(sid, false);
    }, sessionId);
    const rExec = await runOneTurnInBrowser(page, {
      sessionId,
      prompt: scenario.executePrompt ?? "批准方案并立即执行落盘",
      timeoutMs,
    });
    mergeTools(rExec.toolCalls);
    if (rExec.turnError) failureReasons.push(`execTurnError: ${rExec.turnError}`);
    finalReply = rExec.finalText;
    if (scenario.targetOutputRelPath && !existsSync(join(workspaceCopyDir, scenario.targetOutputRelPath))) {
      failureReasons.push(`approved plan execution did not create ${scenario.targetOutputRelPath}`);
    }
  } else if (scenario.kind === "office_write_and_rewind") {
    const r = await runOneTurnInBrowser(page, { sessionId, prompt: scenario.prompt, timeoutMs });
    mergeTools(r.toolCalls);
    firstTtft = r.ttftMs;
    finalReply = r.finalText;
    if (r.turnError) failureReasons.push(`officeWriteError: ${r.turnError}`);
    const targetAbs = scenario.targetOutputRelPath
      ? join(workspaceCopyDir, scenario.targetOutputRelPath)
      : "";
    if (!targetAbs || !existsSync(targetAbs)) {
      failureReasons.push(
        `expected generated Office file missing before rewind: ${scenario.targetOutputRelPath}`
      );
    } else {
      const rewindRes = await page.evaluate(async (sid: string) => {
        const w = window as unknown as {
          veloom: {
            sessions: { getMessages: (s: string) => Promise<Array<{ id: string; role: string }>> };
            chat: {
              rewindFiles: (req: { sessionId: string; messageId: string }) => Promise<{
                ok: boolean;
                error?: string;
                restored: string[];
                trashed: string[];
              }>;
            };
          };
        };
        const msgs = await w.veloom.sessions.getMessages(sid);
        const userMsg = msgs.find((m) => m.role === "user");
        if (!userMsg?.id) return { ok: false, error: "no user message id", restored: [], trashed: [] };
        return w.veloom.chat.rewindFiles({ sessionId: sid, messageId: userMsg.id });
      }, sessionId);
      if (!rewindRes.ok) {
        failureReasons.push(`rewindFiles failed: ${rewindRes.error ?? "unknown"}`);
      } else if (rewindRes.restored.length + rewindRes.trashed.length === 0) {
        failureReasons.push("rewindFiles restored=0 and trashed=0 (ACP pre-write checkpoint missing!)");
      } else if (existsSync(targetAbs)) {
        failureReasons.push(`rewindFiles did not remove newly created file: ${scenario.targetOutputRelPath}`);
      }
    }
  } else if (scenario.kind === "pdf_edit_and_inspect") {
    const r = await runOneTurnInBrowser(page, { sessionId, prompt: scenario.prompt, timeoutMs });
    mergeTools(r.toolCalls);
    firstTtft = r.ttftMs;
    finalReply = r.finalText;
    if (r.turnError) failureReasons.push(`pdfEditError: ${r.turnError}`);
    const targetAbs = scenario.targetOutputRelPath
      ? join(workspaceCopyDir, scenario.targetOutputRelPath)
      : "";
    if (!targetAbs || !existsSync(targetAbs)) {
      failureReasons.push(`expected edited PDF missing on disk: ${scenario.targetOutputRelPath}`);
    } else {
      const inspected = await page.evaluate(
        async ({ abs, root }) => {
          const w = window as unknown as {
            veloom: {
              files: {
                inspectPdf: (p: string, r: string) => Promise<{ pageCount?: number; fileSize?: number }>;
              };
            };
          };
          return w.veloom.files.inspectPdf(abs, root);
        },
        { abs: targetAbs, root: workspaceCopyDir }
      );
      if (!inspected?.pageCount || inspected.pageCount < 1) {
        failureReasons.push(
          `inspectPdf returned invalid pageCount for edited PDF: ${JSON.stringify(inspected)}`
        );
      }
    }
  }

  // Reload Electron UI and open the live session in sidebar so real DOM widgets (Charts/Surface/Markdown) mount & screenshot!
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator("#root > *").first().waitFor({ state: "visible", timeout: 15_000 });
  const skipBtn = page.getByRole("button", { name: /^跳过$|^Skip$/i }).first();
  if (await skipBtn.isVisible({ timeout: 700 }).catch(() => false)) {
    await skipBtn.click();
    await page.waitForTimeout(180);
  }
  const focusNeedle = focusSessionTitle.slice(0, 18);
  const projectBtn = page.locator("aside .vl-project-folder-btn").first();
  if (await projectBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
    const expanded = await projectBtn.getAttribute("aria-expanded").catch(() => null);
    if (expanded !== "true") {
      await projectBtn.click().catch(() => {});
      await page.waitForTimeout(350);
    }
  }
  const sessionItem = page.locator("aside .vl-session-open").filter({ hasText: focusNeedle }).first();
  if (await sessionItem.isVisible({ timeout: 4000 }).catch(() => false)) {
    await sessionItem.click({ timeout: 5_000 }).catch(() => {});
  }
  await page.waitForTimeout(1200);

  // If the rendered message contains a click-to-run CSP-sandboxed HTML AppBlock, click "运行" / "Run" to boot its live iframe!
  const runAppBtn = page
    .locator("main")
    .getByRole("button", { name: /^运行$|^Run$/i })
    .first();
  if (await runAppBtn.isVisible({ timeout: 800 }).catch(() => false)) {
    await runAppBtn.click().catch(() => {});
    await page
      .locator("main iframe")
      .first()
      .waitFor({ state: "visible", timeout: 10_000 })
      .catch(() => {});
    await page.waitForTimeout(900);
  }

  // Check Usage Stats if required (UsageStatsSummary exposes totals.turns / cliOnlyTotals.turns)
  if (scenario.expectUsageRecorded) {
    const usageTurns = await page.evaluate(async (pid: string) => {
      const w = window as unknown as {
        veloom: {
          usage: {
            getStats: (
              r: string,
              p: string | null
            ) => Promise<{
              totals?: { turns?: number; chatTurns?: number };
              cliOnlyTotals?: { turns?: number };
            }>;
          };
        };
      };
      const scoped = await w.veloom.usage.getStats("7d", pid).catch(() => null);
      const scopedTurns = (scoped?.totals?.turns ?? 0) + (scoped?.cliOnlyTotals?.turns ?? 0);
      if (scopedTurns > 0) return scopedTurns;
      const global = await w.veloom.usage.getStats("7d", null).catch(() => null);
      return (global?.totals?.turns ?? 0) + (global?.cliOnlyTotals?.turns ?? 0);
    }, projectId);
    if (usageTurns <= 0) {
      failureReasons.push("usage stats did not record live opencode run");
    }
  }

  // Check workspace file mutations
  const afterFiles = await snapshotDirFiles(workspaceCopyDir);
  const createdOrModified: string[] = [];
  for (const [rel, meta] of afterFiles.entries()) {
    const prev = beforeFiles.get(rel);
    if (!prev || prev.size !== meta.size || Math.abs(prev.mtimeMs - meta.mtimeMs) > 10) {
      createdOrModified.push(rel);
    }
  }

  if (finalReply.trim().length < 4) failureReasons.push("empty assistant reply");
  for (const pat of scenario.expectPatterns) {
    if (!new RegExp(pat, "i").test(finalReply)) {
      failureReasons.push(`missing expected pattern /${pat}/`);
    }
  }
  for (const pat of scenario.forbidPatterns ?? []) {
    if (new RegExp(pat, "i").test(finalReply)) {
      failureReasons.push(`hit forbidden pattern /${pat}/`);
    }
  }
  if (scenario.minToolCalls && allTools.length < scenario.minToolCalls) {
    failureReasons.push(`expected >= ${scenario.minToolCalls} tool call(s), saw ${allTools.length}`);
  }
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
  for (const sel of scenario.expectDomSelectors ?? []) {
    const count = await page
      .locator(sel)
      .count()
      .catch(() => 0);
    if (count === 0) failureReasons.push(`missing DOM selector "${sel}"`);
  }
  for (const badText of scenario.forbidDomTexts ?? []) {
    const count = await page
      .locator("main")
      .getByText(badText, { exact: false })
      .count()
      .catch(() => 0);
    if (count > 0) failureReasons.push(`found forbidden DOM text "${badText}" (${count}x)`);
  }

  const screenshot = join(outDir, `${scenario.id}.png`);
  await page.screenshot({ path: screenshot }).catch(() => {});

  return {
    id: scenario.id,
    round: scenario.round,
    title: scenario.title,
    modelId,
    passed: failureReasons.length === 0,
    durationMs: Date.now() - started,
    ttftMs: firstTtft,
    replyChars: finalReply.length,
    toolCalls: allTools,
    createdFiles: createdOrModified,
    failureReasons,
    replyPreview: finalReply.replace(/\s+/g, " ").slice(0, 180),
    screenshot,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const roundArg = (getArg(args, "--round") ?? "all").trim().toLowerCase();
  const onlyArg = getArg(args, "--only")?.trim();
  const requestedModel = getArg(args, "--model") ?? "deepseek-4.1-flash1214";
  const isDryRun = hasFlag(args, "--dry-run");
  const outDir = resolve(getArg(args, "--out") ?? (await mkdtemp(join(tmpdir(), "veloom-opencode-live-"))));
  await mkdir(outDir, { recursive: true });

  const selectedScenarios = OPENCODE_LIVE_SCENARIOS.filter((s) => {
    if (onlyArg && !s.id.toLowerCase().includes(onlyArg.toLowerCase())) return false;
    if (roundArg === "all") return true;
    const rounds = roundArg
      .split(",")
      .map((n) => Number(n.trim()))
      .filter((n) => n >= 1 && n <= 6);
    return rounds.includes(s.round);
  });
  if (selectedScenarios.length === 0) {
    throw new Error(`No live scenarios matched --round=${roundArg}. Use 1, 2, 3, or all.`);
  }

  const showcaseSource = resolve(getArg(args, "--showcase") ?? join(repoRoot, "examples", "showcase"));
  if (!existsSync(join(showcaseSource, "00-从这里开始学习.md"))) {
    await generateShowcaseProject(showcaseSource);
  }
  if (!existsSync(join(repoRoot, "dist", "desktop", "main.js"))) {
    throw new Error('Missing dist/desktop/main.js. Run "npm run build" first.');
  }

  const userDataDir = await mkdtemp(join(tmpdir(), "veloom-opencode-userdata-"));
  const workspaceCopyDir = await mkdtemp(join(tmpdir(), "veloom-opencode-live-"));
  await cp(showcaseSource, workspaceCopyDir, { recursive: true });

  const electronBin = createRequire(import.meta.url)("electron") as string;
  const startedAt = new Date().toISOString();
  let app: Awaited<ReturnType<typeof electron.launch>> | null = null;
  const results: LiveScenarioResult[] = [];
  const pageErrors: string[] = [];
  let cspViolations = 0;
  let resolvedModelInfo = { modelId: requestedModel, matchedExact: false, availableSample: [] as string[] };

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
    await page.locator("#root > *").first().waitFor({ state: "visible", timeout: 20_000 });
    page.on("pageerror", (err) => {
      pageErrors.push(err.message.slice(0, 320));
    });
    await page.evaluate(() => {
      document.addEventListener("securitypolicyviolation", () => {
        (window as unknown as { __vlCspCount?: number }).__vlCspCount =
          ((window as unknown as { __vlCspCount?: number }).__vlCspCount ?? 0) + 1;
      });
    });

    const skipBtn = page.getByRole("button", { name: /^跳过$|^Skip$/i }).first();
    if (await skipBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
      await skipBtn.click();
      await page.waitForTimeout(200);
    }

    // Open isolated workspace copy via stubbed OS dialog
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
            list: () => Promise<Array<{ id: string }>>;
          };
        };
      };
      const opened = await w.veloom.projects.pickAndOpen();
      if (opened?.id) return opened.id;
      const list = await w.veloom.projects.list();
      return list[0]?.id ?? "";
    });
    if (!projectId) throw new Error("Failed to open isolated showcase project in Electron");

    // Verify opencode provider is ready & probe its real availableModels
    const probe = await page.evaluate(async (pid: string) => {
      const w = window as unknown as {
        veloom: {
          providers: {
            list: () => Promise<Array<{ id: string; ready?: boolean }>>;
            getConfig: (
              providerId: string,
              sessionId: string | null,
              projectId: string | null
            ) => Promise<{
              models?: Array<{
                value?: string;
                id?: string;
                modelId?: string;
                name?: string;
                label?: string;
              }>;
            }>;
          };
        };
      };
      const providers = await w.veloom.providers.list();
      const opencode = providers.find((p) => p.id === "opencode");
      const cfg = opencode?.ready
        ? await w.veloom.providers.getConfig("opencode", null, pid).catch(() => null)
        : null;
      const rawModels = cfg?.models ?? [];
      return {
        ready: Boolean(opencode?.ready),
        models: rawModels
          .map((m) => ({
            id: String(m.value ?? m.id ?? m.modelId ?? ""),
            label: String(m.label ?? m.name ?? ""),
          }))
          .filter((m) => m.id.length > 0),
      };
    }, projectId);

    if (!probe.ready) {
      throw new Error("OpenCode ACP provider is not ready on this machine");
    }
    resolvedModelInfo = resolveRequestedOpencodeModel(requestedModel, probe.models);
    console.log(
      `[OPENCODE LIVE] Requested="${requestedModel}" -> Resolved="${resolvedModelInfo.modelId}" (exact=${resolvedModelInfo.matchedExact}, discoveredModels=${probe.models.length})`
    );

    if (!isDryRun) {
      for (const scenario of selectedScenarios) {
        const r = await runLiveScenario({
          page,
          projectId,
          workspaceCopyDir,
          modelId: resolvedModelInfo.modelId,
          scenario,
          outDir,
        });
        results.push(r);
        console.log(
          `[LIVE ${r.passed ? "PASS" : "FAIL"}][R${r.round}] ${r.id} (${(r.durationMs / 1000).toFixed(1)}s, ttft=${r.ttftMs ?? "-"}ms, tools=${r.toolCalls.length}, files=${r.createdFiles.length})${
            r.passed ? "" : ` -> ${r.failureReasons.join("; ")}`
          }`
        );
      }
    }

    cspViolations = await page
      .evaluate(() => (window as unknown as { __vlCspCount?: number }).__vlCspCount ?? 0)
      .catch(() => 0);
  } finally {
    await closeElectronCleanly(app);
    await moveToSystemTrash(userDataDir).catch(() => {});
    await moveToSystemTrash(workspaceCopyDir).catch(() => {});
  }

  const passed = results.filter((r) => r.passed).length;
  const mdLines = [
    "# Veloom 真实模型调用实测报告（OpenCode ACP）",
    "",
    `- 执行时间：${startedAt}`,
    `- 执行轮次：\`--round ${roundArg}\``,
    `- 目标引擎：\`opencode\`（仅单供应商，无跨供应商调用）`,
    `- 请求模型：\`${requestedModel}\` → 实测解析模型：\`${resolvedModelInfo.modelId}\``,
    `- 通过率：**${passed}/${results.length}** · Page Error：${pageErrors.length} · CSP 违规：${cspViolations}`,
    `- 截图目录：\`${outDir}\``,
    "",
    "| 轮次 | 编号 | 场景 | 状态 | 耗时 | 首字 | 工具数 | 文件产出 | 诊断 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...results.map(
      (r) =>
        `| R${r.round} | \`${r.id}\` | ${r.title} | ${r.passed ? "PASS" : "FAIL"} | ${(r.durationMs / 1000).toFixed(1)}s | ${r.ttftMs ?? "—"}ms | ${r.toolCalls.length} | ${r.createdFiles.join(", ") || "—"} | ${r.failureReasons.join("; ").replace(/\|/g, "\\|") || "OK"} |`
    ),
  ];
  const reportPath = join(outDir, "OpencodeLiveReport.md");
  await writeFile(reportPath, `${mdLines.join("\n")}\n`, "utf8");
  await writeFile(
    join(outDir, "OpencodeLiveReport.json"),
    JSON.stringify(
      { startedAt, round: roundArg, requestedModel, resolvedModelInfo, pageErrors, cspViolations, results },
      null,
      2
    ),
    "utf8"
  );

  const failed = results.filter((r) => !r.passed);
  const ok = failed.length === 0 && pageErrors.length === 0 && cspViolations === 0;
  console.log(
    JSON.stringify(
      {
        status: ok ? "ok" : "failed",
        round: roundArg,
        requestedModel,
        resolvedModel: resolvedModelInfo.modelId,
        passed,
        total: results.length,
        pageErrors: pageErrors.length,
        cspViolations,
        reportPath,
        failedScenarios: failed.map((f) => ({
          id: f.id,
          reasons: f.failureReasons,
          replyPreview: f.replyPreview,
        })),
      },
      null,
      2
    )
  );
  if (!ok) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
