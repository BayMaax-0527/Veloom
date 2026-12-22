import { mailAddress } from "@veloom/context-loom/lite/ActionAddress";
import { check, hash, iso, type Binding, type ReadIndex } from "@veloom/context-loom/core/Contracts";
import type { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { mandateMail, type MailCoverage } from "@veloom/context-loom/lite/ActionDelegationReview";
import type { Mandate } from "@veloom/context-loom/lite/ActionMandates";
import { remote, type DeliveryAccess } from "./CoreDelivery.js";
import { mailRoute } from "./CoreDeliveryMail.js";
import { readMailbox } from "./CoreMail.js";
import { ensureFreshMailAccount } from "./MailOAuth.js";
import { toLiteOriginal } from "./LiteSources.js";
import { lastLiteClear } from "./LiteSourcesScope.js";
import type { MainRuntime } from "./MainRuntime.js";

export class MailCoverageChanged extends Error {}
export class MailCoverageGap extends Error {}

// A scoped listing never advances a normal collection watermark or retires
// other senders. Reuse only immutable UIDs read for that exact sender this run.
export function mailCoverage(
  rt: MainRuntime,
  access: () => Promise<DeliveryAccess>,
  now: () => number,
  store: LoomLiteDb,
  m: Mandate,
  signal?: AbortSignal,
  current?: () => void
) {
  const byTarget = new Map<string, ReadIndex>();
  return async (since: number, until: number, previous?: string) => {
    const grant = m.grant;
    if (grant.operation !== "compose_and_send_mail") return;
    const senders = (grant.checkSenders ?? [grant.to]).map(mailAddress);
    const sentTo = (grant.checkRecipients ?? []).map(mailAddress);
    if (!senders.length && !sentTo.length) return;
    const live = () => {
      signal?.throwIfAborted();
      current?.();
      check(now() < until, "已超过委托窗口");
    };
    const scope = async () => {
      const a = await access();
      live();
      check(a.enabled && hash(a.auth) === m.permission, "委托授权已变化");
      const { sender, sentSource } = mandateMail(store.db, a.auth, m.domain, grant.from);
      const rawAccount = remote(await rt.configStore.listMailAccountsWithSecrets(), a, sender);
      const account = await ensureFreshMailAccount(rt, rawAccount, signal);
      live();
      check(
        account.email.toLowerCase() === grant.from.toLowerCase() && mailRoute(account, sender) === m.route,
        "发件账号已变化"
      );
      const sent = a.auth.bindings.find((b) => b.source === sentSource);
      check(sent && sent.category === "sent", "委托已发送范围变化");
      return { account, sender, sent };
    };
    const { account, sender, sent } = await scope();
    const start = Math.floor(since / 1000) * 1000;
    const through = iso(now());
    const ids = new Set<string>();
    const gaps: string[] = [];
    const inspect = async (binding: Binding, kind: "sender" | "recipient", target: string) => {
      const clearedAt = lastLiteClear(store, binding);
      if (clearedAt >= since) throw new MailCoverageGap();
      const key = hash(binding.source, kind, target);
      const known = byTarget.get(key) ?? [];
      const listed: ReadIndex = [];
      let complete = false;
      const pages = readMailbox(account, binding, through, signal ?? new AbortController().signal, known, {
        kind,
        target,
        start: Math.max(start, clearedAt + 1),
        clearedAt,
        live,
      });
      for (;;) {
        const page = await pages.next().catch((error) => {
          signal?.throwIfAborted();
          if (error instanceof Error && error.name === "AbortError") throw error;
          live();
          throw new MailCoverageGap();
        });
        if (page.done) break;
        try {
          await scope();
          check(lastLiteClear(store, binding) === clearedAt, "清除边界已改变");
          complete = page.value.complete;
          gaps.push(...page.value.gaps);
          const kept = new Set(page.value.unchanged);
          listed.push(...known.filter((v) => kept.has(v.id)));
          for (const item of page.value.items) {
            const row = toLiteOriginal(binding, item, now());
            const outcome = store.ingestVersion(row, "current");
            if (outcome.gap || outcome.cleared) {
              gaps.push("邮件状态待核实");
              continue;
            }
            listed.push({ id: outcome.id, object: item.object, version: item.version, stamp: item.stamp });
          }
        } catch (error) {
          await pages.return(undefined);
          throw error;
        }
      }
      if (!complete) throw new MailCoverageGap();
      byTarget.set(key, listed);
      for (const item of listed) ids.add(item.id);
    };
    for (const address of senders) await inspect(sender, "sender", address);
    for (const address of sentTo) await inspect(sent, "recipient", address);
    await scope();
    const coverage: MailCoverage = {
      account: grant.from,
      senders,
      sentTo,
      from: iso(start),
      through,
      count: ids.size,
      lastChecked: previous,
      gaps,
    };
    return { coverage, ids: [...ids], seal: hash(start, [...ids].sort(), gaps) };
  };
}
export type MailCheck = ReturnType<typeof mailCoverage>;
