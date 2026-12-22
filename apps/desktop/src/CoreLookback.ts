import {
  check,
  date,
  hash,
  requireItem,
  type Binding,
} from "../../../packages/context-loom/src/core/Contracts.js";
import {
  lookbackTarget,
  validTarget,
  type LookbackReply,
  type LookbackTarget,
} from "../../../packages/context-loom/src/core/Contracts.js";
import { dayMs } from "../../../packages/context-loom/src/core/WindowAging.js";
import type { Access } from "./CoreAccess.js";
import type { MainRuntime } from "./MainRuntime.js";
import { verifiedWorkspaceFile } from "./CoreSources.js";
import { historicalMail } from "./CoreDeliveryMail.js";
import { mailBinding } from "./CoreMail.js";
import { ensureFreshMailAccount } from "./MailOAuth.js";
import { grantForBinding, historicalConnector } from "./CoreConnectors.js";

type Host = Pick<MainRuntime, "configStore" | "dataDir" | "bundledPluginsDir" | "extensionConnections"> & {
  mailOAuth?: MainRuntime["mailOAuth"];
};
type Scope = Pick<Access, "auth" | "excludedRoot" | "exportOrigins"> & {
  options: Pick<Access["options"], "projects">;
};

/** The host returns at most the previously observed quote. No search and no fallback to a different version. */
export async function reviewOriginal(
  rt: Host,
  access: Scope,
  b: Binding,
  target: LookbackTarget,
  until: string,
  signal: AbortSignal,
  verify: () => Promise<void>
): Promise<LookbackReply> {
  signal.throwIfAborted();
  const t = lookbackTarget.parse(target);
  check(
    validTarget(b, t) &&
      date(until) <= Date.now() &&
      date(t.when) < date(until) - 30 * dayMs &&
      date(t.when) >= date(until) - 5 * 366 * dayMs &&
      !b.localOnly &&
      !access.auth.selection.paused?.includes(b.source) &&
      access.auth.bindings.some((chosen) => hash(chosen) === hash(b)),
    "不能核实原授权、定位或原件时间"
  );
  let item: { text: string; when: string; version: string };
  if (b.category === "workspace") {
    const project = requireItem(access.options.projects.find((p) => p.id === b.account));
    check(
      access.auth.selection.projectIds.includes(project.id) &&
        !/^(?:[\\/]|[a-z]:)/i.test(t.object) &&
        !t.object.split(/[\\/]/).some((part) => !part || part.startsWith(".")),
      "不是已授权的工作区原件"
    );
    item = requireItem(
      await verifiedWorkspaceFile(
        project,
        b.source,
        t.object,
        t.version,
        b.domain,
        access.excludedRoot,
        access.auth.selection.officeProjectIds?.includes(project.id),
        access.exportOrigins
      ),
      "原文件不可用或版本已改变"
    );
  } else if (b.category === "mail" || b.category === "sent") {
    const kind = b.category;
    const accounts = await rt.configStore.listMailAccountsWithSecrets();
    const rawAccount = requireItem(
      accounts.find(
        (a) =>
          a.enabled &&
          access.auth.selection.mailIds.includes(a.id) &&
          mailBinding(a, kind).source === b.source
      ),
      "原邮箱不可用"
    );
    await verify();
    const account = await ensureFreshMailAccount(rt, rawAccount, signal);
    await verify();
    item = await historicalMail(account, b, t.object, t.version, signal);
  } else {
    check(b.category === "cli" || b.category === "mcp", "来源不支持按原件核对");
    const grant = grantForBinding(b, access.auth.selection.connectors ?? []);
    item = await historicalConnector(rt, b, grant, t, until, signal, verify);
  }
  signal.throwIfAborted();
  if (item.when !== t.when || item.version !== t.version) return null;
  const quote = item.text.slice(t.start, t.end);
  return quote && hash(quote) === t.digest ? { origin: t.origin, quote } : null;
}
