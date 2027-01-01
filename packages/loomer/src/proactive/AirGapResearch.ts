import {
  DEFAULT_LOCALE,
  hash,
  type LocaleCode,
  type ModelDriver,
  type ModelPolicyHook,
  type ModelResponse,
  type Request,
  runSignature,
  SignatureExecutionError,
} from "../ldce/Index.js";
import type { SyncSqliteDriver } from "../storage/SyncSqliteDriver.js";
import { researchAuditSignature } from "./ProactiveSignatures.js";
import {
  type Evidence,
  evidenceForModel,
  hasInternalSubdomainLabel,
  INTERNAL_SUBDOMAIN_PREFIXES,
  investigation,
  isAllowedPublicResearchHostname,
  publicEvidence,
  publicHost,
  publicTarget,
  publicTerms,
  type ResearchRequest,
  type ResearchTarget,
  researchFields,
  reviewResult,
  safeSupplementKeyword,
  safeTemporaryPath,
  targetHosts,
} from "./ResearchContract.js";
import {
  buildResearchPrivateLexicon,
  inspectOutboundResearchTarget,
  isHighEntropySecretToken,
  type ResearchFirewallOptions,
  type ResearchFirewallVerdict,
  type ResearchPrivateLexicon,
  scrubOutboundQueryText,
  shannonEntropy,
} from "./ResearchFirewall.js";

export {
  buildResearchPrivateLexicon,
  type Evidence,
  evidenceForModel,
  hasInternalSubdomainLabel,
  INTERNAL_SUBDOMAIN_PREFIXES,
  inspectOutboundResearchTarget,
  investigation,
  isAllowedPublicResearchHostname,
  isHighEntropySecretToken,
  publicEvidence,
  publicHost,
  publicTarget,
  publicTerms,
  type ResearchFirewallOptions,
  type ResearchFirewallVerdict,
  type ResearchPrivateLexicon,
  type ResearchRequest,
  type ResearchTarget,
  researchFields,
  reviewResult,
  safeSupplementKeyword,
  safeTemporaryPath,
  scrubOutboundQueryText,
  shannonEntropy,
  targetHosts,
};

function wrapUntrustedPublicPageText(raw: string): string {
  const safe = raw
    .replaceAll("</untrusted_public_page>", "[/untrusted_public_page]")
    .replaceAll("<untrusted_public_page", "[untrusted_public_page");
  return safe.startsWith("<untrusted_public_page>")
    ? safe
    : `<untrusted_public_page>\n${safe}\n</untrusted_public_page>`;
}

export interface ResearchPageResult {
  url: string;
  title?: string;
  readAt: string;
  text: string;
  truncated?: boolean;
  published?: string | null;
}

export interface TemporaryResearchCacheEntry {
  cacheKey: string;
  target: ResearchTarget;
  pages: ResearchPageResult[];
  storedAt: number;
  expiresAt: number;
}

export interface TemporaryResearchCacheOptions {
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
}

/**
 * Bounded in-memory TTL + LRU cache for verified public research responses so
 * identical public queries avoid redundant network fetches without ever persisting
 * unverified web content permanently into private memory.
 */
export class TemporaryResearchCache {
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly nowFn: () => number;
  private readonly entries = new Map<string, TemporaryResearchCacheEntry>();

  constructor(options: TemporaryResearchCacheOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? 64);
    this.ttlMs = Math.max(1_000, options.ttlMs ?? 15 * 60_000);
    this.nowFn = options.now ?? (() => Date.now());
  }

  static keyForTarget(target: ResearchTarget): string {
    const hosts = targetHosts(target).sort();
    const terms = target.terms.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
    return hash("loomer-research-cache-v1", hosts, terms);
  }

  get(target: ResearchTarget): TemporaryResearchCacheEntry | undefined {
    const cacheKey = TemporaryResearchCache.keyForTarget(target);
    const hit = this.entries.get(cacheKey);
    if (!hit) return undefined;
    if (hit.expiresAt <= this.nowFn()) {
      this.entries.delete(cacheKey);
      return undefined;
    }
    this.entries.delete(cacheKey);
    this.entries.set(cacheKey, hit);
    return hit;
  }

  set(
    target: ResearchTarget,
    pages: readonly ResearchPageResult[],
    ttlMs?: number
  ): TemporaryResearchCacheEntry {
    const now = this.nowFn();
    this.prune(now);
    const cacheKey = TemporaryResearchCache.keyForTarget(target);
    const entry: TemporaryResearchCacheEntry = {
      cacheKey,
      target,
      pages: pages.map((p) => ({ ...p })),
      storedAt: now,
      expiresAt: now + Math.max(1_000, ttlMs ?? this.ttlMs),
    };
    this.entries.delete(cacheKey);
    this.entries.set(cacheKey, entry);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return entry;
  }

  prune(now = this.nowFn()): number {
    let removed = 0;
    for (const [k, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.entries.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

export interface ResearchSearchPort {
  search(target: ResearchTarget, options?: { signal?: AbortSignal }): Promise<readonly ResearchPageResult[]>;
}

export interface AirGapResearchRunnerConfig {
  driver?: SyncSqliteDriver;
  firewallOptions?: ResearchFirewallOptions;
  searchPort?: ResearchSearchPort;
  cache?: TemporaryResearchCache;
  model?: ModelDriver | ((request: Request) => Promise<string | ModelResponse>);
  modelPolicyHook?: ModelPolicyHook;
  locale?: LocaleCode;
  now?: () => number;
}

export interface AirGapResearchOutcome {
  allowed: boolean;
  blockedBy?: "schema" | "firewall" | "semantic_audit" | "transport";
  firewallVerdict?: ResearchFirewallVerdict;
  fromCache: boolean;
  pages: ResearchPageResult[];
  rejectedUrls: string[];
  error?: string;
}

/**
 * Privacy-preserving external verification runner enforcing Layer-1 deterministic
 * outbound firewall, optional Layer-2 `ResearchPrivacyAudit` gate, bounded TTL/LRU
 * cache, and HTTPS allowlisted hostname filtering.
 */
export class AirGapResearchRunner {
  private readonly driver?: SyncSqliteDriver;
  private readonly firewallOptions: ResearchFirewallOptions;
  private readonly searchPort?: ResearchSearchPort;
  readonly cache: TemporaryResearchCache;
  private readonly model?: ModelDriver | ((request: Request) => Promise<string | ModelResponse>);
  private readonly modelPolicyHook?: ModelPolicyHook;
  private readonly locale: LocaleCode;
  private readonly nowFn: () => number;

  constructor(config: AirGapResearchRunnerConfig = {}) {
    this.driver = config.driver;
    this.firewallOptions = config.firewallOptions ?? {};
    this.searchPort = config.searchPort;
    this.nowFn = config.now ?? (() => Date.now());
    this.cache = config.cache ?? new TemporaryResearchCache({ now: this.nowFn });
    this.model = config.model;
    this.modelPolicyHook = config.modelPolicyHook;
    this.locale = config.locale ?? DEFAULT_LOCALE;
  }

  inspect(target: ResearchTarget, extraOptions?: ResearchFirewallOptions): ResearchFirewallVerdict {
    const parsed = publicTarget.safeParse(target);
    if (!parsed.success) {
      return { allowed: false, reason: "private_host" };
    }
    return inspectOutboundResearchTarget(this.driver, parsed.data, {
      ...this.firewallOptions,
      ...extraOptions,
    });
  }

  async execute(
    requestOrTarget: ResearchTarget | ResearchRequest,
    options: {
      eventExcerpt?: string;
      firewallOptions?: ResearchFirewallOptions;
      requireSemanticAudit?: boolean;
      signal?: AbortSignal;
    } = {}
  ): Promise<AirGapResearchOutcome> {
    const rawTarget = "target" in requestOrTarget ? requestOrTarget.target : requestOrTarget;
    const parsedTarget = publicTarget.safeParse(rawTarget);
    if (!parsedTarget.success) {
      return {
        allowed: false,
        blockedBy: "schema",
        fromCache: false,
        pages: [],
        rejectedUrls: [],
        error: parsedTarget.error.issues[0]?.message ?? "Invalid public research target",
      };
    }

    const verdict = inspectOutboundResearchTarget(this.driver, parsedTarget.data, {
      ...this.firewallOptions,
      ...options.firewallOptions,
    });
    if (!verdict.allowed) {
      return {
        allowed: false,
        blockedBy: "firewall",
        firewallVerdict: verdict,
        fromCache: false,
        pages: [],
        rejectedUrls: [],
        error: `Outbound research blocked by privacy firewall (${verdict.reason ?? "policy"})`,
      };
    }

    const requireSemanticAudit = options.requireSemanticAudit ?? true;
    if (requireSemanticAudit) {
      if (!this.model) {
        return {
          allowed: false,
          blockedBy: "semantic_audit",
          firewallVerdict: verdict,
          fromCache: false,
          pages: [],
          rejectedUrls: [],
          error: "Semantic privacy audit requested but no model driver is configured",
        };
      }
      const model = this.model;
      try {
        const inferFn = typeof model === "function" ? model : (r: Request) => model.infer(r);
        await runSignature(
          {
            now: this.nowFn(),
            locale: this.locale,
            modelPolicyHook: this.modelPolicyHook,
            infer: inferFn,
            signal: options.signal,
          },
          researchAuditSignature,
          {},
          {
            request: requestOrTarget,
            eventExcerpt: options.eventExcerpt ?? "",
          }
        );
      } catch (err) {
        options.signal?.throwIfAborted();
        if (err instanceof SignatureExecutionError) {
          return {
            allowed: false,
            blockedBy: "semantic_audit",
            firewallVerdict: verdict,
            fromCache: false,
            pages: [],
            rejectedUrls: [],
            error: err.message,
          };
        }
        throw err;
      }
    }

    const lexicon = buildResearchPrivateLexicon(this.driver, {
      ...this.firewallOptions,
      ...options.firewallOptions,
    });
    const isPrivateDomainHost = (host: string): boolean => {
      const lower = host.trim().toLowerCase().replace(/\.$/, "");
      for (const privDom of lexicon.privateDomains) {
        if (lower === privDom || lower.endsWith(`.${privDom}`)) return true;
      }
      return false;
    };

    const cached = this.cache.get(parsedTarget.data);
    if (cached) {
      const safePages = cached.pages
        .filter((p) => {
          try {
            const u = new URL(p.url);
            if (u.protocol !== "https:" || u.username || u.password) return false;
            if (u.port && u.port !== "443") return false;
            return !isPrivateDomainHost(u.hostname);
          } catch {
            return false;
          }
        })
        .map((p) => ({ ...p, text: wrapUntrustedPublicPageText(p.text) }));
      return {
        allowed: true,
        firewallVerdict: verdict,
        fromCache: true,
        pages: safePages,
        rejectedUrls: [],
      };
    }

    if (!this.searchPort) {
      return {
        allowed: true,
        firewallVerdict: verdict,
        fromCache: false,
        pages: [],
        rejectedUrls: [],
      };
    }

    const allowedHosts = targetHosts(parsedTarget.data);
    const rawPages = await this.searchPort.search(parsedTarget.data, { signal: options.signal });
    const accepted: ResearchPageResult[] = [];
    const rejectedUrls: string[] = [];

    for (const page of rawPages) {
      let hostname = "";
      try {
        const u = new URL(page.url);
        if (u.protocol !== "https:" || u.username || u.password) {
          rejectedUrls.push(page.url);
          continue;
        }
        if (u.port && u.port !== "443") {
          rejectedUrls.push(page.url);
          continue;
        }
        hostname = u.hostname;
      } catch {
        rejectedUrls.push(page.url);
        continue;
      }
      if (!isAllowedPublicResearchHostname(hostname, allowedHosts) || isPrivateDomainHost(hostname)) {
        rejectedUrls.push(page.url);
        continue;
      }
      accepted.push({ ...page, text: wrapUntrustedPublicPageText(page.text) });
    }

    this.cache.set(parsedTarget.data, accepted);
    return {
      allowed: true,
      firewallVerdict: verdict,
      fromCache: false,
      pages: accepted,
      rejectedUrls,
    };
  }
}
