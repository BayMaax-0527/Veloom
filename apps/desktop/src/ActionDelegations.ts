import { z } from "zod";
import { refreshMandateFile } from "./ActionFileCoverage.js";
import { ask } from "@veloom/context-loom/lite/LoomWork";
import { originalEvent } from "@veloom/context-loom/lite/LoomOriginalVersions";
import { MailCoverageChanged, MailCoverageGap, type MailCheck } from "./ActionMailCoverage.js";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { LiteDomain } from "@veloom/shared/LoomLite.js";
import type { DeliveryReceipt, DeliverySelection } from "@veloom/shared/LoomDelivery.js";
import { check, hash, requireItem, type Authorization } from "@veloom/context-loom/core/Contracts";
import { backgroundAllowed } from "@veloom/context-loom/core/Pulse";
import { mandateFile, reviewFile, fileMaterial } from "@veloom/context-loom/lite/ActionDelegationFile";
import {
  delegationSetting,
  destination,
  type Grant,
  type DelegationSetting,
} from "@veloom/context-loom/lite/ActionDelegation";
import {
  mandateEvidence,
  mandateMail,
  mandateMaterial,
  mandateReader,
  mandateRequest,
  reviewMandate,
  validateMandate,
  type Occurrence,
} from "@veloom/context-loom/lite/ActionDelegationReview";
import type { ActionMandates, Mandate, MandateStatus } from "@veloom/context-loom/lite/ActionMandates";
import type { ActionMaterial } from "@veloom/context-loom/lite/ActionMaterial";
import type { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { publishObservations } from "@veloom/context-loom/lite/LoomSchedule";
import type { LiteIO, Original } from "@veloom/context-loom/lite/LoomWork";
import type { DeliveryAccess } from "./CoreDelivery.js";

type Dispatch = (
  m: ActionMaterial,
  route: string,
  expires: number,
  verify?: () => Promise<void>
) => Promise<DeliveryReceipt>;
type Schedule = { occurrence: Occurrence; originals: Original[]; context: string; revision: string };
const changed = "委托、账号或依据已变更。请核对原委托。";
const failed = "本期委托尚未完成核验，未取得可确认的执行结果。请核对执行记录。";

// No renderer interface accepts a grant, payload, or model verdict. Configuration
// comes through the owner's isolated setting check. Only an in-flight review may
// supply material to the regular claim/permit/receipt protocol.
export class ActionDelegations {
  private running = false;
  private readonly pending = new Map<string, (auth: Authorization) => ActionMaterial>();
  constructor(
    private readonly db: DatabaseSync,
    private readonly records: ActionMandates,
    private readonly access: () => Promise<DeliveryAccess>,
    private readonly getRoute: (access: DeliveryAccess, grant: Grant, domain: LiteDomain) => Promise<string>,
    private readonly dispatch: Dispatch,
    private readonly checkMail: (
      store: LoomLiteDb,
      m: Mandate,
      live: () => void,
      signal?: AbortSignal
    ) => MailCheck,
    private readonly now: () => number
  ) {}
  material(item: DeliverySelection, auth: Authorization) {
    const make = this.pending.get(item.id);
    if (!make) return;
    const value = make(auth);
    check(hash(item) === hash(value.item), changed);
    return value;
  }

  listActive(auth: Authorization) {
    const permission = hash(auth);
    return this.records.active(this.now()).filter((m) => m.permission === permission);
  }

  revokeActive(id: string, domain: LiteDomain) {
    check(
      this.records.active(this.now()).some((m) => m.id === id && m.domain === domain),
      changed
    );
    this.records.revoke(id);
    check(!this.records.active(this.now()).some((m) => m.id === id), changed);
  }

  async configure(
    raw: DelegationSetting,
    domain: LiteDomain,
    text: string,
    popup: boolean,
    signal: AbortSignal | undefined,
    userId: string
  ) {
    const action = delegationSetting.parse(raw);
    if (popup) return "请在 Loomi 主窗口管理持续委托。";
    const ownerTurn = () => {
      signal?.throwIfAborted();
      check(
        this.db
          .prepare(`SELECT 1 FROM agent_turns WHERE role='user' AND domain=? AND turn_id=? AND content_md=?
        AND focused_card_id IS NULL AND json_extract(execution_json,'$.status')='running'
        AND coalesce(json_array_length(execution_json,'$.attachments'),0)=0`)
          .get(domain, userId, text),
        "仅接受本人本轮单独提出的明确委托。"
      );
    };
    ownerTurn();
    const active = () => this.records.active(this.now()).filter((m) => m.domain === domain);
    if (action.action === "list") {
      check(!action.grant && !action.id, changed);
      this.records.expire(this.now());
      const list = active().map(({ grant: g, id }) =>
        [id, destination(g), g.scope, g.condition, "截止 " + g.expiresAt].join(" · ")
      );
      const recent = this.records.results(domain).map((r) => [r.id, r.until, r.summary].join(" · "));
      return [list.join("\n") || "当前没有持续委托。", ...recent].join("\n");
    }
    if (action.action === "revoke") {
      const matches = active().filter((m) => !action.id || m.id === action.id);
      if (action.grant || matches.length !== 1 || (action.id && !text.includes(action.id)))
        return "请核对当前委托编号后明确要撤销哪一项。";
      this.revokeActive(matches[0].id, domain);
      return "已撤销持续委托，尚未提交的操作不会再执行。";
    }
    try {
      const grant = requireItem(action.grant, "请明确持续委托的范围。");
      check(!action.id, changed);
      validateMandate(grant, text, this.now());
      const access = await this.access();
      check(access.enabled && backgroundAllowed(access.auth), "请先开启 Loomi 的后台整理并授权所用来源。");
      const route = await this.getRoute(access, grant, domain);
      const live = await this.access();
      ownerTurn();
      const permission = hash(access.auth),
        now = this.now();
      check(live.enabled && permission === hash(live.auth), changed);
      if (grant.operation === "compose_and_send_mail") mandateMail(this.db, live.auth, domain, grant.from);
      else mandateFile(this.db, live.auth, domain, grant, now);
      check(
        !active().some(
          (m) =>
            (grant.operation === "compose_and_send_mail"
              ? destination(m.grant) === destination(grant)
              : destination(m.grant).toLowerCase() === destination(grant).toLowerCase()) &&
            Date.parse(m.grant.startsAt) < Date.parse(grant.expiresAt) &&
            Date.parse(grant.startsAt) < Date.parse(m.grant.expiresAt)
        ),
        "已有相同对象的重叠委托，请先核对或撤销。"
      );
      const id = randomUUID();
      this.records.register({
        id,
        domain,
        userId,
        requestHash: hash(text),
        sources: live.auth.bindings
          .filter(
            (b) => b.domain === domain && !b.localOnly && !live.auth.selection.paused?.includes(b.source)
          )
          .map((b) => b.source),
        permission,
        route,
        registeredAt: now,
        grant,
      });
      return (
        "已登记持续委托 " +
        id +
        "。" +
        destination(grant) +
        (grant.operation === "compose_and_send_mail"
          ? "，仅发送纯正文。范围为"
          : "，仅在原文中做文本替换。范围为") +
        grant.scope +
        "，条件为" +
        grant.condition +
        "，截止 " +
        grant.expiresAt +
        "。可随时告诉我撤销。"
      );
    } catch (error) {
      signal?.throwIfAborted();
      return (
        "未登记持续委托。" +
        (error instanceof Error && !(error instanceof TypeError) ? error.message : changed)
      );
    }
  }

  private next(m: Mandate, now: number, focus?: string) {
    if (now < m.registeredAt || now < Date.parse(m.grant.startsAt) || now >= Date.parse(m.grant.expiresAt))
      return;
    const state = mandateEvidence(this.db, m, now);
    const start = Math.max(m.registeredAt, Date.parse(m.grant.startsAt));
    let revision: string | undefined;
    const ready = (key: string) => {
      if (focus && key !== focus) return false;
      const p = this.records.progress(m.id, key);
      if (!p) return true;
      if (p.completed) return false;
      if (p.retryAt && p.retryAt <= now) return true;
      if (!p.context) return !p.retryAt;
      revision ??= state.revision();
      return p.context !== revision;
    };
    if (m.grant.trigger === "event") {
      for (const row of state.eventIds()) {
        const eventId = String(row.original_id),
          first = originalEvent(this.db, eventId);
        if (first.observedAt < start) continue;
        const key = hash("event", first.id);
        if (!ready(key)) continue;
        return {
          state,
          occurrence: { since: start, key, eventId, until: Date.parse(m.grant.expiresAt) },
        };
      }
      return;
    }
    const w = m.grant.windows.find((w) => Date.parse(w.start) <= now && now < Date.parse(w.end));
    if (!w) return;
    const key = hash("window", w);
    if (!ready(key)) return;
    const prior = m.grant.windows[m.grant.windows.indexOf(w) - 1];
    const since = prior && !m.grant.standingEvidence ? Math.max(start, Date.parse(prior.end)) : start;
    return { state, occurrence: { since, key, until: Date.parse(w.end), eventId: undefined } };
  }

  private schedule(m: Mandate, now: number, focus?: string): Schedule | undefined {
    const next = this.next(m, now, focus);
    if (!next) return;
    const { occurrence, state } = next;
    const { eventId } = occurrence;
    const recent = state.recent();
    const originals = eventId
      ? [state.event(eventId), ...recent.filter((r) => r.original_id !== eventId)]
      : recent;
    const context = hash(originals);
    return { occurrence, originals, context, revision: state.revision() };
  }

  due(now: number) {
    if (this.running) return false;
    this.records.expire(now);
    return this.records.pendingNotice(now) || this.records.active(now).some((m) => !!this.next(m, now));
  }

  private ready(m: Mandate, io: LiteIO, auth: Authorization, job: Schedule) {
    io.signal?.throwIfAborted();
    const now = this.now();
    check(hash(auth) === m.permission && this.records.active(now).some((v) => hash(v) === hash(m)), changed);
    const current = this.schedule(m, now, job.occurrence.key);
    check(
      current &&
        current.occurrence.key === job.occurrence.key &&
        current.context === job.context &&
        current.revision === job.revision,
      changed
    );
    if (job.originals.length > current.originals.length) {
      const source = mandateEvidence(this.db, m, now);
      for (const row of job.originals.slice(current.originals.length))
        check(hash(source.event(row.original_id)) === hash(row), changed);
    }
  }

  private async execute(
    m: Mandate,
    io: LiteIO,
    auth: Authorization,
    job: Schedule,
    report: (message: string, requiresPermission?: boolean) => void,
    checked: Awaited<ReturnType<MailCheck>>,
    confirm: () => Promise<void>
  ) {
    const { occurrence, originals } = job;
    const finish = (result: MandateStatus) =>
      this.records.save(m.id, occurrence.key, {
        completed: true,
        result,
        domain: m.domain,
        until: occurrence.eventId ? this.now() : occurrence.until,
      });
    const text = mandateRequest(this.db, m);
    const currentIO = { ...io, now: this.now() };
    // Matching messages already in the archive may predate the recent page.
    // Pin them for both passes and revalidate each pinned version at permit.
    const source = mandateEvidence(this.db, m, currentIO.now);
    const included = new Set(originals.map((o) => o.original_id));
    for (const id of checked?.ids ?? []) if (!included.has(id)) originals.push(source.event(id));
    const reader = mandateReader(
      currentIO,
      source,
      originals,
      async () => {
        const access = await this.access();
        check(access.enabled, changed);
        this.ready(m, io, access.auth, job);
        mandateRequest(this.db, m);
      },
      checked?.coverage
    );
    if (m.grant.operation === "compose_and_send_mail") mandateMail(this.db, auth, m.domain, m.grant.from);
    const result =
      m.grant.operation === "replace_file_text"
        ? await reviewFile(
            currentIO,
            m,
            text,
            occurrence,
            reader,
            mandateFile(this.db, auth, m.domain, m.grant, this.now()).file
          )
        : await reviewMandate(currentIO, m, text, occurrence, reader);
    const live = await this.access();
    check(live.enabled, changed);
    this.ready(m, io, live.auth, job);
    if (result.decision === "wait") {
      const next = result.nextCheckAt ? Date.parse(result.nextCheckAt) : undefined;
      const retryAt = next && next > this.now() && next < occurrence.until ? next : undefined;
      const resolved = result.reason === "condition";
      this.records.save(m.id, occurrence.key, {
        completed: !!occurrence.eventId && resolved && !retryAt,
        domain: m.domain,
        until: occurrence.eventId ? this.now() : occurrence.until,
        checked: checked?.coverage.through,
        result: resolved ? "condition" : "evidence",
        context: job.revision,
        retryAt,
      });
      return;
    }
    if (result.decision === "ask") {
      finish("ask");
      report("持续委托需要核对。" + result.reason + " 请确认是否另行授权。", true);
      return;
    }
    const make = (current: Authorization) => {
      this.ready(m, io, current, job);
      return result.decision === "replace"
        ? fileMaterial(this.db, current, m, occurrence, result, this.now())
        : mandateMaterial(this.db, current, m, occurrence, result, this.now());
    };
    let material: ActionMaterial;
    try {
      material = make(live.auth);
    } catch {
      finish("ask");
      report("持续委托的依据、授权或披露限制已变更，本期未执行，请核对。", true);
      return;
    }
    if (checked) await confirm();
    let interrupted: unknown;
    this.pending.set(material.item.id, make);
    try {
      const receipt = await this.dispatch(
        material,
        m.route,
        occurrence.until,
        checked
          ? async () => {
              try {
                await confirm();
              } catch (error) {
                interrupted = error;
                throw error;
              }
            }
          : undefined
      );
      if (interrupted && receipt.status === "rejected") throw interrupted;
      const status = receipt.status;
      if (!this.records.hasUnrevoked(m.id)) return;
      if (
        ["changed", "rejected", "expired", "revoked"].includes(status) &&
        !this.records.delivery(m, occurrence.key)
      ) {
        // No permit was issued. Keep the occurrence, never reuse its old payload.
        this.records.save(m.id, occurrence.key, {
          completed: false,
          result: "interrupted",
          checked: checked?.coverage.through,
          retryAt: Math.min(occurrence.until, this.now() + 60000),
        });
        io.signal?.throwIfAborted();
        return;
      }
      finish(
        status === "accepted" || status === "verified" || status === "rejected" || status === "unknown"
          ? status
          : "changed"
      );
      if (!["accepted", "verified"].includes(receipt.status)) report("持续委托 · " + receipt.detail);
      if (result.risk) report("持续委托风险提醒 · " + result.risk + " " + receipt.detail);
    } catch (error) {
      if (interrupted && interrupted === error) throw error;
      const durable = this.records.delivery(m, occurrence.key);
      if (!durable) throw error;
      if (!this.records.progress(m.id, occurrence.key)?.completed && this.records.hasUnrevoked(m.id)) {
        finish(durable);
        if (durable !== "accepted" && durable !== "verified") report(failed);
      }
      io.signal?.throwIfAborted();
    } finally {
      this.pending.delete(material.item.id);
    }
  }

  noticeRevocation(store: LoomLiteDb, m: Pick<Mandate, "domain" | "id">) {
    // Do not rehydrate content or recipient information under a revoked scope.
    const message = "授权已变化，持续委托 " + m.id + " 已失效。如需继续，请重新授权。";
    store.card(
      {
        domain: m.domain,
        dedupe_key: hash("mandate-revoked", m.id),
        title: "持续委托",
        status_badge: "授权已失效",
        prepared_summary: message,
        citations_json: "[]",
        facets_json: JSON.stringify({ advice: { summary: message } }),
      },
      this.now()
    );
  }
  async run(store: LoomLiteDb, io: LiteIO, published?: () => void) {
    const issues: string[] = [];
    if (this.running || this.db !== store.db) return issues;
    this.running = true;
    try {
      const now = this.now();
      this.records.expire(now);
      const active = this.records.active(now);
      if (!active.length && !this.records.pendingNotice(now)) return issues;
      const access = await this.access();
      if (!access.enabled || !backgroundAllowed(access.auth)) return issues;
      let prepared = false;
      const report = (
        m: Pick<Mandate, "id" | "domain">,
        message: string,
        occurrence: string,
        originals: Original[] = []
      ) => {
        store.card(
          {
            domain: m.domain,
            dedupe_key: hash("mandate-report", m.id, occurrence, message),
            title: "持续委托",
            prepared_summary: message,
            status_badge: "执行反馈",
            citations_json: JSON.stringify(originals.map((o) => ({ originalId: o.original_id }))),
            facets_json: JSON.stringify({ advice: { summary: message } }),
          },
          io.now
        );
        prepared = true;
      };
      for (const m of active) {
        io.signal?.throwIfAborted();
        if (hash(access.auth) !== m.permission) {
          this.records.revoke(m.id);
          this.noticeRevocation(store, m);
          prepared = true;
          issues.push(changed);
          continue;
        }
        const first = this.schedule(m, this.now());
        if (!first) continue;
        const { key, since, until } = first.occurrence;
        const prior = this.records.delivery(m, key);
        if (prior) {
          this.records.save(m.id, key, { completed: true, result: prior, domain: m.domain, until });
          continue;
        }
        let previous = this.records.progress(m.id, key)?.checked;
        // Once an occurrence starts, even a process exit must distinguish
        // interrupted verification from a completely missed time window.
        this.records.save(m.id, key, { completed: false, result: "interrupted", checked: previous });
        const live = () => {
          io.signal?.throwIfAborted();
          check(this.now() < until, changed);
          check(
            this.records.active(this.now()).some((v) => hash(v) === hash(m)),
            changed
          );
          mandateRequest(this.db, m);
        };
        const liveAfterFinish = () => {
          io.signal?.throwIfAborted();
          check(this.records.hasUnrevoked(m.id), changed);
          mandateRequest(this.db, m);
        };
        const read = this.checkMail(store, m, live, io.signal);
        const refresh = (postWrite = false) =>
          refreshMandateFile(store, m, this.access, this.now, postWrite ? liveAfterFinish : live, io.signal);
        const inspect = async () => {
          live();
          const snapshot = await read(since, until, previous);
          live();
          if (snapshot?.coverage.gaps.length) throw new MailCoverageGap();
          previous = snapshot?.coverage.through;
          return snapshot;
        };
        try {
          await refresh();
          // A change before submission invalidates the draft. Re-evaluate once
          // now and leave a moving mailbox for the next wake.
          for (let round = 0; round < 2; round++) {
            const checked = await inspect();
            const job = this.schedule(m, this.now(), key);
            check(job && job.occurrence.key === key, changed);
            try {
              await this.execute(
                m,
                io,
                access.auth,
                job,
                (message, requiresPermission) => {
                  if (
                    (m.grant.quiet && !requiresPermission) ||
                    io.signal?.aborted ||
                    !this.records.hasUnrevoked(m.id)
                  )
                    return;
                  report(m, message, key, job.originals);
                },
                checked,
                async () => {
                  if ((await inspect())?.seal !== checked?.seal) throw new MailCoverageChanged();
                }
              );
              if (
                m.grant.operation === "replace_file_text" &&
                this.records.progress(m.id, key)?.result === "verified"
              ) {
                try {
                  await refresh(true);
                } catch {
                  io.signal?.throwIfAborted();
                  issues.push("文件已写入并核验，当前版本同步未完成。下期会重新读取。");
                }
              }
              break;
            } catch (error) {
              if (!(error instanceof MailCoverageChanged) || round) throw error;
            }
          }
        } catch (error) {
          const gap = error instanceof MailCoverageGap || error instanceof MailCoverageChanged;
          if (
            !this.records.progress(m.id, key)?.completed &&
            this.records.active(this.now()).some((v) => v.id === m.id)
          ) {
            this.records.save(m.id, key, {
              completed: false,
              retryAt: Math.min(until, this.now() + 60000),
              checked: previous,
              result: gap ? "evidence" : "interrupted",
            });
          }
          io.signal?.throwIfAborted();
          issues.push(gap ? "持续委托的本期邮件未核实，已保留进度。" : "持续委托核验未完成，保留本期进度。");
        }
      }
      for (const domain of ["work", "personal"] as const) {
        const missed = this.records.results(domain, now);
        if (!missed.length) continue;
        try {
          const result = z
            .strictObject({ notice: z.string().trim().max(600).nullish() })
            .parse(
              await ask(
                io,
                "S2",
                "已结束的委托时段不会补执行。只按这些实际结果判断是否值得打扰本人。仅返回 {notice:一句合并说明或null}，不推测内容，不创建任务。",
                { missed }
              )
            );
          io.signal?.throwIfAborted();
          const live = this.records.results(domain, now);
          if (hash(live) !== hash(missed)) continue;
          if (result.notice) report({ domain, id: missed[0].id }, result.notice, hash(missed));
          for (const row of missed) this.records.acknowledge(row.id, row.key);
        } catch {
          io.signal?.throwIfAborted();
          for (const row of missed) this.records.delayNotice(row.id, row.key, now);
          issues.push("本期执行结果已保存，提醒判断暂未完成。");
        }
      }
      if (prepared) {
        const count = publishObservations(store, io);
        for (let i = 0; i < count; i++) published?.();
        io.onChange?.();
      }
      return issues;
    } finally {
      this.running = false;
    }
  }
}
