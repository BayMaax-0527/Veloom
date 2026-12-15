import type { PromptAttachment } from "./CoreTypes.js";
import type {
  CoreDocument,
  CoreState,
  DocumentReference,
  LibraryDocument,
  TrackedMatter,
} from "./LoomCoreTypes.js";
import { findRedactions } from "./LoomRedaction.js";

type Paragraph = LibraryDocument["paragraphs"][number];
type LibraryPin = NonNullable<PromptAttachment["library"]>;

export const documentId = /^doc:[0-9a-f]{32}$/;
const anchorId = /^[0-9a-f]{32}$/;
const digest = /^[0-9a-f]{64}$/;
const positive = (n?: number) => Number.isSafeInteger(n) && Number(n) > 0;

/** Stable across paragraph moves, but never falls back to edited text at its previous offset. */
export function paragraphTarget(ref: Omit<DocumentReference, "refs">) {
  return JSON.stringify(["paragraph", ref.id, ref.anchor, ref.revision, ref.digest]);
}

function unique<T>(items: readonly T[], key: (value: T) => string) {
  const index = new Map<string, T | undefined>();
  for (const value of items) {
    const id = key(value);
    index.set(id, index.has(id) ? undefined : value);
  }
  return index;
}

/** The desktop supplies an authorized projection. Never resolve an ambiguous ID, a cross-domain
 * join or an expired paragraph through an older judgment of the same ID. Pausing collection
 * preserves local reading and explicit export but prevents attachment to a model request. */
export function accessibleLibrary(state: CoreState, purpose: "chat" | "search" | "export" = "chat") {
  if (!state.options.enabled || !state.library?.length) return [];
  const sources = unique(state.options.sources ?? [], (s) => s.source);
  const coverage = unique(state.coverage, (c) => c.source);
  const paused = new Set(state.options.selection.paused);
  const seen = unique(state.library, (d) => d.id);
  return state.library.filter((doc) => {
    if (
      !documentId.test(doc.id) ||
      seen.get(doc.id) !== doc ||
      !positive(doc.revision) ||
      !["current", "history", "pending"].includes(doc.status)
    )
      return false;
    const chat = purpose === "chat";
    if (
      !doc.paragraphs.length ||
      doc.paragraphs.map((p) => p.text).join("\n\n") !== doc.body ||
      (chat && (doc.status !== "current" || doc.pendingStage || doc.localReadingOnly))
    )
      return false;
    const archive =
      !!doc.archivedAt &&
      Number.isFinite(Date.parse(doc.archivedAt)) &&
      doc.status === "history" &&
      doc.localReadingOnly &&
      !doc.evidence.length &&
      !doc.contextIds.length &&
      !doc.matterIds.length;
    if (doc.archivedAt && (!archive || chat)) return false;
    if (!doc.evidence.length && !archive) {
      if (
        !doc.retainedSources?.length ||
        doc.paragraphs.some((p) => !p.human || p.refs.length) ||
        doc.retainedSources.some((id) => {
          const source = sources.get(id),
            read = coverage.get(id);
          return (
            !source ||
            source.domain !== doc.domain ||
            (purpose !== "search" &&
              (!read ||
                source.category !== read.category ||
                (read.status === "disabled" && !read.paused && !source.paused && !paused.has(id))))
          );
        }) ||
        chat
      )
        return false;
    }
    const originals = unique(doc.evidence, (e) => e.id);
    if (
      doc.evidence.some((e) => {
        const source = sources.get(e.source);
        const read = coverage.get(e.source);
        if (!e.id || originals.get(e.id) !== e || !source || source.domain !== doc.domain) return true;
        if (purpose === "search") return false;
        if (!read || source.category !== read.category) return true;
        const suspended = paused.has(e.source) || source.paused || read.paused;
        if (read.status === "disabled" && !suspended) return true;
        return (
          chat &&
          (suspended ||
            source.localOnly ||
            !e.version ||
            read.status !== "complete" ||
            read.gaps.length !== 0 ||
            !!read.next ||
            read.blocks !== read.processed)
        );
      })
    )
      return false;
    const anchors = new Set<string>();
    for (const p of doc.paragraphs) {
      if (
        !anchorId.test(p.id) ||
        anchors.has(p.id) ||
        !positive(p.revision) ||
        !digest.test(p.digest) ||
        (!p.human && !p.refs.length) ||
        new Set(p.refs).size !== p.refs.length ||
        p.refs.some((id) => (archive ? !anchorId.test(id) : !originals.has(id)))
      )
        return false;
      anchors.add(p.id);
    }
    return true;
  });
}

function refersTo(doc: LibraryDocument | undefined, ref: DocumentReference, domain: CoreDocument["domain"]) {
  const p = doc?.paragraphs.find((item) => item.id === ref.anchor);
  return (
    doc?.domain === domain &&
    p?.revision === ref.revision &&
    p.digest === ref.digest &&
    ref.refs.every((id) => p.refs.includes(id))
  );
}

/** An older context ID is not a second way to send a withdrawn paragraph or a paused source. */
export function chatContexts(state: CoreState, library = accessibleLibrary(state)) {
  if (!state.options.enabled) return [];
  const docs = new Map(library.map((doc) => [doc.id, doc]));
  const paused = new Set(state.options.selection?.paused);
  for (const s of state.options.sources ?? []) if (s.paused || s.localOnly) paused.add(s.source);
  for (const s of state.coverage ?? []) if (s.paused || s.status === "disabled") paused.add(s.source);
  return state.documents.filter(
    (d) =>
      d.status === "current" &&
      !/^(doc|track):/.test(d.id) &&
      !d.evidence?.some((e) => paused.has(e.source)) &&
      (!d.documentRefs || d.documentRefs.every((r) => refersTo(docs.get(r.id), r, d.domain)))
  );
}

/** Tracked matters are long-running stories, never substitutes for a document in chat. */
export function accessibleMatters(
  state: CoreState,
  library = accessibleLibrary(state, "search")
): TrackedMatter[] {
  if (!state.options.enabled || !state.matters?.length) return [];
  const docs = new Map(library.map((doc) => [doc.id, doc]));
  const seen = unique(state.matters, (matter) => matter.id);
  return state.matters.filter(
    (matter) =>
      /^track:[a-f0-9]{32}$/.test(matter.id) &&
      seen.get(matter.id) === matter &&
      matter.documentRefs.length &&
      matter.documentRefs.every((r) => refersTo(docs.get(r.id), r, matter.domain)) &&
      matter.timeline.every((t) => docs.get(t.ref.id)?.domain === matter.domain)
  );
}

export const privateText = (text: string) => hasCredential(text) || !!findRedactions(text).length;
/** Navigation labels can be visible while a different document is open. */
export function safeCaption(text: string, fallback: string) {
  return privateText(text) ? fallback : text;
}

export function libraryTitle(doc: LibraryDocument) {
  return safeCaption(doc.title, "敏感文档");
}

export function librarySensitive(doc: LibraryDocument) {
  return (
    !!doc.risk ||
    doc.domain === "personal" ||
    !!doc.lookback?.risk ||
    privateText(doc.title + "\n" + doc.body) ||
    doc.evidence.some((e) => privateText(e.title + "\n" + e.quote))
  );
}

/** One original can support several summaries. A confidential version must not be
 * exposed by the neighboring card that cites another passage of the same original. */
export function sensitiveDocuments(library: readonly LibraryDocument[]) {
  const masked = new Set<string>();
  const hidden = new Set<string>();
  const key = (e: LibraryDocument["evidence"][number]) => JSON.stringify([e.source, e.origin, e.version]);
  for (const doc of library) {
    if (!librarySensitive(doc)) continue;
    masked.add(doc.id);
    for (const e of doc.evidence) if (e.origin) hidden.add(key(e));
  }
  for (const doc of library) if (doc.evidence.some((e) => hidden.has(key(e)))) masked.add(doc.id);
  return masked;
}

/** Keep the saved document version distinct from the reference to a single verified paragraph. */
export function libraryAttachment(doc: LibraryDocument, p?: Paragraph): PromptAttachment {
  const library = p
    ? { revision: doc.revision, anchor: p.id, paragraphRevision: p.revision, digest: p.digest }
    : { revision: doc.revision };
  return {
    id: "loom2:" + doc.id,
    kind: "loom_note",
    name: libraryTitle(doc),
    library,
    sourceLabel: librarySensitive(doc) ? "可能含敏感信息" : p ? "仅此段" : "脉络文档",
  };
}

export function validLibraryPin(pin?: LibraryPin): pin is LibraryPin {
  if (!pin || !positive(pin.revision)) return false;
  return pin.anchor === undefined
    ? pin.paragraphRevision === undefined && pin.digest === undefined
    : typeof pin.anchor === "string" &&
        anchorId.test(pin.anchor) &&
        positive(pin.paragraphRevision) &&
        typeof pin.digest === "string" &&
        digest.test(pin.digest);
}

export function matchesLibraryPin(doc: LibraryDocument, pin?: LibraryPin) {
  return (
    validLibraryPin(pin) &&
    pin.revision === doc.revision &&
    (!pin.anchor ||
      doc.paragraphs.some(
        (p) => p.id === pin.anchor && p.digest === pin.digest && p.revision === pin.paragraphRevision
      ))
  );
}

/** Confidential wording gets a warning. Actual credential fields must not leave the host. */
export function hasCredential(content: string) {
  return (
    /-----BEGIN (?:[A-Z\d ]+ )?PRIVATE KEY-----/i.test(content) ||
    /\b(?:bearer\s+[\w./+=~-]{8,}|sk-[a-z0-9_-]{16,})/i.test(content) ||
    /(?:(?:\b|_)(?:(?:api|private)[_ -]?key|password|(?:access|refresh|api)[_ -]?token|client[_ -]?secret|authorization|cookie)|密码|密钥|访问令牌|授权码)["']?\s*[:：=]\s*["']?[^\s"'<>{}]{4,}/i.test(
      content
    ) ||
    /[a-z]+:\/\/[^\s/:@]+:[^/\s@]+@/i.test(content)
  );
}
