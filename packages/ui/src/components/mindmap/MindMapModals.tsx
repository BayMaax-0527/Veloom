import { formatAttachmentKindLabel } from "@veloom/shared/AttachmentTypes.js";
import type { MindMapDocument, MindMapRef } from "@veloom/shared/Mindmap.js";
import { isAbsoluteWorkspacePath, isPathWithinRoot } from "@veloom/shared/WorkspacePath.js";
import React from "react";
import { isImeComposing } from "../../app/ImeGuard.js";
import { useT } from "../../app/UseLocale.js";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../primitives/Dialog.js";
import {
  AttachmentKindIcon,
  type PickedAttachmentItem,
  WorkspaceAttachmentPicker,
} from "../WorkspaceAttachmentPicker.js";
import { getNodeFileRefs, type ModalDialog } from "./MindMapTypes.js";

export interface MindMapModalsProps {
  dialog: ModalDialog;
  dialogValue: string;
  dialogError: string;
  analysisScope: "map" | "branch";
  selectedCount: number;
  editing: boolean;
  doc: MindMapDocument;
  filePath: string;
  projectRoot: string | null;
  hasOpenLocalFile: boolean;
  onSetDialogValue: (v: string) => void;
  onSetAnalysisScope: (scope: "map" | "branch") => void;
  onClose: () => void;
  onToggleNodeFileRef: (nodeId: string, ref: MindMapRef) => void;
  onPickItems: (nodeId: string, items: PickedAttachmentItem[]) => void;
  onSubmitUrl: () => void;
  onOpenSingleRef: (ref: MindMapRef) => void;
  onManageFileRefs: (nodeId: string) => void;
  onSubmitAiPrompt: () => void;
}

export function MindMapModals(props: MindMapModalsProps) {
  const {
    dialog,
    dialogValue,
    dialogError,
    analysisScope,
    selectedCount,
    editing,
    doc,
    filePath,
    projectRoot,
    hasOpenLocalFile,
    onSetDialogValue,
    onSetAnalysisScope,
    onClose,
    onToggleNodeFileRef,
    onPickItems,
    onSubmitUrl,
    onOpenSingleRef,
    onManageFileRefs,
    onSubmitAiPrompt,
  } = props;

  const { t } = useT();
  if (!dialog) return null;

  if (dialog.kind === "filePath") {
    const targetNode = doc.nodes[dialog.nodeId];
    const mountedItems: PickedAttachmentItem[] = targetNode
      ? getNodeFileRefs(targetNode).map((ref) => ({
          kind: ref.kind === "loom_note" ? "loom_note" : "file",
          label: ref.label,
          target: ref.target,
          isExternal:
            ref.kind === "file" &&
            isAbsoluteWorkspacePath(ref.target) &&
            (!projectRoot || !isPathWithinRoot(ref.target, projectRoot, true)),
        }))
      : [];
    return (
      <WorkspaceAttachmentPicker
        open
        mode="manage"
        title={t("ms.mm.modal.attachTitle")}
        subtitle={t("ms.mm.modal.attachSubtitle")}
        projectRoot={projectRoot}
        excludeFilePath={filePath}
        mountedItems={mountedItems}
        onClose={onClose}
        onToggleItem={(item) =>
          onToggleNodeFileRef(dialog.nodeId, {
            kind: item.kind,
            label: item.label,
            target: item.target,
          })
        }
        onPickItems={(items) => onPickItems(dialog.nodeId, items)}
      />
    );
  }

  const modalTitle =
    dialog.kind === "url"
      ? t("ms.mm.insertWebLink")
      : dialog.kind === "fileView"
        ? t("ms.mm.modal.refsTitle")
        : dialog.kind === "keys"
          ? t("ms.mm.modal.shortcutsTitle")
          : dialog.kind === "aiRewrite"
            ? t("ms.mm.aiRewriteSelected")
            : t("ms.mm.modal.analysisTitle");

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        size={dialog.kind === "fileView" || dialog.kind === "keys" ? "md" : "sm"}
        aria-modal="true"
        aria-describedby={undefined}
        onEscapeKeyDown={(e) => {
          if (isImeComposing(e)) e.preventDefault();
        }}
      >
        <DialogHeader closeLabel={t("ms.common.close")}>
          <DialogTitle>{modalTitle}</DialogTitle>
        </DialogHeader>

        <DialogBody>
          <div className="mm-modal-body" style={{ padding: 0 }}>
            {dialog.kind === "url" && (
              <>
                <input
                  className="text-input mm-modal-input-full"
                  placeholder="https://..."
                  value={dialogValue}
                  autoFocus
                  onChange={(e) => onSetDialogValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === "Enter") onSubmitUrl();
                  }}
                />
                {dialogError && (
                  <div className="mm-modal-error" role="alert">
                    {dialogError}
                  </div>
                )}
              </>
            )}

            {dialog.kind === "fileView" && (
              <>
                <div className="mm-ref-view-title">{dialog.nodeName}</div>
                <div className="mm-ref-view-list">
                  {dialog.refs.map((ref) => {
                    const kindBadge =
                      ref.kind === "loom_note"
                        ? t("ms.mm.loomNoteBadge")
                        : formatAttachmentKindLabel(ref.target || ref.label);
                    return (
                      <div key={`${ref.kind}:${ref.target}`} className="mm-ref-view-item">
                        <AttachmentKindIcon nameOrPath={ref.target || ref.label} size={15} />
                        <div className="mm-ref-view-meta">
                          <div className="mm-ref-view-name-row">
                            <strong>{ref.label}</strong>
                            <span className="vl-att-kind-tag">{kindBadge}</span>
                          </div>
                          <code>{ref.target}</code>
                        </div>
                        <button
                          type="button"
                          className="btn-ghost mm-tool-btn"
                          onClick={() => onOpenSingleRef(ref)}
                        >
                          {ref.kind === "file" && hasOpenLocalFile
                            ? t("ms.common.open")
                            : t("ms.common.copy")}
                        </button>
                      </div>
                    );
                  })}
                </div>
              </>
            )}

            {dialog.kind === "keys" && (
              <dl className="mm-key-grid">
                {[
                  [t("ms.mm.key.dblClickNode"), t("ms.mm.key.dblClickNodeDesc")],
                  ["Tab / Enter", t("ms.mm.key.tabEnterDesc")],
                  ["F2 / Delete", t("ms.mm.key.f2DeleteDesc")],
                  [t("ms.mm.key.multiSelect"), t("ms.mm.key.multiSelectDesc")],
                  [t("ms.mm.key.clickEdgeFrame"), t("ms.mm.key.clickEdgeFrameDesc")],
                  [t("ms.mm.key.deleteEdgeFrame"), t("ms.mm.key.deleteEdgeFrameDesc")],
                  ["Cmd / Ctrl + Z / Shift+Z", t("ms.mm.key.undoRedoDesc")],
                  ["Cmd / Ctrl + S", t("ms.mm.key.saveDesc")],
                  [t("ms.mm.key.panZoom"), t("ms.mm.key.panZoomDesc")],
                ].map(([k, v]) => (
                  <React.Fragment key={k}>
                    <dt>{v}</dt>
                    <dd>{k}</dd>
                  </React.Fragment>
                ))}
              </dl>
            )}

            {dialog.kind === "analysis" && (
              <>
                <div style={{ display: "flex", gap: 6 }}>
                  <button
                    type="button"
                    className={analysisScope === "map" ? "btn-primary mm-tool-btn" : "btn-ghost mm-tool-btn"}
                    onClick={() => onSetAnalysisScope("map")}
                  >
                    {t("ms.mm.scopeFullMap")}
                  </button>
                  <button
                    type="button"
                    disabled={selectedCount === 0}
                    className={
                      analysisScope === "branch" ? "btn-primary mm-tool-btn" : "btn-ghost mm-tool-btn"
                    }
                    onClick={() => onSetAnalysisScope("branch")}
                  >
                    {t("ms.mm.scopeSelectedBranchCount", { count: selectedCount })}
                  </button>
                </div>
                <textarea
                  className="mm-note-textarea"
                  rows={4}
                  value={dialogValue}
                  autoFocus
                  onChange={(e) => onSetDialogValue(e.target.value)}
                />
              </>
            )}

            {dialog.kind === "aiRewrite" && (
              <>
                <div style={{ fontSize: "var(--vl-text-xs)", color: "var(--vl-muted)" }}>
                  {t("ms.mm.selectedNodesExcerpt", {
                    count: dialog.nodeIds.length,
                    excerpt: dialog.excerpt.slice(0, 120),
                  })}
                </div>
                <textarea
                  className="mm-note-textarea"
                  rows={3}
                  placeholder={t("ms.mm.aiRewritePlaceholder")}
                  value={dialogValue}
                  autoFocus
                  onChange={(e) => onSetDialogValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") onSubmitAiPrompt();
                  }}
                />
              </>
            )}
          </div>
        </DialogBody>

        <DialogFooter>
          {dialog.kind === "url" && (
            <>
              <button type="button" className="btn-ghost" onClick={onClose}>
                {t("ms.common.cancel")}
              </button>
              <button type="button" className="btn-primary" onClick={onSubmitUrl}>
                {t("ms.common.apply")}
              </button>
            </>
          )}
          {dialog.kind === "fileView" && (
            <>
              {editing && (
                <button type="button" className="btn-ghost" onClick={() => onManageFileRefs(dialog.nodeId)}>
                  {t("ms.mm.manageRefs")}
                </button>
              )}
              <button type="button" className="btn-primary" onClick={onClose}>
                {t("ms.common.done")}
              </button>
            </>
          )}
          {dialog.kind === "keys" && (
            <button type="button" className="btn-primary" onClick={onClose}>
              {t("ms.common.done")}
            </button>
          )}
          {(dialog.kind === "analysis" || dialog.kind === "aiRewrite") && (
            <>
              <button type="button" className="btn-ghost" onClick={onClose}>
                {t("ms.common.cancel")}
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={!dialogValue.trim()}
                onClick={onSubmitAiPrompt}
              >
                {t("ms.mm.sendToAi")}
              </button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
