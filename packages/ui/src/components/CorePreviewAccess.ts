import { useLayoutEffect, useRef, useState } from "react";
import type { CoreDocument, CoreProposal } from "../../../shared/src/LoomCoreTypes.js";
import { noteReadText } from "./CoreDocumentAccess.js";

/** An editor can outlive a temporarily missing projection. Only the same readable
 * source versions and original saved text may make its full input visible again. */
export function previewIdentity(doc: CoreDocument, proposal: CoreProposal) {
  const refs = proposal.refs.map((id) => {
    const entry = doc.evidence.find((e) => e.id === id);
    return [id, entry?.source, entry?.origin, entry?.version, entry?.start, entry?.end];
  });
  return JSON.stringify([
    doc.id,
    doc.domain,
    proposal.id,
    proposal.title,
    proposal.kind,
    proposal.request,
    proposal.target,
    proposal.targetRef,
    refs,
  ]);
}

export function usePreviewAccess(
  doc: CoreDocument,
  p: CoreProposal,
  scope: number | undefined,
  dirty: boolean,
  hidden: boolean
) {
  const [checked, setChecked] = useState(scope);
  const [held, setHeld] = useState(false);
  const read = useRef(new Set<string>());
  const paused = dirty && (hidden || held || checked !== scope);
  useLayoutEffect(() => {
    if (!dirty) {
      read.current.clear();
      setChecked(scope);
      setHeld(false);
      return;
    }
    if (paused) setHeld(true);
    if (hidden) return;
    noteReadText(read.current, doc);
    noteReadText(read.current, p);
    for (const e of doc.evidence) noteReadText(read.current, { title: e.title, body: e.quote });
  }, [dirty, hidden, paused, scope, doc.revision, p.body, p.title]);
  return {
    paused,
    seen: read.current,
    hold: () => setHeld(true),
    resume: () => {
      setChecked(scope);
      setHeld(false);
    },
  };
}
