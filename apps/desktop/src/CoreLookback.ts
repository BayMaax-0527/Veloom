import {
  type Binding,
  check,
  date,
  hash,
  iso,
  type LookbackReply,
  type LookbackTarget,
  lookbackTarget,
  requireItem,
  validTarget,
} from "@veloom/context-loom/core/Contracts.js";
import { dayMs } from "@veloom/context-loom/core/WindowAging.js";
import type { Access } from "./CoreAccess.js";
import { grantForBinding, historicalConnector } from "./CoreConnectors.js";
import { historicalMail } from "./CoreDeliveryMail.js";
import { mailBinding } from "./CoreMail.js";
import { temporaryFile, verifiedWorkspaceFile, verifyWorkspaceExcerpt } from "./CoreSources.js";
import { ensureFreshMailAccount } from "./MailOAuth.js";
import type { MainRuntime } from "./MainRuntime.js";

type Host = Pick<MainRuntime, "configStore" | "dataDir" | "bundledPluginsDir" | "extensionConnections"> & {
  mailOAuth?: MainRuntime["mailOAuth"];
};
type Scope = Pick<Access, "auth" | "excludedRoot" | "exportOrigins"> & {
  options: Pick<Access["options"], "projects">;
};

const OFFICE_LOOKBACK_EXT_RE = /\.(?:docx|xlsx|pptx|pdf)$/i;

/** The host returns at most the previously observed quote or `fullDigest`-verified full text. No search and no fallback to a different version. */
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
  const allowOffice =
    b.category === "workspace" ? Boolean(access.auth.selection.officeProjectIds?.includes(b.account)) : false;
  check(
    validTarget(b, t, { allowOffice }) &&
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
    const authorizedInDomain =
      b.domain === "personal"
        ? Boolean(access.auth.selection.personalProjectIds?.includes(project.id))
        : access.auth.selection.projectIds.includes(project.id);
    check(
      authorizedInDomain &&
        !/^(?:[\\/]|[a-z]:)/i.test(t.object) &&
        !t.object.split(/[\\/]/).some((part) => !part || part.startsWith(".")),
      "不是已授权的工作区原件"
    );
    const isOffice = OFFICE_LOOKBACK_EXT_RE.test(t.object);
    if (isOffice) {
      check(allowOffice, "未授权读取该项目的 Office/PDF 原件");
      const beforeProbe = await temporaryFile(
        project,
        t.object,
        access.excludedRoot,
        access.exportOrigins,
        () => signal.throwIfAborted()
      );
      const decodedText = requireItem(
        await verifyWorkspaceExcerpt(
          project,
          b.source,
          t.object,
          t.version,
          b.domain,
          access.excludedRoot,
          true,
          access.exportOrigins
        ),
        "原文件不可用或版本已改变"
      );
      const afterProbe = await temporaryFile(
        project,
        t.object,
        access.excludedRoot,
        access.exportOrigins,
        () => signal.throwIfAborted()
      );
      check(
        beforeProbe.identity === afterProbe.identity && beforeProbe.stamp === afterProbe.stamp,
        "读取时文件版本改变"
      );
      item = { text: decodedText, when: iso(afterProbe.modified), version: t.version };
    } else {
      item = requireItem(
        await verifiedWorkspaceFile(
          project,
          b.source,
          t.object,
          t.version,
          b.domain,
          access.excludedRoot,
          allowOffice,
          access.exportOrigins
        ),
        "原文件不可用或版本已改变"
      );
    }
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
  if (t.fullDigest) {
    if (hash(item.text) !== t.fullDigest) return null;
    const prefix420 = item.text.slice(0, Math.min(420, item.text.length));
    const slice = item.text.slice(t.start, Math.min(t.end, item.text.length));
    if (!slice) return null;
    if (hash(prefix420) !== t.digest && hash(slice) !== t.digest) return null;
    return { origin: t.origin, quote: slice };
  }
  const quote = item.text.slice(t.start, t.end);
  return quote && hash(quote) === t.digest ? { origin: t.origin, quote } : null;
}
