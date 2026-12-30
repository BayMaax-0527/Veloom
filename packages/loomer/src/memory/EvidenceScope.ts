import { DEFAULT_LOCALE, type LocaleCode } from "../ldce/LocalePolicies.js";
import { check } from "../ldce/Primitives.js";
import {
  type AccessScope,
  type CitationRef,
  type FactRow,
  type Namespace,
  normalizeNamespace,
  type OriginalRow,
  PRINCIPAL_ORIGIN_CLASS,
  resolveScopeNamespace,
  type SourceCursorRow,
} from "../storage/MemoryPrimitives.js";
import type { SyncSqliteDriver } from "../storage/SyncSqliteDriver.js";
import { isProjectVisibleSource } from "./CoverageSummary.js";

export interface VisibilityScope extends AccessScope {
  /** Explicit alias for `external`; when true, physically blocks `local_only` and `restored` sources. */
  externalModel?: boolean;
}

export interface ShownOriginalEntry {
  ref: string;
  index: number;
  originalId: string;
  versionStamp: string;
  title: string;
  snippets: string[];
  directoryOnly: boolean;
  tainted: boolean;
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
  taintedByExternal: boolean;
}

export interface ExternalTaintEvent {
  namespace: Namespace;
  ref: string;
  originalId: string;
  sourceId: string;
  originClass: string;
}

export interface EvidenceScopeOptions {
  locale?: LocaleCode;
  onExternalTainted?: (event: ExternalTaintEvent) => void;
}

/**
 * Determine whether an ingested original carries `captureRole === "external_clip"`.
 */
export function isExternalClipOriginal(original: Pick<OriginalRow, "metadata_json">): boolean {
  if (!original.metadata_json || original.metadata_json === "{}") return false;
  try {
    return (JSON.parse(original.metadata_json) as { captureRole?: unknown })?.captureRole === "external_clip";
  } catch {
    return false;
  }
}

/**
 * Determine whether an original is untrusted external content that introduces data-plane taint
 * when delivered into a model prompt (any non-principal origin or clipped external artifact).
 */
export function isUntrustedExternalOriginal(
  original: Pick<OriginalRow, "origin_class" | "metadata_json">
): boolean {
  return original.origin_class !== PRINCIPAL_ORIGIN_CLASS || isExternalClipOriginal(original);
}

/**
 * 3-tier source visibility gate:
 * - Tier 0 (`removed` or cross-namespace / out-of-project): always blocked
 * - Tier 1 (`local_only` or unverified `restored`): physically blocked whenever `external` / `externalModel` is true
 * - Tier 2 (`full` + `active`/`paused`): eligible for external and local inference within scope
 */
export function sourceVisible(
  source: Pick<
    SourceCursorRow,
    "source_id" | "category" | "domain" | "collection_state" | "access_tier" | "project_scope_id"
  >,
  scope: VisibilityScope
): boolean {
  const ns = resolveScopeNamespace(scope);
  if (source.domain !== ns || source.collection_state === "removed") return false;
  if (scope.sourceIds && !scope.sourceIds.includes(source.source_id)) return false;
  if (!isProjectVisibleSource(source, scope.projectId)) return false;
  const external = Boolean(scope.externalModel ?? scope.external);
  if (external && (source.access_tier !== "full" || source.collection_state === "restored")) {
    return false;
  }
  return true;
}

/**
 * Create a per-read memoized visibility closure checker enforcing transitive taint propagation:
 * a derived fact or record is visible ONLY if EVERY transitive dependency (`factId`, `originalId`,
 * `sourceId`) resolves to an authorized source in the requested namespace and privacy tier.
 */
export function createVisibilityChecker(
  driver: SyncSqliteDriver,
  scope: VisibilityScope
): (citationsJson: string) => SourceCursorRow[] | undefined {
  const ns = resolveScopeNamespace(scope);
  const external = Boolean(scope.externalModel ?? scope.external);
  const knownAt = scope.knownAt ?? Number.MAX_SAFE_INTEGER;

  const sourceStmt = driver.prepare("SELECT * FROM sources_cursor WHERE source_id=?");
  const originalStmt = driver.prepare(
    "SELECT source_id FROM originals WHERE original_id=? AND domain=? AND external_object<>'' AND observed_at<=?"
  );
  const factStmt = driver.prepare(
    "SELECT citations_json FROM narrative_facts WHERE fact_id=? AND domain=? AND created_at<=?"
  );

  const grants = new Map<string, SourceCursorRow>();
  const allowed = (id: string): SourceCursorRow | undefined => {
    if (!grants.has(id)) {
      const s = sourceStmt.get<SourceCursorRow>(id);
      if (s && sourceVisible(s, scope)) grants.set(id, s);
    }
    return grants.get(id);
  };

  return (citationsJson: string): SourceCursorRow[] | undefined => {
    const uniqueSources = new Map<string, SourceCursorRow>();
    const queue = [citationsJson];
    const seenFacts = new Set<string>();

    while (queue.length > 0) {
      let refs: CitationRef[];
      try {
        refs = JSON.parse(queue.pop()!) as CitationRef[];
      } catch {
        return undefined;
      }
      if (
        !Array.isArray(refs) ||
        (!refs.length && (external || scope.projectId !== undefined || scope.sourceIds !== undefined))
      ) {
        return undefined;
      }

      for (const ref of refs) {
        if (!ref || !(ref.originalId || ref.factId || ref.sourceId)) return undefined;
        if (ref.factId) {
          if (typeof ref.factId !== "string") return undefined;
          if (!seenFacts.has(ref.factId)) {
            const row = factStmt.get<{ citations_json?: unknown }>(ref.factId, ns, knownAt);
            if (typeof row?.citations_json !== "string") return undefined;
            seenFacts.add(ref.factId);
            queue.push(row.citations_json);
          }
        }
        if (ref.originalId) {
          if (typeof ref.originalId !== "string") return undefined;
          const origRow = originalStmt.get<{ source_id?: unknown }>(ref.originalId, ns, knownAt);
          const sourceId = origRow?.source_id;
          if (typeof sourceId !== "string" || (ref.sourceId && ref.sourceId !== sourceId)) {
            return undefined;
          }
          const grant = allowed(sourceId);
          if (!grant) return undefined;
          uniqueSources.set(sourceId, grant);
        } else if (ref.sourceId) {
          if (typeof ref.sourceId !== "string") return undefined;
          const grant = allowed(ref.sourceId);
          if (!grant) return undefined;
          uniqueSources.set(ref.sourceId, grant);
        }
      }
    }

    if (!uniqueSources.size && (external || scope.projectId !== undefined || seenFacts.size > 0)) {
      return undefined;
    }
    return [...uniqueSources.values()];
  };
}

export function isVisible(driver: SyncSqliteDriver, citationsJson: string, scope: VisibilityScope): boolean {
  return createVisibilityChecker(driver, scope)(citationsJson) !== undefined;
}

export function citedSources(
  driver: SyncSqliteDriver,
  citationsJson: string,
  scope: VisibilityScope
): SourceCursorRow[] | undefined {
  return createVisibilityChecker(driver, scope)(citationsJson);
}

/**
 * Per-turn, per-attempt, per-audience ledger of materials ACTUALLY delivered to the model
 * (prompt body or tool output) with CaMeL-style untrusted external taint tracking.
 * Candidate pools alone never authorize citations or edits.
 */
export class EvidenceScope {
  readonly domain: Namespace;
  readonly namespace: Namespace;
  readonly external: boolean;
  readonly externalModel: boolean;
  private readonly locale: LocaleCode;
  private readonly onExternalTainted?: (event: ExternalTaintEvent) => void;
  private readonly originals = new Map<string, ShownOriginalEntry>();
  private readonly facts = new Map<string, ShownFactEntry>();
  private readonly works = new Map<string, ShownWorkEntry>();
  private readonly taintedOriginalIds = new Set<string>();
  private _taintedByExternal = false;

  constructor(namespace: Namespace, externalModel = true, options?: EvidenceScopeOptions) {
    const normalized = normalizeNamespace(namespace);
    this.domain = normalized;
    this.namespace = normalized;
    this.external = externalModel;
    this.externalModel = externalModel;
    this.locale = options?.locale ?? DEFAULT_LOCALE;
    this.onExternalTainted = options?.onExternalTainted;
  }

  get taintedByExternal(): boolean {
    return this._taintedByExternal;
  }

  taintedIds(): ReadonlySet<string> {
    return this.taintedOriginalIds;
  }

  markOriginalShown(
    ref: string,
    index: number,
    original: Pick<
      OriginalRow,
      "original_id" | "source_id" | "version_stamp" | "title" | "origin_class" | "metadata_json"
    >,
    displayedText?: string,
    options?: { directoryOnly?: boolean }
  ): void {
    const directoryOnly = options?.directoryOnly === true;
    const tainted = !directoryOnly && isUntrustedExternalOriginal(original);

    if (tainted) {
      this._taintedByExternal = true;
      if (!this.taintedOriginalIds.has(original.original_id)) {
        this.taintedOriginalIds.add(original.original_id);
        this.onExternalTainted?.({
          namespace: this.namespace,
          ref,
          originalId: original.original_id,
          sourceId: original.source_id,
          originClass: original.origin_class,
        });
      }
    }

    const existing = this.originals.get(ref);
    if (
      existing &&
      existing.originalId === original.original_id &&
      existing.versionStamp === original.version_stamp
    ) {
      if (!directoryOnly) existing.directoryOnly = false;
      if (tainted) existing.tainted = true;
      if (displayedText && !existing.snippets.includes(displayedText)) {
        existing.snippets.push(displayedText);
      }
      return;
    }

    this.originals.set(ref, {
      ref,
      index,
      originalId: original.original_id,
      versionStamp: original.version_stamp,
      title: original.title,
      snippets: displayedText ? [displayedText] : [],
      directoryOnly,
      tainted,
    });
  }

  markFactShown(
    ref: string,
    index: number,
    fact: Pick<FactRow, "fact_id" | "created_at" | "recorded_until">
  ): void {
    this.facts.set(ref, {
      ref,
      index,
      factId: fact.fact_id,
      createdAt: fact.created_at,
      recordedUntil: fact.recorded_until ?? null,
    });
  }

  markWorkShown(ref: string, index: number, work: { work_id: string; revision: number }): void {
    this.works.set(ref, {
      ref,
      index,
      workId: work.work_id,
      revision: work.revision,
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

  assertOriginalShown(
    ref: string,
    original: Pick<OriginalRow, "original_id" | "version_stamp">
  ): ShownOriginalEntry {
    const entry = this.originals.get(ref);
    check(
      entry &&
        !entry.directoryOnly &&
        entry.originalId === original.original_id &&
        entry.versionStamp === original.version_stamp,
      this.locale === "zh-CN"
        ? "模型引用的原件未在本轮实际展示或版本已变化"
        : `Referenced original ${ref} was not displayed in this turn or its version changed`
    );
    return entry;
  }

  isQuoteInShownOriginal(
    ref: string,
    original: Pick<OriginalRow, "original_id" | "raw_text">,
    quote: string
  ): boolean {
    const entry = this.originals.get(ref);
    if (!entry || entry.directoryOnly || entry.originalId !== original.original_id) return false;
    if (entry.title.includes(quote)) return true;
    if (entry.snippets.length > 0) {
      return entry.snippets.some((snippet) => snippet.includes(quote));
    }
    return original.raw_text.includes(quote);
  }

  assertFactShown(ref: string, fact: Pick<FactRow, "fact_id">): ShownFactEntry {
    const entry = this.facts.get(ref);
    check(
      entry && entry.factId === fact.fact_id,
      this.locale === "zh-CN"
        ? "模型引用的记忆未在本轮实际展示"
        : `Referenced fact ${ref} was not displayed in this turn`
    );
    return entry;
  }

  assertWorkShown(ref: string, work: { work_id: string; revision: number }): ShownWorkEntry {
    const entry = this.works.get(ref);
    check(
      entry && entry.workId === work.work_id && entry.revision === work.revision,
      this.locale === "zh-CN"
        ? "模型引用的工作未在本轮实际展示或版本已变化"
        : `Referenced work ${ref} was not displayed in this turn or its revision changed`
    );
    return entry;
  }

  /**
   * Reset all displayed entries and taint markers when a retry or compacted re-send
   * rebuilds the prompt from scratch.
   */
  resetForRetry(): void {
    this.originals.clear();
    this.facts.clear();
    this.works.clear();
    this.taintedOriginalIds.clear();
    this._taintedByExternal = false;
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
      taintedByExternal: this._taintedByExternal,
    };
  }
}
