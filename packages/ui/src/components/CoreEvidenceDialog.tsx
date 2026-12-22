import { formatLocaleDateTime } from "@veloom/shared/I18n.js";
import * as Dialog from "@radix-ui/react-dialog";
import type { CoreDocument, CoreLink, CoreProposal, EvidenceView } from "@veloom/shared/LoomCoreTypes";
import { ArrowRight, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { getVeloomClient } from "../services/VeloomClient.js";

export const relationLabel: Record<CoreLink["relation"], string> = {
  support: "印证",
  detail: "补充",
  conflict: "口径不同",
  revision: "后续变化",
  correction: "原值纠正",
  dependency: "依赖",
  sequence: "不同节点",
};

export const kindLabel: Record<CoreProposal["kind"], string> = {
  decision: "需要拍板",
  draft: "回复草稿",
  document: "文稿待审",
  patch: "修改预览",
  todo: "本人处理",
  plan: "建议方案",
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
    : "尚未读取";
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
          if (active) setError(formatIpcError(e, "原件已变化"));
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
              <button type="button" aria-label="关闭原件" className="vl-settings-close">
                <X size={16} />
              </button>
            </Dialog.Close>
          </div>
          <div className="lc-secondary">
            {evidence.actor && evidence.actor + " · "}
            {shortTime(evidence.when)} · 已读版本 {evidence.version.slice(0, 8)}
          </div>
          <small>{evidence.positions.join(" · ")}</small>
          <div className="lc-scroll lc-source">
            {error ? (
              <p role="alert">{error}</p>
            ) : !result ? (
              "正在定位…"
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
        {library ? "文档依据" : "判断依据"}{" "}
        <small>
          {doc.evidence.length} 条
          {passages.length !== doc.evidence.length && " · " + passages.length + " 段原文"}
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
                  {i ? "、" : ""}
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
