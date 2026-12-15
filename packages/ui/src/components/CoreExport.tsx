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
import { dismissFloatingToast, useFloatingToast } from "./FloatingToast.js";

const message: Record<ExportIssue, string> = {
  changed: "文档或权限有变化，请刷新后重选",
  unavailable: "未能核对已保存的内容",
  credentials: "可能含访问凭据，请检查标题和正文",
  destination: "写入失败，请核对文件夹和可用空间",
  unverified: "无法核实写入结果，请检查文件夹中是否有不完整的副本",
};

type Report = Extract<ExportResult, { canceled: false }>;
const risky = (doc: CoreDocument) => !!doc.risk || doc.domain === "personal";
const reference = ({ id, revision }: CoreDocument): ExportSelection => ({ id, revision });

function Results({ result, documents }: { result: Report; documents: CoreDocument[] }) {
  const count = result.items.filter((i) => i.status === "written").length;
  const titles = new Map(documents.map((d) => [d.id, d.title]));
  return (
    <>
      <Dialog.Description asChild>
        <div role="status" className="lc-export-summary">
          <b>
            已导出 {count} 篇
            {count !== result.items.length && "，另有 " + (result.items.length - count) + " 篇未完成"}
          </b>
          <small>{result.folder}</small>
        </div>
      </Dialog.Description>
      <div className="lc-export-list" aria-label="逐篇导出结果">
        {result.items.map((item, i) => (
          <div className="lc-export-file" key={item.id}>
            {item.status === "written" ? (
              <Check size={16} aria-label="已导出" />
            ) : (
              <AlertTriangle size={16} aria-label="未完成" />
            )}
            <span>
              {item.file || (item.proposal ? "待审内容" : titles.get(item.id)) || "第 " + (i + 1) + " 篇"}
              {item.status === "failed" && <small className="lc-warn">{message[item.issue]}</small>}
            </span>
          </div>
        ))}
      </div>
      <div className="vl-dialog-footer lc-footer">
        <Dialog.Close asChild>
          <button type="button" className="vl-modal-pill-btn is-primary lc-primary">
            完成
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
  contextLabel?: "判断";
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
      ? "导出方案"
      : "导出文稿"
    : "导出" + (contextLabel ?? "");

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
        note.current = toast.success(proposal ? "已另存 Markdown 副本，仍待审阅" : "已导出 Markdown 副本");
      } else {
        setReport(result);
        setOpen(true);
      }
    } catch (e) {
      const warning = formatIpcError(e, "未能导出，请核对文档和文件夹");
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
          title={
            proposal ? "将已保存的预览另存为 Markdown 副本，不会发送或标记完成" : "导出已保存的 Markdown 副本"
          }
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
              <Dialog.Title className="vl-dialog-title">{report ? "导出结果" : "导出 Markdown"}</Dialog.Title>
              <Dialog.Close asChild>
                <button type="button" className="vl-settings-close" aria-label="关闭导出" disabled={busy}>
                  <X size={17} />
                </button>
              </Dialog.Close>
            </div>
            {report ? (
              <Results result={report} documents={visible} />
            ) : (
              <>
                <Dialog.Description className="vl-dialog-desc">
                  每篇另存为一个文件，仅含已保存的标题和正文。外部修改不会同步回脉络。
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
                    全选
                  </label>
                  <small aria-live="polite">
                    已选 {checked.length} / {visible.length} 篇
                  </small>
                </div>
                <div className="lc-export-list" aria-label="可导出文档">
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
                            {d.domain === "personal" ? "个人文档" : "可能含敏感信息"}
                          </small>
                        )}
                      </span>
                    </label>
                  ))}
                </div>
                {!!sensitive && (
                  <div className="lc-alert">
                    <AlertTriangle size={15} />
                    <span>所选 {sensitive} 篇可能包含敏感信息，请核对文件夹的共享权限。</span>
                  </div>
                )}
                {changed && (
                  <small role="status" className="lc-warn">
                    部分文档或权限已变化，已取消勾选对应项。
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
                      取消
                    </button>
                  </Dialog.Close>
                  <button
                    className="vl-modal-pill-btn is-primary lc-primary"
                    type="button"
                    disabled={busy || disabled || !checked.length}
                    onClick={() => void start(checked)}
                  >
                    {busy ? "正在导出…" : "选择文件夹"}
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
