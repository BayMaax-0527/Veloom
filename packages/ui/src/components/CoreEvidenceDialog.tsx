import { formatLocaleDateTime, t as translate } from "@veloom/shared/I18n.js";
import * as Dialog from "@radix-ui/react-dialog";
import type { CoreDocument, CoreLink, CoreProposal, EvidenceView } from "@veloom/shared/LoomCoreTypes";
import { ArrowRight, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";

export const relationLabel: Record<CoreLink["relation"], string> = {
  get support() {
    return translate("cc.evidence.rel.support");
  },
  get detail() {
    return translate("cc.evidence.rel.detail");
  },
  get conflict() {
    return translate("cc.evidence.rel.conflict");
  },
  get revision() {
    return translate("cc.evidence.rel.revision");
  },
  get correction() {
    return translate("cc.evidence.rel.correction");
  },
  get dependency() {
    return translate("cc.evidence.rel.dependency");
  },
  get sequence() {
    return translate("cc.evidence.rel.sequence");
  },
};

export const kindLabel: Record<CoreProposal["kind"], string> = {
  get decision() {
    return translate("cc.evidence.kind.decision");
  },
  get draft() {
    return translate("cc.evidence.kind.draft");
  },
  get document() {
    return translate("cc.evidence.kind.document");
  },
  get patch() {
    return translate("cc.evidence.kind.patch");
  },
  get todo() {
    return translate("cc.evidence.kind.todo");
  },
  get plan() {
    return translate("cc.evidence.kind.plan");
  },
};

export function shortTime(iso: string) {
  return Number.isFinite(Date.parse(iso))
    ? formatLocaleDateTime(Date.parse(iso), {
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      })
    : translate("cc.evidence.notReadYet");
}

export function CoreEvidenceDialog({
  doc,
  evidence,
  close,
  returnFocus,
}: {
  doc: CoreDocument;
  evidence: EvidenceView;
  close(): void;
  returnFocus?: HTMLElement;
}) {
  const { t } = useT();
  const [result, setResult] = useState<{ content: string; start: number; end: number }>();
  const [error, setError] = useState("");
  const mark = useRef<HTMLElement>(null);
  useEffect(() => {
    let active = true;
    setResult(undefined);
    setError("");
    void getVeloomClient()
      .loom2.core.inspect(doc.id, evidence.id)
      .then(
        (value) => {
          if (active) setResult(value);
        },
        (e) => {
          if (active) setError(formatIpcError(e, translate("cc.evidence.originalChanged")));
        }
      );
    return () => {
      active = false;
    };
  }, [doc.id, doc.revision, evidence.id]);
  useEffect(() => {
    if (result) mark.current?.scrollIntoView({ block: "center" });
  }, [result]);

  return (
    <Dialog.Root open onOpenChange={(open) => !open && close()}>
      <Dialog.Portal>
        <Dialog.Overlay className="vl-dialog-overlay" />
        <Dialog.Content
          className="vl-dialog-content lc lc-modal"
          aria-describedby={undefined}
          onCloseAutoFocus={(event) => {
            if (returnFocus?.isConnected) {
              event.preventDefault();
              returnFocus.focus({ preventScroll: true });
            }
          }}
        >
          <div className="lc-bar lc-modal-head">
            <Dialog.Title className="vl-dialog-title">{evidence.title}</Dialog.Title>
            <Dialog.Close asChild>
              <button type="button" aria-label={t("cc.evidence.closeAria")} className="vl-settings-close">
                <X size={16} />
              </button>
            </Dialog.Close>
          </div>
          <div className="lc-secondary">
            {evidence.actor && evidence.actor + " · "}
            {shortTime(evidence.when)} ·{" "}
            {t("cc.evidence.readVersion", { version: evidence.version.slice(0, 8) })}
          </div>
          <small>{evidence.positions.join(" · ")}</small>
          <div className="lc-scroll lc-source">
            {error ? (
              <p role="alert">{error}</p>
            ) : !result ? (
              t("cc.evidence.locating")
            ) : (
              <>
                {result.content.slice(0, result.start)}
                <mark ref={mark}>{result.content.slice(result.start, result.end)}</mark>
                {result.content.slice(result.end)}
              </>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Several facts can point to the very same passage. Keep every anchor and
 * relationship, but only combine rows that would open the same original range. */
export function sharedPassages(items: EvidenceView[]) {
  const groups = new Map<string, { first: EvidenceView; ids: string[] }>();
  for (const e of items) {
    const exact =
      e.origin &&
      e.version &&
      e.source &&
      e.start >= 0 &&
      e.end > e.start &&
      e.quote.length === e.end - e.start;
    const key = exact
      ? JSON.stringify([
          e.source,
          e.origin,
          e.version,
          e.locator,
          e.title,
          e.when,
          e.actor,
          e.positions,
          e.start,
          e.end,
          e.quote,
        ])
      : e.id;
    const group = groups.get(key);
    if (group) group.ids.push(e.id);
    else groups.set(key, { first: e, ids: [e.id] });
  }
  return [...groups.values()];
}

export function EvidenceList({
  doc,
  open,
  library,
}: {
  doc: CoreDocument;
  open(e: EvidenceView): void;
  library?: boolean;
}) {
  const { t } = useT();
  const passages = sharedPassages(doc.evidence);
  const lookup = new Map(doc.evidence.map((f, i) => [f.id, { e: f, i: i + 1 }]));
  const tag = (id: string) => {
    const entry = lookup.get(id);
    return (
      entry && (
        <button type="button" onClick={() => open(entry.e)} title={entry.e.quote}>
          {entry.i} · {entry.e.attribute} {entry.e.value}
        </button>
      )
    );
  };
  return (
    <section className="lc-proof" id="lc-proof">
      <h3>
        {library ? t("cc.evidence.headingLibrary") : t("cc.evidence.headingJudgment")}{" "}
        <small>
          {t("cc.evidence.itemCount", { count: doc.evidence.length })}
          {passages.length !== doc.evidence.length &&
            t("cc.evidence.passageCountSuffix", { count: passages.length })}
        </small>
      </h3>
      {doc.links.map((l) => (
        <div key={[l.left, l.right, l.relation].join(".")} className="lc-link-row">
          <div className="lc-row">
            {tag(l.left)}
            <span>{relationLabel[l.relation]} →</span>
            {tag(l.right)}
          </div>
          <p>{l.why}</p>
        </div>
      ))}
      <div className="lc-list">
        {passages.map(({ first: e, ids }) => (
          <button type="button" key={e.id} id={"lc-" + e.id} onClick={() => open(e)}>
            <span className="lc-count">
              {ids.map((id, i) => (
                <span key={id} id={i ? "lc-" + id : undefined}>
                  {i ? t("cc.common.listSep") : ""}
                  {lookup.get(id)?.i}
                </span>
              ))}
            </span>
            <span>
              <b>{e.title}</b>
              <small>
                {shortTime(e.when)}
                {(e.actor || e.locator) !== e.title && " · " + (e.actor || e.locator)}
              </small>
              <span className="lc-passage">{e.quote}</span>
            </span>
            <ArrowRight size={15} />
          </button>
        ))}
      </div>
    </section>
  );
}
