import type { ActionMaterial } from "../../../packages/context-loom/src/lite/ActionMaterial.js";
import { randomUUID } from "node:crypto";
import type {
  DeliveryBatch,
  DeliveryBatchResult,
  DeliveryIssue,
  DeliveryReceipt,
  DeliveryReview,
  DeliverySelection,
  LoomDeliveryBridge,
} from "@veloom/shared/LoomDelivery.js";
import type { MailAccountConfig } from "@veloom/shared/OfficeConnectorTypes.js";
import { check, date, iso, requireItem } from "../../../packages/context-loom/src/core/Contracts.js";
import type { DeliveryCommand, DeliveryResult } from "../../../packages/context-loom/src/core/Delivery.js";
import {
  checkDeliveryAccess,
  checkWindow,
  deliveryBatch,
  deliveryIssue,
  deliverySelection,
  maxWindow,
  ticketId,
  type DeliveryMaterial,
  type WindowSpec,
} from "../../../packages/context-loom/src/core/DeliveryPrimitives.js";
import {
  submitMacCalendarWrite,
  verifyMacCalendarResult,
  type MacJxaRunner,
} from "./CoreCalendarWriteMac.js";
import { submitPatch, verifyFileResult, type Trash } from "./CoreDeliveryFile.js";
import { submitReply, submitStandaloneMail, verifyMailResult, type Outcome } from "./CoreDeliveryMail.js";
import { submitCliPluginDispatch, submitMcpPluginDispatch } from "./CoreDeliveryPlugin.js";
import {
  deliveryFileContext,
  remote,
  resolveMailAccountForDelivery,
  reviewedFiles,
  routeDeliveryTarget,
  selectedBinding,
  type DeliveryAccess,
  type DeliveryRuntime,
} from "./CoreDeliveryRouting.js";

export { deliveryFileContext, remote, reviewedFiles, type DeliveryAccess };

type Writer = { call(operation: "delivery", command: DeliveryCommand): Promise<DeliveryResult> };
export type ConfirmDelivery = (review: DeliveryReview, window: WindowSpec) => Promise<boolean>;
export type ConfirmDeliveryBatch = (reviews: DeliveryReview[], window: WindowSpec) => Promise<boolean>;
type ReviewToken = { item: DeliverySelection; seal: string; route: string; expiresAt: string };
type Options = {
  now?: () => number;
  trash?: Trash;
  written?: (path: string) => void;
  confirmBatch?: ConfirmDeliveryBatch;
  calendarRunner?: MacJxaRunner;
  parseItem?: (item: DeliverySelection) => ReturnType<typeof deliverySelection.safeParse>;
};

const noGrant = "授权已改变，请重新核实来源和预览";
const stale = "预览、内容或执行目标已变化，请重新审阅";
const limit = 32;

/** Holds only short-lived review digests. Native confirmation, transport credentials and
 * timers are main-process capabilities. Renderer operations never accept internal commands. */
export class DesktopDelivery implements LoomDeliveryBridge {
  private readonly reviews = new Map<string, ReviewToken>();
  private readonly active = new Map<string, { cancel: AbortController; result: Promise<DeliveryReceipt> }>();
  private epoch = new AbortController();
  private confirming = false;
  private closed = false;
  private started = false;
  private suspended = false;
  private clock = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly now: () => number;
  private readonly trash: Trash;

  constructor(
    private readonly rt: DeliveryRuntime,
    private readonly writer: Writer,
    private readonly access: () => Promise<DeliveryAccess>,
    private readonly confirm: ConfirmDelivery,
    private readonly changed: () => void,
    private readonly options: Options = {}
  ) {
    this.now = options.now ?? Date.now;
    this.trash = options.trash ?? (async (path) => (await import("electron")).shell.trashItem(path));
  }

  private call(command: DeliveryCommand) {
    return this.writer.call("delivery", command);
  }
  private async receipt(command: DeliveryCommand) {
    return requireItem((await this.call(command)).receipt);
  }
  private notify() {
    if (!this.closed) {
      try {
        this.changed();
      } catch {
        /* The durable receipt already owns this outcome. */
      }
    }
  }
  private async scope(signal: AbortSignal, revision?: number) {
    check(!this.closed && !signal.aborted, noGrant);
    const access = await this.access();
    check(
      access.enabled && !signal.aborted && (revision === undefined || access.auth.revision === revision),
      noGrant
    );
    return access;
  }

  private route(m: DeliveryMaterial, signal: AbortSignal, checkSources = false) {
    return routeDeliveryTarget({
      rt: this.rt,
      scope: (sig, rev) => this.scope(sig, rev),
      m,
      signal,
      checkSources,
      calendarRunner: this.options.calendarRunner,
    });
  }

  // Main-process only. The writer can reconstruct this exact one-use payload
  // only while a live mandate and its independently checked evidence are present.
  protected async dispatchDelegation(
    m: ActionMaterial,
    expectedRoute: string,
    expires: number,
    beforePermit?: () => Promise<void>
  ) {
    const signal = this.epoch.signal;
    check(
      !this.suspended &&
        !this.closed &&
        ((m.kind === "draft" && m.standaloneMail) || (m.kind === "patch" && (m.patch || m.officePlan))),
      noGrant
    );
    const target = await this.route(m, signal);
    check(
      (target.kind === "standalone-mail" || target.kind === "patch") &&
        target.route === expectedRoute &&
        !signal.aborted,
      stale
    );
    const now = this.now();
    const receipt = await this.receipt({
      op: "authorize",
      item: m.item,
      seal: m.seal,
      route: expectedRoute,
      window: { notBefore: iso(now), expiresAt: iso(Math.min(now + 60000, expires)) },
    });
    if (signal.aborted) return this.receipt({ op: "revoke", ticket: receipt.ticket });
    return this.execute(receipt, beforePermit);
  }

  private async preview(item: DeliverySelection, signal: AbortSignal) {
    await this.scope(signal);
    const m = requireItem((await this.call({ op: "review", item })).material);
    const { route, target } = await this.route(m, signal);
    check(!signal.aborted, noGrant);
    return { m, route, target };
  }

  private display(m: ActionMaterial, target: string, reviewId: string, expiresAt: string): DeliveryReview {
    const { item, kind, title, from, subject, thread, body, risk } = m;
    const specialChannel = m.calendarWrite
      ? ("calendar_write" as const)
      : m.pluginDispatch
        ? m.pluginDispatch.kind === "cli"
          ? ("plugin_cli" as const)
          : ("plugin_mcp" as const)
        : m.standaloneMail
          ? ("mail_standalone" as const)
          : m.kind === "patch"
            ? ("file_patch" as const)
            : ("mail_reply" as const);
    return {
      ...(m.attachments?.length
        ? {
            attachmentNames: m.attachments.map((a) => a.locator),
            attachmentVersions: m.attachments.map((a) => a.version),
            ...(m.attachmentSizes?.length ? { attachmentSizes: [...m.attachmentSizes] } : {}),
            attachmentLimitBytes: 512 * 1024,
          }
        : {}),
      ...(m.cc?.length ? { cc: [...m.cc] } : {}),
      ...(m.pluginActionLabel ? { pluginActionLabel: m.pluginActionLabel } : {}),
      ...(m.pluginTaskMeta ? { pluginTaskMeta: { ...m.pluginTaskMeta } } : {}),
      ...(m.pluginTargetMeta ? { pluginTargetMeta: { ...m.pluginTargetMeta } } : {}),
      ...(m.calendarMeta ? { calendarMeta: { ...m.calendarMeta } } : {}),
      ...(m.pendingSubject ? { pendingSubject: m.pendingSubject } : {}),
      channel: specialChannel,
      item: { ...item },
      kind,
      title,
      from,
      subject,
      target,
      ...(thread ? { thread } : {}),
      body,
      risk,
      reviewId,
      expiresAt,
    };
  }

  async deliveryReview(input: DeliverySelection): Promise<DeliveryReview> {
    check(!this.suspended, "后台已暂停，请恢复后再审阅签发");
    const item = this.options.parseItem?.(input) ?? deliverySelection.safeParse(input);
    check(item.success, "只能选择当前事项的指定版本和预览");
    const signal = this.epoch.signal;
    const { m, route, target } = await this.preview(item.data, signal);
    const reviewId = randomUUID(),
      expiresAt = iso(this.now() + 5 * 60000);
    if (this.reviews.size >= limit) this.reviews.delete(this.reviews.keys().next().value!);
    this.reviews.set(reviewId, { item: item.data, route, seal: m.seal, expiresAt });
    return this.display(m, target, reviewId, expiresAt);
  }

  private window(input: Pick<DeliveryIssue, "notBefore" | "expiresAt" | "onlyIfPending">) {
    const now = this.now(),
      start = input.notBefore ? date(input.notBefore) : now;
    const window = {
      ...(input.onlyIfPending ? { onlyIfPending: true as const } : {}),
      notBefore: iso(start),
      expiresAt: input.expiresAt ?? iso(Math.min(now + maxWindow, start + 10 * 60000)),
    };
    checkWindow(window, now);
    return window;
  }

  private async firstReview(reviewId: string, review: ReviewToken, signal: AbortSignal) {
    check(date(review.expiresAt) > this.now(), "审阅已过期");
    const first = await this.preview(review.item, signal);
    check(first.m.seal === review.seal && first.route === review.route && !signal.aborted, stale);
    return this.display(first.m, first.target, reviewId, review.expiresAt);
  }

  private async authorize(review: ReviewToken, target: string, window: WindowSpec, signal: AbortSignal) {
    check(!signal.aborted && this.now() < date(review.expiresAt), "授权已撤回或审阅超时");
    const current = await this.preview(review.item, signal);
    check(
      !signal.aborted &&
        current.m.seal === review.seal &&
        current.route === review.route &&
        current.target === target &&
        this.now() < date(review.expiresAt),
      stale
    );
    return this.receipt({
      op: "authorize",
      item: review.item,
      seal: review.seal,
      route: review.route,
      window,
    });
  }

  async deliveryIssue(raw: DeliveryIssue) {
    const parsed = deliveryIssue.safeParse(raw);
    check(parsed.success, "仅接受审阅编号和执行时段");
    const input = parsed.data;
    const signal = this.epoch.signal;
    check(!this.confirming, "请先完成上一项签发");
    const review = requireItem(this.reviews.get(input.reviewId), "请先重新打开审阅内容");
    this.reviews.delete(input.reviewId);
    const window = this.window(input);
    this.confirming = true;
    let receipt: DeliveryReceipt;
    try {
      const view = await this.firstReview(input.reviewId, review, signal);
      check(!window.onlyIfPending || view.pendingSubject, "无法核实该收件人的待交记录");
      check((await this.confirm(structuredClone(view), { ...window })) === true, "已取消签发");
      receipt = await this.authorize(review, view.target, window, signal);
    } finally {
      this.confirming = false;
    }
    if (signal.aborted) return this.receipt({ op: "revoke", ticket: receipt.ticket });
    this.notify();
    if (date(receipt.notBefore) <= this.now()) return this.execute(receipt);
    this.schedule();
    return receipt;
  }

  /** One complete native review of a single matter, followed by independent
   * authorizations. No item inherits a sibling's proof, failure or approval. */
  async deliveryBatch(raw: DeliveryBatch) {
    const input = deliveryBatch.safeParse(raw);
    check(input.success, "同一事项请一次选择 1 至 8 项不同的预览和一个执行时段");
    const confirm = requireItem(this.options.confirmBatch, "当前客户端尚不支持批量签发");
    check(!this.confirming, "请先完成上一项签发");
    const { reviewIds } = input.data;
    const window = this.window(input.data);
    const signal = this.epoch.signal;
    const current = reviewIds.flatMap((id) => this.reviews.get(id)?.item ?? []);
    check(
      new Set(current.map((item) => item.id)).size <= 1 &&
        new Set(current.map((item) => item.proposal)).size === current.length,
      "只能共同签发同一事项的不同预览"
    );
    const rows: DeliveryBatchResult[] = reviewIds.map((reviewId) => ({ reviewId }));
    const entries = rows.map((row) => ({ row, review: this.reviews.get(row.reviewId) }));
    for (const id of reviewIds) this.reviews.delete(id);
    this.confirming = true;
    try {
      const ready: Array<{ row: DeliveryBatchResult; review: ReviewToken; view: DeliveryReview }> = [];
      for (const { row, review } of entries) {
        try {
          const token = requireItem(review);
          const view = await this.firstReview(row.reviewId, token, signal);
          check(!window.onlyIfPending || view.pendingSubject, "缺少可核实的待交依据");
          ready.push({ row, review: token, view });
        } catch {
          row.error = "该项审阅已失效，请重新核实。";
        }
      }
      if (!ready.length) return rows;
      const approved =
        !signal.aborted &&
        (await confirm(
          ready.map((r) => structuredClone(r.view)),
          { ...window }
        ));
      for (const { row, review, view } of ready) {
        if (approved !== true || signal.aborted) {
          row.error = "该项未签发。";
          continue;
        }
        try {
          row.receipt = await this.authorize(review, view.target, window, signal);
        } catch {
          row.error = "该项未能确认签发，请核对执行记录和当前预览。";
        }
      }
    } finally {
      this.confirming = false;
    }
    this.notify();
    for (const row of rows) {
      if (!row.receipt) continue;
      try {
        if (signal.aborted) row.receipt = await this.receipt({ op: "revoke", ticket: row.receipt.ticket });
        else if (date(row.receipt.notBefore) <= this.now()) row.receipt = await this.execute(row.receipt);
      } catch {
        delete row.receipt;
        row.error = "该项回执不可用，请核对执行记录或原位置，切勿重复提交。";
      }
    }
    this.schedule();
    return rows;
  }

  async deliveryList() {
    if (this.closed || !(await this.access()).enabled) return [];
    return requireItem((await this.call({ op: "list" })).list);
  }

  async deliveryRevoke(ticket: string) {
    ticketId.parse(ticket);
    const result = await this.receipt({ op: "revoke", ticket });
    if (result.status === "revoked") this.active.get(ticket)?.cancel.abort();
    this.notify();
    this.schedule();
    return result;
  }

  async deliveryVerify(ticket: string) {
    ticketId.parse(ticket);
    const signal = AbortSignal.any([this.epoch.signal, AbortSignal.timeout(30000)]);
    const v = requireItem((await this.call({ op: "verification", ticket })).verification);
    const access = await this.scope(signal);
    checkDeliveryAccess(access.auth, v.sources);
    const b = selectedBinding(access, v.source);
    let result: string;
    try {
      if (v.calendar) {
        const feeds = (await this.rt.configStore.listCalendarFeeds?.()) ?? [];
        const feed = requireItem(
          feeds.find((f) => f.id === b.account && f.enabled),
          "目标系统日历未启用"
        );
        result = await verifyMacCalendarResult({
          feed,
          binding: b,
          verification: v,
          timezone: v.calendarTimezone,
          signal,
          runner: this.options.calendarRunner,
        });
      } else if (v.kind === "draft") {
        const account = await resolveMailAccountForDelivery(
          this.rt,
          await this.rt.configStore.listMailAccountsWithSecrets(),
          access,
          b,
          signal
        );
        result = await verifyMailResult(account, b, v, signal);
      } else {
        result = await verifyFileResult(deliveryFileContext(access, b), v);
      }
    } catch {
      throw new Error("暂未找到可确认的原始成品，请在原位置核实。不会重复执行。");
    }
    checkDeliveryAccess((await this.scope(signal, access.auth.revision)).auth, v.sources);
    check(result === v.output, "成品与签发内容不符，请在原位置核实。不会重复执行。");
    const receipt = await this.receipt({ op: "verified", ticket, route: v.route, result });
    this.notify();
    return receipt;
  }

  private execute(receipt: DeliveryReceipt, beforePermit?: () => Promise<void>) {
    const { ticket, expiresAt } = receipt;
    const existing = this.active.get(ticket);
    if (existing) return existing.result;
    const cancel = new AbortController();
    const timeout = AbortSignal.timeout(Math.max(1, Math.min(60000, date(expiresAt) - this.now())));
    const signal = AbortSignal.any([this.epoch.signal, cancel.signal, timeout]);
    check(!this.suspended && !this.closed, noGrant);
    const result = this.attempt(ticket, signal, beforePermit).finally(() => {
      this.active.delete(ticket);
      this.notify();
    });
    this.active.set(ticket, { cancel, result });
    return result;
  }

  private async attempt(
    ticket: string,
    signal: AbortSignal,
    beforePermit?: () => Promise<void>
  ): Promise<DeliveryReceipt> {
    const prepared = await this.call({ op: "prepare", ticket });
    if (prepared.receipt) return prepared.receipt;
    const m: ActionMaterial = requireItem(prepared.material);
    const seal = m.seal,
      route = requireItem(prepared.route);
    let target: Awaited<ReturnType<typeof this.route>>;
    try {
      target = await this.route(m, signal, true);
      check(target.route === route && !signal.aborted, stale);
    } catch (error) {
      if (signal.aborted || this.closed || this.suspended) throw error;
      return this.receipt({ op: "changed", ticket });
    }
    const claimed = await this.call({ op: "claim", ticket, seal, route });
    const nonce = claimed.nonce;
    if (!nonce) return requireItem(claimed.receipt);
    let submitted = false;
    const permit = async () => {
      // Recheck after network waits too. No access, edit or recipient change may race
      // the DATA body or the final local write. The writer accepts this nonce once.
      const live = await this.route(m, signal, true);
      const sameMailCred = (a: MailAccountConfig, b: MailAccountConfig) =>
        a.password === b.password && a.oauthAccessToken === b.oauthAccessToken;
      check(
        live.route === route &&
          live.target === target.target &&
          !(
            (target.kind === "draft" || target.kind === "standalone-mail") &&
            (live.kind === "draft" || live.kind === "standalone-mail") &&
            !sameMailCred(target.account, live.account)
          ),
        stale
      );
      signal.throwIfAborted();
      if (beforePermit) await beforePermit();
      signal.throwIfAborted();
      const grant = await this.call({ op: "permit", ticket, seal, route, nonce });
      check(grant.nonce === nonce && !submitted, noGrant);
      submitted = true;
    };
    let out: Outcome & { calendarEventId?: string };
    try {
      const files = m.attachments?.length ? await reviewedFiles(await this.scope(signal, m.grant), m) : [];
      if (target.kind === "draft" || target.kind === "standalone-mail") {
        const current = await this.route(m, signal);
        check(
          current.kind === target.kind &&
            current.route === route &&
            current.account.password === target.account.password &&
            current.account.oauthAccessToken === target.account.oauthAccessToken,
          stale
        );
      }
      signal.throwIfAborted();
      if (target.kind === "calendar-write") {
        out = await submitMacCalendarWrite({
          feed: target.feed,
          binding: target.binding,
          target: m.calendarWrite!,
          ticket,
          expectedOutput: m.output,
          permit,
          signal,
          runner: this.options.calendarRunner,
        });
      } else if (target.kind === "draft") {
        out = await submitReply(target.account, target.binding, m, ticket, permit, signal, files);
      } else if (target.kind === "standalone-mail") {
        out = await submitStandaloneMail(
          target.account,
          {
            from: m.from,
            to: m.standaloneMail!.to,
            cc: m.standaloneMail!.cc,
            subject: m.subject,
            body: m.body,
          },
          ticket,
          permit,
          signal,
          files,
          m.output
        );
      } else if (target.kind === "cli-dispatch") {
        out = await submitCliPluginDispatch(
          {
            plugin: target.plugin,
            trustedSpec: target.trustedSpec,
            expectedAccount: target.expectedAccount,
            actionName: target.dispatch.actionName,
            params: target.dispatch.params,
            draftText: m.body,
            dataDir: this.rt.dataDir,
            customVars: this.rt.cachedPreferences?.runtimeEnv?.customVars,
          },
          permit,
          signal
        );
      } else if (target.kind === "mcp-dispatch") {
        out = await submitMcpPluginDispatch(
          {
            server: target.server,
            toolName: target.dispatch.actionName,
            arguments: { ...target.dispatch.params, text: m.body },
          },
          permit,
          signal
        );
      } else {
        out = await submitPatch(target.ctx, m, ticket, permit, signal, this.trash);
      }
    } catch {
      out = { status: submitted ? "unknown" : "rejected" };
    }
    const done = await this.receipt({ op: "finish", ticket, nonce, ...out });
    if (done.status === "verified" && target.kind === "patch") {
      try {
        this.options.written?.(target.target);
      } catch {
        /* The verified file is authoritative. */
      }
    }
    return done;
  }

  /** One wake-up for the earliest approved window. No perpetual polling or retry loop. */
  start() {
    if (this.closed || this.started) return;
    this.suspended = false;
    this.started = true;
    this.schedule();
  }
  /** Preserve unexpired approvals in SQLite. No timer or outstanding review survives a pause. */
  suspend() {
    if (this.suspended || this.closed) return;
    this.suspended = true;
    this.started = false;
    this.clock++;
    clearTimeout(this.timer);
    this.epoch.abort();
    this.epoch = new AbortController();
    this.reviews.clear();
  }
  private schedule() {
    if (!this.started || this.closed || this.suspended) return;
    clearTimeout(this.timer);
    const clock = ++this.clock;
    void this.call({ op: "list" })
      .then(({ list }) => {
        if (clock !== this.clock || this.closed || this.suspended) return;
        const pending = (list ?? [])
          .filter((r) => r.status === "authorized" && !this.active.has(r.ticket))
          .sort((a, b) => date(a.notBefore) - date(b.notBefore));
        if (!pending.length) return;
        const nowMs = this.now();
        const launch = (item: DeliveryReceipt) => {
          void this.execute(item)
            .catch(() => {
              /* execute error is surfaced via receipt or notify */
            })
            .finally(() => {
              this.notify();
              if (!this.closed && !this.suspended) this.schedule();
            });
        };
        const due = pending.filter((r) => date(r.notBefore) <= nowMs);
        for (const item of due) launch(item);
        const nextFuture = pending.find((r) => date(r.notBefore) > nowMs);
        if (!nextFuture) return;
        const nextAt = date(nextFuture.notBefore);
        const nextBatch = pending.filter((r) => date(r.notBefore) <= nextAt && date(r.notBefore) > nowMs);
        this.timer = setTimeout(
          () => {
            if (clock !== this.clock || this.closed || this.suspended) return;
            for (const item of nextBatch) {
              if (!this.active.has(item.ticket)) launch(item);
            }
            this.schedule();
          },
          Math.max(1, nextAt - this.now())
        ).unref();
      })
      .catch(() => this.notify());
  }

  protected resetApprovals() {
    this.clock++;
    clearTimeout(this.timer);
    this.epoch.abort();
    this.epoch = new AbortController();
    this.reviews.clear();
  }
  async invalidate() {
    this.resetApprovals();
    await this.call({ op: "invalidate" });
  }

  async close() {
    this.closed = true;
    this.clock++;
    clearTimeout(this.timer);
    this.epoch.abort();
    this.reviews.clear();
    await Promise.allSettled([...this.active.values()].map((job) => job.result));
  }
}
