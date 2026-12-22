import type { I18nKey } from "@veloom/shared/I18n.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import type React from "react";
import { useLayoutEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { AlertTriangle, Check, Download, LoaderCircle, X } from "lucide-react";
import type { CoreDocument, CoreProposal } from "../../../shared/src/LoomCoreTypes.js";
import {
  exportableDocuments,
  exportableProposal,
  type ExportIssue,
  type ExportResult,
  type ExportSelection,
} from "../../../shared/src/LoomExport.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { dismissFloatingToast, useFloatingToast } from "./FloatingToast.js";

const issueKeys: Record<ExportIssue, I18nKey> = {
  changed: "cc.export.issue.changed",
  unavailable: "cc.export.issue.unavailable",
  credentials: "cc.export.issue.credentials",
  destination: "cc.export.issue.destination",
  unverified: "cc.export.issue.unverified",
};

type Report = Extract<ExportResult, { canceled: false }>;
const risky = (doc: CoreDocument) => !!doc.risk || doc.domain === "personal";
const reference = ({ id, revision }: CoreDocument): ExportSelection => ({ id, revision });

function Results({ result, documents }: { result: Report; documents: CoreDocument[] }) {
  const { t } = useT();
  const count = result.items.filter((i) => i.status === "written").length;
  const titles = new Map(documents.map((d) => [d.id, d.title]));
  return (
    <>
      <Dialog.Description asChild>
        <div role="status" className="lc-export-summary">
          <b>
            {t("cc.export.exportedCount", { count })}
            {count !== result.items.length &&
              t("cc.export.unfinishedSuffix", { count: result.items.length - count })}
          </b>
          <small>{result.folder}</small>
        </div>
      </Dialog.Description>
      <div className="lc-export-list" aria-label={t("cc.export.listAria")}>
        {result.items.map((item, i) => (
          <div className="lc-export-file" key={item.id}>
            {item.status === "written" ? (
              <Check size={16} aria-label={t("cc.export.statusWritten")} />
            ) : (
              <AlertTriangle size={16} aria-label={t("cc.export.statusFailed")} />
            )}
            <span>
              {item.file ||
                (item.proposal ? t("cc.export.pendingReview") : titles.get(item.id)) ||
                t("cc.export.nthDoc", { index: i + 1 })}
              {item.status === "failed" && <small className="lc-warn">{t(issueKeys[item.issue])}</small>}
            </span>
          </div>
        ))}
      </div>
      <div className="vl-dialog-footer lc-footer">
        <Dialog.Close asChild>
          <button type="button" className="vl-modal-pill-btn is-primary lc-primary">
            {t("cc.common.done")}
          </button>
        </Dialog.Close>
      </div>
    </>
  );
}

type Props = {
  renderTrigger?: (open: () => void, disabled: boolean) => React.ReactNode;
  documents: CoreDocument[];
  proposal?: CoreProposal;
  disabled?: boolean;
  toolbar?: boolean;
  contextLabel?: string;
};

/** A card can select only its own saved, visible proposal. Never fall back to the parent matter. */
export function CoreExport(props: Props) {
  const { documents, proposal, disabled } = props;
  if ("proposal" in props) {
    if (!proposal || documents.length !== 1) return null;
    const p = exportableProposal(documents[0], proposal.id);
    if (
      !p ||
      p.kind !== proposal.kind ||
      p.state !== proposal.state ||
      p.title !== proposal.title ||
      p.body !== proposal.body ||
      p.target !== proposal.target ||
      p.targetRef !== proposal.targetRef
    )
      return null;
  }
  return (
    <ExportButton
      key={proposal ? "preview:" + proposal.id : "documents"}
      renderTrigger={props.renderTrigger}
      documents={documents}
      proposal={proposal}
      disabled={disabled}
      toolbar={props.toolbar}
      contextLabel={props.contextLabel}
    />
  );
}

/** The list and detail pane share this entry. Checkmarks never migrate to a newer revision. */
function ExportButton({
  documents,
  proposal,
  disabled = false,
  toolbar,
  contextLabel,
  renderTrigger,
}: Props) {
  const { t } = useT();
  const visible = Array.from(exportableDocuments(documents).values());
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState(new Map<string, number>());
  const [changed, setChanged] = useState(false);
  const [report, setReport] = useState<Report>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const sending = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const toast = useFloatingToast();
  const note = useRef<number | null>(null);
  const checked = visible.filter((d) => selected.get(d.id) === d.revision);
  useLayoutEffect(() => {
    if (selected.size === checked.length) return;
    setChanged(true);
    setSelected(new Map(checked.map((d) => [d.id, d.revision])));
  }, [checked, selected]);
  const all = !!visible.length && checked.length === visible.length;
  const sensitive = checked.filter(risky).length;
  const label = proposal
    ? proposal.kind === "plan"
      ? t("cc.export.exportPlan")
      : t("cc.export.exportDoc")
    : contextLabel
      ? t("cc.export.exportJudgment")
      : t("cc.export.export");

  function close() {
    if (sending.current) return;
    setOpen(false);
    setSelected(new Map());
    setChanged(false);
    setReport(undefined);
    setError("");
  }

  async function start(items: CoreDocument[]) {
    if (disabled || !items.length || sending.current) return;
    sending.current = true;
    setBusy(true);
    setError("");
    try {
      const documents = proposal ? [{ ...reference(items[0]), proposal: proposal.id }] : items.map(reference);
      const result = await getVeloomClient().loom2.core.exportDocuments({ documents });
      if (result.canceled) return;
      if (!open && result.items.length === 1 && result.items[0].status === "written") {
        note.current = toast.success(
          proposal ? t("cc.export.savedPreviewCopy") : t("cc.export.exportedCopy")
        );
      } else {
        setReport(result);
        setOpen(true);
      }
    } catch (e) {
      const warning = formatIpcError(e, t("cc.export.failedFallback"));
      if (open) setError(warning);
      else note.current = toast.error(warning);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  function choose() {
    if (!visible.length || disabled || busy) return;
    if (note.current !== null) dismissFloatingToast(note.current);
    note.current = null;
    if (visible.length === 1) void start(visible);
    else setOpen(true);
  }

  return (
    <>
      {renderTrigger ? (
        renderTrigger(choose, !visible.length || disabled || busy)
      ) : (
        <button
          ref={trigger}
          type="button"
          disabled={!visible.length || disabled || busy}
          title={proposal ? t("cc.export.tooltipProposal") : t("cc.export.tooltipDoc")}
          aria-label={label + " Markdown"}
          className={
            "lc-export-button " + (toolbar ? "vl-capsule-pill vl-capsule-neutral" : "vl-modal-pill-btn")
          }
          onClick={choose}
        >
          {busy ? <LoaderCircle className="lc-rotate" size={14} /> : <Download size={14} />}
          {label}
        </button>
      )}
      <Dialog.Root
        open={open}
        onOpenChange={(next) => {
          if (!next) close();
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content
            className="vl-dialog-content lc lc-modal lc-export"
            onCloseAutoFocus={(event) => {
              if (trigger.current) {
                event.preventDefault();
                trigger.current.focus();
              }
            }}
          >
            <div className="lc-bar lc-modal-head">
              <Dialog.Title className="vl-dialog-title">
                {report ? t("cc.export.resultTitle") : t("cc.export.dialogTitle")}
              </Dialog.Title>
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="vl-settings-close"
                  aria-label={t("cc.export.closeAria")}
                  disabled={busy}
                >
                  <X size={17} />
                </button>
              </Dialog.Close>
            </div>
            {report ? (
              <Results result={report} documents={visible} />
            ) : (
              <>
                <Dialog.Description className="vl-dialog-desc">
                  {t("cc.export.dialogDesc")}
                </Dialog.Description>
                <div className="lc-bar lc-export-count">
                  <label>
                    <input
                      type="checkbox"
                      disabled={busy || !visible.length}
                      checked={all}
                      ref={(el) => {
                        if (el) el.indeterminate = !!checked.length && !all;
                      }}
                      onChange={(e) => {
                        setChanged(false);
                        setSelected(
                          e.target.checked ? new Map(visible.map((d) => [d.id, d.revision])) : new Map()
                        );
                      }}
                    />
                    {t("cc.export.selectAll")}
                  </label>
                  <small aria-live="polite">
                    {t("cc.export.selectedCount", { selected: checked.length, total: visible.length })}
                  </small>
                </div>
                <div className="lc-export-list" aria-label={t("cc.export.exportableAria")}>
                  {visible.map((d) => (
                    <label key={d.id}>
                      <input
                        type="checkbox"
                        checked={selected.get(d.id) === d.revision}
                        disabled={busy}
                        onChange={(e) => {
                          const next = new Map(checked.map((item) => [item.id, item.revision]));
                          if (e.target.checked) next.set(d.id, d.revision);
                          else next.delete(d.id);
                          setChanged(false);
                          setSelected(next);
                        }}
                      />
                      <span>
                        {d.title}
                        {risky(d) && (
                          <small className="lc-warn">
                            {d.domain === "personal"
                              ? t("cc.export.personalDoc")
                              : t("cc.common.sensitiveBadge")}
                          </small>
                        )}
                      </span>
                    </label>
                  ))}
                </div>
                {!!sensitive && (
                  <div className="lc-alert">
                    <AlertTriangle size={15} />
                    <span>{t("cc.export.sensitiveWarning", { count: sensitive })}</span>
                  </div>
                )}
                {changed && (
                  <small role="status" className="lc-warn">
                    {t("cc.export.changedNotice")}
                  </small>
                )}
                {error && (
                  <div role="alert" className="lc-alert">
                    {error}
                  </div>
                )}
                <div className="vl-dialog-footer lc-footer">
                  <Dialog.Close asChild>
                    <button type="button" className="vl-modal-text-btn" disabled={busy}>
                      {t("cc.common.cancel")}
                    </button>
                  </Dialog.Close>
                  <button
                    className="vl-modal-pill-btn is-primary lc-primary"
                    type="button"
                    disabled={busy || disabled || !checked.length}
                    onClick={() => void start(checked)}
                  >
                    {busy ? t("cc.export.exporting") : t("cc.export.chooseFolder")}
                  </button>
                </div>
              </>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
