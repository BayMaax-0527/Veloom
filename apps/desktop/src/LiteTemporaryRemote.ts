import {
  type Binding,
  check,
  iso,
  key,
  type ReadIndex,
  requireItem,
} from "@veloom/context-loom/core/Contracts";
import type { LiteDomain, LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import type { Access } from "./CoreAccess.js";
import { grantForBinding, temporaryConnector } from "./CoreConnectors.js";
import { mailBinding, readMailbox, validMailRestriction } from "./CoreMail.js";
import { ensureFreshMailAccount } from "./MailOAuth.js";
import { lastLiteClear } from "./LiteSourcesScope.js";
import type { MainRuntime } from "./MainRuntime.js";

export type RemoteTarget = {
  kind: "sender" | "thread" | "plugin";
  source: string;
  account: string;
  tool?: string;
  target: string;
  known?: ReadIndex;
  accountId?: string;
  cursor?: { namespace: string; uid: number };
};

function exactPlugin(access: Access, account: string, tool: string, domain: LiteDomain) {
  const options = access.auth.selection.connectors ?? [];
  const selected = access.auth.bindings.filter(
    (b) =>
      (b.category === "cli" || b.category === "mcp") &&
      b.account === account &&
      b.domain === domain &&
      !b.localOnly &&
      !access.auth.selection.paused?.includes(b.source) &&
      grantForBinding(b, options).tool === tool
  );
  check(selected.length === 1, "请选择唯一已授权的插件账户和只读工具");
  return { binding: selected[0], grant: grantForBinding(selected[0], options) };
}

function allowedMailbox(access: Access, binding: Binding, id: string) {
  const selected = access.auth.bindings.find((b) => b.source === binding.source);
  check(!access.auth.selection.mailIds.includes(id) || selected, "邮箱授权已失效");
  check(!access.auth.selection.paused?.includes(binding.source) && !selected?.localOnly, "邮箱已暂停");
  check(
    access.options.mail.some(
      (m) => m.id === id && !m.unavailable && m.email.trim().toLowerCase() === binding.account
    ),
    "收件账户不可用"
  );
}

export async function bindRemote(
  store: LoomLiteDb,
  access: Access,
  domain: LiteDomain,
  rt: MainRuntime,
  kind: RemoteTarget["kind"],
  account: string,
  target: string,
  tool: string | undefined,
  signal: AbortSignal,
  live: () => void
) {
  live();
  if (kind === "plugin") {
    check(tool && /^[a-z0-9][a-z0-9_.:-]{0,127}$/i.test(target), "插件对象必须为单独的编号");
    const { binding, grant } = exactPlugin(access, account, tool, domain);
    check(!lastLiteClear(store, binding), "已清除的历史详情不能自动恢复");
    await temporaryConnector(rt, binding, grant, target, iso(Date.now()), signal, live, true);
    live();
    return {
      binding,
      remote: { kind, source: binding.source, account, target, tool } satisfies RemoteTarget,
    };
  }
  check(validMailRestriction(kind, target), "请提供准确的发件邮箱或邮件线程根编号");
  const candidates = (await rt.configStore.listMailAccounts()).filter(
    (m) =>
      m.enabled &&
      m.hasPassword &&
      m.email.trim().toLowerCase() === account.toLowerCase() &&
      (m.domainScope ?? "work") === domain
  );
  live();
  check(candidates.length === 1, "收件邮箱不唯一");
  const binding = mailBinding(candidates[0], "mail");
  allowedMailbox(access, binding, candidates[0].id);
  return {
    binding,
    remote: {
      kind,
      source: binding.source,
      account,
      accountId: candidates[0].id,
      target,
    } satisfies RemoteTarget,
  };
}

// Re-check the actual account, including unselected mailboxes, without reading any messages.
export async function verifyRemote(
  access: Access,
  rt: MainRuntime,
  remote: RemoteTarget,
  domain: LiteDomain
) {
  if (remote.kind === "plugin") {
    const { binding } = exactPlugin(access, remote.account, requireItem(remote.tool), domain);
    check(binding.source === remote.source, "插件已变更");
    return;
  }
  const accounts = await rt.configStore.listMailAccounts();
  const found = accounts.filter(
    (a) =>
      a.enabled &&
      a.hasPassword &&
      mailBinding(a, "mail").source === remote.source &&
      (a.domainScope ?? "work") === domain
  );
  check(found.length === 1, "收件账户已失效");
  allowedMailbox(access, mailBinding(found[0], "mail"), found[0].id);
}

export async function sampleRemote(
  store: LoomLiteDb,
  access: Access,
  rt: MainRuntime,
  remote: RemoteTarget,
  domain: LiteDomain,
  start: number,
  stamp: string | undefined,
  signal: AbortSignal,
  live: () => void,
  receive: (text: string, when: number, version: string) => void,
  revalidate?: () => Promise<void>
) {
  const guard = () => {
    signal.throwIfAborted();
    live();
  };
  guard();
  const { kind, account, target, source } = remote;
  const until = iso(Date.now());
  if (kind === "plugin") {
    const { binding, grant } = exactPlugin(access, account, requireItem(remote.tool), domain);
    check(binding.source === source && !lastLiteClear(store, binding), "插件授权已改变");
    const item = requireItem(
      await temporaryConnector(rt, binding, grant, target, until, signal, guard, false)
    );
    guard();
    if (item.version !== stamp) receive(item.text, Date.now(), item.version);
    return { stamp: item.version, gaps: 0 };
  }
  const switches = await rt.configStore.loomSwitches();
  guard();
  check(switches.enabled && switches.mailEnabled, "邮箱已停用");
  const accounts = await rt.configStore.listMailAccountsWithSecrets();
  guard();
  const selected = accounts.filter((m) => m.enabled && mailBinding(m, "mail").source === source);
  check(selected.length === 1, "收件账户已失效");
  const binding = mailBinding(selected[0], "mail");
  check(binding.domain === domain && binding.account === account.toLowerCase(), "授权账户已改变");
  allowedMailbox(access, binding, selected[0].id);
  const freshAccount = await ensureFreshMailAccount(rt, selected[0], signal);
  guard();
  const known = remote.known ?? [];
  const since = Math.max(start, lastLiteClear(store, binding) + 1);
  let gaps = 0;
  for await (const page of readMailbox(freshAccount, binding, until, signal, known, {
    kind,
    target,
    start: since,
    cursor: remote.cursor,
    clearedAt: lastLiteClear(store, binding),
    onCursor: (cursor) => {
      remote.cursor = cursor;
      remote.known = remote.known?.filter(
        (item) =>
          !item.object.startsWith(cursor.namespace + "/") ||
          Number(item.object.slice(cursor.namespace.length + 1)) > cursor.uid
      );
      if (!remote.known?.length) remote.known = undefined;
    },
    live: guard,
  })) {
    guard();
    await revalidate?.();
    guard();
    gaps += page.gaps.length;
    for (const item of page.items) {
      const id = key(source, item.object, item.version);
      receive(
        JSON.stringify({ subject: item.title, from: item.actor, text: item.text }),
        Date.parse(item.when),
        id
      );
      (remote.known ??= []).push({ id, object: item.object, version: item.version, stamp: item.stamp });
    }
  }
  return { stamp, gaps };
}
