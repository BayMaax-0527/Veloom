import { DEFAULT_LOCALE, type LocaleCode } from "../ldce/LocalePolicies.js";
import { check } from "../ldce/Primitives.js";
import type { CitationRef, FactRow, Namespace, OriginalRow, Principal } from "../storage/MemoryPrimitives.js";

export interface DeliverableFacetContext {
  readonly namespace: Namespace;
  readonly principal?: Principal;
  readonly workId?: string;
  readonly title: string;
  readonly summary?: string;
  readonly citations: readonly CitationRef[];
  readonly originals: readonly OriginalRow[];
  readonly facts: readonly FactRow[];
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly now: number;
  readonly locale?: LocaleCode;
}

export interface DeliverableFacetResult<TData = unknown> {
  readonly facetId: string;
  readonly kind: string;
  readonly title: string;
  readonly data: TData;
  readonly previewText?: string;
  readonly warnings?: readonly string[];
  readonly verified?: boolean;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface DeliverableFacetVerification {
  readonly ok: boolean;
  readonly warnings?: readonly string[];
  readonly error?: string;
}

/**
 * Host-pluggable artifact/draft facet contract.
 * Hosts register domain-specific builders (e.g. Office/Workbook 5-op plans, PR patch builders,
 * SRE incident runbooks, CRM renewal briefs) without coupling `@loomer/core`.
 */
export interface DeliverableFacet<TInput = unknown, TData = unknown> {
  readonly id: string;
  readonly kind: string;
  readonly description?: string;
  supports?(context: DeliverableFacetContext): boolean;
  prepare(
    input: TInput,
    context: DeliverableFacetContext
  ): Promise<DeliverableFacetResult<TData>> | DeliverableFacetResult<TData>;
  verify?(
    result: DeliverableFacetResult<TData>,
    context: DeliverableFacetContext
  ): Promise<DeliverableFacetVerification> | DeliverableFacetVerification;
}

export interface ExecutedDeliverableFacet<TData = unknown> {
  readonly facetId: string;
  readonly kind: string;
  readonly ok: boolean;
  readonly result?: DeliverableFacetResult<TData>;
  readonly verification?: DeliverableFacetVerification;
  readonly error?: string;
}

/**
 * Registry of pluggable pre-built artifact/draft facets.
 */
export class DeliverableFacetRegistry {
  private readonly facets = new Map<string, DeliverableFacet<unknown, unknown>>();

  constructor(initialFacets: readonly DeliverableFacet<unknown, unknown>[] = []) {
    for (const facet of initialFacets) {
      this.register(facet);
    }
  }

  register<TInput, TData>(facet: DeliverableFacet<TInput, TData>, options: { replace?: boolean } = {}): this {
    const id = facet.id.trim();
    check(id.length > 0, "DeliverableFacet id must be a non-empty string", "INVALID_INPUT");
    check(facet.kind.trim().length > 0, "DeliverableFacet kind must be a non-empty string", "INVALID_INPUT");
    if (!options.replace && this.facets.has(id)) {
      throw new Error(`DeliverableFacet "${id}" is already registered`);
    }
    this.facets.set(id, facet as DeliverableFacet<unknown, unknown>);
    return this;
  }

  unregister(id: string): boolean {
    return this.facets.delete(id.trim());
  }

  has(id: string): boolean {
    return this.facets.has(id.trim());
  }

  get(id: string): DeliverableFacet<unknown, unknown> | undefined {
    return this.facets.get(id.trim());
  }

  list(): DeliverableFacet<unknown, unknown>[] {
    return [...this.facets.values()];
  }

  listByKind(kind: string): DeliverableFacet<unknown, unknown>[] {
    const clean = kind.trim();
    return [...this.facets.values()].filter((f) => f.kind === clean);
  }

  listApplicable(context: DeliverableFacetContext): DeliverableFacet<unknown, unknown>[] {
    return [...this.facets.values()].filter((facet) => !facet.supports || facet.supports(context));
  }

  async execute<TInput = unknown, TData = unknown>(
    facetId: string,
    input: TInput,
    context: DeliverableFacetContext
  ): Promise<ExecutedDeliverableFacet<TData>> {
    const facet = this.facets.get(facetId.trim());
    if (!facet) {
      return {
        facetId,
        kind: "unknown",
        ok: false,
        error: `DeliverableFacet "${facetId}" is not registered`,
      };
    }

    const normalizedCtx: DeliverableFacetContext = {
      ...context,
      locale: context.locale ?? DEFAULT_LOCALE,
    };

    if (facet.supports && !facet.supports(normalizedCtx)) {
      return {
        facetId: facet.id,
        kind: facet.kind,
        ok: false,
        error: `DeliverableFacet "${facet.id}" does not support the provided context`,
      };
    }

    try {
      const prepared = (await facet.prepare(input, normalizedCtx)) as DeliverableFacetResult<TData>;
      if (!facet.verify) {
        return {
          facetId: facet.id,
          kind: facet.kind,
          ok: true,
          result: prepared,
        };
      }
      const verification = await facet.verify(prepared, normalizedCtx);
      const mergedWarnings = [...(prepared.warnings ?? []), ...(verification.warnings ?? [])];
      const finalResult: DeliverableFacetResult<TData> = {
        ...prepared,
        verified: verification.ok,
        ...(mergedWarnings.length > 0 ? { warnings: mergedWarnings } : {}),
      };
      return {
        facetId: facet.id,
        kind: facet.kind,
        ok: verification.ok,
        result: finalResult,
        verification,
        ...(verification.ok ? {} : { error: verification.error ?? "Deliverable facet verification failed" }),
      };
    } catch (err) {
      return {
        facetId: facet.id,
        kind: facet.kind,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async executeApplicable(
    inputsByFacetId: Readonly<Record<string, unknown>>,
    context: DeliverableFacetContext
  ): Promise<ExecutedDeliverableFacet[]> {
    const applicable = this.listApplicable(context);
    const results: ExecutedDeliverableFacet[] = [];
    for (const facet of applicable) {
      if (!(facet.id in inputsByFacetId)) continue;
      results.push(await this.execute(facet.id, inputsByFacetId[facet.id], context));
    }
    return results;
  }
}

export function createDeliverableFacetRegistry(
  initialFacets: readonly DeliverableFacet<unknown, unknown>[] = []
): DeliverableFacetRegistry {
  return new DeliverableFacetRegistry(initialFacets);
}
