import type {
  CoreDocument,
  CoreOptions,
  CoreProposal,
  EvidenceView,
  LibraryDocument,
} from "./LoomCoreTypes.js";
import { hasCredential } from "./LibraryAccess.js";
import { uncertain } from "./LoomEvidence.js";

export interface PlanWorkRequest {
  id: string;
  revision: number;
  proposal: string;
  op: "review" | "produce" | "accept" | "reveal";
  basis?: string;
  fileId?: string;
}

export interface PlanStepView {
  id: string;
  file: string;
  label: string;
  status: "ready" | "blocked" | "verified" | "uncertain" | "failed";
  reason?: string;
  hash?: string;
  verifiedAt?: string;
}

export interface PlanWorkReview {
  basis: string;
  directory: string;
  status: "ready" | "partial" | "review" | "accepted";
  steps: PlanStepView[];
  values: Array<{ label: string; metric: string; amount: string; source: string }>;
  caution?: string;
  approvedAt?: string;
  acceptedAt?: string;
}

export interface ReportValue {
  source: string;
  label: string;
  metric: string;
  quantity: number;
  unit: string;
  ref: string;
}

const caption = /^[\p{L}\p{N}·（）() _-]{1,34}$/u;
const quantity =
  /^(-?(?:0|[1-9]\d{0,11})(?:\.\d{1,4})?)(亿元|万元|元|%|人|台|件|单|份|次|笔|吨|套|户|家|天|小时)$/;

function reportValue(e: EvidenceView): ReportValue | undefined {
  const amount = quantity.exec(e.value.normalize("NFKC"));
  const label = e.subject.trim(),
    metric = e.attribute.trim();
  const isDeltaMetric = /(?:增长|下降|减少|同比|环比|增幅|降幅|变化)/.test(metric);
  const isTargetMetric = /(?:计划|预算|目标)/.test(metric);
  if (
    !amount ||
    !["fact", "result"].includes(e.type) ||
    !caption.test(label) ||
    !caption.test(metric) ||
    !e.quote.includes(label) ||
    !e.quote.includes(metric) ||
    !e.quote.includes(e.value) ||
    uncertain.test(e.quote) ||
    /有误|取消|撤销|未核|预计|待核|不含|示例|拟定|假如|作废|更正|[?？]/.test(e.quote) ||
    (!isTargetMetric && /计划|预算目标|目标值/.test(e.quote))
  )
    return;
  const bind = e.quote.split(/[，,。！!；;\n]/).filter((s) => s.includes(e.value));
  if (bind.length !== 1 || !bind[0].includes(label) || !bind[0].includes(metric)) return;
  const numbers = bind[0]
    .normalize("NFKC")
    .match(/-?\d+(?:\.\d+)?(?:亿元|万元|元|%|人|台|件|单|份|次|笔|吨|套|户|家|天|小时)/g);
  if (
    numbers?.length !== 1 ||
    numbers[0] !== amount[0] ||
    /(?:高于|低于|不足|约为|预计|接近|上下)/.test(bind[0]) ||
    (!isDeltaMetric && /(?:下降|减少|增长|同比|环比)/.test(bind[0]))
  )
    return;
  const at = bind[0].indexOf(e.value);
  if (/[0-9.,+\-−]/.test(bind[0][at - 1] ?? "") || bind[0].lastIndexOf(e.value) !== at) return;
  const source = e.title.trim();
  if (!source || source.length > 100 || /[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/.test(source)) return;
  return { label, metric, quantity: Number(amount[1]), unit: amount[2], source, ref: e.id };
}

export const displayAmount = (v: ReportValue) => v.quantity + v.unit;

const unavailable = "该项仅支持已明确对象、指标和单位的本地分析报告";
const changed = "方案、依据或授权已改变，请重新核对";

// Run against the renderer projection for visibility and a fresh host snapshot
// for every operation. Only the host checks the live files, receipts and approval.
export function reportInputs(
  doc: CoreDocument,
  p: CoreProposal,
  o: CoreOptions,
  library: ReadonlyMap<string, LibraryDocument>
) {
  const text = p.title + "\n" + p.body;
  if (
    doc.domain !== "work" ||
    doc.status !== "current" ||
    doc.pendingStage ||
    p.state !== "preview" ||
    p.kind !== "plan" ||
    p.target ||
    p.targetRef ||
    !p.body.trim() ||
    !/分析|报告|报表|月报|季报|周报|图表/.test(text) ||
    /投标|标书|演示文稿|幻灯片|PPT/i.test(p.title) ||
    !p.refs.length ||
    !p.documentRefs?.length ||
    new Set(p.refs).size !== p.refs.length
  )
    return unavailable;
  if (!o.enabled || o.scopeIssue || !(o.revision > 0)) return changed;
  const evidence = new Map(doc.evidence.map((e) => [e.id, e]));
  if (
    evidence.size !== doc.evidence.length ||
    !p.documentRefs.every((r) => {
      const saved = library.get(r.id);
      const part = saved?.paragraphs.find((v) => v.id === r.anchor);
      return (
        saved?.domain === doc.domain &&
        part &&
        part.revision === r.revision &&
        part.digest === r.digest &&
        r.refs.every((ref) => part.refs.includes(ref))
      );
    })
  )
    return changed;
  const refs: EvidenceView[] = [];
  for (const id of p.refs) {
    const e = evidence.get(id);
    if (
      !e ||
      !p.documentRefs.some(
        (r) =>
          r.refs.includes(id) &&
          library
            .get(r.id)
            ?.evidence.some(
              (v) =>
                v.id === id &&
                v.version === e.version &&
                v.source === e.source &&
                v.origin === e.origin &&
                v.quote === e.quote &&
                v.start === e.start &&
                v.end === e.end
            )
      )
    )
      return changed;
    refs.push(e);
  }
  const numeric = refs.filter(
    (e) => (e.type === "fact" || e.type === "result") && /\d/u.test(e.value.normalize("NFKC"))
  );
  if (
    !numeric.length ||
    numeric.length > 20 ||
    numeric.some((e) => !e.source.startsWith("workspace:") || !e.origin)
  )
    return unavailable;
  if (new Set(numeric.map((e) => e.source)).size !== 1) return "只能在同一已授权项目内制作指标报告";
  if (new Set(numeric.map((e) => e.origin)).size > 8) return "单次制作最多核对八份独立来源";
  const source = o.sources?.find(
    (s) =>
      s.source === numeric[0].source &&
      s.category === "workspace" &&
      s.domain === doc.domain &&
      !s.localOnly &&
      !s.paused &&
      !s.unavailable
  );
  const project = o.projects.find(
    (proj) => proj.id === source?.account && o.selection.projectIds.includes(proj.id)
  );
  if (!project) return changed;
  if (
    doc.links.some(
      (l) =>
        ["correction", "revision", "conflict"].includes(l.relation) &&
        numeric.some((e) => l.left === e.id || l.right === e.id)
    )
  )
    return "指标存在未核实的更正或分歧";
  const values: ReportValue[] = [];
  for (const e of numeric) {
    const v = reportValue(e);
    // A number in a supporting paragraph is not necessarily a requested measure.
    if (!v || !text.includes(v.metric)) return unavailable;
    values.push(v);
  }
  if (new Set(values.map((v) => JSON.stringify([v.label, v.metric, v.unit]))).size !== values.length)
    return "同一对象的指标口径有重叠，需先核清";
  const material = [
    p.title,
    p.body,
    doc.topic,
    doc.period,
    ...values.flatMap((v) => [v.source, v.label, v.metric, displayAmount(v)]),
  ].join("\n");
  if (hasCredential(material) || /[\u0000-\u0008\u202a-\u202e\u2066-\u2069]/.test(material))
    return "内容含凭据或控制字符，不能制作";
  return { refs, numeric, values, project, material };
}
