import { hash, key } from "../../../packages/context-loom/src/core/Contracts.js";
import type { McpReadFilter, McpReadServer } from "../../../packages/config-store/src/StoreMcp.js";
import type { Renewal } from "../../../packages/config-store/src/StoreMcpRenewal.js";
import {
  connectorReadGrantSchema,
  type ConnectorReadGrant,
  type ConnectorReadOption,
} from "../../../packages/shared/src/ConnectorReadTypes.js";
import type {
  McpServerConfig,
  PluginManifest,
  PluginSenseSourceSpec,
} from "../../../packages/shared/src/PluginMarketplaceTypes.js";
import type { SkillInfo } from "../../../packages/shared/src/Types.js";
import type { Program } from "./CoreConnectorProcess.js";
import type { AutonomousRead } from "./CoreAutonomousSkillGuard.js";
import type { SkillGuideEntry } from "./CoreAutonomousSensor.js";

export interface ChatDispatchBindingSpec {
  pluginId: string;
  actionName: string;
  profile?: string;
  chatIdPattern?: string;
  groupName?: string;
  identityKind?: "user" | "bot" | "unknown";
}

export interface TaskDispatchBindingSpec {
  pluginId: string;
  actionName: string;
  profile?: string;
}

const DEFAULT_CHAT_ID_RE = /^[A-Za-z0-9._:+/=-]{2,128}$/;
const NESTED_QUANTIFIER_RE = /\([^)]*[+*][^)]*\)[+*?]/;

export function matchesSafePattern(pattern: string | undefined, value: string): boolean {
  if (!value || value.length > 256) return false;
  if (!pattern) return DEFAULT_CHAT_ID_RE.test(value);
  if (pattern.length > 128 || NESTED_QUANTIFIER_RE.test(pattern)) return false;
  try {
    return new RegExp(pattern).test(value);
  } catch {
    return false;
  }
}

export interface ConnectorHost {
  dataDir: string;
  bundledPluginsDir: string;
  extensionConnections?: AbortController;
  cachedPreferences?: { runtimeEnv?: { customVars?: Record<string, string> } };
  db?: { listProjects?: () => Array<{ id: string; name: string; path: string }> };
  configStore: {
    listPlugins(): Promise<PluginManifest[]>;
    listMcpServers(providerId?: string): Promise<McpServerConfig[]>;
    listSkills?(projectPath?: string, providerId?: string): Promise<SkillInfo[]>;
    /** Local sealed configuration only. Never refresh an unrelated OAuth grant here. */
    listMcpServersForRead?(select?: McpReadFilter, providerId?: string): Promise<McpReadServer[]>;
    renewMcpServerForRead?(id: string, identity: string, signal: AbortSignal): Promise<Renewal>;
  };
}
export type ConnectorGuard = () => void | Promise<void>;
export type Instance = {
  instance: string;
  kind: ConnectorReadGrant["kind"];
  label: string;
  local: string;
};
export type Query = {
  from: string;
  until: string;
  cursor: string;
  page: number;
  metadataOnly: boolean;
  probing?: boolean;
};
export type RecordPaths = { versionPath?: string } & Partial<
  Pick<
    PluginSenseSourceSpec,
    | "itemsPath"
    | "idPath"
    | "timePath"
    | "actorPath"
    | "textPath"
    | "titlePath"
    | "nextCursorPath"
    | "detailTextPath"
    | "threadPath"
  >
>;
export interface Capability {
  option: ConnectorReadOption;
  paths: RecordPaths;
  description?: string;
  objectForId?(source: string, id: string): string;
  /** Only a host-bound resource, never a model-supplied URI. */
  subscribe?(changed: () => void): Promise<void>;
  maxPages: number;
  numbered: boolean;
  cursor: boolean;
  scope?: string;
  chatDispatch?: ChatDispatchBindingSpec;
  taskDispatch?: TaskDispatchBindingSpec;
  /** Include any independent auth probes required by the next command. */
  cost?: number;
  /** Present for Skill-guided autonomous read-only CLI collection capabilities. */
  autonomous?: {
    commandBase: string;
    program: Program;
    profile?: string;
    profileFlag?: string;
    guides: SkillGuideEntry[];
    reads: AutonomousRead[];
    chatDispatch?: ChatDispatchBindingSpec;
    verifyActor?: () => Promise<void>;
  };
  list(input: Query): Promise<unknown>;
  detail?(itemId: string, input: Query): Promise<unknown>;
}

export class ConnectorIssue extends Error {}
export function ensure(value: unknown, reason: string): asserts value {
  if (!value) throw new ConnectorIssue(reason);
}
export function publicIssue(error: unknown) {
  // SDK, subprocess and network errors can include secrets, commands, bodies and signed URLs.
  return error instanceof ConnectorIssue
    ? error
    : new ConnectorIssue("插件读取失败，请检查连接、账号及只读能力");
}
export function issueText(error: unknown) {
  return publicIssue(error).message;
}
export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
export function json(value: string) {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new ConnectorIssue("插件未返回可核实的 JSON 数据");
  }
}

export function option(
  source: Instance,
  tool: string,
  account: string,
  evidence: unknown,
  events: boolean,
  label = tool
): ConnectorReadOption {
  const { kind, instance } = source;
  const revision = [
    source.local,
    hash("connector-read-v1", instance, account, tool, evidence, events),
    Number(events),
  ].join(".");
  const grant = connectorReadGrantSchema.parse({ instance, kind, tool, account, revision, domain: "work" });
  return { kind, instance, events, label: source.label + " · " + account + " · " + label, grant };
}
export function sourceFor(grant: ConnectorReadGrant) {
  // Trace consent changes the authorization stamp, not the source's archival identity.
  const { readEffects: _effects, ...scope } = grant;
  const fingerprint = hash("read-scope-v1", scope);
  return { source: grant.kind + ":" + key(fingerprint), fingerprint };
}
export function bindingFor(grant: ConnectorReadGrant, label: string) {
  return {
    ...sourceFor(grant),
    category: grant.kind,
    label,
    account: grant.account,
    domain: grant.domain,
    clearScope: key(grant.instance, grant.tool, grant.account),
    resource: grant.instance,
    signals: grant.revision.endsWith(".1"),
  };
}

/** Per-operation budget independent of model calls. Always closed, including on iterator return. */
export class Session {
  readonly signal: AbortSignal;
  private readonly controller = new AbortController();
  private readonly deadline?: AbortSignal;
  private calls = 0;
  private bytes = 0;
  private readonly closeHandlers = new Set<() => void>();
  private reason?: ConnectorIssue;
  constructor(
    parent: AbortSignal,
    private readonly guard?: ConnectorGuard,
    metadata = false
  ) {
    // Only lightweight metadata probes enforce a total wall deadline; full read sessions
    // rely on per-command anti-stall timeouts and parent cancellation instead of killing long syncs.
    this.deadline = metadata ? AbortSignal.timeout(20_000) : undefined;
    this.signal = this.deadline
      ? AbortSignal.any([parent, this.deadline, this.controller.signal])
      : AbortSignal.any([parent, this.controller.signal]);
    this.signal.addEventListener(
      "abort",
      () => {
        for (const close of this.closeHandlers) close();
        this.closeHandlers.clear();
      },
      { once: true }
    );
    this.check();
  }
  onClose(close: () => void) {
    if (this.signal.aborted) close();
    else this.closeHandlers.add(close);
    return () => {
      this.closeHandlers.delete(close);
    };
  }
  close(reason?: ConnectorIssue) {
    if (!this.controller.signal.aborted) this.reason = reason;
    this.controller.abort();
  }
  check() {
    if (this.reason) throw this.reason;
    if (this.deadline?.aborted) throw new ConnectorIssue("插件读取超时，尚未核实完整范围");
    if (this.signal.aborted) throw new ConnectorIssue("插件读取已取消");
  }
  async verify() {
    this.check();
    try {
      if (this.guard) await this.wait(async () => this.guard!());
    } catch (e) {
      this.check();
      const reason = e instanceof ConnectorIssue ? e : new ConnectorIssue("读取授权已变更或预算不足");
      this.close(reason);
      throw reason;
    }
    this.check();
  }
  take(bytes: number) {
    this.bytes += bytes;
    if (this.bytes > 8 * 1024 * 1024) this.close(new ConnectorIssue("插件读取量达到本轮限制"));
    this.check();
  }
  available(requests = 1) {
    return this.calls + requests <= 64;
  }
  async call<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    timeout = 60_000,
    isolateTimeout = false
  ): Promise<T> {
    await this.verify();
    if (!this.available()) {
      const reason = new ConnectorIssue("插件调用达到本轮限制");
      this.close(reason);
      throw reason;
    }
    this.calls++;
    return this.wait(operation, timeout, isolateTimeout);
  }
  /** Local configuration and authorization can also stall while a session is cancelled. */
  async wait<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    timeout = 60_000,
    isolateTimeout = false
  ): Promise<T> {
    this.check();
    const timer = AbortSignal.timeout(timeout);
    const signal = AbortSignal.any([this.signal, timer]);
    let rejectAbort!: (error: ConnectorIssue) => void;
    const interrupted = new Promise<never>((_, reject) => {
      rejectAbort = reject;
    });
    const stop = () => {
      const singleCmdTimeout =
        isolateTimeout && timer.aborted && !this.deadline?.aborted && !this.signal.aborted;
      const reason =
        this.reason ??
        new ConnectorIssue(
          singleCmdTimeout
            ? "单条只读命令响应超时"
            : timer.aborted || this.deadline?.aborted
              ? "插件读取超时，尚未核实完整范围"
              : "插件读取已取消"
        );
      rejectAbort(reason);
      if (!singleCmdTimeout) this.close(reason);
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
      const result = await Promise.race([operation(signal), interrupted]);
      this.check();
      return result;
    } catch (e) {
      this.check();
      throw e;
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }
}
