import { check } from "../core/Contracts.js";
import type { LiteDomain } from "@veloom/shared/LoomLite.js";
import type { Fact, Original, Work } from "./LoomWork.js";

export interface ShownOriginalEntry {
  ref: string;
  index: number;
  originalId: string;
  versionStamp: string;
  title: string;
  snippets: string[];
  directoryOnly: boolean;
}

export interface ShownFactEntry {
  ref: string;
  index: number;
  factId: string;
  createdAt: number;
  recordedUntil: number | null;
}

export interface ShownWorkEntry {
  ref: string;
  index: number;
  workId: string;
  revision: number;
}

export interface EvidenceScopeStats {
  shownOriginals: number;
  shownFacts: number;
  shownWorks: number;
}

/**
 * Per-turn, per-attempt, per-audience ledger of materials that were ACTUALLY
 * delivered to the model (prompt body or tool output). Candidate pools alone
 * never authorize citations or edits.
 */
export class LoomEvidenceScope {
  readonly domain: LiteDomain;
  readonly external: boolean;
  private readonly originals = new Map<string, ShownOriginalEntry>();
  private readonly facts = new Map<string, ShownFactEntry>();
  private readonly works = new Map<string, ShownWorkEntry>();

  constructor(domain: LiteDomain, external = true) {
    this.domain = domain;
    this.external = external;
  }

  markOriginalShown(
    ref: string,
    index: number,
    o: Original,
    displayedText?: string,
    options?: { directoryOnly?: boolean }
  ): void {
    const existing = this.originals.get(ref);
    const directoryOnly = options?.directoryOnly === true;
    if (existing && existing.originalId === o.original_id && existing.versionStamp === o.version_stamp) {
      if (!directoryOnly) existing.directoryOnly = false;
      if (displayedText && !existing.snippets.includes(displayedText)) {
        existing.snippets.push(displayedText);
      }
      return;
    }
    this.originals.set(ref, {
      ref,
      index,
      originalId: o.original_id,
      versionStamp: o.version_stamp,
      title: o.title,
      snippets: displayedText ? [displayedText] : [],
      directoryOnly,
    });
  }

  markFactShown(ref: string, index: number, f: Fact): void {
    this.facts.set(ref, {
      ref,
      index,
      factId: f.fact_id,
      createdAt: f.created_at,
      recordedUntil: f.recorded_until ?? null,
    });
  }

  markWorkShown(ref: string, index: number, w: Work): void {
    this.works.set(ref, {
      ref,
      index,
      workId: w.work_id,
      revision: w.revision,
    });
  }

  hasOriginal(ref: string): boolean {
    const entry = this.originals.get(ref);
    return Boolean(entry && !entry.directoryOnly);
  }

  hasFact(ref: string): boolean {
    return this.facts.has(ref);
  }

  hasWork(ref: string): boolean {
    return this.works.has(ref);
  }

  assertOriginalShown(ref: string, o: Original): ShownOriginalEntry {
    const entry = this.originals.get(ref);
    check(
      entry &&
        !entry.directoryOnly &&
        entry.originalId === o.original_id &&
        entry.versionStamp === o.version_stamp,
      "模型引用的原件未在本轮实际展示或版本已变化"
    );
    return entry;
  }

  isQuoteInShownOriginal(ref: string, o: Original, quote: string): boolean {
    const entry = this.originals.get(ref);
    if (!entry || entry.directoryOnly || entry.originalId !== o.original_id) return false;
    if (entry.title.includes(quote)) return true;
    if (entry.snippets.length > 0) {
      return entry.snippets.some((snippet) => snippet.includes(quote));
    }
    return o.raw_text.includes(quote);
  }

  assertFactShown(ref: string, f: Fact): ShownFactEntry {
    const entry = this.facts.get(ref);
    check(entry && entry.factId === f.fact_id, "模型引用的记忆未在本轮实际展示");
    return entry;
  }

  assertWorkShown(ref: string, w: Work): ShownWorkEntry {
    const entry = this.works.get(ref);
    check(
      entry && entry.workId === w.work_id && entry.revision === w.revision,
      "模型引用的工作未在本轮实际展示或版本已变化"
    );
    return entry;
  }

  /**
   * Reset all displayed entries when a retry or compacted re-send rebuilds the
   * prompt from scratch, ensuring dropped materials do not leak across attempts.
   */
  resetForRetry(): void {
    this.originals.clear();
    this.facts.clear();
    this.works.clear();
  }

  stats(): EvidenceScopeStats {
    let shownOriginals = 0;
    for (const entry of this.originals.values()) {
      if (!entry.directoryOnly) shownOriginals += 1;
    }
    return {
      shownOriginals,
      shownFacts: this.facts.size,
      shownWorks: this.works.size,
    };
  }
}
