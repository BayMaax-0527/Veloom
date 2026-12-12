import type { CoreDocument, DocumentReference, LibraryDocument, TrackedMatter } from "../../../shared/src/LoomCoreTypes.js";
import { date, key, unique } from "./Contracts.js";
import type { Journal } from "./Journal.js";
import { projectLibraryReviews } from "./LibraryReview.js";
import { sensitiveDocuments } from "../../../shared/src/LibraryAccess.js";
import { normal } from "./LibraryClaims.js";
import { projectDocument, readableHeads, type Paragraph } from "./LibraryStorage.js";

type TimelineItem=TrackedMatter["timeline"][number];
function projection(contexts:CoreDocument[],documents:LibraryDocument[],paused:ReadonlySet<string>) {
  const byId=new Map(documents.map(d=>[d.id,d]));
  const series=new Map<string,CoreDocument[]>();
  for (const d of contexts) {
    if (d.status==="restricted" || !d.documentRefs?.length || !d.documentRefs.every(r=>{
      const doc=byId.get(r.id);
      const part=doc?.paragraphs.find(p=>p.id===r.anchor);
      return doc?.domain===d.domain && part && part.digest===r.digest && part.revision===r.revision &&
        r.refs.every(ref=>part.refs.includes(ref));
    })) continue;
    if (d.documentRefs.some(r=>byId.get(r.id)?.localReadingOnly || byId.get(r.id)?.evidence.some(e=>paused.has(e.source)))) continue;
    const id=key(d.domain,normal(d.group),normal(d.topic),d.group?"":d.id);
    const list=series.get(id) ?? [];
    list.push(d);
    series.set(id,list);
  }
  const timelines:TrackedMatter[]=[];
  for (const [id,items] of series) {
    const docs=items.sort((a,b)=>date(a.createdAt)-date(b.createdAt)||a.id.localeCompare(b.id));
    const current=docs.filter(d=>d.status==="current");
    const latest=current.at(-1) ?? docs.at(-1)!;
    const periods=unique(docs.map(d=>d.period).filter(Boolean));
    // Past judgments omit their evidence payload. Recover only the dated facts
    // from still-authorized, exact paragraph pins, never the old action or text.
    const events=[...new Map(docs.flatMap(d=>d.status!=="history" ? d.evidence :
      d.documentRefs!.flatMap(ref=>byId.get(ref.id)!.evidence.filter(e=>ref.refs.includes(e.id))))
      .map(e=>[e.id,e])).values()];
    const sources=unique(events.map(e=>e.origin));
    const open=events.some(e=>e.type==="open");
    const moves=events.filter(e=>["change","correction","appointment","result"].includes(e.type)).length;
    const reason=current.some(d=>d.insights?.length || d.links.some(l=>l.relation==="conflict"));
    if (!(periods.length>1 && sources.length>=2 && (moves || open || events.some(e=>e.type==="request")) ||
      sources.length>=2 && (reason || open && events.some(e=>e.type==="request") || moves>=2))) continue;
    const history=new Map<string,TimelineItem>();
    const contextIds:string[]=[];
    for (const d of docs) {
      let linked=false;
      for (const ref of d.documentRefs ?? []) {
        const library=byId.get(ref.id)!;
        const part=library.paragraphs.find(p=>p.id===ref.anchor);
        if (!part || part.digest!==ref.digest || part.revision!==ref.revision) continue;
        linked=true;
        const e=library.evidence.filter(e=>ref.refs.includes(e.id)).sort((a,b)=>date(b.when)-date(a.when))[0];
        history.set(key(ref.id,ref.anchor),{ref,text:part.text,when:e?.when ?? library.createdAt,
          kind:part.human?"本人记录":e?.type ?? "fact"});
      }
      if (linked) contextIds.push(d.id);
    }
    const timeline=[...history.values()].sort((a,b)=>date(a.when)-date(b.when));
    if (!timeline.length) continue;
    const pending=current.some(d=>d.proposals.some(p=>p.state!=="changed"));
    const participants=unique(events.map(e=>e.subject).filter(s=>s && s.length<=48 && !["你","您","我"].includes(s)));
    const documentRefs=timeline.map(t=>t.ref);
    const risk=docs.find(d=>d.risk)?.risk || documentRefs.map(r=>byId.get(r.id)?.risk).find(Boolean);
    const track:TrackedMatter={id:"track:"+id,group:latest.group,topic:latest.topic,domain:latest.domain,
      title:[latest.group,latest.topic].filter(Boolean).join(" · "),revision:Math.max(...docs.map(d=>d.revision)),
      updatedAt:docs.at(-1)!.createdAt,summary:latest.conclusion || timeline.at(-1)!.text,
      status:!current.length?"dormant":pending?"active":open?"waiting":"exploring",
      participants,contextIds,documentRefs,timeline,...(risk?{risk}:{})};
    timelines.push(track);
    for (const docId of unique(documentRefs.map(r=>r.id))) byId.get(docId)!.matterIds.push(track.id);
  }
  return timelines.sort((a,b)=>date(b.updatedAt)-date(a.updatedAt));
}

export function libraryCatalog(journal:Journal,contexts:CoreDocument[]) {
  const {db}=journal;
  const permitted=new Set(readableHeads(db,undefined,true).map(h=>h.id));
  const library=readableHeads(db).map(h=>projectDocument(db,h));
  const masked=sensitiveDocuments(library);
  for(const doc of library) {
    if (!permitted.has(doc.id)) doc.localReadingOnly=true;
    if (!doc.risk && masked.has(doc.id)) doc.risk="可能含敏感信息，请核对外发范围。";
  }
  projectLibraryReviews(journal,library);
  const matters=projection(contexts,library,new Set(db.auth.selection.paused));
  return {library,matters};
}
