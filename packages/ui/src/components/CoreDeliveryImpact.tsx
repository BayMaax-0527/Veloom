import React, { useState } from "react";
import type { CoreDocument } from "../../../shared/src/LoomCoreTypes.js";
import type { DeliveryReceipt } from "../../../shared/src/LoomDelivery.js";
import { CoreEvidenceDialog } from "./LoomStarMapCanvas.js";

export function currentImpacts(doc:CoreDocument,r:DeliveryReceipt) {
  if (r.item.id !== doc.id || r.item.revision >= doc.revision || r.impact?.revision !== doc.revision ||
      doc.status !== "current" || doc.pendingStage || !(r.status === "verified" ||
        r.status === "accepted" && r.kind === "draft")) return [];
  return r.impact.items.flatMap(item => {
    const before = doc.evidence.find(e => e.id === item.before);
    const after = doc.evidence.find(e => e.id === item.after);
    if (!after || item.before && !before) return [];
    if (item.relation !== "uncertain" && (!before || !doc.links.some(l =>
      l.left === item.before && l.right === item.after && l.relation === item.relation))) return [];
    return [{ before,after,relation:item.relation }];
  });
}

export function CoreDeliveryImpact({ doc,receipt,open }: {
  doc:CoreDocument; receipt:DeliveryReceipt; open?:(id:string)=>void;
}) {
  const [inspection,setInspection] = useState<{ ref:string; trigger:HTMLElement }>();
  const items = currentImpacts(doc,receipt);
  if (!items.length) return null;
  const mail = receipt.kind === "draft";
  const correction = items.some(i => i.relation === "correction");
  const inspect = (ref:string,trigger:HTMLElement) => open ? open(ref) : setInspection({ ref,trigger });
  const selected = inspection && items.flatMap(i => [i.before,i.after]).find(f => f?.id === inspection.ref);
  return <details>
    <summary>
      <b className={correction ? "lc-warn" : undefined}>{mail ? "发出后依据更新" : "修改后依据更新"}</b>
      {" · "}{correction ? "终稿所用原值已更正" :
        items.some(i => i.relation === "uncertain") ? "影响尚未核实" : "后续变化"}
    </summary>
    {items.map(({ before,after,relation }) => <div key={[before?.id,after.id,relation].join("/")}>
      <p><bdi>{before?.attribute ?? after.attribute}</bdi>
        {relation === "correction" && <>从 <bdi>{before?.value}</bdi> 更正为 <bdi>{after.value}</bdi>。</>}
        {relation === "revision" && <>后来从 <bdi>{before?.value}</bdi> 变为 <bdi>{after.value}</bdi>。这项变化不能说明当时有误。</>}
        {relation === "uncertain" && (before ? "的依据有变化，无法确定是否影响终稿。" :
          "的原件已换版，暂时无法核实对终稿的影响。")}
      </p>
      <div className="lc-row">
        {before && <button className="vl-modal-pill-btn" type="button" onClick={e=>inspect(before.id,e.currentTarget)}>签发时的依据</button>}
        <button className="vl-modal-pill-btn" type="button" onClick={e=>inspect(after.id,e.currentTarget)}>查看新依据</button>
      </div>
    </div>)}
    {correction && <p>请核对{mail ? "原邮件" : "签发时的修改"}的影响。{mail ? "如需更正，请另行审阅并签发。" : "再次修改需要单独授权。"}</p>}
    {selected && <CoreEvidenceDialog doc={doc} evidence={selected} close={()=>setInspection(undefined)}
      returnFocus={inspection?.trigger}/>}
  </details>;
}
