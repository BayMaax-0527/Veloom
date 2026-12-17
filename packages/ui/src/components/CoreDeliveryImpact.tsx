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
          {mail ? "发出后依据更新" : "修改后依据更新"}
        </b>
        {" · "}
        {outstanding.length
          ? outstanding.every((i) => i.derivedOnly)
            ? "终稿中的计算结果需更正"
            : "终稿所用原值已更正"
          : pendingRemedy
            ? "更正结果待核实"
            : related.length && !items.length
              ? "关联判断有变化"
              : items.some((i) => i.relation === "uncertain")
                ? "影响尚未核实"
                : corrected
                  ? "更正结果已核验"
                  : "后续变化"}
      </summary>
      {related.length > items.filter((i) => i.target !== doc).length && (
        <p>{others ? "关联判断或读取范围已变化，请刷新后核对。" : "正在核对关联判断…"}</p>
      )}
      {items.map(({ before, after, relation, rate, from, to, target, derivedOnly, remedy }) => (
        <div key={[target.id, before?.id, after.id, relation].join("/")}>
          {target !== doc && <small>关联判断 · {target.title}</small>}
          <p>
            <bdi>{before?.attribute ?? after.attribute}</bdi>
            {relation === "correction" && (
              <>
                从 <bdi>{before?.value}</bdi> 更正为 <bdi>{after.value}</bdi>。
              </>
            )}
            {relation === "revision" && (
              <>
                后来从 <bdi>{before?.value}</bdi> 变为 <bdi>{after.value}</bdi>。这项变化不能说明当时有误。
              </>
            )}
            {relation === "uncertain" &&
              (before ? "的依据有变化，无法确定是否影响终稿。" : "的原件已换版，暂时无法核实对终稿的影响。")}
          </p>
          {from && to && rate && relation !== "uncertain" && (
            <p>
              {derivedOnly ? "终稿使用了原计算结果。" : ""}按原比例 {rate.value} 复算，{from.label}从{" "}
              {from.value} 变为 {to.value}。
            </p>
          )}
          {remedy && (
            <p>
              {remedy.status === "verified"
                ? "后续更正已核验。"
                : "更正结果尚未核实，请先查对应回执，避免重复操作。"}
            </p>
          )}
          <div className="lc-row">
            {before && (
              <button
                className="vl-modal-pill-btn"
                type="button"
                onClick={(e) => inspect(before, doc, e.currentTarget)}
              >
                签发时的依据
              </button>
            )}
            <button
              className="vl-modal-pill-btn"
              type="button"
              onClick={(e) => inspect(after, target, e.currentTarget)}
            >
              查看新依据
            </button>
          </div>
        </div>
      ))}
      {impact.attachment === "unverified" && <p>正文提及附件，缺少签发时的附件版本，无法判断是否受影响。</p>}
      {!!outstanding.length && (
        <p>
          请核对{mail ? "原邮件" : "签发时的修改"}的影响。
          {mail ? "如需更正，请另行审阅并签发。" : "再次修改需要单独授权。"}
        </p>
      )}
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
