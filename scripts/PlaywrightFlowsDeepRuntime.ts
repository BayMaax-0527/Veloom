import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron } from "playwright-core";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import {
  clickSidebarNav,
  closeAnyOpenModal,
  closeElectronCleanly,
  dismissOnboardingIfOpen,
  ensureShowcaseProjectOpen,
  exitSpaceFileEditor,
  openSpaceFile,
  returnToSpaceRoot,
  runFlow,
  selectProjectInSidebar,
  withStubbedOpenDialog,
  type FlowCheckResult,
  type UiFlowContext,
} from "./PlaywrightUiHarness.js";

export async function runDeepRuntimeFlows(ctx: UiFlowContext): Promise<FlowCheckResult[]> {
  const { page } = ctx;
  const results: FlowCheckResult[] = [];

  // 91: Right Pane Built-in Browser (<webview> + BrowserBridge) -> SSRF loopback guard + local HTML preview DOM + real will-download!
  results.push(
    await runFlow(
      "deep_runtime",
      "91-browser-bridge-real-webview-dom-and-download",
      "右栏内置浏览器（BrowserBridge）SSRF 回环拦截、受控预览 DOM 交互与下载事件链路",
      ctx,
      async () => {
        const pid = await ensureShowcaseProjectOpen(ctx);
        let unapprovedLoopbackHits = 0;
        const ssrfServer = createServer((_req, res) => {
          unapprovedLoopbackHits += 1;
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<html><body>SHOULD_BE_BLOCKED</body></html>");
        });
        await new Promise<void>((resolveListen) => ssrfServer.listen(0, "127.0.0.1", () => resolveListen()));
        const addr = ssrfServer.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        const unapprovedUrl = `http://127.0.0.1:${port}/ssrf-probe`;
        const downloadOut = join(ctx.showcaseDir, "待整理文件", "veloom-cdp-export.csv");

        const sessionTitle = "L2浏览器桥接实测";
        const sid = await page.evaluate(
          async ({ projectId, title }) => {
            const w = window as unknown as {
              veloom: {
                sessions: {
                  create: (p: string, prov: string, t: string, mode: "fresh") => Promise<{ id: string }>;
                };
              };
            };
            return (await w.veloom.sessions.create(projectId, "opencode", title, "fresh")).id;
          },
          { projectId: pid, title: sessionTitle }
        );

        try {
          await page.reload({ waitUntil: "domcontentloaded" });
          await page.locator("#root > *").first().waitFor({ state: "visible", timeout: 15_000 });
          await closeAnyOpenModal(page);
          await selectProjectInSidebar(page, "云帆科技");
          await page.locator("aside .vl-session-open").filter({ hasText: sessionTitle }).first().click();
          await page.waitForTimeout(400);

          // 1. Expand Right Pane & open Browser tab pointing at unapproved 127.0.0.1 -> MUST be blocked by SSRF guard!
          const expandBtn = page.getByRole("button", { name: /展开右侧栏|Expand right/i }).first();
          if (await expandBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
            await expandBtn.click();
            await page.waitForTimeout(350);
          }
          const omnibox = page
            .locator(
              "aside.right-pane input[placeholder*='网址'], aside.right-pane input[placeholder*='URL' i], aside.right-pane .rb-address-input"
            )
            .first();
          await omnibox.waitFor({ state: "visible", timeout: 6_000 });
          await omnibox.fill(unapprovedUrl);
          await omnibox.press("Enter");
          const webview = page.locator("aside.right-pane webview").first();
          await webview.waitFor({ state: "attached", timeout: 10_000 });
          await page.waitForTimeout(900);
          assert.equal(
            unapprovedLoopbackHits,
            0,
            `Unapproved loopback URL was NOT blocked by BrowserDownloadGuard SSRF policy (hits=${unapprovedLoopbackHits})`
          );

          // 2. Trigger real Electron persist:veloom-browser will-download event -> browser_download_updated -> CSV in 待整理文件/!
          await page.evaluate(() => {
            const w = window as unknown as {
              __veloomL2DlPromise?: Promise<string>;
              veloom: {
                chat: { onEvent: (cb: (ev: Record<string, unknown>) => void) => () => void };
              };
            };
            w.__veloomL2DlPromise = new Promise<string>((resolveState) => {
              let done = false;
              const timer = setTimeout(() => {
                if (done) return;
                done = true;
                unsub();
                resolveState("timeout");
              }, 8000);
              const unsub = w.veloom.chat.onEvent((ev) => {
                if (ev.type === "browser_download_updated" && ev.state === "completed") {
                  if (done) return;
                  done = true;
                  clearTimeout(timer);
                  unsub();
                  resolveState("completed");
                }
              });
            });
          });

          const csvDataUrl =
            "data:text/csv;charset=utf-8," + encodeURIComponent("metric,value\nrevenue,4830\nbudget,260\n");
          const triggeredDownload = await ctx.app.evaluate(
            ({ session, webContents }, args: { targetPath: string; dataUrl: string }) => {
              const browserSess = session.fromPartition("persist:veloom-browser");
              browserSess.prependOnceListener("will-download", (_ev, item) => {
                item.setSavePath(args.targetPath);
              });
              const guest = webContents
                .getAllWebContents()
                .find((wc) => !wc.isDestroyed() && wc.session === browserSess);
              if (guest) {
                guest.downloadURL(args.dataUrl);
                return "guest";
              }
              if (typeof browserSess.downloadURL === "function") {
                browserSess.downloadURL(args.dataUrl);
                return "session";
              }
              return "none";
            },
            { targetPath: downloadOut, dataUrl: csvDataUrl }
          );
          assert.notEqual(
            triggeredDownload,
            "none",
            "Could not find persist:veloom-browser webContents for download"
          );

          const dlEventState = await page.evaluate(async () => {
            const w = window as unknown as { __veloomL2DlPromise?: Promise<string> };
            const res = w.__veloomL2DlPromise ? await w.__veloomL2DlPromise : "missing";
            delete w.__veloomL2DlPromise;
            return res;
          });
          assert.equal(
            dlEventState,
            "completed",
            `Expected browser_download_updated=completed, got ${dlEventState}`
          );
          assert.equal(existsSync(downloadOut), true, "Downloaded CSV file missing in 待整理文件/");
          const csvBody = readFileSync(downloadOut, "utf8");
          assert.match(csvBody, /revenue,4830/, "Downloaded CSV content mismatch");

          // 3. Test real interactive HTML execution via LocalHtmlPreviewServer inside authorized <webview> partition!
          const htmlFile = join(ctx.showcaseDir, "待整理文件", "L2-Browser-Test.html");
          const previewUrl = await page.evaluate(
            async ({ root, abs }) => {
              const w = window as unknown as {
                veloom: {
                  files: {
                    createText: (p: string, r: string, c: string) => Promise<{ ok: boolean }>;
                    serveHtmlPreview: (p: string, r: string) => Promise<{ url: string }>;
                  };
                };
              };
              const doc = [
                "<!doctype html><html><head><title>Veloom Preview DOM Test</title></head>",
                "<body style='font-family:sans-serif;padding:20px'>",
                "<input id='note' value='' />",
                '<button id=\'apply\' onclick=\'document.getElementById("out").textContent="OK:"+document.getElementById("note").value\'>Apply</button>',
                "<div id='out'>IDLE</div>",
                "</body></html>",
              ].join("");
              await w.veloom.files.createText(abs, root, doc);
              const served = await w.veloom.files.serveHtmlPreview(abs, root);
              return served.url;
            },
            { root: ctx.showcaseDir, abs: htmlFile }
          );

          const addrInput = page.locator("aside.right-pane .rb-address-input").first();
          await addrInput.waitFor({ state: "visible", timeout: 4_000 });
          await addrInput.fill(previewUrl);
          await addrInput.press("Enter");
          await page.waitForTimeout(1200);

          const domInteraction = await page.evaluate(async () => {
            const wv = document.querySelector("aside.right-pane webview") as
              | (HTMLElement & { executeJavaScript?: (code: string) => Promise<unknown> })
              | null;
            if (!wv || typeof wv.executeJavaScript !== "function") return { ran: false, output: "" };
            const out = await wv
              .executeJavaScript(
                `(() => {
                  const inp = document.getElementById("note");
                  const btn = document.getElementById("apply");
                  if (!inp || !btn) return "MISSING";
                  inp.value = "CDP-VERIFIED";
                  btn.click();
                  return document.getElementById("out")?.textContent || "";
                })()`
              )
              .catch(() => "");
            return { ran: true, output: String(out ?? "") };
          });
          await ctx.captureScreenshot("91-browser-bridge-webview");
          assert.equal(
            domInteraction.output,
            "OK:CDP-VERIFIED",
            `Authorized <webview> DOM click failed: ${JSON.stringify(domInteraction)}`
          );

          const collapseBtn = page.getByRole("button", { name: /收起右侧栏|Collapse right/i }).first();
          if (await collapseBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
            await collapseBtn.click().catch(() => {});
          }
          await moveToSystemTrash(downloadOut).catch(() => {});
          await moveToSystemTrash(htmlFile).catch(() => {});
          await page.evaluate(async (id: string) => {
            const w = window as unknown as {
              veloom: { sessions: { delete: (s: string) => Promise<unknown> } };
            };
            await w.veloom.sessions.delete(id).catch(() => {});
          }, sid);

          return `Verified SSRF loopback block (0 hits), authorized preview <webview> DOM click ("${domInteraction.output}"), and real will-download CSV -> 待整理文件/ (${csvBody.length}B)`;
        } finally {
          ssrfServer.close();
        }
      }
    )
  );

  // 92: Real Independent Loomi Popup Window (--veloom-loomi-popup) preload isolation + pin + quick note sync!
  results.push(
    await runFlow(
      "deep_runtime",
      "92-loomi-popup-window-context-isolation-and-quick-note",
      "Loomi 独立悬浮小窗（--veloom-loomi-popup）隔离校验、置顶与速记互通",
      ctx,
      async () => {
        const pid = await ensureShowcaseProjectOpen(ctx);
        const existingWindows = ctx.app.windows();
        let popupPage = existingWindows.find((w) => w.url().includes("#loomi"));

        if (!popupPage) {
          const waitNewWindow = ctx.app.waitForEvent("window", { timeout: 10_000 });
          waitNewWindow.catch(() => undefined);
          await ctx.app.evaluate(({ app }) => {
            app.emit(
              "open-url" as never,
              { preventDefault: Function.prototype } as never,
              "veloom://loomi?mode=popup"
            );
          });
          popupPage = await waitNewWindow;
        }

        await popupPage.waitForLoadState("domcontentloaded", { timeout: 10_000 });
        await popupPage.locator("#root > *").first().waitFor({ state: "visible", timeout: 10_000 });
        await popupPage.waitForTimeout(500);
        await popupPage.screenshot({ path: join(ctx.outDir, "92-loomi-popup-window.png") }).catch(() => {});

        const popupAudit = await popupPage.evaluate(async (projectId: string) => {
          const v = (window as unknown as { veloom?: Record<string, unknown> }).veloom ?? {};
          const hasLoomiPopupApi = Boolean(v.loomiPopup && typeof v.loomiPopup === "object");
          const leakedMainApis = [
            "sessions",
            "settings",
            "terminal",
            "git",
            "providers",
            "schedules",
            "computerUse",
            "extensions",
          ].filter((k) => v[k] !== undefined);

          const lp = v.loomiPopup as {
            context: () => Promise<{ theme?: string; domain?: string; enabled?: boolean }>;
            setPinned: (p: boolean) => Promise<{ pinned: boolean }>;
            hide: () => Promise<void>;
          };
          const qi = v.quickInbox as {
            submit: (i: { projectId: string; text: string }) => Promise<{ ok: boolean; date?: string }>;
          };
          const ctxInfo = await lp.context();
          const pinOn = await lp.setPinned(true);
          const pinOff = await lp.setPinned(false);
          const noteRes = await qi.submit({
            projectId,
            text: "L2独立悬浮小窗速记互通验证-POPUP-SYNC",
          });
          await lp.hide();
          return {
            hasLoomiPopupApi,
            leakedMainApis,
            hasTheme: ctxInfo?.theme === "dark" || ctxInfo?.theme === "light",
            pinRoundTrip: pinOn?.pinned === true && pinOff?.pinned === false,
            noteOk: Boolean(noteRes?.ok && noteRes?.date),
            noteDate: noteRes?.date ?? "",
          };
        }, pid);

        assert.equal(popupAudit.hasLoomiPopupApi, true, "Loomi popup missing window.veloom.loomiPopup");
        assert.deepEqual(
          popupAudit.leakedMainApis,
          [],
          `Loomi popup leaked privileged main-window APIs: ${popupAudit.leakedMainApis.join(", ")}`
        );
        assert.equal(popupAudit.hasTheme, true, "loomiPopup.context() missing theme");
        assert.equal(popupAudit.pinRoundTrip, true, "loomiPopup.setPinned round-trip failed");
        assert.equal(popupAudit.noteOk, true, "quickInbox.submit from Loomi popup failed");

        // Verify main window can immediately read back the note submitted from the popup window!
        const readInMain = await page.evaluate(
          async ({ projectId, date }) => {
            const w = window as unknown as {
              veloom: {
                quickInbox: { readDay: (p: string, d: string) => Promise<{ markdown?: string } | null> };
              };
            };
            const detail = await w.veloom.quickInbox.readDay(projectId, date);
            return Boolean(detail?.markdown?.includes("POPUP-SYNC"));
          },
          { projectId: pid, date: popupAudit.noteDate }
        );
        assert.equal(readInMain, true, "Main window could not read back quick note created in Loomi popup");
        return `Verified --veloom-loomi-popup isolation (0 leaked main APIs), pin toggle, quickInbox sync & clean hide`;
      }
    )
  );

  // 93: Real SIGKILL Electron Crash -> Clean Restart -> Interrupted Turn Recovery & Dangling Tool Repair!
  results.push(
    await runFlow(
      "deep_runtime",
      "93-sigkill-crash-recovery-interrupted-banner-and-repair",
      "强杀崩溃（SIGKILL）重启后中断回合恢复、悬空工具修复与忽略持久化",
      ctx,
      async () => {
        const crashUserData = await mkdtemp(join(tmpdir(), "veloom-l2-crash-"));
        let app1: Awaited<ReturnType<typeof electron.launch>> | null = null;
        let app2: Awaited<ReturnType<typeof electron.launch>> | null = null;
        try {
          app1 = await electron.launch({
            executablePath: ctx.electronBin,
            args: [
              "--use-mock-keychain",
              "--password-store=basic",
              ctx.repoRoot,
              `--user-data-dir=${crashUserData}`,
            ],
            cwd: ctx.repoRoot,
            env: { ...process.env, VELOOM_HEADLESS: "1", ELECTRON_DISABLE_SECURITY_WARNINGS: "true" },
            timeout: 30_000,
          });
          const p1 = await app1.firstWindow({ timeout: 30_000 });
          await p1.locator("#root > *").first().waitFor({ state: "visible", timeout: 15_000 });
          await dismissOnboardingIfOpen(p1, 1500);

          // Open showcase project & create a session
          const created = await withStubbedOpenDialog(app1, [ctx.showcaseDir], async () =>
            p1.evaluate(async () => {
              const w = window as unknown as {
                veloom: {
                  projects: { pickAndOpen: () => Promise<{ id: string } | null> };
                  sessions: {
                    create: (p: string, prov: string, t: string, mode: "fresh") => Promise<{ id: string }>;
                  };
                };
              };
              const proj = await w.veloom.projects.pickAndOpen();
              if (!proj) throw new Error("Failed to open project in crash-test instance");
              const sess = await w.veloom.sessions.create(proj.id, "opencode", "L2崩溃恢复会话", "fresh");
              return { projectId: proj.id, sessionId: sess.id };
            })
          );

          // Simulate active turn right before abrupt SIGKILL: write running_state + dangling in_progress tool block!
          const dbPath = join(crashUserData, "veloom-data", "veloom.sqlite");
          const db = new VeloomDatabase(dbPath);
          try {
            db.addMessage({
              sessionId: created.sessionId,
              role: "user",
              content: "请生成季度分析报告（模拟崩溃中断任务）",
              providerId: "opencode",
            });
            const danglingTool = {
              toolCallId: "tc-dangling-1",
              title: "读取表格数据",
              kind: "read",
              status: "in_progress",
            };
            db.addMessage({
              sessionId: created.sessionId,
              role: "assistant",
              content: "正在读取表格...",
              providerId: "opencode",
              toolCalls: [danglingTool],
              blocks: [
                { id: "b1", type: "text", text: "正在读取表格..." },
                { id: "b-tool-1", type: "tool", tool: danglingTool },
              ],
            });
            db.setSessionRunningState(created.sessionId, {
              turnId: "crash-turn-001",
              startedAt: Date.now() - 4000,
              lastStepAt: Date.now() - 1000,
              phase: "tool",
              providerId: "opencode",
              modelId: "opencode/deepseek-v4.1-flash-free",
              pid: app1.process().pid ?? 999999,
              activeToolCallIds: ["tc-dangling-1"],
              activeToolNames: ["read_document"],
            });
          } finally {
            db.close();
          }

          // Genuine abrupt SIGKILL crash!
          const proc1 = app1.process();
          const exitPromise = new Promise<void>((resolveExit) => {
            proc1.once("exit", () => resolveExit());
            setTimeout(resolveExit, 4000);
          });
          proc1.kill("SIGKILL");
          await exitPromise;
          app1 = null;

          // Relaunch Electron on the EXACT SAME userDataDir to verify real crash-recovery reconciliation!
          app2 = await electron.launch({
            executablePath: ctx.electronBin,
            args: [
              "--use-mock-keychain",
              "--password-store=basic",
              ctx.repoRoot,
              `--user-data-dir=${crashUserData}`,
            ],
            cwd: ctx.repoRoot,
            env: { ...process.env, VELOOM_HEADLESS: "1", ELECTRON_DISABLE_SECURITY_WARNINGS: "true" },
            timeout: 30_000,
          });
          const p2 = await app2.firstWindow({ timeout: 30_000 });
          await p2.locator("#root > *").first().waitFor({ state: "visible", timeout: 15_000 });
          await dismissOnboardingIfOpen(p2, 1500);
          await p2.waitForTimeout(600);

          const recoveryCheck = await p2.evaluate(async (sid: string) => {
            const w = window as unknown as {
              veloom: {
                agent: {
                  listInterrupted: () => Promise<
                    Array<{ sessionId: string; turnId?: string; phase?: string }>
                  >;
                  dismissInterrupted: (s: string) => Promise<{ ok: boolean }>;
                };
                sessions: {
                  getMessages: (s: string) => Promise<
                    Array<{
                      role: string;
                      toolCalls?: Array<{ toolCallId?: string; status?: string }>;
                      blocks?: Array<{
                        type: string;
                        tool?: { toolCallId?: string; status?: string };
                      }>;
                    }>
                  >;
                };
              };
            };
            const list1 = await w.veloom.agent.listInterrupted();
            const msgs = await w.veloom.sessions.getMessages(sid);
            const assistant = [...msgs].reverse().find((m) => m.role === "assistant");
            const tcBlock = assistant?.blocks?.find(
              (b) => b.type === "tool" && b.tool?.toolCallId === "tc-dangling-1"
            );
            const tcItem = assistant?.toolCalls?.find((t) => t.toolCallId === "tc-dangling-1");
            const dismissed = await w.veloom.agent.dismissInterrupted(sid);
            const list2 = await w.veloom.agent.listInterrupted();
            return {
              foundInterrupted: list1.some((x) => x.sessionId === sid),
              repairedBlockStatus: tcBlock?.tool?.status ?? "missing",
              repairedToolCallStatus: tcItem?.status ?? "missing",
              dismissOk: Boolean(dismissed?.ok),
              emptyAfterDismiss: !list2.some((x) => x.sessionId === sid),
            };
          }, created.sessionId);

          assert.equal(
            recoveryCheck.foundInterrupted,
            true,
            "Crash recovery missed interrupted session after SIGKILL"
          );
          assert.equal(
            recoveryCheck.repairedBlockStatus,
            "failed",
            `Dangling tool TimelineBlock was NOT repaired to failed: ${recoveryCheck.repairedBlockStatus}`
          );
          assert.equal(
            recoveryCheck.repairedToolCallStatus,
            "failed",
            `Dangling toolCall item was NOT repaired to failed: ${recoveryCheck.repairedToolCallStatus}`
          );
          assert.equal(recoveryCheck.dismissOk, true, "dismissInterrupted failed");
          assert.equal(recoveryCheck.emptyAfterDismiss, true, "Interrupted record remained after dismiss");
          return `Verified SIGKILL crash -> restart detection, dangling tool repaired (block=${recoveryCheck.repairedBlockStatus}, toolCall=${recoveryCheck.repairedToolCallStatus}), & clean dismiss`;
        } finally {
          await closeElectronCleanly(app1);
          await closeElectronCleanly(app2);
          await moveToSystemTrash(crashUserData).catch(() => {});
        }
      }
    )
  );

  // 94: Heavy document open/close stability loop (2 cycles x 5 formats) + renderer JS heap bound check!
  results.push(
    await runFlow(
      "deep_runtime",
      "94-heavy-doc-cycle-memory-and-watcher-stability",
      "重型多格式文档循环开关内存稳态与文件监听清理校验",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        const sampleHeapMb = () =>
          page.evaluate(() => {
            const mem = (performance as unknown as { memory?: { usedJSHeapSize?: number } }).memory;
            return mem?.usedJSHeapSize ? Math.round((mem.usedJSHeapSize / (1024 * 1024)) * 10) / 10 : null;
          });

        const targets: Array<[string | undefined, string]> = [
          ["PDF", "云帆3.0企业版产品白皮书与验收签核表.pdf"],
          ["表格", "云帆2026年度经营与试点数据看板.xlsx"],
          ["演示", "云帆2026复盘与2027路线图汇报.pptx"],
          ["文档", "云帆3.0企业版项目验收与复盘报告.docx"],
          ["脑图", "云帆2027年度战略与发布规划.vmap"],
        ];

        await clickSidebarNav(page, "空间");
        await returnToSpaceRoot(page);
        const heapStart = await sampleHeapMb();
        for (let cycle = 0; cycle < 2; cycle += 1) {
          for (const [folder, file] of targets) {
            await openSpaceFile(page, folder, file);
            await page.waitForTimeout(350);
            await exitSpaceFileEditor(page);
            await returnToSpaceRoot(page);
          }
        }
        const heapEnd = await sampleHeapMb();
        const deltaMb =
          heapStart !== null && heapEnd !== null ? Math.round((heapEnd - heapStart) * 10) / 10 : null;
        if (deltaMb !== null) {
          assert.ok(
            deltaMb < 250,
            `Renderer JS heap grew excessively across 10 heavy doc cycles: +${deltaMb} MB`
          );
        }
        return `Completed 2x5 heavy doc cycles cleanly (heap: ${heapStart ?? "n/a"}MB -> ${heapEnd ?? "n/a"}MB, delta=${deltaMb ?? "n/a"}MB)`;
      }
    )
  );

  return results;
}
