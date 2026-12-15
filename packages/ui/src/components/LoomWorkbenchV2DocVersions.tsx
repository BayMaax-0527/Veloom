import type React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { diffLines } from "diff";
import * as Dialog from "@radix-ui/react-dialog";
import { Download, FileSearch, History, Maximize2, RotateCcw, X } from "lucide-react";
import type { CoreDocument, LibraryDocument, CoreRevision } from "../../../shared/src/LoomCoreTypes.js";
import { librarySensitive } from "../../../shared/src/LibraryAccess.js";
import { CoreExport } from "./CoreExport.js";
import { CoreEvidenceDialog, EvidenceList, shortTime } from "./LoomStarMapCanvas.js";
import { previewChange } from "./CoreOverview.js";
import { sameText, type DocumentText } from "./CoreDocumentMerge.js";
import { LoomLibraryReader, MemoryParagraph } from "./LoomLibraryReader.js";
import { selectedParagraph, type LoomCatalog, type OpenLoomItem } from "./LoomCatalog.js";
import { MarkdownEditor } from "./LazyMarkdownEditor.js";

function comparison(before: string, after: string) {
  const parts = diffLines(before + "\n", after + "\n", { timeout: 80 }) ?? [
    { value: before, removed: true, added: false },
    { value: after, added: true, removed: false },
  ];
  return (
    <div className="lc-diff" aria-label="版本差异">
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

export const AUTHOR_LABELS = { human: "本人编辑", decision: "本人拍板", model: "AI 归纳" };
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
  const [index, setIndex] = useState(() =>
    Math.max(0, entries.length - (entries.at(-1)?.editedPreview ? 1 : 2))
  );
  const preview = previewChange(entries, index);
  const entry = entries[index];
  const changes = useMemo(
    () => entry && comparison(versionText(entry), versionText(head)),
    [entry, head.title, head.body]
  );
  const section = useRef<HTMLElement>(null);
  useEffect(() => {
    section.current?.scrollIntoView({ block: "start" });
  }, []);
  return (
    <section className="lc-versions" ref={section}>
      <div className="lc-bar">
        <b>历史版本与当前内容</b>
        {!restore && (
          <button type="button" className="vl-modal-text-btn" onClick={onClose}>
            收起
          </button>
        )}
      </div>
      <select
        className="vl-settings-select"
        value={index}
        aria-label="选择历史版本"
        disabled={disabled}
        onChange={(e) => setIndex(Number(e.target.value))}
      >
        {entries.map((v, i) => (
          <option key={v.revision} value={i}>
            v{v.revision} · {AUTHOR_LABELS[v.author]} · {shortTime(v.createdAt)}
            {v.unresolvedDelivery ? " · 签发结果待核实" : ""} · {v.note}
          </option>
        ))}
      </select>
      {entry?.unresolvedDelivery && (
        <p className="lc-alert" role="status">
          当时的签发结果仍待核实，请以原邮箱或文件记录为准。旧签发已失效，不会重新执行。
        </p>
      )}
      <small>红色为旧内容，绿色为新增内容</small>
      {preview && (
        <div className="lc-history-preview">
          <h3>待审内容 · {preview.title}</h3>
          {!!preview.target && <small>{preview.target}</small>}
          <p className="lc-alert">历史预览可能含敏感信息，请核对外发范围</p>
          {preview.before !== undefined ? (
            <>
              <small>本次手改前后 · 仅供回看</small>
              {comparison(preview.before, preview.body)}
            </>
          ) : (
            <>
              <small>当时保存的版本 · 未保留修改前原稿</small>
              <div className="lc-draft">{preview.body}</div>
            </>
          )}
        </div>
      )}
      {entry &&
        (!sameText(entry, head) ? (
          <>
            <h3>{restore ? "文档正文" : "事项正文"} · 对比当前内容</h3>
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
                  恢复为新版本
                </button>
              </div>
            )}
          </>
        ) : (
          <p className="lc-secondary">{restore ? "文档标题和正文未变化" : "事项标题和正文未变化"}</p>
        ))}
      {!entry && <p className="lc-secondary">当前没有可读取的历史版本。</p>}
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
            placeholder="补充这篇记忆…"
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
                  aria-label="文档标题"
                  value={title}
                  maxLength={200}
                  placeholder="文档标题"
                  readOnly={resolving || restoring}
                  onChange={(e) => updateInput({ ...currentInput.current, title: e.target.value })}
                />
              ),
              actions: [
                ...(doc.evidence.length
                  ? [
                      {
                        id: "sources",
                        label: "文档来源",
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
                        label: "在脉络中查看",
                        icon: <Maximize2 size={15} />,
                        menuOnly: true,
                        onSelect: maximize,
                      },
                    ]
                  : []),
                {
                  id: "history",
                  label: "历史差异",
                  icon: <History size={15} />,
                  menuOnly: true,
                  disabled: !!conflict || restoring,
                  onSelect: () => void toggleHistory(),
                },
                {
                  id: "export-memory",
                  label: "导出 Markdown",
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
                      放弃本次输入
                    </button>
                  </div>
                )}
                {library.compactReview && <p className="lc-warn">正文较长，请在保留关键信息的前提下精简。</p>}
                {librarySensitive(library) && (
                  <p className="lc-alert">
                    <b>可能含敏感信息，请核对外发范围</b> {doc.risk}
                  </p>
                )}
                {doc.status !== "current" && (
                  <p className="lc-alert">
                    {doc.status === "history"
                      ? library.archivedAt
                        ? "备份于 " + shortTime(library.archivedAt) + "，仅供历史参考，未核对当前原件。"
                        : "历史记录，已不参与当前判断"
                      : "依据已变化，等待重新核对。"}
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
              <Dialog.Title className="vl-dialog-title">{history ? "历史差异" : "文档来源"}</Dialog.Title>
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="vl-settings-close"
                  disabled={restoring}
                  aria-label={history ? "关闭历史" : "关闭来源"}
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
