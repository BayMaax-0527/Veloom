import { randomUUID } from "node:crypto";
import {
  type Authorization,
  type Binding,
  check,
  hash,
  type LookbackReply,
  type LookbackTarget,
  type ModelResponse,
  matchesReportedModel,
  PIPELINE_MAX_CALLS,
  type ReadIndex,
  type ReadPage,
  type Request,
  requireItem,
} from "@veloom/context-loom/core/Contracts.js";
import type { CoreCall, CoreSelection } from "@veloom/shared/LoomCoreTypes.js";
import { modelSupportsVision } from "@veloom/shared/ModelRegistry.js";
import type { MailAccountConfig } from "@veloom/shared/OfficeConnectorTypes.js";
import {
  evaluatePrivacySignals,
  isLocalOnlyModelEndpoint,
  isPrivacyModeEnabled,
} from "@veloom/shared/PrivacyRouting.js";
import { createReversiblePiiShield } from "@veloom/shared/ReversiblePiiShield.js";
import type { Access } from "./CoreAccess.js";
import { runCoreAcpCompletion } from "./CoreAcpModel.js";
import { readCalendar } from "./CoreCalendar.js";
import { type CaptureIndex, type CaptureReads, readCaptures } from "./CoreCaptures.js";
import { visionRequest, visionText } from "./CoreCaptureVision.js";
import { readChat } from "./CoreChatSource.js";
import { sourceFor } from "./CoreConnectorSession.js";
import { grantForBinding, readConnector } from "./CoreConnectors.js";
import { reviewOriginal } from "./CoreLookback.js";
import { mailBinding, readMailbox } from "./CoreMail.js";
import { coreEngineCompletion } from "./CoreModel.js";
import { coreRoute } from "./CoreProvider.js";
import { sameReaders, selectedReader } from "./CoreRoutes.js";
import { readProject } from "./CoreSources.js";

export type HostQuery =
  | { kind: "lookback"; binding: Binding; target: LookbackTarget; until: string }
  | { kind: "check" }
  | { kind: "infer"; request: Request }
  | { kind: "pull"; binding: Binding; until: string; cursor: string; known?: ReadIndex; priority?: string[] }
  | { kind: "release"; source: string };
export type HostResult = ReadPage | LookbackReply | ModelResponse | null | void;
export type HostJob = { type: "request"; id: number; token: string; query: HostQuery };

import { electronFetch, type MainRuntime } from "./MainRuntime.js";
import { computeBudgetStatus } from "./SettingsSystemIpc.js";

export class CoreBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CoreBudgetError";
  }
}

export function budget(rt: MainRuntime, automatic = true) {
  const preferences = rt.cachedPreferences.budget;
  if (
    !preferences?.pauseBackgroundOnLimit ||
    !((preferences.dailyLimitUsd ?? 0) > 0 || (preferences.monthlyLimitUsd ?? 0) > 0)
  )
    return;
  let status: ReturnType<typeof computeBudgetStatus>;
  try {
    status = computeBudgetStatus(rt);
  } catch {
    throw new CoreBudgetError("无法核对账本中的预算限额，请查看用量与预算");
  }
  if (status.pauseBackgroundOnLimit && (status.dailyExceeded || status.monthlyExceeded))
    throw new CoreBudgetError("已达预算上限，请核对用量与预算");
  if (automatic && !status.allowUnpricedBackground && status.loomBudgetGap) {
    const period = status.loomBudgetGap === "daily" ? "今日" : "近 30 天";
    throw new CoreBudgetError(
      period + "有 Loomi 费用无法计入美元预算，无法核实剩余限额。已暂停自动更新，仍可手动更新。"
    );
  }
}

export type AccessResolver = (
  rt: MainRuntime,
  selection: CoreSelection,
  revision: number,
  explicit: boolean,
  previous?: Authorization
) => Promise<Access>;

type Reader = {
  controller: AbortController;
  pages: Promise<AsyncGenerator<ReadPage>>;
  until: string;
  cursor: string;
  busy: boolean;
};

const READ_SESSION_IDLE_MS = 30 * 60_000;

/** One short-lived capability. Paths, account secrets and network handles remain here. */
export class CoreReadSession {
  readonly token = randomUUID();
  readonly controller = new AbortController();
  private readonly reviewed = new Set<string>();
  private readonly streams = new Map<string, Reader>();
  private expires = Date.now() + READ_SESSION_IDLE_MS;
  private timer = setTimeout(() => this.close(), READ_SESSION_IDLE_MS).unref();
  private readonly days: CaptureReads = new Map();
  private readonly captureBudget = { images: 0, documents: 0, sent: 0, bytes: 0 };
  private readonly pendingSourceCalls = new Map<string, CoreCall[]>();
  private visionCalls = 0;
  private totalCalls = 0;

  get remainingCalls() {
    return Math.max(0, PIPELINE_MAX_CALLS - this.totalCalls);
  }

  constructor(
    private readonly rt: MainRuntime,
    readonly access: Access,
    private readonly resolveAccess: AccessResolver,
    private readonly captureIndex: CaptureIndex = new Map(),
    private readonly focus?: string[],
    private readonly trigger = "manual"
  ) {}

  private touch() {
    if (this.controller.signal.aborted) return;
    this.expires = Date.now() + READ_SESSION_IDLE_MS;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.close(), READ_SESSION_IDLE_MS).unref();
  }

  close() {
    clearTimeout(this.timer);
    this.controller.abort();
    this.days.clear();
    this.pendingSourceCalls.clear();
    for (const source of this.streams.keys()) this.release(source);
  }

  private recordSourceCall(source: string, call: CoreCall) {
    const bucket = this.pendingSourceCalls.get(source) ?? [];
    bucket.push(call);
    this.pendingSourceCalls.set(source, bucket);
  }

  private drainSourceCalls(source: string): CoreCall[] | undefined {
    const bucket = this.pendingSourceCalls.get(source);
    if (!bucket?.length) return undefined;
    this.pendingSourceCalls.delete(source);
    return bucket;
  }

  private release(source: string, reader = this.streams.get(source)) {
    if (!reader || this.streams.get(source) !== reader) return;
    this.streams.delete(source);
    // Closing an async iterator alone waits for a blocked next(). Abort its underlying socket first.
    reader.controller.abort();
    void reader.pages.then((pages) => pages.return(undefined)).catch(() => {});
  }

  private async stream(
    b: Binding,
    until: string,
    signal: AbortSignal,
    known: ReadIndex,
    priority?: string[]
  ) {
    const { rt, access } = this;
    check(Date.parse(until) <= Date.now(), "超出授权时点");
    if (b.category === "capture") {
      const mode = access.auth.selection.captureAttachments;
      const engine = access.auth.models?.readers[b.source];
      const readerRoute = selectedReader(access.routes, b.source);
      const routeSupportsVision =
        readerRoute.kind !== "acp" &&
        Boolean(readerRoute.profile || readerRoute.provider.startsWith("api:")) &&
        modelSupportsVision(readerRoute.model) !== false;
      return readCaptures(b, rt.dataDir, until, signal, known, this.captureIndex, this.days, {
        mode,
        engine,
        exportOrigins: access.exportOrigins,
        budget: this.captureBudget,
        visual:
          mode === "vision" && !b.localOnly && routeSupportsVision
            ? async (jpeg, part) => {
                check(++this.visionCalls <= 4, "本轮识图调用已达上限");
                const response = await this.complete(visionRequest(b.source), part, jpeg, false, b.source);
                await this.revalidate(part);
                return visionText(response);
              }
            : undefined,
      });
    }
    if (b.category === "workspace") {
      const project = requireItem(access.options.projects.find((p) => p.id === b.account));
      return readProject(
        b,
        project,
        until,
        signal,
        known,
        access.excludedRoot,
        access.auth.selection.officeProjectIds?.includes(project.id),
        access.exportOrigins,
        priority
      );
    }
    if (b.category === "calendar") {
      const feeds = await rt.configStore.listCalendarFeeds();
      const feed = requireItem(
        feeds.find((f) => f.enabled && f.id === b.account),
        "日历选择已改变"
      );
      return readCalendar(feed, b, until, signal, known);
    }
    if (b.category === "chat") return readChat(rt.db, b, until, signal, known);
    if (b.category === "cli" || b.category === "mcp") {
      const grant = grantForBinding(b, access.auth.selection.connectors ?? []);
      const ownerName =
        access.auth.selection.name.trim() || access.options.suggestedIdentity?.name || undefined;
      const pausedSet = new Set(access.auth.selection.paused ?? []);
      const coveredBuiltInSources = (access.auth.selection.connectors ?? [])
        .filter(
          (other) =>
            other.instance === grant.instance &&
            other.account === grant.account &&
            other.tool !== grant.tool &&
            other.tool !== "__autonomous_cli__" &&
            !pausedSet.has(sourceFor(other).source)
        )
        .map((other) => {
          const otherSource = sourceFor(other).source;
          const otherBinding = access.auth.bindings.find((item) => item.source === otherSource);
          return otherBinding ? `${otherBinding.label} (${other.tool})` : other.tool;
        });
      return readConnector(rt, b, grant, until, signal, known, () => this.revalidate(signal), priority, {
        ownerName,
        events:
          !b.localOnly && access.auth.selection.automation?.events
            ? {
                revision: access.auth.revision,
                cadence: access.auth.selection.automation.cadence,
                rules: access.auth.selection.rules,
              }
            : undefined,
        coveredBuiltInSources,
        complete: (req, callSignal) =>
          this.complete({ ...req, source: b.source }, callSignal, undefined, false, b.source),
      });
    }
    const category = b.category;
    const accounts = await rt.configStore.listMailAccountsWithSecrets();
    const rawAccount = requireItem(
      accounts.find((a: MailAccountConfig) => a.enabled && mailBinding(a, category).source === b.source),
      "邮箱已撤权"
    );
    const account =
      rawAccount.authType === "xoauth2" && rt.mailOAuth
        ? await rt.mailOAuth.ensureFreshAccount(rawAccount, { signal })
        : rawAccount;
    signal.throwIfAborted();
    return readMailbox(account, b, until, signal, known);
  }

  private async revalidate(signal: AbortSignal) {
    signal.throwIfAborted();
    const {
      rt,
      access: { auth },
    } = this;
    const current = await this.resolveAccess(rt, auth.selection, auth.revision, false, auth);
    signal.throwIfAborted();
    if (
      current.options.unavailable ||
      hash(current.auth) !== hash(auth) ||
      !sameReaders(this.access.routes, current.routes)
    ) {
      // A restored configuration cannot revalidate a capability that has already been revoked.
      this.close();
      throw new Error("身份、范围或模型配置已经改变，旧授权失效");
    }
  }

  async *thread(source: string, target: string, start: number, until: string, clearedAt?: number) {
    const signal = this.controller.signal;
    const binding = requireItem(this.access.auth.bindings.find((b) => b.source === source));
    const category = binding.category;
    check(
      (category === "mail" || category === "sent") &&
        !binding.localOnly &&
        this.trigger === "event" &&
        Date.parse(until) <= Date.now(),
      "线程不在本轮范围"
    );
    const live = () => {
      signal.throwIfAborted();
      check(this.includesSource(source) && Date.now() < this.expires, "来源已暂停或授权已失效");
    };
    live();
    await this.revalidate(signal);
    const accounts = await this.rt.configStore.listMailAccountsWithSecrets();
    const rawAccount = requireItem(
      accounts.find((a) => a.enabled && mailBinding(a, category).source === source)
    );
    const account =
      rawAccount.authType === "xoauth2" && this.rt.mailOAuth
        ? await this.rt.mailOAuth.ensureFreshAccount(rawAccount, { signal })
        : rawAccount;
    for await (const page of readMailbox(account, binding, until, signal, [], {
      kind: "thread",
      target,
      start,
      live,
      sentThread: true,
      clearedAt,
    })) {
      await this.revalidate(signal);
      live();
      this.touch();
      yield page;
    }
  }

  includesSource(source: string) {
    return (
      (!this.focus || this.focus.includes(source)) && !this.access.auth.selection.paused?.includes(source)
    );
  }

  async handle(job: HostJob, interrupt: AbortSignal): Promise<HostResult> {
    const signal = AbortSignal.any([interrupt, this.controller.signal]);
    const { token, query } = job;
    signal.throwIfAborted();
    check(token === this.token && Date.now() < this.expires, "读取授权已过期");
    this.touch();
    if (query.kind === "release") return this.release(query.source);
    const { rt, access } = this;
    const { auth } = access;
    await this.revalidate(signal);
    if (query.kind === "check") return;
    if (query.kind === "lookback") {
      const { binding, target, until } = query;
      const selected = requireItem(
        auth.bindings.find((b) => b.source === binding.source && hash(b) === hash(binding)),
        "历史原件不在当前授权内"
      );
      check(!selected.localOnly && this.includesSource(selected.source), "来源已暂停或不在本轮范围");
      check(!this.reviewed.has(target.origin), "该版本已定向核对");
      check(this.reviewed.size + this.totalCalls < PIPELINE_MAX_CALLS, "本轮定向核对预算已用完");
      this.reviewed.add(target.origin);
      const part = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
      const result = await reviewOriginal(rt, access, selected, target, until, part, () =>
        this.revalidate(part)
      );
      await this.revalidate(part);
      return result;
    }
    if (query.kind === "pull") {
      const { binding, until } = query;
      const source = binding.source;
      const selected = requireItem(
        auth.bindings.find((b) => b.source === source && hash(b) === hash(binding)),
        "来源不在授权范围"
      );
      check(this.includesSource(source), "该来源已暂停或不在本轮范围");
      let reader = this.streams.get(source);
      if (!reader) {
        check(!query.cursor, "分页读取缺少起始页");
        const controller = new AbortController();
        check(
          !query.priority ||
            (query.priority.length <= 32 && query.priority.every((id) => /^[a-f0-9]{32}$/.test(id))),
          "事件线索格式错误"
        );
        const pages = this.stream(selected, until, controller.signal, query.known ?? [], query.priority);
        reader = { controller, pages, until, cursor: "", busy: false };
        this.streams.set(source, reader);
      }
      check(
        !reader.busy &&
          reader.cursor === query.cursor &&
          until === reader.until &&
          (!query.cursor || (query.known === undefined && query.priority === undefined)),
        "读取凭证与当前分页不匹配"
      );
      reader.busy = true;
      // A worker timeout belongs to this source only. Cancelling the whole run still closes every reader.
      const stop = () => this.release(source, reader);
      signal.addEventListener("abort", stop, { once: true });
      try {
        const pages = await reader.pages;
        reader.controller.signal.throwIfAborted();
        const next = await pages.next();
        this.touch();
        signal.throwIfAborted();
        reader.controller.signal.throwIfAborted();
        reader.cursor = next.done ? "" : next.value.next;
        if (!reader.cursor) this.release(source, reader);
        if (next.done) return null;
        const s0Calls = this.drainSourceCalls(source);
        return s0Calls ? { ...next.value, calls: [...(next.value.calls ?? []), ...s0Calls] } : next.value;
      } catch (error) {
        this.release(source, reader);
        signal.throwIfAborted();
        throw error;
      } finally {
        reader.busy = false;
        signal.removeEventListener("abort", stop);
      }
    }
    check(
      query.kind === "infer" &&
        ["S1", "S2", "S3", "S4"].includes(query.request?.stage) &&
        query.request.hash === hash(query.request.stage, query.request.system, query.request.input),
      "推理请求与当前阶段或输入不匹配"
    );
    const { source, stage } = query.request;
    const privacyEnabled = isPrivacyModeEnabled(this.rt.cachedPreferences);
    const hasUsablePrivacyRoute = Boolean(
      this.access.routes.primary.privacy && !this.access.routes.primary.privacy.unavailable
    );
    if (stage === "S1" && (source || auth.bindings.length)) {
      check(
        source &&
          this.includesSource(source) &&
          auth.bindings.some(
            (b) =>
              b.source === source &&
              (!b.localOnly || (b.category !== "calendar" && (!privacyEnabled || hasUsablePrivacyRoute)))
          ),
        "来源不允许交给初筛模型"
      );
    } else check(!source, "不允许按来源改派关联或判断模型");
    return this.complete(query.request, signal);
  }

  private async complete(
    request: Request,
    signal: AbortSignal,
    jpeg?: string,
    skipPreRevalidate = false,
    s0Source?: string
  ) {
    check(++this.totalCalls <= PIPELINE_MAX_CALLS, "已达到单轮模型调用上限");
    this.touch();
    const { stage, source } = request;
    const { rt, access, token } = this;
    const baseRoute =
      stage === "S1" ? selectedReader(access.routes, source) : coreRoute(access.routes.primary, stage);
    const privacyEnabled = isPrivacyModeEnabled(rt.cachedPreferences);
    const sourceIsLocalOnly = Boolean(
      source && access.auth.bindings.some((b) => b.source === source && b.localOnly)
    );
    const needsPrivacyRoute =
      privacyEnabled && (sourceIsLocalOnly || evaluatePrivacySignals({ texts: [request.input] }).isPrivate);
    const privacyRoute = access.routes.primary.privacy;
    if (needsPrivacyRoute && privacyRoute?.unavailable) {
      throw new Error(privacyRoute.unavailable);
    }
    if (sourceIsLocalOnly && privacyEnabled) {
      check(
        Boolean(privacyRoute && !privacyRoute.unavailable),
        privacyRoute?.unavailable || "来源仅限本机，请配置隐私信息模型或关闭隐私模式"
      );
    }
    const route = needsPrivacyRoute && privacyRoute && !privacyRoute.unavailable ? privacyRoute : baseRoute;
    const isLocalEndpoint = Boolean(
      route.kind === "api" && route.profile && isLocalOnlyModelEndpoint(route.profile.baseUrl)
    );
    const shield = needsPrivacyRoute && !isLocalEndpoint ? createReversiblePiiShield() : null;
    const effectiveRequest =
      shield && request.input
        ? {
            ...request,
            input: shield.mask(request.input).text,
          }
        : request;
    const { model, provider } = route;
    const automatic = this.trigger !== "manual" && this.trigger !== "retry";
    budget(rt, automatic);
    const start = Date.now();
    const identity = {
      providerId: provider,
      modelId: model,
      sessionId: "loom:" + token,
      source: automatic ? "loom_auto" : "loom_manual",
    } as const;
    let dispatched = false,
      received = false;
    const send: typeof fetch = (url, init) => {
      // Check again after asynchronous authorization, immediately before the actual dispatch.
      budget(rt, automatic);
      dispatched = true;
      return electronFetch(url, init);
    };
    const acpRunner = async (
      targetRoute: typeof route,
      req: Request,
      callSignal: AbortSignal,
      onUsage?: Parameters<typeof coreEngineCompletion>[4],
      img?: string
    ) => {
      budget(rt, automatic);
      dispatched = true;
      return runCoreAcpCompletion(rt, targetRoute, req, callSignal, onUsage, img);
    };
    try {
      const rawResult = await coreEngineCompletion(
        route,
        effectiveRequest,
        signal,
        send,
        (res, charge) => {
          received = true;
          rt.db.recordUsageEvent({
            ...identity,
            durationMs: Date.now() - start,
            inputTokens: res.inputTokens,
            outputTokens: res.outputTokens,
            thoughtTokens: res.thoughtTokens,
            cachedTokens: res.cachedTokens,
            totalTokens: res.tokens,
            tokensReported: res.tokens != null,
            costAmount: charge?.amount ?? null,
            costCurrency: charge?.currency ?? null,
          });
        },
        skipPreRevalidate ? undefined : () => this.revalidate(signal),
        jpeg,
        acpRunner
      );
      const unmasked =
        shield && rawResult.text ? { ...rawResult, text: shield.unmask(rawResult.text) } : rawResult;
      const result: ModelResponse = {
        ...unmasked,
        selectedModel: model,
        selectedProvider: provider,
      };
      if (s0Source) {
        const verifiedModel = matchesReportedModel(model, result.reported);
        const rejectedReason = !verifiedModel ? "无法核实响应模型，已停止本次读取规划" : result.rejected;
        this.recordSourceCall(s0Source, {
          stage: "S0",
          source: s0Source,
          provider,
          inputHash: request.hash,
          model,
          reported: result.reported.slice(0, 256),
          attempt: 1,
          elapsedMs: Date.now() - start,
          tokens: result.tokens,
          ...(rejectedReason ? { error: rejectedReason } : {}),
        });
        check(verifiedModel, "无法核实响应模型，已停止本次读取规划");
      }
      this.touch();
      return result;
    } catch (error) {
      // A lost response may still incur a charge. Keep the existing cancellation semantics for
      // manual work, and never mistake an interrupted background call for a free retry.
      if (dispatched && !received && (automatic || !signal.aborted)) {
        rt.db.recordUsageEvent({ ...identity, durationMs: Date.now() - start, tokensReported: false });
        if (s0Source) {
          this.recordSourceCall(s0Source, {
            stage: "S0",
            source: s0Source,
            provider,
            inputHash: request.hash,
            model,
            reported: "",
            attempt: 1,
            elapsedMs: Date.now() - start,
            error: error instanceof Error ? error.message.slice(0, 180) : "调用异常",
          });
        }
      }
      throw error;
    }
  }
}
