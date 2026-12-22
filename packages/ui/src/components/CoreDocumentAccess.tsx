import { useMemo } from "react";
import { diffChars } from "diff";
import type { CoreDocument } from "../../../shared/src/LoomCoreTypes.js";
import { useT } from "../app/UseLocale.js";
import type { DocumentText } from "./CoreDocumentMerge.js";

/** Keep just the existing editor mounted, never a cached copy of an unlisted document. */
export function unavailableDocument(id: string): CoreDocument {
  return {
    id,
    revision: 0,
    status: "restricted",
    author: "human",
    createdAt: "",
    note: "",
    title: "",
    body: "",
    topic: "",
    group: "",
    period: "",
    domain: "work",
    conclusion: "",
    evidence: [],
    links: [],
    unknowns: [],
    reasons: [],
    decisions: [],
    proposals: [],
  };
}

// Remember only characters and adjacent pairs during this edit, not extra copies
// of versions. Text copied from a conflict panel is not necessarily the user's.
export function noteReadText(known: Set<string>, source: DocumentText) {
  for (const text of [source.title, source.body]) {
    for (let i = 0; i < text.length; i++) {
      known.add(text[i]);
      if (i) known.add(text.slice(i - 1, i + 1));
    }
  }
}

// Skip moves, ambiguous chunks and timeouts. The actual editor state stays in
// memory until the authorized baseline is checked again or the user discards it.
export function isolatedAdditions(base: DocumentText, typed: DocumentText, seen?: ReadonlySet<string>) {
  const original = new Set<string>();
  noteReadText(original, base);
  const known = (value: string) => original.has(value) || seen?.has(value);
  const additions = (field: keyof DocumentText) => {
    const diff = diffChars(base[field], typed[field], { timeout: 60 });
    return (
      diff?.flatMap((part) => {
        if (!part.added) return [];
        return part.value.split(/\s+/u).filter((value) => {
          if (!value || known(value)) return false;
          for (let i = 1; i < value.length; i++) if (known(value.slice(i - 1, i + 1))) return false;
          return true;
        });
      }) ?? []
    );
  };
  return [...additions("title"), ...additions("body")];
}

export function HeldDocumentInput({
  base,
  input,
  seen,
  dirty,
  busy,
  retry,
  discard,
  back,
  resume,
}: {
  base: DocumentText;
  input: DocumentText;
  seen?: ReadonlySet<string>;
  dirty: boolean;
  busy: boolean;
  retry: () => void;
  resume?: () => void;
  discard: () => void;
  back?: () => void;
}) {
  const { t } = useT();
  const additions = useMemo(
    () => (dirty ? isolatedAdditions(base, input, seen) : []),
    [dirty, base, input.title, input.body, seen]
  );
  return (
    <article className="lc-detail is-compact">
      <p className="lc-alert" role="alert">
        {resume ? t("cc.docAccess.canResume") : t("cc.docAccess.restricted")}
      </p>
      {dirty && (
        <>
          <b>{t("cc.docAccess.unsavedHeading")}</b>
          <p>{t("cc.docAccess.unsavedDesc")}</p>
          {!!additions.length && (
            <div className="lc-draft" aria-label={t("cc.docAccess.additionsAria")}>
              {additions.join("\n…\n")}
            </div>
          )}
        </>
      )}
      <div className="lc-row">
        <button className="vl-modal-pill-btn" type="button" disabled={busy} onClick={resume ?? retry}>
          {resume ? t("cc.docAccess.resumeBtn") : t("cc.docAccess.retryBtn")}
        </button>
        {dirty ? (
          <button className="vl-modal-text-btn" type="button" disabled={busy} onClick={discard}>
            {t("cc.docAccess.discardBtn")}
          </button>
        ) : (
          back && (
            <button className="vl-modal-text-btn" type="button" onClick={back}>
              {t("cc.common.back")}
            </button>
          )
        )}
      </div>
    </article>
  );
}
