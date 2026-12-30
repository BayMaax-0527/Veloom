import {
  EvidenceScope,
  type ShownFactEntry,
  type ShownOriginalEntry as LoomerShownOriginalEntry,
  type ShownWorkEntry,
} from "@loomer/core/memory";
import type { LiteDomain } from "@veloom/shared/LoomLite.js";
import type { Fact, Original, Work } from "./LoomWork.js";

export type ShownOriginalEntry = Omit<LoomerShownOriginalEntry, "tainted"> & { tainted?: boolean };
export interface EvidenceScopeStats {
  shownOriginals: number;
  shownFacts: number;
  shownWorks: number;
}
export type { ShownFactEntry, ShownWorkEntry };

/**
 * Veloom thin adapter backed by `@loomer/core/memory`'s `EvidenceScope`, preserving
 * `zh-CN` diagnostics, `LiteDomain` typing, and exact `EvidenceScopeStats` shape.
 */
export class LoomEvidenceScope {
  readonly domain: LiteDomain;
  readonly external: boolean;
  private readonly inner: EvidenceScope;

  constructor(domain: LiteDomain, external = true) {
    this.domain = domain;
    this.external = external;
    this.inner = new EvidenceScope(domain, external, { locale: "zh-CN" });
  }

  markOriginalShown(
    ref: string,
    index: number,
    o: Original,
    displayedText?: string,
    options?: { directoryOnly?: boolean }
  ): void {
    this.inner.markOriginalShown(ref, index, o, displayedText, options);
  }

  markFactShown(ref: string, index: number, f: Fact): void {
    this.inner.markFactShown(ref, index, f);
  }

  markWorkShown(ref: string, index: number, w: Work): void {
    this.inner.markWorkShown(ref, index, w);
  }

  hasOriginal(ref: string): boolean {
    return this.inner.hasOriginal(ref);
  }

  hasFact(ref: string): boolean {
    return this.inner.hasFact(ref);
  }

  hasWork(ref: string): boolean {
    return this.inner.hasWork(ref);
  }

  assertOriginalShown(ref: string, o: Original): ShownOriginalEntry {
    return this.inner.assertOriginalShown(ref, o);
  }

  isQuoteInShownOriginal(ref: string, o: Original, quote: string): boolean {
    return this.inner.isQuoteInShownOriginal(ref, o, quote);
  }

  assertFactShown(ref: string, f: Fact): ShownFactEntry {
    return this.inner.assertFactShown(ref, f);
  }

  assertWorkShown(ref: string, w: Work): ShownWorkEntry {
    return this.inner.assertWorkShown(ref, w);
  }

  resetForRetry(): void {
    this.inner.resetForRetry();
  }

  stats(): EvidenceScopeStats {
    const s = this.inner.stats();
    return {
      shownOriginals: s.shownOriginals,
      shownFacts: s.shownFacts,
      shownWorks: s.shownWorks,
    };
  }
}
