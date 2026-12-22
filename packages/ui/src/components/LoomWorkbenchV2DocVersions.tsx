import * as Dialog from "@radix-ui/react-dialog";
import { t as translate } from "@veloom/shared/I18n.js";
import { diffLines } from "diff";
import { Download, FileSearch, History, Maximize2, RotateCcw, X } from "lucide-react";
import type React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { librarySensitive } from "../../../shared/src/LibraryAccess.js";
import type { CoreDocument, CoreRevision, LibraryDocument } from "../../../shared/src/LoomCoreTypes.js";
import { useT } from "../app/UseLocale.js";
import { CoreExport } from "./CoreExport.js";
import { CoreEvidenceDialog, EvidenceList, shortTime } from "./LoomStarMapCanvas.js";
import { previewChange } from "./CoreOverview.js";
import { sameText, type DocumentText } from "./CoreDocumentMerge.js";
import { LoomLibraryReader, MemoryParagraph } from "./LoomLibraryReader.js";
import { selectedParagraph, type LoomCatalog, type OpenLoomItem } from "./LoomCatalog.js";
import { MarkdownEditor } from "./LazyMarkdownEditor.js";

function comparison(before: string, after: string, diffAria = translate("lc.ver.diffAria")) {
  const parts = diffLines(before + "\n", after + "\n", { timeout: 80 }) ?? [
    { value: before, removed: true, added: false },
    { value: after, added: true, removed: false },
  ];
  return (
    <div className="lc-diff" aria-label={diffAria}>
      {parts.map((part, i) => {
        if (part.added)
          return (
            <ins key={i} className="tl-diff-line is-add lc-add">
              {part.value}
            </ins>
          );
        if (part.removed)
          return (
            <del key={i} className="tl-diff-line is-del lc-del">
              {part.value}
            </del>
          );
        return <span key={i}>{part.value}</span>;
      })}
    </div>
  );
}

export const AUTHOR_LABELS = {
  get human() {
    return translate("lc.ver.author.human");
  },
  get decision() {
    return translate("lc.ver.author.decision");
  },
  get model() {
    return translate("lc.ver.author.model");
  },
};
const versionText = (v: Pick<CoreRevision, "title" | "body">) => v.title + "\n\n" + v.body;
export function Versions({
  entries,
  head,
  onClose,
  restore,
  disabled,
}: {
  entries: CoreRevision[];
  head: Pick<CoreRevision, "body" | "title">;
  onClose(): void;
  restore?(entry: CoreRevision): void;
  disabled?: boolean;
}) {
  const { t } = useT();
  const [index, setIndex] = useState(() =>
    Math.max(0, entries.length - (entries.at(-1)?.editedPreview ? 1 : 2))
  );
  const preview = previewChange(entries, index);
  const entry = entries[index];
  const changes = useMemo(
    () => entry && comparison(versionText(entry), versionText(head), t("lc.ver.diffAria")),
    [entry, head.title, head.body, t]
  );
  const section = useRef<HTMLElement>(null);
  useEffect(() => {
    section.current?.scrollIntoView({ block: "start" });
  }, []);
  return (
    <section className="lc-versions" ref={section}>
      <div className="lc-bar">
        <b>{t("lc.ver.heading")}</b>
        {!restore && (
          <button type="button" className="vl-modal-text-btn" onClick={onClose}>
            {t("common.collapse")}
          </button>
        )}
      </div>
      <select
        className="vl-settings-select"
        value={index}
        aria-label={t("lc.ver.selectAria")}
        disabled={disabled}
        onChange={(e) => setIndex(Number(e.target.value))}
      >
        {entries.map((v, i) => (
          <option key={v.revision} value={i}>
            v{v.revision} · {AUTHOR_LABELS[v.author]} · {shortTime(v.createdAt)}
            {v.unresolvedDelivery ? t("lc.ver.unresolvedSuffix") : ""} · {v.note}
          </option>
        ))}
      </select>
      {entry?.unresolvedDelivery && (
        <p className="lc-alert" role="status">
          {t("lc.ver.unresolvedAlert")}
        </p>
      )}
      <small>{t("lc.ver.legend")}</small>
      {preview && (
        <div className="lc-history-preview">
          <h3>{t("lc.ver.pendingPreview", { title: preview.title })}</h3>
          {!!preview.target && <small>{preview.target}</small>}
          <p className="lc-alert">{t("lc.ver.sensitivePreview")}</p>
          {preview.before !== undefined ? (
            <>
              <small>{t("lc.ver.manualBeforeAfter")}</small>
              {comparison(preview.before, preview.body)}
            </>
          ) : (
            <>
              <small>{t("lc.ver.savedNoBefore")}</small>
              <div className="lc-draft">{preview.body}</div>
            </>
          )}
        </div>
      )}
      {entry &&
        (!sameText(entry, head) ? (
          <>
            <h3>{restore ? t("lc.ver.docBodyCompare") : t("lc.ver.matterBodyCompare")}</h3>
            {changes}
            {restore && (
              <div className="lc-footer">
                <button
                  type="button"
                  className="vl-modal-pill-btn"
                  disabled={disabled}
                  onClick={() => restore(entry)}
                >
                  <RotateCcw size={14} />
                  {t("lc.ver.restoreAsNew")}
                </button>
              </div>
            )}
          </>
        ) : (
          <p className="lc-secondary">{restore ? t("lc.ver.docUnchanged") : t("lc.ver.matterUnchanged")}</p>
        ))}
      {!entry && <p className="lc-secondary">{t("lc.ver.none")}</p>}
    </section>
  );
}

export function LoomLibraryDocArticle({
  panel,
  doc,
  head,
  library,
  readyLibrary,
  catalog,
  onOpen,
  highlight,
  highlightSeq,
  compact,
  navigation,
  maximize,
  title,
  body,
  dirty,
  saving,
  resolving,
  restoring,
  busy,
  error,
  conflict,
  conflictPanel,
  sources,
  setSources,
  history,
  setHistory,
  selected,
  inspectTrigger,
  setInspecting,
  inspect,
  currentInput,
  updateInput,
  flushNow,
  toggleHistory,
  restore,
  discardInput,
  deliveryPanel,
}: {
  panel: React.RefObject<HTMLElement | null>;
  doc: CoreDocument;
  head: CoreRevision;
  library: LibraryDocument;
  readyLibrary: LibraryDocument | undefined;
  catalog: LoomCatalog | undefined;
  onOpen: OpenLoomItem | undefined;
  highlight: string | null | undefined;
  highlightSeq: number | undefined;
  compact: boolean | undefined;
  navigation: React.ReactNode;
  maximize: (() => void) | undefined;
  title: string;
  body: string;
  dirty: boolean;
  saving: boolean;
  resolving: boolean;
  restoring: boolean;
  busy: boolean | undefined;
  error: string;
  conflict: DocumentText | undefined;
  conflictPanel: React.ReactNode;
  sources: boolean;
  setSources: (next: boolean) => void;
  history: CoreRevision[] | null;
  setHistory: (next: CoreRevision[] | null) => void;
  selected: CoreDocument["evidence"][number] | undefined;
  inspectTrigger: React.RefObject<HTMLElement | undefined>;
  setInspecting: (next: string | undefined) => void;
  inspect: (id: string) => void;
  currentInput: React.RefObject<{ title: string; body: string }>;
  updateInput: (text: DocumentText) => void;
  flushNow: () => Promise<boolean>;
  toggleHistory: () => Promise<void>;
  restore: (entry: CoreRevision) => Promise<void>;
  discardInput: () => Promise<void>;
  deliveryPanel?: React.ReactNode;
}) {
  const { t } = useT();
  const hit = readyLibrary && selectedParagraph(readyLibrary, highlight);
  const selection =
    hit && readyLibrary && !dirty && readyLibrary.paragraphs.map((p) => p.text).join("\n\n") === body
      ? {
          offset: readyLibrary.paragraphs
            .slice(0, readyLibrary.paragraphs.indexOf(hit))
            .reduce((n, p) => n + p.text.length + 2, 0),
          length: hit.text.length,
          key: highlight + ":" + highlightSeq,
        }
      : undefined;
  return (
    <article className="lc-document" ref={panel}>
      <CoreExport
        documents={[{ ...doc, ...head }]}
        disabled={dirty || saving || !!busy || restoring}
        renderTrigger={(exportSaved, disabled) => (
          <MarkdownEditor
            compact={compact}
            value={body}
            documentTitle={title}
            placeholder={t("lc.ver.placeholder")}
            managed={{
              id: doc.id,
              navigation,
              selection,
              dirty,
              saving: saving || resolving || restoring,
              change: (next) => updateInput({ ...currentInput.current, body: next }),
              flush: flushNow,
              titleInput: (
                <input
                  className="vl-capsule-pill vl-capsule-identity lc-title-input"
                  aria-label={t("lc.ver.docTitle")}
                  value={title}
                  maxLength={200}
                  placeholder={t("lc.ver.docTitle")}
                  readOnly={resolving || restoring}
                  onChange={(e) => updateInput({ ...currentInput.current, title: e.target.value })}
                />
              ),
              actions: [
                ...(doc.evidence.length
                  ? [
                      {
                        id: "sources",
                        label: t("lc.ver.docSources"),
                        icon: <FileSearch size={15} />,
                        priority: 1,
                        disabled: dirty || !readyLibrary,
                        onSelect: () => setSources(true),
                      },
                    ]
                  : []),
                ...(maximize
                  ? [
                      {
                        id: "maximize",
                        label: t("lc.ver.openInLoom"),
                        icon: <Maximize2 size={15} />,
                        menuOnly: true,
                        onSelect: maximize,
                      },
                    ]
                  : []),
                {
                  id: "history",
                  label: t("lc.historyDiff"),
                  icon: <History size={15} />,
                  menuOnly: true,
                  disabled: !!conflict || restoring,
                  onSelect: () => void toggleHistory(),
                },
                {
                  id: "export-memory",
                  label: t("lc.ver.exportMd"),
                  icon: <Download size={15} />,
                  menuOnly: true,
                  disabled,
                  onSelect: exportSaved,
                },
              ],
              preview: (text) => (
                <div className="vl-markdown lc-document-text">
                  <h1>{title}</h1>
                  {readyLibrary && text === readyLibrary.body && catalog && onOpen ? (
                    <LoomLibraryReader
                      key={highlightSeq}
                      doc={readyLibrary}
                      catalog={catalog}
                      open={onOpen}
                      target={highlight}
                      inspect={inspect}
                    />
                  ) : (
                    <MemoryParagraph text={text} />
                  )}
                </div>
              ),
            }}
            headerBanner={
              <>
                {deliveryPanel}
                {error && (
                  <div role="alert" className="lc-alert">
                    {error}
                  </div>
                )}
                {conflict && (
                  <div className="lc-document-conflict">
                    {conflictPanel}
                    <button
                      type="button"
                      className="vl-modal-pill-btn"
                      onClick={discardInput}
                      disabled={saving || resolving}
                    >
                      {t("lc.discardInput")}
                    </button>
                  </div>
                )}
                {library.compactReview && <p className="lc-warn">{t("lc.ver.compactWarn")}</p>}
                {librarySensitive(library) && (
                  <p className="lc-alert">
                    <b>{t("lc.sensitiveOutbound")}</b> {doc.risk}
                  </p>
                )}
                {doc.status !== "current" && (
                  <p className="lc-alert">
                    {doc.status === "history"
                      ? library.archivedAt
                        ? t("lc.ver.archivedBackup", { time: shortTime(library.archivedAt) })
                        : t("lc.noUnresolvedHistory")
                      : t("lc.ver.evidenceChanged")}
                  </p>
                )}
              </>
            }
          />
        )}
      />
      <Dialog.Root
        open={sources || !!history}
        onOpenChange={(next) => {
          if (!next && !restoring) {
            setSources(false);
            setHistory(null);
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay lc-sheet-overlay" />
          <Dialog.Content className="lc vl-dialog-content lc-reading-sheet" aria-describedby={undefined}>
            <header className="lc-bar">
              <Dialog.Title className="vl-dialog-title">
                {history ? t("lc.historyDiff") : t("lc.ver.docSources")}
              </Dialog.Title>
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="vl-settings-close"
                  disabled={restoring}
                  aria-label={history ? t("lc.ver.closeHistory") : t("lc.ver.closeSources")}
                >
                  <X size={16} />
                </button>
              </Dialog.Close>
            </header>
            <div className="lc-scroll lc-reading-sources">
              {history ? (
                <Versions
                  entries={history}
                  head={{ title, body }}
                  onClose={() => setHistory(null)}
                  restore={restore}
                  disabled={restoring || dirty || !!busy || !readyLibrary}
                />
              ) : (
                <EvidenceList doc={doc} library open={(e) => inspect(e.id)} />
              )}
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      {selected && (
        <CoreEvidenceDialog
          doc={doc}
          evidence={selected}
          returnFocus={inspectTrigger.current}
          close={() => setInspecting(undefined)}
        />
      )}
    </article>
  );
}
