import { getVeloomClient } from "../services/VeloomClient.js";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CoreRevision } from "../../../shared/src/LoomCoreTypes.js";
import { useT } from "../app/UseLocale.js";
import {
  invalidMerge,
  planDocumentMerge,
  reviewedHead,
  type Choices,
  type DocumentMerge,
  type DocumentText,
} from "./CoreDocumentMerge.js";

interface ReviewProps {
  base: DocumentText;
  mine: DocumentText;
  latest: CoreRevision;
  disabled: boolean;
  onSave: (latest: CoreRevision, merged: DocumentText) => void;
}

export function DocumentMergeReview({ base, mine, latest, disabled, onSave }: ReviewProps) {
  const { t } = useT();
  const excerpt = (value: string | undefined) => {
    if (value === undefined) return <em>{t("cc.conflict.deletedParagraph")}</em>;
    return value === "" ? <em>{t("cc.conflict.emptyParagraph")}</em> : value;
  };
  const plan = useMemo(
    () => planDocumentMerge(base, mine, latest, t),
    [base, mine.title, mine.body, latest, t]
  );
  const [picked, setPicked] = useState<{ plan: DocumentMerge; choices: Choices }>();
  if (!plan)
    return (
      <>
        <p className="lc-alert">{t("cc.conflict.cannotAlign")}</p>
        <details>
          <summary>{t("cc.conflict.beforeEdit")}</summary>
          <div className="lc-diff">
            {base.title}
            {"\n\n"}
            {base.body}
          </div>
        </details>
        <details open>
          <summary>{t("cc.conflict.savedVersion", { revision: latest.revision })}</summary>
          <div className="lc-diff">
            {latest.title}
            {"\n\n"}
            {latest.body}
          </div>
        </details>
      </>
    );
  // Even a small edit can change the correspondence between paragraphs.
  const choices = picked?.plan === plan ? picked.choices : {};
  const merged = plan.resolve(choices);
  const invalid = merged && invalidMerge(merged);
  return (
    <>
      <div className="lc-bar">
        <b>{t("cc.conflict.reviewHeading", { revision: latest.revision })}</b>
        <small>
          {plan.conflicts.length
            ? t("cc.conflict.selectedProgress", {
                chosen: Object.keys(choices).length,
                total: plan.conflicts.length,
              })
            : t("cc.conflict.noOverlap")}
        </small>
      </div>
      <small>
        {t("cc.conflict.mergedBoth")}
        {plan.conflicts.length > 0 && t("cc.conflict.pickEach")}
      </small>
      {plan.conflicts.map((c) => (
        <div role="group" aria-label={c.label} key={c.index}>
          <h4>{c.label}</h4>
          <small style={{ whiteSpace: "pre-wrap", maxHeight: "18vh", overflow: "auto" }}>
            {t("cc.conflict.originalPrefix")}
            {excerpt(c.original)}
          </small>
          <div className="lc-choices">
            {(["latest", "mine"] as const).map((side) => {
              const selected = choices[c.index] === side;
              const caption = side === "mine" ? t("cc.conflict.mine") : t("cc.conflict.latest");
              return (
                <div key={side}>
                  <b>{caption}</b>
                  <p style={{ whiteSpace: "pre-wrap", maxHeight: "30vh", overflow: "auto" }}>
                    {excerpt(c[side])}
                  </p>
                  <button
                    type="button"
                    disabled={disabled}
                    aria-pressed={selected}
                    className={selected ? "vl-modal-pill-btn is-primary lc-primary" : "vl-modal-pill-btn"}
                    onClick={() => setPicked({ plan, choices: { ...choices, [c.index]: side } })}
                  >
                    {selected
                      ? t("cc.conflict.chosenSide", { side: caption })
                      : t("cc.conflict.chooseSide", { side: caption })}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      ))}
      {merged && (
        <details open>
          <summary>{t("cc.conflict.mergePreview")}</summary>
          <div className="lc-diff">
            {merged.title}
            {"\n\n"}
            {merged.body}
          </div>
        </details>
      )}
      {invalid && (
        <p role="alert" className="lc-alert">
          {invalid}
        </p>
      )}
      <div className="lc-footer" style={{ marginTop: 12 }}>
        <button
          type="button"
          className="vl-modal-pill-btn is-primary lc-primary"
          disabled={!merged || !!invalid || disabled}
          onClick={() => merged && onSave(latest, merged)}
        >
          {t("cc.conflict.saveMerged")}
        </button>
      </div>
    </>
  );
}

/** Remounted by the editor on every document, grant, status or review change. */
export function CoreDocumentConflict({
  original,
  minimum,
  onRead,
  onUnavailable,
  ...review
}: Omit<ReviewProps, "latest"> & {
  original: CoreRevision;
  minimum: number;
  onRead: (head: CoreRevision) => void;
  onUnavailable: () => void;
}) {
  const { t } = useT();
  const section = useRef<HTMLElement>(null);
  const [latest, setLatest] = useState<CoreRevision>();
  useLayoutEffect(() => {
    let active = true;
    // The sticky toolbar includes the warning and may wrap in the right pane.
    section.current?.closest("article")?.scrollIntoView({ block: "start" });
    setLatest(undefined);
    getVeloomClient()
      .loom2.core.history(original.id)
      .then((items) => reviewedHead(items, original, minimum))
      .then((head) => {
        if (active) {
          onRead(head);
          setLatest(head);
        }
      })
      .catch(() => {
        if (active) onUnavailable();
      });
    return () => {
      active = false;
    };
  }, [original, minimum]);
  return (
    <section ref={section} className="lc-versions" aria-label={t("cc.conflict.sectionAria")}>
      {latest ? (
        <DocumentMergeReview {...review} latest={latest} />
      ) : (
        <small role="status">{t("cc.conflict.checkingLatest")}</small>
      )}
    </section>
  );
}
