import type { DocumentReference, EvidenceView } from "../../../shared/src/LoomCoreTypes.js";
import type { CoreDatabase } from "./Database.js";
import type { Matter } from "./Evidence.js";
import { type Paragraph, readableHeads } from "./LibraryStorage.js";

type Reading = Pick<Matter, "topic" | "period" | "group">;

/**
 * Clean up legacy hand-commitment pins for removed or updated paragraphs.
 * Semantic commitment understanding is handled directly by LLM-native S1/S2.
 */
export function recordPromises(
  db: CoreDatabase,
  document: string,
  _before: Paragraph[],
  after: Paragraph[],
  changed: Set<string>,
  _at: string,
  _restoring: boolean
) {
  const existingPins = db.sql.prepare("SELECT anchor FROM hand_commitments WHERE document=?").all(document);
  for (const { anchor } of existingPins) {
    if (!after.some((p) => p.id === anchor)) changed.add(String(anchor));
  }
  for (const anchor of changed) {
    db.run("DELETE FROM hand_commitments WHERE document=? AND anchor=?", document, anchor);
  }
}

/**
 * Resolve a historical `hand:` citation against its currently live handwritten paragraph.
 */
export function localCitation(
  db: CoreDatabase,
  doc: Reading & { documentRefs?: DocumentReference[]; evidence: EvidenceView[] },
  e: EvidenceView
): string | undefined {
  const refs = doc.documentRefs ?? [];
  for (const r of refs) {
    if (!readableHeads(db, r.id, true).some((h) => h.state === "current")) continue;
    const p = db.get<Paragraph>(
      `SELECT n.data FROM library_current c JOIN library_nodes n
      ON n.document=c.document AND n.anchor=c.anchor AND n.revision=c.revision AND n.digest=c.digest
      WHERE c.document=? AND c.anchor=? AND c.revision=? AND c.digest=?`,
      r.id,
      r.anchor,
      r.revision,
      r.digest
    );
    if (p?.human && p.text.slice(e.start, e.end) === e.quote) {
      return p.text;
    }
  }
  return undefined;
}
