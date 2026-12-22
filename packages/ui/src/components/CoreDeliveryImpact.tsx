import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { useRef, useState } from "react";
import { percentageResult } from "../../../shared/src/DeliveryComputation.js";
import type { CoreDocument, EvidenceView } from "../../../shared/src/LoomCoreTypes.js";
import type { DeliveryImpact, DeliveryReceipt } from "../../../shared/src/LoomDelivery.js";
import { CoreEvidenceDialog } from "./CoreEvidenceDialog.js";

type Change = DeliveryImpact["items"][number];
function validReceipt(doc: CoreDocument, r: DeliveryReceipt) {
  return (
    r.item.id === doc.id &&
    r.item.revision <= doc.revision &&
    r.impact?.revision === doc.revision &&
    doc.status === "current" &&
    !doc.pendingStage &&
    (r.status === "verified" || (r.status === "accepted" && r.kind === "draft"))
  );
}

function difference(doc: CoreDocument, target: CoreDocument, item: Change) {
  const before = doc.evidence.find((e) => e.id === item.before);
  const after = target.evidence.find((e) => e.id === item.after);
  if (!after || (item.before && !before)) return;
  if (
    item.context &&
    (item.context.id !== target.id ||
      item.context.revision !== target.revision ||
      target.domain !== doc.domain ||
      target.period !== doc.period ||
      target.group !== doc.group ||
      target.status !== "current" ||
      target.pendingStage ||
      !before ||
      !target.evidence.some(
        (f) => f.id === before.id && f.origin === before.origin && f.version === before.version
      ))
  )
    return;
  if (
    item.relation !== "uncertain" &&
    (!before ||
      !target.links.some(
        (l) => l.left === item.before && l.right === item.after && l.relation === item.relation
      ))
  )
    return;
  const rate = doc.evidence.find((f) => f.id === item.rate);
  const from = before && rate && percentageResult(before, rate);
  const to = rate && percentageResult(after, rate);
  if (item.derivedOnly && (!from || !to)) return;
  return {
    before,
    after,
    rate,
    from,
    to,
    target,
    relation: item.relation,
    derivedOnly: item.derivedOnly,
    remedy: item.remedy,
  };
}

// The parent promotes only outstanding corrections. A verified remedy remains
// in the original receipt but does not ask the user to fix the same thing again.
export function currentImpacts(doc: CoreDocument, r: DeliveryReceipt) {
  if (!validReceipt(doc, r)) return [];
  return r.impact!.items.filter(
    (item) =>
      item.remedy?.status !== "verified" &&
      (item.context
        ? doc.evidence.some((e) => e.id === item.before)
        : r.item.revision < doc.revision && !!difference(doc, doc, item))
  );
}

export function CoreDeliveryImpact({
  doc,
  receipt,
  open,
}: {
  doc: CoreDocument;
  receipt: DeliveryReceipt;
  open?: (id: string) => void;
}) {
  const { t } = useT();
  const [inspection, setInspection] = useState<{ ref: string; owner: string; trigger: HTMLElement }>();
  const [others, setOthers] = useState<CoreDocument[]>();
  const pending = useRef(0);
  if (!validReceipt(doc, receipt)) return null;
  const impact = receipt.impact!;
  const related = impact.items.filter((i) => i.context && doc.evidence.some((e) => e.id === i.before));
  const items = impact.items.flatMap((item) => {
    const target = item.context ? others?.find((d) => d.id === item.context?.id) : doc;
    if (!target || (target === doc && receipt.item.revision >= doc.revision)) return [];
    const checked = difference(doc, target, item);
    return checked ? [checked] : [];
  });
  if (!items.length && !related.length) return null;
  const mail = receipt.kind === "draft";
  const outstanding = items.filter((i) => i.relation === "correction" && !i.remedy);
  const pendingRemedy = items.some((i) => i.remedy?.status === "pending");
  const corrected = items.some((i) => i.remedy?.status === "verified");
  const inspect = (f: EvidenceView, target: CoreDocument, trigger: HTMLElement) =>
    target === doc && open ? open(f.id) : setInspection({ ref: f.id, owner: target.id, trigger });
  const owner =
    inspection &&
    (inspection.owner === doc.id ? doc : items.find((i) => i.target.id === inspection.owner)?.target);
  const selected = owner?.evidence.find((f) => f.id === inspection?.ref);
  // An opaque cross-reference does not carry anyone else's evidence. Read the
  // current authorized projection on demand and recheck the linked revision.
  async function toggle(expanded: boolean) {
    const seq = ++pending.current;
    if (!related.length) return;
    setOthers(undefined);
    if (!expanded) return;
    const view = await getVeloomClient()
      .loom2.core.overview()
      .catch(() => undefined);
    if (seq !== pending.current) return;
    const allowed =
      view?.options.enabled &&
      view.documents.some(
        (d) => d.id === doc.id && d.revision === doc.revision && d.status === "current" && !d.pendingStage
      );
    setOthers(allowed ? view.documents.filter((d) => related.some((i) => i.context?.id === d.id)) : []);
  }
  return (
    <details onToggle={(e) => void toggle(e.currentTarget.open)}>
      <summary>
        <b className={outstanding.length ? "lc-warn" : undefined}>
          {mail ? t("dr.impact.afterSend") : t("dr.impact.afterEdit")}
        </b>
        {" · "}
        {outstanding.length
          ? outstanding.every((i) => i.derivedOnly)
            ? t("dr.impact.derivedNeedsFix")
            : t("dr.impact.valueFixed")
          : pendingRemedy
            ? t("dr.impact.remedyPending")
            : related.length && !items.length
              ? t("dr.impact.relatedChanged")
              : items.some((i) => i.relation === "uncertain")
                ? t("dr.impact.uncertain")
                : corrected
                  ? t("dr.impact.remedyVerified")
                  : t("dr.impact.laterChange")}
      </summary>
      {related.length > items.filter((i) => i.target !== doc).length && (
        <p>{others ? t("dr.impact.relatedScopeChanged") : t("dr.impact.checkingRelated")}</p>
      )}
      {items.map(({ before, after, relation, rate, from, to, target, derivedOnly, remedy }) => (
        <div key={[target.id, before?.id, after.id, relation].join("/")}>
          {target !== doc && <small>{t("dr.impact.relatedPrefix", { title: target.title })}</small>}
          <p>
            <bdi>{before?.attribute ?? after.attribute}</bdi>
            {relation === "correction" && (
              <>
                {t("dr.impact.corrFrom")}
                <bdi>{before?.value}</bdi>
                {t("dr.impact.corrTo")}
                <bdi>{after.value}</bdi>
                {t("dr.impact.period")}
              </>
            )}
            {relation === "revision" && (
              <>
                {t("dr.impact.revFrom")}
                <bdi>{before?.value}</bdi>
                {t("dr.impact.revTo")}
                <bdi>{after.value}</bdi>
                {t("dr.impact.revNotWrong")}
              </>
            )}
            {relation === "uncertain" &&
              (before ? t("dr.impact.uncertainBasis") : t("dr.impact.uncertainOriginal"))}
          </p>
          {from && to && rate && relation !== "uncertain" && (
            <p>
              {t(derivedOnly ? "dr.impact.recalcDerived" : "dr.impact.recalc", {
                rate: rate.value,
                label: from.label,
                from: from.value,
                to: to.value,
              })}
            </p>
          )}
          {remedy && (
            <p>
              {remedy.status === "verified"
                ? t("dr.impact.remedyVerifiedSentence")
                : t("dr.impact.remedyUnverifiedSentence")}
            </p>
          )}
          <div className="lc-row">
            {before && (
              <button
                className="vl-modal-pill-btn"
                type="button"
                onClick={(e) => inspect(before, doc, e.currentTarget)}
              >
                {t("dr.impact.basisAtIssue")}
              </button>
            )}
            <button
              className="vl-modal-pill-btn"
              type="button"
              onClick={(e) => inspect(after, target, e.currentTarget)}
            >
              {t("dr.impact.viewNewBasis")}
            </button>
          </div>
        </div>
      ))}
      {impact.attachment === "unverified" && <p>{t("dr.impact.attachmentUnverified")}</p>}
      {!!outstanding.length && <p>{mail ? t("dr.impact.checkMailNote") : t("dr.impact.checkEditNote")}</p>}
      {selected && owner && (
        <CoreEvidenceDialog
          doc={owner}
          evidence={selected}
          close={() => setInspection(undefined)}
          returnFocus={inspection?.trigger}
        />
      )}
    </details>
  );
}
