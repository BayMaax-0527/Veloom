import { t } from "@veloom/shared/I18n.js";
import type {
  CoreDocument,
  CoreInsight,
  CoreLink,
  CoreProgress,
  CoreProposal,
  EvidenceView,
  SourceCoverage,
  SourceKind,
} from "../../../shared/src/LoomCoreTypes.js";
import { currentSuggestions, hasSourceGap, isSensitiveMatter, pendingJudgment } from "./CoreOverview.js";

const day = 86_400_000;
export type Period = "recent" | "background" | "other";
export const sourceLabel: Record<SourceKind, string> = {
  get mail() {
    return t("cm.panorama.source.mail");
  },
  get sent() {
    return t("cm.panorama.source.sent");
  },
  get workspace() {
    return t("cm.menu.workspace");
  },
  get calendar() {
    return t("cm.panorama.source.calendar");
  },
  get capture() {
    return t("cm.panorama.source.capture");
  },
  get chat() {
    return t("nav.chat");
  },
  get cli() {
    return t("nav.plugins");
  },
  get mcp() {
    return t("nav.plugins");
  },
};

export const insightLabel: Record<CoreInsight["kind"], string> = {
  get problem() {
    return t("cm.panorama.insight.problem");
  },
  get risk() {
    return t("cm.learnMap.group.risk");
  },
  get opportunity() {
    return t("cm.panorama.insight.opportunity");
  },
  get goal() {
    return t("cm.learnMap.group.goal");
  },
};
const relationRank: CoreLink["relation"][] = [
  "correction",
  "conflict",
  "revision",
  "dependency",
  "sequence",
  "support",
  "detail",
];
const insightRank: CoreInsight["kind"][] = ["risk", "problem", "opportunity", "goal"];
const priority = { critical: 0, high: 1, normal: 2 };

export interface PanoramaContext {
  progress?: CoreProgress;
  owner?: string;
  scopeRevision?: number;
  visibleActions?: ReadonlySet<string>;
}

export interface PanoramaMatter {
  doc: CoreDocument;
  latest?: string;
  period: Period;
  suggestions: CoreProposal[];
  pending: string;
  masked: boolean;
}

export interface PersonalLine {
  matter: PanoramaMatter;
  proposal: CoreProposal;
  request: EvidenceView;
}
export interface SourceLine {
  doc: CoreDocument;
  evidence: EvidenceView[];
  at: number;
}
export type Compared = SourceLine & { link: CoreLink };
export type Observation = SourceLine & { insight: CoreInsight };

// The collector uses its as-of instant, not the date of a later edit or the wall clock on reopening.
export function periodOf(when: string, at: number): Period {
  const age = at - Date.parse(when);
  return age >= 0 && age < 7 * day ? "recent" : age >= 7 * day && age <= 30 * day ? "background" : "other";
}

export function matterName(doc: CoreDocument) {
  return doc.topic && doc.title === [doc.group, doc.period, doc.topic].filter(Boolean).join(" · ")
    ? doc.topic
    : doc.title;
}

function rank(m: PanoramaMatter) {
  return m.suggestions.length ? priority[m.suggestions[0].priority] : 3;
}

function matterOrder(a: PanoramaMatter, b: PanoramaMatter) {
  const order = { recent: 0, background: 1, other: 2 };
  return (
    rank(a) - rank(b) ||
    order[a.period] - order[b.period] ||
    (b.latest ? Date.parse(b.latest) : 0) - (a.latest ? Date.parse(a.latest) : 0)
  );
}

export function verifiedEvidence(doc: CoreDocument, sources: Map<string, SourceCoverage>, at: number) {
  const byId = new Map<string, EvidenceView>();
  for (const e of doc.evidence) {
    const source = sources.get(e.source);
    if (
      !source ||
      source.status !== "complete" ||
      source.retained ||
      source.paused ||
      hasSourceGap(source) ||
      Date.parse(source.until) !== at ||
      !(Date.parse(e.when) >= Date.parse(source.from)) ||
      periodOf(e.when, at) === "other" ||
      !e.id ||
      !e.origin ||
      byId.has(e.id)
    )
      return;
    byId.set(e.id, e);
  }
  return byId;
}

function cited(refs: string[], byId: Map<string, EvidenceView>): EvidenceView[] {
  const ids = new Set(refs);
  if (!ids.size) return [];
  const matched: EvidenceView[] = [];
  for (const id of ids) {
    const e = byId.get(id);
    if (!e) return [];
    matched.push(e);
  }
  return matched;
}

/** Only the engine's existing, visible proposals can establish a personal request.
 * Seeing a name, a conversation or an organizational observation never creates an obligation. */
function personalLine(
  matter: PanoramaMatter,
  byId: Map<string, EvidenceView>,
  sources: Map<string, SourceCoverage>,
  context: PanoramaContext,
  at: number
): PersonalLine | undefined {
  const owner = context.owner?.trim();
  if (!owner) return;
  for (const proposal of matter.suggestions) {
    if (!proposal.request || (context.visibleActions && !context.visibleActions.has(proposal.id))) continue;
    const request = cited(proposal.refs, byId).find((e) => {
      const kind = sources.get(e.source)?.category;
      return (
        e.type === "request" &&
        periodOf(e.when, at) === "recent" &&
        kind !== "sent" &&
        kind !== "chat" &&
        // i18n-allow-cjk: match extracted Chinese second-person pronouns in mail evidence subject
        (e.subject === owner || (kind === "mail" && ["你", "您"].includes(e.subject)))
      );
    });
    if (request) return { matter, proposal, request };
  }
}

// A conflict may be real even when the model returned only a generic label. Quote
// two comparable amounts, never a name, arbitrary sentence or inferred correction.
function amount(e: EvidenceView) {
  const text = e.quote.normalize("NFKC");
  if (
    /并非|不(?:是|应|到|足|超)|不少|至少|至多|多于|少于|超过|下限|上限|约|近\d|上下|以上|以下|[约±~～至到]\s*\d/.test(
      text
    )
  )
    return;
  const amounts = [
    ...text.matchAll(
      /(?<![\d.,，+\-—/])(\d{1,7}(?:\.\d{1,2})?)\s*(人次|人|件|套|台|吨|箱|份|万元|元|%)(?![民次日时份/])/gu
    ),
  ];
  if (amounts.length !== 1) return;
  const [, value, unit] = amounts[0];
  if (/^0\d/.test(value)) return;
  return { value, unit };
}

export function comparisonText({ link, evidence }: Compared, sources: Map<string, SourceCoverage>) {
  const reason = link.why.trim();
  if (
    link.relation !== "conflict" ||
    evidence.length !== 2 ||
    !/^(?:同一事项的(?:另一项|不同|其他)依据|(?:两处|两份材料|两条依据|信息|口径|数据|数量)(?:存在冲突|不一致|不同|有差异))[。.]?$/.test(
      reason
    )
  )
    return reason;
  const [left, right] = evidence.map((e) => sources.get(e.source)?.category);
  const [a, b] = evidence.map(amount);
  if (
    !left ||
    !right ||
    sourceLabel[left] === sourceLabel[right] ||
    !a ||
    !b ||
    a.unit !== b.unit ||
    Number(a.value) === Number(b.value)
  )
    return reason;
  return t("cm.panorama.conflictCompare", {
    leftSource: sourceLabel[left],
    leftValue: a.value,
    leftUnit: a.unit,
    rightSource: sourceLabel[right],
    rightValue: b.value,
    rightUnit: b.unit,
  });
}

function comparisonRank(a: Compared, b: Compared) {
  return relationRank.indexOf(a.link.relation) - relationRank.indexOf(b.link.relation) || b.at - a.at;
}

function observe(doc: CoreDocument, byId: Map<string, EvidenceView>, at: number) {
  const seen = new Set<string>();
  const notes: Observation[] = [];
  for (const insight of doc.insights ?? []) {
    const evidence = cited(insight.refs, byId);
    const note = insight.note.trim();
    if (!note || !evidence.length || !insightRank.includes(insight.kind) || seen.has(note)) continue;
    const date = evidence.reduce((n, e) => Math.max(n, Date.parse(e.when)), -Infinity);
    if (at - date >= 7 * day) continue;
    seen.add(note);
    notes.push({ doc, insight, evidence, at: date });
  }
  return notes;
}

export function panorama(
  documents: CoreDocument[],
  sources: SourceCoverage[],
  context: PanoramaContext = {}
) {
  const { progress, scopeRevision } = context;
  const at = Date.parse(progress?.startedAt ?? "");
  const ready =
    !!progress &&
    ["completed", "partial"].includes(progress.status) &&
    Number.isFinite(at) &&
    (progress.scopeRevision === undefined ||
      scopeRevision === undefined ||
      progress.scopeRevision === scopeRevision);
  const sourceMap = new Map(sources.map((s) => [s.source, s]));
  const incomplete =
    !ready ||
    progress.status !== "completed" ||
    !!progress.issues.length ||
    !sources.length ||
    sources.some((s) => s.retained || s.paused || hasSourceGap(s) || Date.parse(s.until) !== at);
  const matters: PanoramaMatter[] = [];
  for (const doc of documents) {
    if (doc.status !== "current") continue;
    let latest: string | undefined;
    for (const e of doc.evidence) {
      const time = Date.parse(e.when);
      if (!Number.isFinite(time) || time > at) continue;
      if (!latest || time > Date.parse(latest)) latest = e.when;
    }
    matters.push({
      doc,
      latest,
      period: periodOf(latest ?? "", at),
      masked: doc.domain === "personal" || !!doc.risk || !!doc.lookback?.risk,
      pending: pendingJudgment(doc),
      suggestions: currentSuggestions(doc),
    });
  }
  matters.sort(matterOrder);
  const mine: PersonalLine[] = [];
  const notes: Observation[] = [];
  let compared: Compared | undefined;
  for (const matter of matters) {
    const { doc } = matter;
    if (!ready || matter.masked || isSensitiveMatter(doc) || matter.period !== "recent" || matter.pending)
      continue;
    const byId = verifiedEvidence(doc, sourceMap, at);
    if (!byId) continue;
    const personal = personalLine(matter, byId, sourceMap, context, at);
    if (personal) mine.push(personal);
    for (const link of doc.links) {
      const evidence = cited([link.left, link.right], byId);
      if (
        evidence.length !== 2 ||
        !link.why.trim() ||
        !relationRank.includes(link.relation) ||
        evidence[0].source === evidence[1].source ||
        evidence[0].origin === evidence[1].origin ||
        !evidence.some((e) => periodOf(e.when, at) === "recent")
      )
        continue;
      const entry: Compared = {
        doc,
        link,
        evidence,
        at: Math.max(Date.parse(evidence[0].when), Date.parse(evidence[1].when)),
      };
      if (!compared || comparisonRank(entry, compared) < 0) compared = entry;
    }
    notes.push(...observe(doc, byId, at));
  }
  mine.sort(
    (a, b) =>
      priority[a.proposal.priority] - priority[b.proposal.priority] ||
      Date.parse(b.request.when) - Date.parse(a.request.when)
  );
  notes.sort(
    (a, b) => insightRank.indexOf(a.insight.kind) - insightRank.indexOf(b.insight.kind) || b.at - a.at
  );
  // Headlines are shortcuts. The ordered map below retains every visible matter and suggestion.
  return { at, ready, incomplete, matters, mine: mine.slice(0, 3), compared, notes, sourceMap };
}

export type Panorama = ReturnType<typeof panorama>;
