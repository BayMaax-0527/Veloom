import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  check,
  hash,
  iso,
  type ModelResponse,
  matchesReportedModel,
  requireItem,
} from "@veloom/context-loom/core/Contracts";
import { type CoreBackup, parseSnapshot } from "@veloom/context-loom/core/SnapshotSchema";
import { base, command, type TaskOperation } from "@veloom/context-loom/core/TaskContract";
import { runSleepConsolidation } from "@veloom/context-loom/lite/LoomConsolidation";
import {
  actOnCard,
  chat,
  createManual,
  learnPreference,
  parseCommand,
  stopPreference,
  updateWork,
} from "@veloom/context-loom/lite/LoomConversation";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import {
  buildMemoryDrawerView,
  rebindEntityAlias,
  unbindEntityAlias,
  withdrawMemoryFact,
} from "@veloom/context-loom/lite/LoomMemoryDrawer";
import {
  createManualStylePreference,
  surfaceOverdueFollowUpDrafts,
} from "@veloom/context-loom/lite/LoomOutboundFollowUp";
import { buildPreMeetingBrief, listUpcomingMeetings } from "@veloom/context-loom/lite/LoomPreMeetingBrief";
import { dispatchPreMeetingBrief } from "@veloom/context-loom/lite/LoomPreMeetingPush";
import { nextResearchCheck } from "@veloom/context-loom/lite/LoomResearch";
import { combineHistory, restoreLite } from "@veloom/context-loom/lite/LoomRetention";
import {
  nextWake,
  publishAlarms,
  publishDigest,
  reserveBanner,
} from "@veloom/context-loom/lite/LoomSchedule";
import { type LiteTurnSearchQuery, viewLoomAroundTurn } from "@veloom/context-loom/lite/LoomTurnSearch";
import { type LiteIO, runLoom } from "@veloom/context-loom/lite/LoomUnderstand";
import { viewLoom, visibleWork } from "@veloom/context-loom/lite/LoomView";
import { getWork, permitted, saveSteps, steps, type Work } from "@veloom/context-loom/lite/LoomWork";
import type { CoreProgress, CoreState, RunTrigger } from "@veloom/shared/LoomCoreTypes.js";
import type { LiteRequest } from "@veloom/shared/LoomLite.js";
import type { LoomActionItem } from "@veloom/shared/LoomTypes.js";
import { isLocalOnlyModelEndpoint } from "@veloom/shared/PrivacyRouting.js";
import type { AppliedProduct } from "./ActionDelivery.js";
import { isWithinQuietHours } from "./BackupDiagnostics.js";
import { type Access, ReadSession } from "./CoreAccess.js";
import { coreRoute } from "./CoreProvider.js";
import { pairedReaderSources, primaryLaneReaderSources, selectedReader } from "./CoreRoutes.js";
import {
  appendReadOnlyFactInspectCards,
  enrichFactSearchHits,
  findStaleUrgentSources,
  IDLE_CONSOLIDATION_MIN_INTERVAL_MS,
  resolveFactMutationFocusSource,
  type SleepConsolidationHook,
  searchTurnsWithFactInspect,
  shouldRunIdleConsolidation,
  syncPreUrgentStaleSources,
} from "./LiteDeliveryFeedback.js";
import { readLiteFile, verifyLitePlan } from "./LiteFile.js";
import { activeGrants, revokeGrant } from "./LiteGrants.js";
import { projectLiteDocuments, searchLiteRecords } from "./LiteProjection.js";
import { createPublicResearch } from "./LiteResearch.js";
import {
  collectLiteSources,
  importLiteClear,
  lookupRequestedOriginals,
  readingsLite,
  syncLiteSources,
} from "./LiteSources.js";
import type { LiteStateClient } from "./LiteStateHost.js";
import { attachSupplementCandidatesToView, handleApproveSupplementCommand } from "./LiteSupplementMatch.js";
import { purgeLegacyTemporaryBuffers, releaseTemporaryBuffers } from "./LiteTemporaryBuffer.js";
import { handleTemporaryScope, nextTemporaryWake, runTemporaryScopes } from "./LiteTemporaryScope.js";
import { collectWatched, watchTargets } from "./LiteWatch.js";
import { extractLiteGlossaryTerms } from "./LoomGlossaryTerms.js";
import { executeLoomi, foregroundModel, foregroundModels } from "./LoomiExecution.js";
import { handleProduct } from "./LoomiFiles.js";
import { LoomiRuns } from "./LoomiRuns.js";
import { LoomiSettings } from "./LoomiSettings.js";
import { notifyLoomReply } from "./LoomNotification.js";
import type { MainRuntime } from "./MainRuntime.js";
import { isRuntimeQuiescing } from "./RuntimeQuiesceState.js";
import { sendTypedRendererEvent } from "./SecureIpcPush.js";

function action(w: Work): LoomActionItem {
  const v = base(w.work_id, w.title, w.domain, iso(w.created_at), iso(w.updated_at));
  const s = steps(w);
  v.origin = w.origin === "manual" ? "user" : "ai";
  v.reasoningView.origin = v.origin === "user" ? "本人添加" : "智能体";
  v.reasoningView.goal = w.progress_note;
  v.dueAt = w.due_at ? iso(w.due_at) : null;
  v.draftText = w.progress_note;
  v.snoozedUntil = s.deferred ? iso(s.deferred) : null;
  v.status =
    w.progress_state === "done"
      ? "completed_manually"
      : w.progress_state === "cancelled"
        ? "dismissed"
        : "pending";
  if (s.sensitive) v.reasoningView.risks = [s.sensitive];
  return v;
}
export class LiteAssistant {
  readonly store: LoomLiteDb;
  delivery?: import("./ActionDelivery.js").ActionDelivery;
  sleepConsolidationHook?: SleepConsolidationHook;
  private readonly runs: LoomiRuns;
  private readonly inspectedFactIds = new Set<string>();
  private lastConsolidationAt = 0;
  private models: ReturnType<typeof foregroundModels> = [];
  state(popup = false) {
    const prompts = popup ? this.runs.pendingPrompts(true) : undefined;
    return {
      models: this.models,
      executions: this.runs.list(popup),
      ...(prompts
        ? { pendingPermissions: prompts.permissions, pendingElicitations: prompts.elicitations }
        : {}),
    };
  }
  isPopupSession(sessionId: string): boolean {
    return this.runs.isPopupSession(sessionId);
  }
  private readonly settings: LoomiSettings;
  progress?: CoreProgress;
  private readonly foreground = new Set<ReadSession>();
  private lastPrune = 0;
  constructor(
    private readonly rt: MainRuntime,
    private readonly access: () => Promise<Access>,
    private readonly notify: (reason: string) => void
  ) {
    this.settings = new LoomiSettings(rt);
    this.store = new LoomLiteDb(join(rt.dataDir, "loom-core", "loom-lite.sqlite"));
    purgeLegacyTemporaryBuffers(this.store);
    this.runs = new LoomiRuns(rt, this.store, () => this.notify("execution"));
  }
  async open(worker: LiteStateClient) {
    importLiteClear(this.store, await worker.call("clearWatermarks"));
  }
  snapshot(baseSnapshot: CoreBackup, guards: string[] = []): CoreBackup {
    const deliveryGuards = [...new Set([...(baseSnapshot.data.deliveryGuards ?? []), ...guards])].sort();
    const data = {
      ...baseSnapshot.data,
      ...(deliveryGuards.length ? { deliveryGuards } : {}),
      lite: { ...this.store.backup({ includePanels: true }) },
    };
    return { data, digest: hash(data) };
  }
  prepareRestore(value: CoreBackup) {
    parseSnapshot(value);
    if (!value.data.lite) {
      return () => {
        this.progress = undefined;
      };
    }
    const scratch = new LoomLiteDb(":memory:");
    try {
      scratch.restore(value.data.lite);
      const incoming = scratch.backup({ includePanels: true });
      const history = combineHistory(this.store.backup(), incoming);
      scratch.restore(history);
      return () => {
        this.store.tx(() => restoreLite(this.store.db, combineHistory(this.store.backup(), incoming), true));
        this.progress = undefined;
      };
    } finally {
      scratch.close();
    }
  }
  cancel() {
    this.runs.cancel();
    for (const s of this.foreground) s.close();
  }
  close() {
    this.cancel();
    releaseTemporaryBuffers(this.store);
    this.store.close();
  }
  glossaryTerms(limit = 36): string[] {
    const db = this.store.db;
    if (!db.isOpen) return [];
    const candidates: string[] = [];
    const works = db
      .prepare(
        "SELECT domain, topic_key, counterparty_name, next_steps_json, citations_json FROM work_items WHERE domain='work' AND progress_state NOT IN ('done','cancelled') ORDER BY updated_at DESC LIMIT 64"
      )
      .all() as unknown as Pick<
      Work,
      "domain" | "topic_key" | "counterparty_name" | "next_steps_json" | "citations_json"
    >[];
    for (const w of works) {
      if (steps(w as Work).sensitive || !permitted(db, w, true)) continue;
      candidates.push(w.topic_key, w.counterparty_name);
    }
    const facts = db
      .prepare(
        "SELECT domain, topic_key, citations_json FROM narrative_facts WHERE domain='work' AND recorded_until IS NULL AND invalid_at IS NULL ORDER BY created_at DESC LIMIT 64"
      )
      .all() as { domain: "work"; topic_key: string; citations_json: string }[];
    for (const f of facts) {
      if (!permitted(db, f, true)) continue;
      candidates.push(f.topic_key);
    }
    return extractLiteGlossaryTerms(candidates, limit);
  }
  project(access: Access): CoreState {
    this.models = foregroundModels(access);
    syncLiteSources(this.store, access);
    return {
      options: access.options,
      coverage: access.enabled ? readingsLite(this.store, access) : [],
      documents: projectLiteDocuments(this.store.db, access.enabled),
      actions: visibleWork(this.store.db, access.enabled)
        .filter((w) => w.item_kind === "owner_todo" && !w.muted)
        .map(action),
      progress:
        access.enabled && access.auth.revision === this.progress?.scopeRevision ? this.progress : undefined,
    };
  }
  searchLite(query: string, enabled: boolean) {
    return enrichFactSearchHits(
      this.store.db,
      searchLiteRecords(this.store.db, enabled, query),
      this.inspectedFactIds
    );
  }
  searchTurns(options: LiteTurnSearchQuery, enabled: boolean) {
    return searchTurnsWithFactInspect(this.store.db, options, enabled, this.inspectedFactIds);
  }
  viewAroundTurn(turnId: string, enabled: boolean, options?: { before?: number; after?: number }) {
    return appendReadOnlyFactInspectCards(
      this.store.db,
      viewLoomAroundTurn(this.store.db, enabled, turnId, options),
      enabled,
      this.inspectedFactIds
    );
  }
  legacy(raw: TaskOperation, enabled: boolean) {
    const r = command.parse(raw);
    const db = this.store.db,
      now = Date.now();
    if (r.op === "create") {
      const id = "manual:" + randomUUID();
      createManual(
        this.store,
        {
          op: "create",
          requestId: id,
          title: r.title,
          domain: r.domainScope,
          dueAt: r.dueAt ? Date.parse(r.dueAt) : undefined,
        },
        now,
        { id, note: r.notes, local: !enabled }
      );
      return action(requireItem(getWork(db, id)));
    }
    const w = requireItem(getWork(db, r.actionId), "未找到工作");
    check(permitted(db, w, false) && (enabled || w.origin === "manual"), "工作不可用");
    if (r.op === "snooze" || r.op === "pin" || r.op === "unpin") {
      const s = steps(w);
      if (r.op === "snooze") {
        s.deferred = r.until ? Date.parse(r.until) : undefined;
        s.notifyAt = s.deferred;
      } else s.pin = r.op === "pin";
      saveSteps(db, w, s);
    } else if (r.op === "domain" || (r.op === "update" && r.domainScope !== w.domain)) {
      check(w.origin === "manual", "不能更改来源授权域");
      check(w.domain === r.domainScope, "请在指定范围内重新记录，避免跨域共享材料");
    } else if (r.op !== "view" && r.op !== "dismissCloseHint") {
      updateWork(
        this.store,
        {
          op: "update",
          workId: r.actionId,
          revision: w.revision,
          ...(r.op === "update"
            ? { title: r.title, dueAt: r.dueAt ? Date.parse(r.dueAt) : null }
            : {
                progress: r.op === "complete" ? "done" : r.op === "reopen" ? "open" : "cancelled",
                ...(r.op === "dismiss" && r.suppressCategory ? { muted: true } : {}),
              }),
        },
        now,
        enabled,
        r.op === "update" ? r.notes : r.op === "complete" ? r.note : undefined
      );
    }
    return action(requireItem(getWork(db, r.actionId)));
  }
  private io(session: ReadSession, progress?: CoreProgress): LiteIO {
    const access = session.access;
    const sel = access.auth.selection;
    const signal = session.controller.signal;
    const send = () => {
      if (progress) sendTypedRendererEvent(this.rt.mainWindow, "veloom:core:progress", progress);
    };
    const ctx: LiteIO & {
      pairedReaderSources?: Map<string, string[]>;
      primaryLaneReaderSources?: Set<string>;
    } = {
      now: Date.now(),
      refreshNow() {
        ctx.now = Date.now();
      },
      owner: sel.name || access.options.suggestedIdentity?.name || "",
      role: sel.role,
      rules: sel.rules,
      signal,
      quiet: isWithinQuietHours(this.rt.cachedPreferences.quietHours),
      digestTime: sel.automation?.digestTime,
      allowQuietOverride: sel.automation?.allowQuietOverride === true,
      quietEnd: this.rt.cachedPreferences.quietHours?.enabled
        ? this.rt.cachedPreferences.quietHours.end
        : undefined,
      publicResearch: createPublicResearch(session),
      authRevision: access.auth.revision,
      crossDomain: sel.automation?.crossDomain === true,
      readerSources: new Set(access.routes.approved.keys()),
      pairedReaderSources: pairedReaderSources(access.routes, access.auth.bindings),
      primaryLaneReaderSources: primaryLaneReaderSources(access.routes, access.auth.bindings),
      hasLightModel: Boolean(access.routes.primary.light),
      onChange: () => this.notify("progress"),
      remainingCalls: () => session.remainingCalls,
      readFile: (id, offset) => readLiteFile(access, this.store.db, id, offset),
      verifyPlan: (p) => verifyLitePlan(access, this.store.db, p),
      lookup: (ids) => lookupRequestedOriginals(this.store, session, ids),
      infer: async (request) => {
        const route =
          request.stage === "S1"
            ? selectedReader(access.routes, request.source)
            : coreRoute(access.routes.primary, request.stage);
        const start = Date.now();
        const job = { type: "request" as const, id: 0, token: session.token };
        if (progress) {
          progress.stage = request.stage;
          progress.activeCalls = [
            {
              id: request.hash,
              startedAt: iso(start),
              attempt: 1,
              model: route.model,
              stage: request.stage,
              source: request.source,
            },
          ];
          send();
        }
        let response: ModelResponse | undefined, error: string | undefined;
        try {
          response = (await session.handle(
            { ...job, query: { kind: "infer", request } },
            signal
          )) as ModelResponse;
          signal.throwIfAborted();
          const effectiveModel = response.selectedModel || route.model;
          check(
            !response.rejected && matchesReportedModel(effectiveModel, response.reported),
            response.rejected || "模型回报与所选模型不符"
          );
          await session.handle({ ...job, query: { kind: "check" } }, signal);
          return response.text;
        } catch (e) {
          error = e instanceof Error ? e.message : "推理未完成";
          throw e;
        } finally {
          if (progress) {
            progress.activeCalls = [];
            progress.calls.push({
              stage: request.stage,
              source: request.source,
              provider: response?.selectedProvider || route.provider,
              model: response?.selectedModel || route.model,
              reported: response?.reported ?? "",
              inputHash: request.hash,
              elapsedMs: Date.now() - start,
              tokens: response?.tokens,
              attempt: 1,
              error,
            });
            send();
          }
        }
      },
    };
    return ctx;
  }
  async command(raw: LiteRequest, popup = false) {
    const r = parseCommand(raw);
    if (r.op === "revokeGrant") revokeGrant(this.store, this.delivery?.delegations, r, popup);
    if (r.op === "stop") this.runs.cancel(r.requestId, popup);
    const access = await this.access();
    const { store } = this;
    syncLiteSources(store, access);
    this.models = foregroundModels(access);
    const view = async (limit?: number, around?: { turnId: string; before?: number; after?: number }) =>
      attachSupplementCandidatesToView(
        store,
        access,
        {
          ...(around
            ? this.viewAroundTurn(around.turnId, access.enabled, {
                before: around.before,
                after: around.after,
              })
            : appendReadOnlyFactInspectCards(
                store.db,
                viewLoom(store.db, access.enabled, limit),
                access.enabled,
                this.inspectedFactIds
              )),
          ...(access.enabled && !popup
            ? { grants: activeGrants(store, access.auth, this.delivery?.delegations) }
            : {}),
          ...this.state(popup),
        },
        { dataDir: this.rt.dataDir, popup }
      );
    if (r.op === "search") {
      check(!popup, "请在主窗口搜索历史动态");
      const search = this.searchTurns(
        {
          query: r.query,
          domain: r.domain ?? "all",
          date: r.date,
          deliverablesOnly: r.deliverablesOnly,
          limit: r.limit,
          cursor: r.cursor,
          includeOrphanCards: true,
          includeFacts: !r.deliverablesOnly,
          maskSensitive: true,
        },
        access.enabled
      );
      return { turns: [], cards: [], work: [], gaps: [], search };
    }
    if (r.op === "view" || r.op === "stop" || r.op === "revokeGrant") {
      return r.op === "view" && r.aroundTurnId
        ? await view(r.limit, { turnId: r.aroundTurnId, before: r.before, after: r.after })
        : await view(r.op === "view" ? r.limit : undefined);
    }
    if (r.op === "previewProduct") {
      check(access.enabled && !popup, "请在主窗口打开成果");
      const preview = await handleProduct(this.rt, store, r, access);
      check((await this.access()).enabled, "当前不可查看该成果");
      return { turns: [], cards: [], work: [], gaps: [], preview };
    }
    if (r.op === "openProduct" || r.op === "saveProduct") {
      check(access.enabled && !popup, "请在主窗口打开成果");
      await handleProduct(this.rt, store, r, access, () => {
        void this.preference({ cardId: r.cardId, productId: r.productId, revision: r.revision }).catch(
          () => {}
        );
      });
      return await view();
    }
    if (r.op === "create") {
      const workId = createManual(store, r, Date.now(), { local: !access.enabled });
      return { ...(await view()), workId };
    } else if (r.op === "update") updateWork(store, r, Date.now(), access.enabled);
    else if (r.op === "approve_supplement") {
      await handleApproveSupplementCommand({
        store,
        access,
        request: r,
        popup,
        refresh: this.access,
        dataDir: this.rt.dataDir,
      });
      this.notify("supplement");
    } else {
      check(access.enabled, "请先开启智能体");
      if (r.op === "read")
        store.db
          .prepare("UPDATE agent_turns SET unread=0 WHERE turn_id IN (SELECT value FROM json_each(?))")
          .run(JSON.stringify(r.turnIds));
      else if (r.op === "memoryDrawer") {
        return { ...(await view()), memoryDrawer: buildMemoryDrawerView(store, r.domain ?? "work") };
      } else if (r.op === "upcomingMeetings") {
        const nowMs = Date.now();
        const meetings = r.domain
          ? listUpcomingMeetings(store.db, r.domain, nowMs)
          : [
              ...listUpcomingMeetings(store.db, "work", nowMs),
              ...listUpcomingMeetings(store.db, "personal", nowMs),
            ].sort((a, b) => a.startAt - b.startAt);
        return { ...(await view()), upcomingMeetings: meetings };
      } else if (r.op === "preMeetingBrief") {
        return {
          ...(await view()),
          preMeetingBrief: buildPreMeetingBrief(store, {
            domain: r.domain ?? "work",
            meetingOriginalId: r.meetingOriginalId,
            personQuery: r.personQuery,
          }),
        };
      } else if (r.op === "publishPreMeetingBrief") {
        return {
          ...(await view()),
          publishedBriefTurnId: (await this.runBrief(access, Date.now(), r)).turnId,
        };
      } else if (r.op === "withdrawFact") {
        withdrawMemoryFact(store, r.factId, Date.now(), r.domain);
        this.notify("correction");
      } else if (r.op === "unbindAlias") {
        unbindEntityAlias(store, r.domain ?? "work", r.left, r.right, Date.now());
        this.notify("correction");
      } else if (r.op === "rebindAlias") {
        rebindEntityAlias(store, r.factId, Date.now(), r.domain);
        this.notify("correction");
      } else if (r.op === "addStyleRule") {
        createManualStylePreference(store, {
          domain: r.domain ?? "work",
          scopeTarget: r.scopeTarget,
          styleCategory: r.styleCategory,
          text: r.text,
        });
        this.notify("correction");
      } else if (r.op === "recordDraftAdopted") {
        void this.preference({ cardId: r.cardId, productId: r.productId, revision: r.revision });
      } else if (r.op === "stopPreference") {
        stopPreference(store, r.factId, Date.now());
        this.notify("correction");
      } else if (r.op === "correct" || r.op === "undo") {
        const changed = r.op === "correct" ? store.correct(r.factId, r.text, r.validFrom) : undefined;
        if (!changed) store.undoCorrection(r.factId);
        this.notify("correction");
        if (!access.options.unavailable) {
          const source = resolveFactMutationFocusSource(store.db, r.op, changed ?? r.factId);
          if (source) {
            const session = new ReadSession(this.rt, access);
            this.foreground.add(session);
            try {
              await runLoom(store, { ...this.io(session), focus: [String(source)], quiet: true });
            } finally {
              session.close();
              this.foreground.delete(session);
            }
          }
        }
      } else {
        const session = new ReadSession(this.rt, access);
        this.foreground.add(session);
        try {
          const io = this.io(session);
          if (r.op === "chat") {
            let changed = false;
            const model = foregroundModel(this.rt, r, access);
            const configure =
              (
                signal: AbortSignal | undefined,
                userId?: string
              ): import("@veloom/context-loom/lite/LoomSettings").ConfigureLoomi =>
              async (action) => {
                signal?.throwIfAborted();
                if (action.op === "temporary" || action.op === "delegation") {
                  const current = await this.access();
                  signal?.throwIfAborted();
                  check(
                    current.enabled && current.auth.revision === access.auth.revision,
                    "授权已更新，请重新核对范围"
                  );
                  if (action.op === "temporary")
                    return handleTemporaryScope(
                      store,
                      current,
                      r.domain ?? "work",
                      r.text,
                      action,
                      popup,
                      this.rt.db,
                      signal,
                      this.rt,
                      this.access
                    );
                  return requireItem(this.delivery).delegations.configure(
                    action,
                    r.domain ?? "work",
                    r.text,
                    popup,
                    signal,
                    requireItem(userId, "请在 Loomi 对话中明确委托")
                  );
                }
                changed = action.op !== "inspect" && !popup;
                return this.settings.handle(action, access.options, r.domain ?? "work", r.text, popup);
              };
            if (!model && r.attachments?.length) throw new Error("请选择可用的对话模型，附件尚未发送");
            const replyId = model
              ? await this.runs.run(r, popup, async (run) => {
                  const live = {
                    ...io,
                    now: Date.now(),
                    signal: AbortSignal.any([session.controller.signal, run.signal]),
                  };
                  return chat(store, live, r, false, configure(live.signal, run.userId), {
                    userId: run.userId,
                    replyId: run.replyId,
                    finish: run.finish,
                    auth: access.auth,
                    execute: (input) =>
                      executeLoomi(this.rt, store, live, r, run, input, access, this.access, model, popup),
                  });
                })
              : await chat(store, io, r, true, configure(io.signal));
            if (changed) syncLiteSources(store, await this.access());
            return { ...(await view()), replyId };
          } else await actOnCard(store, r, io);
        } finally {
          session.close();
          this.foreground.delete(session);
        }
      }
    }
    return await view();
  }
  private async withEventSession<T>(access: Access, fn: (io: LiteIO) => Promise<T>) {
    const session = new ReadSession(this.rt, access, undefined, undefined, "event");
    this.foreground.add(session);
    try {
      return await fn(this.io(session));
    } finally {
      session.close();
      this.foreground.delete(session);
    }
  }
  async preference(applied: AppliedProduct) {
    const access = await this.access();
    if (!access.enabled || access.options.unavailable || !this.store.db.isOpen) return;
    await this.withEventSession(access, (io) => learnPreference(this.store, io, applied));
  }
  private banner(
    created: number,
    settings: NonNullable<Access["auth"]["selection"]["automation"]>,
    urgent = false,
    override = false,
    turnIds?: string[]
  ) {
    if (this.rt.isQuitting || !settings.notifications) return;
    const release = reserveBanner(this.store, created, Date.now(), urgent, turnIds);
    if (release)
      notifyLoomReply(
        this.rt,
        settings,
        release,
        override,
        turnIds?.length ??
          Number(
            this.store.db
              .prepare("SELECT count(*) n FROM agent_turns WHERE role='assistant_proactive' AND created_at=?")
              .get(created)?.n
          ),
        { urgent, turnIds }
      );
  }
  private runBrief(access: Access, now: number, req?: LiteRequest, io?: LiteIO) {
    const useModel = !access.options.unavailable;
    return dispatchPreMeetingBrief(this.store, {
      now,
      io,
      req: req?.op === "publishPreMeetingBrief" ? req : undefined,
      withSession: useModel && !io ? (fn) => this.withEventSession(access, fn) : undefined,
      external: useModel && !(access.profile && isLocalOnlyModelEndpoint(access.profile.baseUrl)),
      onPublished: (ids, b) => {
        this.notify("digest");
        if (b && !io?.quiet && access.auth.selection.automation?.notifications)
          this.banner(now, access.auth.selection.automation, false, false, ids);
      },
    });
  }
  alarms(access: Access) {
    const settings = access.auth.selection.automation;
    if (
      !access.enabled ||
      !settings ||
      this.rt.isQuitting ||
      isWithinQuietHours(this.rt.cachedPreferences.quietHours)
    )
      return;
    syncLiteSources(this.store, access);
    const now = Date.now();
    const surfacedFollowUps = surfaceOverdueFollowUpDrafts(this.store, now);
    if (surfacedFollowUps.length > 0) this.notify("digest");
    const ids: string[] = [];
    if (publishAlarms(this.store, now, ids)) {
      this.notify("digest");
      if (settings.notifications) this.banner(now, settings, false, false, ids);
    }
    void this.runBrief(access, now);
  }
  digest(access: Access, at: number) {
    const settings = access.auth.selection.automation;
    if (
      !access.enabled ||
      !settings?.digestTime ||
      this.rt.isQuitting ||
      isWithinQuietHours(this.rt.cachedPreferences.quietHours)
    )
      return false;
    syncLiteSources(this.store, access);
    const now = Date.now();
    const ids: string[] = [];
    if (publishDigest(this.store, at, now, settings.digestTime, ids)) {
      this.notify("digest");
      if (settings.notifications) this.banner(now, settings, false, false, ids);
    }
    return true;
  }
  directDue(now: number): boolean {
    return (
      nextTemporaryWake(this.store.db) <= now ||
      nextResearchCheck(this.store, now) <= now ||
      !!this.delivery?.delegations.due(now)
    );
  }
  due(digestTime?: string) {
    const now = Date.now();
    const direct = this.directDue(now);
    if (!direct && nextWake(this.store.db, digestTime, true) > now) return;
    // Failures defer individual originals or checks in their durable records.
    return [
      ...new Set([
        ...watchTargets(this.store, now, digestTime).keys(),
        ...findStaleUrgentSources(this.store.db, now),
      ]),
    ];
  }
  async run(
    session: ReadSession,
    trigger: RunTrigger,
    worker: LiteStateClient,
    focus?: string[],
    clock = false,
    targets = focus
  ) {
    const { access } = session;
    const progress: CoreProgress = {
      runId: session.token,
      scopeRevision: access.auth.revision,
      trigger,
      stage: "S0",
      startedAt: iso(Date.now()),
      calls: [],
      issues: [],
      status: "running",
    };
    this.progress = progress;
    sendTypedRendererEvent(this.rt.mainWindow, "veloom:core:progress", progress);
    const { cursor, priority, eventQuota, sourceEvents, retryEvents, charge } = await worker.call(
      "priorities",
      {
        runId: session.token,
        revision: access.auth.revision,
        trigger,
        targets,
        clock,
      }
    );
    const confirmed = new Set<string>();
    try {
      session.controller.signal.throwIfAborted();
      syncLiteSources(this.store, access);
      const result =
        clock && !focus?.length
          ? { added: 0, sources: [], calls: [], gaps: [] }
          : clock && focus
            ? await collectWatched(this.store, session, focus, priority)
            : await collectLiteSources(this.store, session, focus, priority);
      const preUrgent = await syncPreUrgentStaleSources({
        rt: this.rt,
        store: this.store,
        session,
        alreadySynced: result.sources,
      });
      const syncedSources = [...new Set([...result.sources, ...preUrgent.syncedSources])];
      const watch = "watch" in result ? (result.watch as LiteIO["watch"]) : undefined;
      progress.issues.push(...result.gaps, ...preUrgent.gaps);
      progress.calls.push(...result.calls, ...preUrgent.calls);
      const coverage = readingsLite(this.store, access);
      progress.sources = coverage
        .filter((c) => syncedSources.includes(c.source))
        .map((c) => ({
          source: c.source,
          enqueuedAt: progress.startedAt,
          finishedAt: iso(Date.now()),
          status: c.status === "complete" ? "complete" : c.status === "failed" ? "failed" : "partial",
          pages: 1,
        }));
      const io = this.io(session, progress);
      const batched = !clock && ["chat", "event", "capture"].includes(trigger);
      const unfocused = !focus?.length || clock;
      const hasActiveForeground = () =>
        (this.runs?.list().length ?? 0) > 0 || (this.foreground?.size ?? 0) > 0;
      const intervalElapsed = io.now - (this.lastConsolidationAt ?? 0) >= IDLE_CONSOLIDATION_MIN_INTERVAL_MS;
      const idleConsolidationDue =
        unfocused &&
        trigger !== "manual" &&
        (shouldRunIdleConsolidation({
          db: this.store.db,
          now: io.now,
          lastConsolidationAt: this.lastConsolidationAt ?? 0,
          hasActiveForeground: hasActiveForeground(),
        }) ||
          (trigger === "periodic" && intervalElapsed && !hasActiveForeground() && this.store.db.isOpen));
      const working: LiteIO = {
        ...io,
        eventQuota: eventQuota
          ? {
              ...eventQuota,
              remaining: Math.max(0, eventQuota.remaining - Number(batched && charge !== false)),
            }
          : undefined,
        sourceEvents: clock
          ? retryEvents
          : sourceEvents?.filter((e) => !targets || targets.includes(e.source)),
        onReviewed: (source) => confirmed.add(source),
        localAlarmClock: true,
        watch,
        gaps: (domain, source) =>
          [
            ...(watch?.gaps.filter((g) => g.domain === domain).map((g) => g.note) ?? []),
            ...coverage
              .filter((c) => !source || c.source === source)
              .filter((c) =>
                access.auth.bindings.some((b) => b.source === c.source && b.domain === domain && !b.localOnly)
              )
              .flatMap((c) => c.gaps.map((note) => c.label + " · " + note)),
          ].slice(0, 24),
        checkedSources: [
          ...(watch?.checked ?? []),
          ...progress.sources.filter((s) => s.status === "complete").map((s) => s.source),
        ],
        focus: clock ? undefined : focus,
        clock,
        batched,
        review: trigger === "periodic" || trigger === "manual" || idleConsolidationDue,
      };
      const temporary = await runTemporaryScopes(
        this.store,
        access,
        working,
        this.rt.db,
        this.rt,
        this.access
      );
      const maxConsolidationCursor = () =>
        this.store.db.isOpen
          ? Number(
              (
                this.store.db
                  .prepare(
                    "SELECT max(last_synced_at) AS t FROM sources_cursor WHERE source_id LIKE 'consolidate:%'"
                  )
                  .get() as { t?: number | null } | undefined
              )?.t ?? 0
            )
          : 0;
      const cursorBeforeRun = maxConsolidationCursor();
      const response = await runLoom(this.store, working);
      const cursorAfterRun = maxConsolidationCursor();
      const consolidatedInRunLoom = cursorAfterRun > cursorBeforeRun;
      if (consolidatedInRunLoom) {
        this.lastConsolidationAt = Math.max(this.lastConsolidationAt, cursorAfterRun);
      }
      if (
        idleConsolidationDue &&
        (!consolidatedInRunLoom || Boolean(this.sleepConsolidationHook)) &&
        !isRuntimeQuiescing(this.rt) &&
        !this.rt.isQuitting &&
        !session.controller.signal.aborted &&
        this.store.db.isOpen &&
        !hasActiveForeground()
      ) {
        try {
          if (this.sleepConsolidationHook) {
            await this.sleepConsolidationHook(this.store, working);
            if (!session.controller.signal.aborted) {
              this.lastConsolidationAt = Date.now();
            }
          } else {
            const results = await runSleepConsolidation(this.store, working, { minReviewPending: 0 });
            if (!session.controller.signal.aborted && results.some((r) => r.clustersProcessed > 0)) {
              this.lastConsolidationAt = Date.now();
            }
          }
        } catch (err) {
          session.controller.signal.throwIfAborted();
          progress.issues.push(err instanceof Error ? err.message : "记忆整合未完成");
        }
      }
      response.published +=
        temporary.published + (await this.runBrief(access, working.now, undefined, working)).turnIds.length;
      progress.issues.push(...temporary.issues, ...response.issues);
      if (this.delivery)
        progress.issues.push(
          ...(await this.delivery.delegations.run(this.store, working, () => {
            response.published++;
          }))
        );
      if (
        response.published &&
        !io.digestTime &&
        (!io.quiet || response.quietOverride) &&
        access.auth.selection.automation?.notifications &&
        trigger !== "manual" &&
        trigger !== "retry"
      ) {
        this.banner(io.now, access.auth.selection.automation, response.urgent, response.quietOverride);
      }
      if (Date.now() - this.lastPrune >= 86400000) {
        this.store.prune();
        this.lastPrune = Date.now();
      }
      progress.status = progress.issues.length ? "partial" : "completed";
    } catch (e) {
      progress.status = session.controller.signal.aborted ? "cancelled" : "failed";
      if (progress.status === "failed") progress.issues.push(e instanceof Error ? e.message : "更新未完成");
    } finally {
      progress.finishedAt = iso(Date.now());
      if (session.controller.signal.aborted) progress.status = "cancelled";
      await worker.call("settled", progress, cursor, { confirmed: [...confirmed], clock });
      sendTypedRendererEvent(this.rt.mainWindow, "veloom:core:progress", progress);
    }
    return progress;
  }
}
