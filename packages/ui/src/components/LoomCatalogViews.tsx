import type React from "react";
import { History, ArrowUpRight, BookOpen, ChevronRight, FileText, Layers } from "lucide-react";
import type { CoreDocument, DocumentReference, TrackedMatter } from "../../../shared/src/LoomCoreTypes.js";
import { useT } from "../app/UseLocale.js";
import { memoryExcerpt } from "./CoreOverview.js";
import { librarySensitive, libraryTitle } from "../../../shared/src/LibraryAccess.js";
import {
  type findDocuments,
  findMatters,
  isOutput,
  paragraphTarget,
  statusLabel,
  targetFor,
  type Adoption,
  type LoomCatalog,
  type OpenLoomItem,
  type Task,
} from "./LoomCatalog.js";
import { LoomReadingSheet } from "./LoomReadingSheet.js";
import { LOOM_ROLE_LABEL } from "./LoomSidebarV2.js";
import { shortTime } from "./LoomStarMapCanvas.js";
import { MarkdownBlocks } from "./MarkdownView.js";

const INSIGHT_LABEL_KEYS = {
  risk: "lt.catalog.insightRisk",
  opportunity: "lt.catalog.insightOpportunity",
  problem: "lt.catalog.insightProblem",
  goal: "lt.catalog.insightGoal",
} as const;

type Links = { catalog: LoomCatalog; open: OpenLoomItem };

function PrivacyBadge() {
  const { t } = useT();
  return <span className="lc-urgent">{t("lt.common.maybeSensitive")}</span>;
}

function EmptyList({ searching, children }: { searching: boolean; children: React.ReactNode }) {
  const { t } = useT();
  return (
    <p className="lc-secondary" role="status">
      {searching ? t("lt.catalog.emptySearch") : children}
    </p>
  );
}

export function DocumentList({
  items,
  open,
  searching,
}: {
  items: ReturnType<typeof findDocuments>;
  open: OpenLoomItem;
  searching: boolean;
}) {
  const { t } = useT();
  if (!items.length) return <EmptyList searching={searching}>{t("lt.catalog.emptyDocs")}</EmptyList>;
  return (
    <div className="lc-list lc-matters lc-library-list lc-index" aria-label={t("lt.catalog.docsAria")}>
      <div className="lc-list-labels">
        <span>{t("lt.catalog.colDocSummary")}</span>
        <span>{t("lt.catalog.colType")}</span>
        <span>{t("lt.common.domain")}</span>
        <span>{t("lt.common.recentlyUpdated")}</span>
      </div>
      {items.map(({ doc, masked, snippet, anchor }) => {
        return (
          <button key={doc.id} type="button" onClick={() => open(doc.id, anchor)}>
            <span className="lc-index-name">
              <BookOpen aria-hidden size={16} />
              <span>
                <b>{libraryTitle(doc)}</b>
                {doc.status !== "current" && (
                  <em>
                    {doc.status === "history"
                      ? t("lt.catalog.statusHistory")
                      : t("lt.catalog.statusNeedsVerify")}
                  </em>
                )}
                {doc.compactReview && <em>{t("lt.catalog.compactReview")}</em>}
                <small>
                  {masked ? (
                    <PrivacyBadge />
                  ) : (
                    [doc.period, snippet || t("lt.catalog.paragraphCount", { count: doc.paragraphs.length })]
                      .filter(Boolean)
                      .join(" · ")
                  )}
                </small>
              </span>
            </span>
            <small>{LOOM_ROLE_LABEL[doc.role]}</small>
            <small>{doc.domain === "personal" ? t("lt.common.personal") : t("lt.common.work")}</small>
            <small>
              <time dateTime={doc.createdAt}>{shortTime(doc.createdAt)}</time>
            </small>
            <ChevronRight size={15} />
          </button>
        );
      })}
    </div>
  );
}

function firstBodySection(body: string): string {
  const first = body.split("\n\n")[0]?.trim() ?? "";
  return first.replace(/^## 当前情况\n/, "").trim();
}

function progress(m: TrackedMatter, catalog: LoomCatalog) {
  const latest = m.timeline.at(-1);
  const entry = latest && catalog.lookup(latest.ref, m.domain);
  const summary = m.summary.trim();
  if (entry?.paragraph.human || !summary || summary === m.title) return entry?.paragraph.text || "";
  const current = catalog
    .linkedContexts(m)
    .filter(
      (c) =>
        c.status === "current" &&
        c.documentRefs?.length &&
        c.documentRefs.every((ref) => !!catalog.lookup(ref, c.domain))
    );
  const last = current.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  if (last && last.conclusion.trim() === summary && !last.pendingStage && !last.decisions.length) {
    const account = firstBodySection(last.body);
    if (account && account.length > summary.length) return account;
  }
  return summary;
}

export function MatterList({ catalog, open, search }: Links & { search: string }) {
  const { t } = useT();
  const items = findMatters(catalog, search);
  if (!items.length) return <EmptyList searching={!!search.trim()}>{t("lt.catalog.emptyMatters")}</EmptyList>;
  return (
    <div className="lc-list lc-matters lc-index lc-progress-list" aria-label={t("lt.catalog.mattersAria")}>
      <div className="lc-list-labels">
        <span>{t("lt.catalog.colMatterProgress")}</span>
        <span>{t("lt.common.recentlyUpdated")}</span>
      </div>
      {items.map((m) => {
        const masked = catalog.privateMatter(m);
        const brief = !masked && progress(m, catalog);
        return (
          <button key={m.id} type="button" onClick={() => open(m.id)}>
            <span className="lc-index-name">
              <Layers aria-hidden size={16} />
              <span>
                <b>{masked ? t("lt.catalog.sensitiveMatter") : m.title}</b>
                {m.status !== "active" && <em>{statusLabel[m.status]}</em>}
                {masked ? (
                  <small>
                    <PrivacyBadge />
                  </small>
                ) : (
                  brief && <small>{memoryExcerpt(brief, 140)}</small>
                )}
              </span>
            </span>
            <small>
              <time dateTime={m.updatedAt}>{shortTime(m.updatedAt)}</time>
            </small>
            <ChevronRight size={15} />
          </button>
        );
      })}
    </div>
  );
}

export function CitationLink({ entry, open }: { entry: Adoption; open: OpenLoomItem }) {
  const { t } = useT();
  const { doc, paragraph, number } = entry;
  const masked = entry.masked || librarySensitive(doc);
  return (
    <button type="button" className="lc-citation" onClick={() => open(doc.id, targetFor(doc.id, paragraph))}>
      <FileText size={15} />
      <span>
        <b>
          {libraryTitle(doc)} · {t("lt.common.paragraphNum", { number })}
        </b>
        <small>{masked ? <PrivacyBadge /> : memoryExcerpt(paragraph.text, 130)}</small>
      </span>
      <ArrowUpRight size={14} />
    </button>
  );
}

export function DocumentCitations({
  catalog,
  refs,
  domain,
  open,
  title,
}: Links & {
  refs?: DocumentReference[];
  domain: CoreDocument["domain"];
  title?: string;
}) {
  const { t } = useT();
  if (!refs?.length) return null;
  const resolvedTitle = title ?? t("lt.catalog.citedParagraphs");
  const matched = catalog.citations(refs, domain);
  const missing = refs.some((ref) => !catalog.lookup(ref, domain));
  return (
    <section className="lc-cited" aria-label={resolvedTitle}>
      <h3>{resolvedTitle}</h3>
      {matched.map((entry) => (
        <CitationLink key={targetFor(entry.doc.id, entry.paragraph)} entry={entry} open={open} />
      ))}
      {missing && (
        <p role="status" className="lc-warn">
          {t("lt.catalog.citationsChanged")}
        </p>
      )}
    </section>
  );
}

export function taskOutputs(task: Task) {
  return task.proposals.filter((p) => isOutput(p) && p.state !== "changed");
}

export function TaskCitations({ catalog, task, open }: Links & { task: Task }) {
  const { t } = useT();
  const own = task.primary.documentRefs;
  const refs = own?.length ? own : taskOutputs(task).flatMap((p) => p.documentRefs ?? []);
  return (
    <DocumentCitations
      {...{ catalog, open, refs }}
      domain={task.context.domain}
      title={own?.length ? t("lt.catalog.todoCitationsTitle") : t("lt.catalog.draftCitationsTitle")}
    />
  );
}

function historyRows(m: TrackedMatter, catalog: LoomCatalog) {
  const rows = new Map<string, { when: string; text: string; entry: Adoption }>();
  for (const { ref, when, text } of m.timeline) {
    const entry = catalog.lookup(ref, m.domain);
    if (!entry) continue;
    rows.set(paragraphTarget(ref), {
      when,
      text: entry.paragraph.human ? entry.paragraph.text : text,
      entry,
    });
  }
  for (const ref of m.documentRefs) {
    const key = paragraphTarget(ref);
    const entry = catalog.lookup(ref, m.domain);
    if (rows.has(key) || !entry) continue;
    const when =
      entry.doc.evidence
        .filter((e) => ref.refs.includes(e.id))
        .map((e) => e.when)
        .sort((a, b) => Date.parse(b) - Date.parse(a))[0] || "";
    rows.set(key, { when, text: entry.paragraph.text, entry });
  }
  return [...rows].sort(([, a], [, b]) => (Date.parse(b.when) || 0) - (Date.parse(a.when) || 0));
}

export function MatterHistory({ catalog, matter: m, open }: Links & { matter: TrackedMatter }) {
  const { t } = useT();
  if (!m.timeline.length && !m.documentRefs.length) return null;
  return (
    <LoomReadingSheet
      key={m.id + catalog.scopeRevision}
      title={t("lt.catalog.historyTitle", { title: m.title })}
      trigger={
        <button type="button" className="vl-capsule-pill vl-capsule-neutral">
          <History size={15} />
          {t("lt.catalog.viewHistory")}
        </button>
      }
    >
      {(leave) => {
        const rows = historyRows(m, catalog);
        return (
          <ol className="lc-matter-history">
            {!rows.length && <li role="status">{t("lt.catalog.historyUnavailable")}</li>}
            {rows.map(([target, { when, text, entry }]) => (
              <li key={target}>
                {Number.isFinite(Date.parse(when)) && <time dateTime={when}>{shortTime(when)}</time>}
                <div className="lc-memory">
                  <MarkdownBlocks content={text} passive />
                </div>
                <button
                  type="button"
                  className="lc-citation"
                  onClick={() => {
                    leave();
                    open(entry.doc.id, target);
                  }}
                >
                  <BookOpen size={13} />
                  {libraryTitle(entry.doc)} · {t("lt.common.paragraphNum", { number: entry.number })}
                  <ArrowUpRight size={13} />
                </button>
              </li>
            ))}
          </ol>
        );
      }}
    </LoomReadingSheet>
  );
}

export function MatterDetail({
  catalog,
  matter: m,
  open,
  compact,
}: Links & {
  matter: TrackedMatter;
  compact?: boolean;
}) {
  const { t } = useT();
  const current = catalog
    .linkedContexts(m)
    .filter((c) => c.status === "current" && c.documentRefs?.every((ref) => !!catalog.lookup(ref, c.domain)));
  const lastCurrent = [...current].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  const summary = progress(m, catalog);
  const conclusion = lastCurrent?.conclusion.trim() || "";
  const showConclusion = !!conclusion && conclusion !== summary && conclusion !== m.title;
  const facts = new Set([summary, conclusion, m.title, ""]);
  const unique = (value: string) => {
    if (!value.trim() || facts.has(value)) return false;
    facts.add(value);
    return true;
  };
  const insights = current
    .flatMap((c) => (c.pendingStage ? [] : (c.insights ?? [])))
    .filter((item) => unique(item.note));
  const concerns = current
    .flatMap((c) => [...c.links.filter((l) => l.relation === "conflict").map((l) => l.why), ...c.unknowns])
    .filter(unique);
  const decisions = current.flatMap((c) => c.decisions).filter(unique);
  const period = current.find((c) => c.period)?.period;
  const domainText = m.domain === "personal" ? t("lt.common.personal") : t("lt.common.work");
  const group = m.group && m.title.includes(m.group) ? "" : m.group || domainText;
  return (
    <article className={"lc-detail lc-tracked" + (compact ? " is-compact" : "")}>
      <div className="lc-secondary">
        {[group, period, m.status !== "active" && statusLabel[m.status]].filter(Boolean).join(" · ")}
      </div>
      <h1>{m.title}</h1>
      {catalog.privateMatter(m) && (
        <p className="lc-alert">
          <b>{t("lt.common.maybeSensitiveCheck")}</b> {m.risk}
        </p>
      )}
      {showConclusion && (
        <div className="lc-summary">
          <b>{t("lt.catalog.coreJudgment")}</b>
          <p>{conclusion}</p>
        </div>
      )}
      {summary && (
        <div className="lc-memory">
          <MarkdownBlocks content={summary} passive />
        </div>
      )}
      {insights.map((item, idx) => (
        <section className="lc-summary" key={item.kind + ":" + idx}>
          <b>{t(INSIGHT_LABEL_KEYS[item.kind])}</b>
          <p>{item.note}</p>
        </section>
      ))}
      {decisions.map((text) => (
        <p key={text}>{text}</p>
      ))}
      {concerns.length > 0 && (
        <section className="lc-matter-concerns" aria-label={t("lt.catalog.statusNeedsVerify")}>
          <h3>{t("lt.catalog.statusNeedsVerify")}</h3>
          <ul>
            {concerns.map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
        </section>
      )}
      {compact && <MatterHistory catalog={catalog} matter={m} open={open} />}
    </article>
  );
}
