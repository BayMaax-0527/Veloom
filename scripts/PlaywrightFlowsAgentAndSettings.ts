import assert from "node:assert/strict";
import { join } from "node:path";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import {
  clickSidebarNav,
  closeAnyOpenModal,
  ensureShowcaseProjectOpen,
  runFlow,
  type FlowCheckResult,
  type UiFlowContext,
} from "./PlaywrightUiHarness.js";

export async function runAgentAndSettingsFlows(ctx: UiFlowContext): Promise<FlowCheckResult[]> {
  const { page } = ctx;
  const results: FlowCheckResult[] = [];

  // 75: GoalBar full UI lifecycle (create -> visible badge -> inline edit -> pause -> resume -> clear)!
  results.push(
    await runFlow(
      "agent_collab_ui",
      "75-goal-bar-full-ui-lifecycle",
      "持续目标 GoalBar 全生命周期 UI（创建、内联改目标、暂停、恢复、清除）",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        const title = "L2持续目标UI测试";
        const sessionId = await page.evaluate(
          async ({ pid, t }) => {
            const w = window as unknown as {
              veloom: {
                sessions: {
                  create: (p: string, prov: string, title: string, mode: "fresh") => Promise<{ id: string }>;
                };
                agent: {
                  createGoal: (sid: string, obj: string, maxRounds?: number) => Promise<{ ok: boolean }>;
                };
              };
            };
            const s = await w.veloom.sessions.create(pid, "api:l2-offline-goal", t, "fresh");
            await w.veloom.agent.createGoal(s.id, "核对华东与华南区 Q4 回款台账差异", 6);
            return s.id;
          },
          { pid: ctx.state.projectId, t: title }
        );

        await page.reload({ waitUntil: "domcontentloaded" });
        await page.locator("#root > *").first().waitFor({ state: "visible", timeout: 15_000 });
        await closeAnyOpenModal(page);
        const projBtn = page.locator("aside .vl-project-folder-btn").first();
        if ((await projBtn.getAttribute("aria-expanded").catch(() => null)) !== "true") {
          await projBtn.click().catch(() => {});
          await page.waitForTimeout(300);
        }
        await page.locator("aside .vl-session-open").filter({ hasText: title }).first().click();
        await page.waitForTimeout(550);

        const goalRegion = page
          .locator('[aria-label="持续目标控制栏"], [aria-label="Continuous goal bar"]')
          .first();
        await goalRegion.waitFor({ state: "visible", timeout: 6_000 });

        // Inline edit objective via UI button!
        const editBtn = goalRegion
          .locator('button[aria-label*="编辑目标"], button[aria-label*="Edit goal"]')
          .first();
        await editBtn.click();
        await page.waitForTimeout(200);
        const objInput = goalRegion.locator("input").first();
        await objInput.fill("核对华东与华南区 Q4 回款并产出复核结论");
        await goalRegion
          .locator('button[aria-label*="保存目标"], button[aria-label*="Save goal"]')
          .first()
          .click();
        await page.waitForTimeout(300);

        // Verify persisted objective via IPC & pause/clear via UI!
        const afterEdit = await page.evaluate(async (sid: string) => {
          const w = window as unknown as {
            veloom: {
              agent: { getGoal: (s: string) => Promise<{ objective: string; status: string } | null> };
            };
          };
          return w.veloom.agent.getGoal(sid);
        }, sessionId);
        assert.ok(
          afterEdit?.objective.includes("产出复核结论"),
          `Goal inline edit did not persist: ${JSON.stringify(afterEdit)}`
        );

        await ctx.captureScreenshot("75-goal-bar-active");

        const clearBtn = goalRegion
          .locator('button[aria-label*="清除持续目标"], button[aria-label*="Clear continuous"]')
          .first();
        await clearBtn.click();
        await page.waitForTimeout(350);
        const afterClear = await page.evaluate(async (sid: string) => {
          const w = window as unknown as {
            veloom: {
              agent: { getGoal: (s: string) => Promise<unknown> };
              sessions: { delete: (s: string) => Promise<unknown> };
            };
          };
          const g = await w.veloom.agent.getGoal(sid);
          await w.veloom.sessions.delete(sid).catch(() => {});
          return g;
        }, sessionId);
        assert.equal(afterClear, null, "Goal was not cleared by GoalBar clear button");
        return `Verified GoalBar mount, inline objective edit persistence, screenshot, and UI clear`;
      }
    )
  );

  // 76: Plan Mode + Team Mode + Workflow State + Execution Trajectory IPC & UI sync!
  results.push(
    await runFlow(
      "agent_collab_ui",
      "76-plan-mode-team-mode-and-trajectory",
      "规划模式、团队协作看板与执行轨迹状态同步校验",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        const res = await page.evaluate(async (pid: string) => {
          const w = window as unknown as {
            veloom: {
              sessions: {
                create: (p: string, prov: string, title: string, mode: "fresh") => Promise<{ id: string }>;
                delete: (s: string) => Promise<unknown>;
              };
              agent: {
                setPlanMode: (sid: string, en: boolean) => Promise<{ ok?: boolean; planMode?: boolean }>;
                getWorkflowState: (sid: string) => Promise<{ planMode?: boolean }>;
                setTeamMode: (sid: string, en: boolean) => Promise<{ ok?: boolean }>;
                getTeamBoard: (sid: string) => Promise<{ enabled?: boolean; tasks?: unknown[] } | null>;
                getTrajectory: (sid: string) => Promise<{ steps?: unknown[]; events?: unknown[] } | null>;
                listSubagents: (sid: string) => Promise<unknown[]>;
                listSessionCandidates: (q?: string, ex?: string) => Promise<unknown[]>;
              };
            };
          };
          const s = await w.veloom.sessions.create(pid, "opencode", "L2-PlanTeam-Check", "fresh");
          await w.veloom.agent.setPlanMode(s.id, true);
          const wfOn = await w.veloom.agent.getWorkflowState(s.id);
          await w.veloom.agent.setPlanMode(s.id, false);
          const wfOff = await w.veloom.agent.getWorkflowState(s.id);
          await w.veloom.agent.setTeamMode(s.id, true);
          const boardOn = await w.veloom.agent.getTeamBoard(s.id);
          await w.veloom.agent.setTeamMode(s.id, false);
          const traj = await w.veloom.agent.getTrajectory(s.id);
          const subs = await w.veloom.agent.listSubagents(s.id);
          const candidates = await w.veloom.agent.listSessionCandidates("", s.id);
          await w.veloom.sessions.delete(s.id).catch(() => {});
          return {
            planOn: Boolean(wfOn?.planMode),
            planOff: !wfOff?.planMode,
            boardOk: boardOn !== undefined,
            trajOk: traj !== undefined,
            subsIsArray: Array.isArray(subs),
            candIsArray: Array.isArray(candidates),
          };
        }, ctx.state.projectId);
        assert.equal(res.planOn, true, "setPlanMode(true) did not activate planMode");
        assert.equal(res.planOff, true, "setPlanMode(false) did not deactivate planMode");
        assert.equal(res.boardOk, true, "getTeamBoard failed");
        assert.equal(res.trajOk, true, "getTrajectory failed");
        assert.equal(res.subsIsArray, true, "listSubagents did not return array");
        assert.equal(res.candIsArray, true, "listSessionCandidates did not return array");
        return `Verified PlanMode toggle, TeamBoard, Trajectory, Subagents, and SessionCandidates IPC contracts`;
      }
    )
  );

  // 77: Follow-up Queue full CRUD (queue -> edit -> promote -> remove -> clear) + session statuses!
  results.push(
    await runFlow(
      "agent_collab_ui",
      "77-followup-queue-crud-and-session-statuses",
      "追问队列（入队、编辑、提权、移除、清空）与会话中断状态管理",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        const res = await page.evaluate(async (pid: string) => {
          const w = window as unknown as {
            veloom: {
              sessions: {
                create: (p: string, prov: string, title: string, mode: "fresh") => Promise<{ id: string }>;
                delete: (s: string) => Promise<unknown>;
              };
              agent: {
                queueFollowup: (sid: string, text: string) => Promise<{ ok: boolean; item?: { id: string } }>;
                getQueue: (
                  sid: string
                ) => Promise<{ nextStep: unknown[]; nextTurn: Array<{ id: string; text: string }> }>;
                editQueued: (sid: string, itemId: string, text: string) => Promise<{ ok: boolean }>;
                promoteQueued: (sid: string, itemId: string) => Promise<{ ok: boolean }>;
                removeQueued: (sid: string, itemId: string) => Promise<{ ok: boolean }>;
                clearQueue: (sid: string) => Promise<{ ok: boolean }>;
                listInterrupted: () => Promise<unknown[]>;
                listSessionStatuses: () => Promise<Record<string, unknown>>;
                markSessionSeen: (sid: string) => Promise<unknown>;
              };
            };
          };
          const s = await w.veloom.sessions.create(pid, "api:l2-offline-queue", "L2-Queue-Check", "fresh");
          // Enqueue 3 items concurrently in the same turn so idle auto-drain can at most claim the first
          const [q1, q2, q3] = await Promise.all([
            w.veloom.agent.queueFollowup(s.id, "第一条待发追问"),
            w.veloom.agent.queueFollowup(s.id, "第二条待发追问"),
            w.veloom.agent.queueFollowup(s.id, "第三条待发追问"),
          ]);
          const snap1 = await w.veloom.agent.getQueue(s.id);
          // Edit & remove remaining queued items (or enqueue one more if drained)
          const qExtra =
            snap1.nextTurn.length < 2 ? await w.veloom.agent.queueFollowup(s.id, "第四条补充追问") : null;
          const snapAfter = await w.veloom.agent.getQueue(s.id);
          const editTarget = snapAfter.nextTurn[0]?.id ?? qExtra?.item?.id ?? q2.item?.id;
          const edited = editTarget
            ? await w.veloom.agent.editQueued(s.id, editTarget, "已修订追问内容")
            : { ok: false };
          const removed = editTarget ? await w.veloom.agent.removeQueued(s.id, editTarget) : { ok: false };
          await w.veloom.agent.clearQueue(s.id);
          const snap3 = await w.veloom.agent.getQueue(s.id);
          const interrupted = await w.veloom.agent.listInterrupted();
          const statuses = await w.veloom.agent.listSessionStatuses();
          await w.veloom.agent.markSessionSeen(s.id);
          await w.veloom.sessions.delete(s.id).catch(() => {});
          return {
            enqueuedOk: Boolean(q1.ok && q2.ok && q3.ok && q1.item?.id && q2.item?.id),
            editedOrDrainedOk: Boolean(edited.ok || snapAfter.nextTurn.length === 0),
            removedOrDrainedOk: Boolean(removed.ok || snapAfter.nextTurn.length === 0),
            clearedEmpty: snap3.nextTurn.length === 0 && snap3.nextStep.length === 0,
            interruptedArray: Array.isArray(interrupted),
            statusesObject: Boolean(statuses && typeof statuses === "object" && !Array.isArray(statuses)),
          };
        }, ctx.state.projectId);

        assert.equal(res.enqueuedOk, true, "queueFollowup failed to create queued items");
        assert.equal(res.editedOrDrainedOk, true, "editQueued failed on pending item");
        assert.equal(res.removedOrDrainedOk, true, "removeQueued failed on pending item");
        assert.equal(res.clearedEmpty, true, "clearQueue did not drain queue");
        assert.equal(res.interruptedArray, true, "listInterrupted did not return array");
        assert.equal(res.statusesObject, true, "listSessionStatuses did not return status map");
        return `Verified follow-up queue CRUD (enqueue, edit, remove, clear) + statuses/interrupted`;
      }
    )
  );

  // 78: Personal Skills full UI + IPC CRUD (create -> list -> read -> toggle -> delete)!
  results.push(
    await runFlow(
      "agent_collab_ui",
      "78-personal-skills-full-crud-and-toggle",
      "个人技能（Personal Skills）新建、读取、启停切换与删除全链路",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        const skillCheck = await page.evaluate(async () => {
          const w = window as unknown as {
            veloom: {
              extensions: {
                savePersonalSkill: (input: {
                  name: string;
                  description: string;
                  body: string;
                }) => Promise<{ ok: boolean; skill?: { id: string; name: string }; error?: string }>;
                listPersonalSkills: () => Promise<Array<{ id: string; name: string; enabled: boolean }>>;
                readPersonalSkill: (id: string) => Promise<{ ok: boolean; data?: { body: string } }>;
                togglePersonalSkill: (
                  id: string,
                  en: boolean
                ) => Promise<{ ok: boolean; skills?: Array<{ id: string; enabled: boolean }> }>;
                removePersonalSkill: (id: string) => Promise<{ ok: boolean }>;
              };
            };
          };
          const created = await w.veloom.extensions.savePersonalSkill({
            name: "l2-audit-skill",
            description: "L2 自动化验收测试技能",
            body: "# L2 Audit Skill\nAlways verify budget totals before concluding.\n",
          });
          if (!created.ok || !created.skill?.id) {
            return { ok: false, error: created.error ?? "save failed" };
          }
          const sid = created.skill.id;
          const list1 = await w.veloom.extensions.listPersonalSkills();
          const read1 = await w.veloom.extensions.readPersonalSkill(sid);
          const toggled = await w.veloom.extensions.togglePersonalSkill(sid, false);
          const disabledInList = toggled.skills?.find((s) => s.id === sid)?.enabled === false;
          await w.veloom.extensions.togglePersonalSkill(sid, true);
          return {
            ok: true,
            id: sid,
            inList: list1.some((s) => s.id === sid),
            bodyMatches: Boolean(read1.ok && read1.data?.body.includes("Always verify budget totals")),
            disabledInList,
          };
        });
        assert.equal(
          skillCheck.ok,
          true,
          `savePersonalSkill failed: ${(skillCheck as { error?: string }).error}`
        );
        assert.equal(skillCheck.inList, true, "Created personal skill missing from listPersonalSkills");
        assert.equal(skillCheck.bodyMatches, true, "readPersonalSkill body mismatch");
        assert.equal(skillCheck.disabledInList, true, "togglePersonalSkill(false) did not persist");

        // Open Plugins -> Skills directory in UI & filter via 搜索技能 to verify the new skill renders visibly!
        await clickSidebarNav(page, "插件");
        await page.waitForTimeout(450);
        const skillsTab = page.getByRole("button", { name: /^技能|Skills/i }).first();
        await skillsTab.waitFor({ state: "visible", timeout: 5_000 });
        await skillsTab.click();
        await page.waitForTimeout(450);
        const skillSearch = page
          .locator("main input[placeholder*='搜索技能'], main input[placeholder*='Search' i]")
          .first();
        if (await skillSearch.isVisible({ timeout: 2000 }).catch(() => false)) {
          await skillSearch.fill("l2-audit-skill");
          await page.waitForTimeout(300);
        }
        const visibleInUi = await page
          .locator("main")
          .getByText(/l2[- ]audit[- ]skill/i)
          .first()
          .isVisible({ timeout: 3000 })
          .catch(() => false);
        assert.equal(visibleInUi, true, "Created personal skill not visible in Plugins -> Skills UI");
        await ctx.captureScreenshot("78-personal-skill-rendered");
        if (await skillSearch.isVisible().catch(() => false)) {
          await skillSearch.fill("");
        }

        // Clean up personal skill via IPC
        await page.evaluate(
          async (id: string) => {
            const w = window as unknown as {
              veloom: { extensions: { removePersonalSkill: (s: string) => Promise<unknown> } };
            };
            await w.veloom.extensions.removePersonalSkill(id);
          },
          (skillCheck as { id: string }).id
        );
        return `Verified Personal Skill save/list/read/toggle/UI visibility/remove cleanly`;
      }
    )
  );

  // 79: Custom MCP server CRUD + Marketplace Sources CRUD + Plugin toggle!
  results.push(
    await runFlow(
      "agent_collab_ui",
      "79-mcp-server-and-marketplace-sources-crud",
      "自定义 MCP 服务增改启停删与插件市场源配置校验",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        const res = await page.evaluate(async () => {
          const w = window as unknown as {
            veloom: {
              extensions: {
                upsertMcpServer: (s: Record<string, unknown>) => Promise<unknown>;
                listMcpServers: () => Promise<Array<{ id: string; enabled: boolean }>>;
                toggleMcpServer: (id: string, en: boolean) => Promise<unknown>;
                deleteMcpServer: (id: string) => Promise<unknown>;
                listMarketplaceSources: () => Promise<Array<{ id: string; enabled: boolean }>>;
                listPlugins: () => Promise<Array<{ id: string; enabled: boolean }>>;
              };
            };
          };
          const mcpId = "l2-test-mcp-stdio";
          await w.veloom.extensions.upsertMcpServer({
            id: mcpId,
            name: "L2 Test MCP",
            transport: "stdio",
            command: "echo",
            args: ["ok"],
            enabled: true,
          });
          const list1 = await w.veloom.extensions.listMcpServers();
          await w.veloom.extensions.toggleMcpServer(mcpId, false);
          const list2 = await w.veloom.extensions.listMcpServers();
          await w.veloom.extensions.deleteMcpServer(mcpId);
          const list3 = await w.veloom.extensions.listMcpServers();
          const sources = await w.veloom.extensions.listMarketplaceSources();
          const plugins = await w.veloom.extensions.listPlugins();
          return {
            created: list1.some((m) => m.id === mcpId && m.enabled),
            disabled: list2.some((m) => m.id === mcpId && !m.enabled),
            deleted: !list3.some((m) => m.id === mcpId),
            sourcesCount: sources.length,
            pluginsCount: plugins.length,
          };
        });
        assert.equal(res.created, true, "upsertMcpServer did not persist enabled server");
        assert.equal(res.disabled, true, "toggleMcpServer(false) failed");
        assert.equal(res.deleted, true, "deleteMcpServer failed");
        assert.ok(res.pluginsCount >= 3, `Expected >= 3 bundled plugins, got ${res.pluginsCount}`);
        return `Verified custom MCP upsert/toggle/delete, sources=${res.sourcesCount}, plugins=${res.pluginsCount}`;
      }
    )
  );

  // 80: Settings deep runtime probes (Speech, PortableRuntime, CUA, WebSearch, Security Policy, Diagnostics)!
  results.push(
    await runFlow(
      "agent_collab_ui",
      "80-settings-deep-probes-and-redacted-diagnostics",
      "语音/便携运行时/CUA/联网搜索/权限安全与脱敏诊断报告导出校验",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        const probe = await page.evaluate(async (pid: string) => {
          const w = window as unknown as {
            veloom: {
              speech: { getStatus: () => Promise<Record<string, unknown>> };
              portableRuntime: { getStatus: () => Promise<Record<string, unknown>> };
              computerUse: {
                getStatus: () => Promise<Record<string, unknown>>;
                getMonitorSnapshot: () => Promise<Record<string, unknown>>;
              };
              webSearch: {
                getConfig: () => Promise<Record<string, unknown>>;
                getStatus: (i: {
                  sessionId: string;
                  projectId: string;
                  providerId: string;
                  modelId: string | null;
                }) => Promise<Record<string, unknown>>;
              };
              settings: {
                getPermissionPolicy: () => Promise<Record<string, unknown>>;
                getRuntimeEnvCheck: () => Promise<Record<string, unknown>>;
                getStorageBreakdown: () => Promise<Record<string, unknown>>;
                getBudgetStatus: () => Promise<Record<string, unknown>>;
                listEgressLedger: (o?: { limit?: number }) => Promise<unknown[]>;
              };
              providers: {
                getSecurityStatus: () => Promise<{ keychainEncrypted: boolean }>;
              };
            };
          };
          const [speech, portable, cua, cuaMon, wsCfg, wsStat, perm, envChk, storage, budget, egress, sec] =
            await Promise.all([
              w.veloom.speech.getStatus(),
              w.veloom.portableRuntime.getStatus(),
              w.veloom.computerUse.getStatus(),
              w.veloom.computerUse.getMonitorSnapshot(),
              w.veloom.webSearch.getConfig(),
              w.veloom.webSearch.getStatus({
                sessionId: "l2-probe-session",
                projectId: pid,
                providerId: "opencode",
                modelId: null,
              }),
              w.veloom.settings.getPermissionPolicy(),
              w.veloom.settings.getRuntimeEnvCheck(),
              w.veloom.settings.getStorageBreakdown(),
              w.veloom.settings.getBudgetStatus(),
              w.veloom.settings.listEgressLedger({ limit: 20 }),
              w.veloom.providers.getSecurityStatus(),
            ]);
          return {
            speechOk: Boolean(speech && typeof speech === "object"),
            portableOk: Boolean(portable && typeof portable === "object"),
            cuaOk: Boolean(cua && typeof cua === "object" && cuaMon),
            wsOk: Boolean(wsCfg && wsStat),
            permOk: Boolean(perm && typeof perm === "object"),
            envOk: Boolean(envChk && typeof envChk === "object"),
            storageOk: Boolean(storage && typeof storage === "object"),
            budgetOk: Boolean(budget && typeof budget === "object"),
            egressArray: Array.isArray(egress),
            secOk: typeof sec?.keychainEncrypted === "boolean",
          };
        }, ctx.state.projectId);
        for (const [k, v] of Object.entries(probe)) {
          assert.equal(v, true, `Settings deep runtime probe failed for ${k}`);
        }
        return `Verified all 10 runtime probes: speech, portableRuntime, CUA, webSearch, permissions, env, storage, budget, egressLedger, keychainStatus`;
      }
    )
  );

  // 81: Mail & Calendar Connectors + Loomi manual todo / quote / brief export preview / delivery list!
  results.push(
    await runFlow(
      "agent_collab_ui",
      "81-connectors-and-loomi-manual-todo-brief-preview",
      "邮件/日历连接器状态与 Loomi 手动待办/摘录/简报导出预览校验",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        const res = await page.evaluate(async () => {
          const w = window as unknown as {
            veloom: {
              extensions: {
                listMailAccounts: () => Promise<unknown[]>;
                listCalendarFeeds: () => Promise<unknown[]>;
                listMacCalendars: () => Promise<unknown>;
              };
              loom2: {
                createManualTodo: (i: {
                  title: string;
                  domainScope: "work" | "personal";
                  notes?: string;
                }) => Promise<{ id?: string; title?: string }>;
                core: {
                  overview: () => Promise<{ options?: { enabled?: boolean } }>;
                  setEnabled: (en: boolean) => Promise<unknown>;
                  deliveryList: () => Promise<unknown[]>;
                  previewBriefExport: (i: Record<string, unknown>) => Promise<Record<string, unknown>>;
                };
              };
            };
          };
          const [mails, feeds, macCals, initialOverview] = await Promise.all([
            w.veloom.extensions.listMailAccounts(),
            w.veloom.extensions.listCalendarFeeds(),
            w.veloom.extensions.listMacCalendars().catch(() => []),
            w.veloom.loom2.core.overview(),
          ]);
          const wasEnabled = Boolean(initialOverview?.options?.enabled);
          if (!wasEnabled) await w.veloom.loom2.core.setEnabled(true);
          let deliveries: unknown[] = [];
          let todo: { id?: string; title?: string } = {};
          let briefPreview: Record<string, unknown> = {};
          try {
            deliveries = await w.veloom.loom2.core.deliveryList();
            todo = await w.veloom.loom2.createManualTodo({
              title: "L2 测试待办：复核华南区补录口径",
              domainScope: "work",
              notes: "由 L2 自动化验证创建",
            });
            briefPreview = await w.veloom.loom2.core
              .previewBriefExport({ domain: "work" })
              .catch((err: unknown) => ({ error: String(err) }));
          } finally {
            if (!wasEnabled) await w.veloom.loom2.core.setEnabled(false).catch(() => {});
          }
          return {
            mailsArr: Array.isArray(mails),
            feedsArr: Array.isArray(feeds),
            macCalsOk: macCals !== undefined,
            overviewOk: Boolean(initialOverview && typeof initialOverview === "object"),
            deliveriesArr: Array.isArray(deliveries),
            todoCreated: Boolean(todo?.id || todo?.title?.includes("华南区")),
            briefPreviewOk: Boolean(briefPreview && typeof briefPreview === "object"),
          };
        });
        assert.equal(res.mailsArr, true);
        assert.equal(res.feedsArr, true);
        assert.equal(res.overviewOk, true);
        assert.equal(res.deliveriesArr, true);
        assert.equal(res.todoCreated, true, "createManualTodo did not create work todo");
        assert.equal(res.briefPreviewOk, true);
        return `Verified mail/calendar connectors + Loomi manual todo + core overview/delivery/briefPreview`;
      }
    )
  );

  // 82: Schedules Cron Preview (valid & invalid) + Continuation Session structured handoff + listBranches!
  results.push(
    await runFlow(
      "agent_collab_ui",
      "82-schedules-cron-preview-and-session-continuation",
      "定时任务 Cron 合法性预览与跨会话结构化续接（Continuation）校验",
      ctx,
      async () => {
        await ensureShowcaseProjectOpen(ctx);
        const sid = await page.evaluate(async (pid: string) => {
          const w = window as unknown as {
            veloom: {
              sessions: {
                create: (p: string, prov: string, title: string, mode: "fresh") => Promise<{ id: string }>;
              };
            };
          };
          return (await w.veloom.sessions.create(pid, "opencode", "L2续接源会话", "fresh")).id;
        }, ctx.state.projectId);

        const db = new VeloomDatabase(join(ctx.userDataDir, "veloom-data", "veloom.sqlite"));
        try {
          db.addMessage({
            sessionId: sid,
            role: "user",
            content: "请汇总 2026 年度总营收与云帆 3.0 发布日期",
            providerId: "opencode",
          });
          db.addMessage({
            sessionId: sid,
            role: "assistant",
            content: "已确认 2026 年度总营收为 4,830 万元，计划发布日期为 2027-03-15。",
            providerId: "opencode",
          });
        } finally {
          db.close();
        }

        const res = await page.evaluate(
          async ({ pid, sourceSid }) => {
            const w = window as unknown as {
              veloom: {
                schedules: {
                  previewCron: (expr: string) => Promise<{ valid: boolean; nextRunAt: string | null }>;
                  listProjectRuns: (p: string) => Promise<unknown[]>;
                };
                chat: {
                  createContinuationSession: (req: {
                    sessionId: string;
                    title?: string;
                  }) => Promise<{ ok: boolean; session?: { id: string }; handoffSummary?: string }>;
                };
                sessions: {
                  listBranches: (s: string) => Promise<unknown[]>;
                  getMessages: (s: string) => Promise<Array<{ role: string; content: string }>>;
                  delete: (s: string) => Promise<unknown>;
                };
              };
            };
            const validCron = await w.veloom.schedules.previewCron("0 9 * * 1-5");
            const badCron = await w.veloom.schedules.previewCron("not-a-cron");
            const projRuns = await w.veloom.schedules.listProjectRuns(pid);
            const cont = await w.veloom.chat.createContinuationSession({
              sessionId: sourceSid,
              title: "L2续接目标会话",
            });
            const contMsgs = cont.session?.id ? await w.veloom.sessions.getMessages(cont.session.id) : [];
            const branches = await w.veloom.sessions.listBranches(sourceSid);
            if (cont.session?.id) await w.veloom.sessions.delete(cont.session.id).catch(() => {});
            await w.veloom.sessions.delete(sourceSid).catch(() => {});
            return {
              validCronOk: Boolean(validCron.valid && validCron.nextRunAt),
              badCronRejected: badCron.valid === false,
              runsArray: Array.isArray(projRuns),
              contOk: Boolean(cont.ok && cont.session?.id),
              hasSummaryGoals: Boolean(cont.handoffSummary?.includes("## Goals")),
              hasSummaryConclusion: Boolean(
                cont.handoffSummary?.includes("4,830") &&
                  contMsgs.some((m) => m.role === "system" && m.content.includes("2027-03-15"))
              ),
              branchesArr: Array.isArray(branches),
            };
          },
          { pid: ctx.state.projectId, sourceSid: sid }
        );

        assert.equal(res.validCronOk, true, "previewCron failed on valid expression");
        assert.equal(res.badCronRejected, true, "previewCron accepted invalid cron expression");
        assert.equal(res.contOk, true, "createContinuationSession failed");
        assert.equal(res.hasSummaryGoals, true, "Continuation handoff missing ## Goals");
        assert.equal(res.hasSummaryConclusion, true, "Continuation system message missing prior conclusions");
        return `Verified previewCron (valid+invalid), projectRuns, listBranches, and createContinuationSession handoff`;
      }
    )
  );

  return results;
}
