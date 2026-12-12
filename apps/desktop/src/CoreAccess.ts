import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { check, hash, requireItem, selectionSchema, type Authorization, type Binding, type ReadIndex, type ReadPage } from "../../../packages/context-loom/src/core/Contracts.js";
import type { CoreOptions, CoreSelection } from "../../../packages/shared/src/LoomCoreTypes.js";
import type { MailAccountConfig } from "../../../packages/shared/src/OfficeConnectorTypes.js";
import { computeBudgetStatus } from "./SettingsSystemIpc.js";
import { isBackgroundPausedByBudget } from "./SecurityRules.js";
import { electronFetch, type MainRuntime } from "./MainRuntime.js";
import { excludedLocation, projectBinding, readProject } from "./CoreSources.js";
import { captureBinding, type CaptureIndex, type CaptureReads, readCaptures } from "./CoreCaptures.js";
import { mailBinding, readMailbox } from "./CoreMail.js";
import { coreCompletion } from "./CoreModel.js";
import { coreProvider, observeChatInstances, sameCoreCredentials } from "./CoreProvider.js";
import type { HostJob, HostResult } from "./CoreWire.js";

const within = (outer: string, inner: string) => {
  const rel = relative(resolve(outer), resolve(inner));
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
};

export function eligibleProject(dataDir: string, path: string) {
  const appData = dirname(dataDir);
  if (within(path, appData) || dirname(resolve(path)) === resolve(path)) return false;
  if (within(appData, path) && !within(join(dataDir, "personal-workspace"), path)) return false;
  return !resolve(path).split(sep).some(n =>
    /^(?:\.|node_modules$|looms?$|loom2$|loom-core$|VeloomLoom$|backups?$|auto-backups$|veloom-backup-)/i.test(n.normalize("NFKC")));
}

export async function findAccess(rt: MainRuntime, selection: CoreSelection, revision: number, explicit: boolean,
  previous?: Authorization) {
  const requested = selectionSchema.parse(selection);
  const prefs = rt.cachedPreferences;
  const [profiles, accounts, { enabled, mailEnabled, excludedRoot }] = await Promise.all([
    rt.configStore.listApiProfiles(), rt.configStore.listMailAccounts(), rt.configStore.loomSwitches(),
  ]);
  const { provider, profile, model, thoughtLevel, engine } = coreProvider(prefs, profiles);
  const projects = rt.db.listProjects().filter(p => eligibleProject(rt.dataDir, p.path) && !excludedLocation(p.path, excludedRoot))
    .map(({ id, name, path }) => ({ id, name, path }));
  const mail = accounts.filter(a => mailEnabled && a.enabled).map(({ id, name, email, hasPassword }) => ({
    id, name, email, ...(!hasPassword ? { unavailable: "请在邮箱设置中补充密码或授权码" } : {}),
  }));
  const bindings: Binding[] = [];
  const missing: string[] = [];
  const absent = (kind: string) => {
    if (explicit) throw new Error(kind + "不可用，请更新选择");
    missing.push(kind);
  };
  // Implicit refreshes can only narrow access. A folder re-created at the old path or
  // an account with changed server credentials must be explicitly selected again.
  const selected: CoreSelection = { ...requested, projectIds: [], mailIds: [] };
  const admit = (items: Binding[]) => {
    if (previous && items.some(b => !previous.bindings.some(x => x.source === b.source &&
        x.category === b.category && x.fingerprint === b.fingerprint && x.domain === b.domain && x.account === b.account))) {
      absent("来源身份已改变");
      return false;
    }
    bindings.push(...items);
    return true;
  };
  const { personalProjectIds = [] } = requested;
  check(personalProjectIds.every(id => requested.projectIds.includes(id)), "个人项目须在授权范围内");
  for (const id of requested.projectIds) {
    const project = projects.find(item => item.id === id);
    if (!project) { absent("项目"); continue; }
    try {
      const binding = await projectBinding(project, personalProjectIds.includes(id) ? "personal" : "work", excludedRoot);
      if (admit([binding])) selected.projectIds.push(id);
    }
    catch { absent("项目 " + project.name); }
  }
  for (const id of requested.mailIds) {
    const account = accounts.find(a => mailEnabled && a.id === id && a.enabled);
    if (!account) { absent("邮箱"); continue; }
    if (!account.hasPassword) { absent("邮箱凭据"); continue; }
    if (admit([mailBinding(account, "mail"), mailBinding(account, "sent")])) selected.mailIds.push(id);
  }
  if (requested.personalProjectIds) selected.personalProjectIds = personalProjectIds.filter(id => selected.projectIds.includes(id));
  if (requested.captures) selected.captures = admit([captureBinding("work"), captureBinding("personal")]);
  bindings.sort((a, b) => a.source.localeCompare(b.source));
  const auth: Authorization = { selection: requested, revision, engine, bindings };
  const scopeIssue = missing.length ? missing.length + " 个来源已离线、移除或身份改变。已暂停读取，请核对并重新保存范围。" : undefined;
  const unavailable = !enabled ? "脉络扩展已停用" :
    !profile || profile.protocol !== "openai-compatible" ? "当前支持已启用的 OpenAI 兼容接口。可前往设置选择，未自动切换模型。" :
    profile.credentialsUnavailable ? "所选模型的凭据不可用，请在模型设置中核对密钥和请求头" :
    !profile.baseUrl.trim() ? "请在设置中填写所选模型的服务地址" :
    !model ? "请在设置中选择模型" : undefined;
  const chatInstances = observeChatInstances(rt,profiles).ids;
  const options: CoreOptions = { chatInstances, enabled, provider: provider ?? "", model, projects, mail, selection: selected, revision, unavailable, scopeIssue };
  return { options, auth, enabled, missing, profile, provider, thoughtLevel, excludedRoot };
}
export type Access = Awaited<ReturnType<typeof findAccess>>;

function budget(rt: MainRuntime) {
  check(!isBackgroundPausedByBudget(computeBudgetStatus(rt)), "已达预算上限，请核对用量与预算");
}

type Reader = {
  controller: AbortController;
  pages: Promise<AsyncGenerator<ReadPage>>;
  until: string;
  cursor: string;
  busy: boolean;
};

/** One short-lived capability. Paths, account secrets and network handles remain here. */
export class ReadSession {
  readonly token = randomUUID();
  readonly controller = new AbortController();
  private readonly streams = new Map<string, Reader>();
  private readonly expires = Date.now() + 15 * 60000;
  private readonly timer = setTimeout(() => this.close(), 15 * 60000).unref();
  private readonly days: CaptureReads = new Map();
  constructor(private readonly rt: MainRuntime, readonly access: Access,
    private readonly captureIndex: CaptureIndex = new Map()) {}
  close() {
    clearTimeout(this.timer);
    this.controller.abort();
    this.days.clear();
    for (const source of this.streams.keys()) this.release(source);
  }
  private release(source: string, reader = this.streams.get(source)) {
    if (!reader || this.streams.get(source) !== reader) return;
    this.streams.delete(source);
    // Closing an async iterator alone waits for a blocked next(). Abort its underlying socket first.
    reader.controller.abort();
    void reader.pages.then(pages => pages.return(undefined)).catch(() => {});
  }
  private async stream(b: Binding, until: string, signal: AbortSignal, known: ReadIndex) {
    const { rt, access } = this;
    check(Date.parse(until) <= Date.now(), "超出授权时点");
    if (b.category === "capture") return readCaptures(b, rt.dataDir, until, signal, known, this.captureIndex, this.days);
    if (b.category === "workspace") {
      const project = requireItem(access.options.projects.find(p => p.id === b.account));
      return readProject(b, project, until, signal, known, access.excludedRoot);
    }
    const category = b.category;
    const accounts = await rt.configStore.listMailAccountsWithSecrets();
    const account = requireItem(accounts.find((a: MailAccountConfig) => a.enabled &&
      mailBinding(a, category).source === b.source), "邮箱已撤权");
    signal.throwIfAborted();
    return readMailbox(account, b, until, signal, known);
  }
  async handle(job: HostJob, interrupt: AbortSignal): Promise<HostResult> {
    const signal = AbortSignal.any([interrupt, this.controller.signal]);
    const { token, query } = job;
    signal.throwIfAborted();
    check(token === this.token && Date.now() < this.expires, "读取授权已过期");
    if (query.kind === "release") return this.release(query.source);
    const { rt, access } = this;
    const { auth, profile, provider } = access;
    const current = await findAccess(rt, auth.selection, auth.revision, false, auth);
    signal.throwIfAborted();
    if (current.options.unavailable || hash(current.auth) !== hash(auth) || !sameCoreCredentials(current.profile, profile)) {
      // A restored configuration cannot revalidate a capability that has already been revoked.
      this.close();
      throw new Error("身份、范围或模型配置已经改变，旧授权失效");
    }
    if (query.kind === "check") return;
    if (query.kind === "pull") {
      const { binding, until } = query;
      const source = binding.source;
      const selected = requireItem(auth.bindings.find(b => b.source === source && hash(b) === hash(binding)),
        "来源不在授权范围");
      let reader = this.streams.get(source);
      if (!reader) {
        check(!query.cursor, "分页读取缺少起始页");
        const controller = new AbortController();
        const pages = this.stream(selected, until, controller.signal, query.known ?? []);
        reader = { controller, pages, until, cursor: "", busy: false };
        this.streams.set(source, reader);
      }
      check(!reader.busy && reader.cursor === query.cursor && until === reader.until &&
        (!query.cursor || query.known === undefined), "读取凭证与当前分页不匹配");
      reader.busy = true;
      // A worker timeout belongs to this source only. Cancelling the whole run still closes every reader.
      const stop = () => this.release(source, reader);
      signal.addEventListener("abort", stop, { once: true });
      try {
        const pages = await reader.pages;
        reader.controller.signal.throwIfAborted();
        const next = await pages.next();
        signal.throwIfAborted();
        reader.controller.signal.throwIfAborted();
        reader.cursor = next.done ? "" : next.value.next;
        if (!reader.cursor) this.release(source, reader);
        return next.done ? null : next.value;
      } catch (error) {
        this.release(source, reader);
        signal.throwIfAborted();
        throw error;
      } finally {
        reader.busy = false;
        signal.removeEventListener("abort", stop);
      }
    }
    check(query.kind === "infer" && ["S1", "S2", "S3", "S4"].includes(query.request?.stage) &&
      query.request.hash === hash(query.request.stage, query.request.system, query.request.input),
      "推理请求与当前阶段或输入不匹配");
    check(profile && provider, "所选模型不可用");
    budget(rt);
    const start = Date.now();
    const model = access.options.model;
    return coreCompletion(profile, model, query.request, signal, electronFetch, result => {
      rt.db.recordUsageEvent({
        providerId: provider, modelId: model, sessionId: "loom:" + token, source: "loom_manual",
        durationMs: Date.now() - start, inputTokens: result.inputTokens, outputTokens: result.outputTokens,
        totalTokens: result.tokens, tokensReported: result.tokens != null,
      });
    }, access.thoughtLevel);
  }
}
