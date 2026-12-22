import { GitFork, Pencil, Trash2 } from "lucide-react";
import type { MindMapDocument } from "../../../../shared/src/Mindmap.js";
import { useT } from "../../app/UseLocale.js";
import {
  getNodeFileRefs,
  MINDMAP_LAYOUT_LABEL_KEYS,
  type InteractionMode,
  type RelationSelection,
} from "./MindMapTypes.js";

export function MindMapRecoveryAndModeBanners({
  hasRecoveryCandidate,
  recoveryError,
  mode,
  selectedCount,
  onRestoreRecovery,
  onForgetRecovery,
  onAddFrameForSelected,
  onCancelMode,
}: {
  hasRecoveryCandidate: boolean;
  recoveryError: boolean;
  mode: InteractionMode;
  selectedCount: number;
  onRestoreRecovery: () => void;
  onForgetRecovery: () => void;
  onAddFrameForSelected: () => void;
  onCancelMode: () => void;
}) {
  const { t } = useT();
  return (
    <>
      {hasRecoveryCandidate && (
        <div className="vl-draft-recovery-banner">
          <span>{t("ms.mm.recoveryDetected")}</span>
          <button type="button" className="btn-primary mm-tool-btn" onClick={onRestoreRecovery}>
            {t("ms.mm.restoreDraft")}
          </button>
          <button type="button" className="btn-ghost mm-tool-btn" onClick={onForgetRecovery}>
            {t("ms.common.ignore")}
          </button>
        </div>
      )}
      {recoveryError && (
        <div role="alert" className="disk-conflict-banner">
          {t("ms.mm.recoveryQuotaError")}
        </div>
      )}
      {mode && (
        <div className="mm-mode-banner">
          <span>
            {mode.kind === "link"
              ? t("ms.mm.linkModeBanner")
              : t("ms.mm.frameModeBanner", { count: selectedCount })}
          </span>
          <div style={{ display: "flex", gap: 6 }}>
            {mode.kind === "frame" && (
              <button
                type="button"
                className="btn-primary mm-tool-btn"
                disabled={selectedCount < 2}
                onClick={onAddFrameForSelected}
              >
                {t("ms.mm.addFrame")}
              </button>
            )}
            <button type="button" className="btn-ghost mm-tool-btn" onClick={onCancelMode}>
              {t("ms.common.cancel")}
            </button>
          </div>
        </div>
      )}
    </>
  );
}

export function MindMapRelationBanner({
  relation,
  onEditCaption,
  onRemoveRelation,
  onClose,
}: {
  relation: RelationSelection;
  onEditCaption: () => void;
  onRemoveRelation: () => void;
  onClose: () => void;
}) {
  const { t } = useT();
  const kindLabel =
    relation.kind === "frame"
      ? t("ms.mm.frameGroup")
      : relation.kind === "link"
        ? t("ms.mm.crossLink")
        : t("ms.mm.branchWire");
  return (
    <div className="mm-mode-banner mm-relation-tools">
      <span>{t("ms.mm.selectedRelation", { kind: kindLabel })}</span>
      <div style={{ display: "flex", gap: 6 }}>
        <button type="button" className="btn-ghost mm-tool-btn" onClick={onEditCaption}>
          <Pencil size={11} />
          <span>{t("ms.mm.editLabel")}</span>
        </button>
        {relation.kind !== "branch" && (
          <button type="button" className="btn-ghost mm-tool-btn" onClick={onRemoveRelation}>
            <Trash2 size={11} />
            <span>{t("ms.common.delete")}</span>
          </button>
        )}
        <button type="button" className="btn-ghost mm-tool-btn" onClick={onClose}>
          {t("ms.common.close")}
        </button>
      </div>
    </div>
  );
}

export function MindMapStatusBar({
  doc,
  notice,
  editing = false,
  dirty = false,
  saving = false,
  inlineDraft = false,
}: {
  doc: MindMapDocument;
  notice: string | null;
  editing?: boolean;
  dirty?: boolean;
  saving?: boolean;
  inlineDraft?: boolean;
}) {
  const { t } = useT();
  const currentLayoutName = MINDMAP_LAYOUT_LABEL_KEYS[doc.layout]
    ? t(MINDMAP_LAYOUT_LABEL_KEYS[doc.layout])
    : t("ms.mm.layout.mind");
  const allNodesList = Object.values(doc.nodes);
  const nodeCount = allNodesList.length;
  const imageNodeCount = allNodesList.filter((n) => Boolean(n.image)).length;
  const attachedRefCount = allNodesList.reduce((acc, n) => acc + getNodeFileRefs(n).length, 0);
  const statusLabel = inlineDraft
    ? t("ms.mm.statusInlineDraft")
    : saving
      ? t("ms.mm.saving")
      : dirty
        ? t("ms.mm.statusPendingAutosave")
        : editing
          ? t("ms.mm.statusAutosaved")
          : t("ms.mm.statusReadOnly");

  const summaryParts = [
    currentLayoutName,
    t("ms.mm.nodeCount", { count: nodeCount }),
    ...(doc.links.length > 0 ? [t("ms.mm.linkCount", { count: doc.links.length })] : []),
    ...(doc.frames.length > 0 ? [t("ms.mm.frameCount", { count: doc.frames.length })] : []),
    ...(imageNodeCount > 0 ? [t("ms.mm.imageCount", { count: imageNodeCount })] : []),
    ...(attachedRefCount > 0 ? [t("ms.mm.refCount", { count: attachedRefCount })] : []),
  ];

  return (
    <footer className="mm-statusbar editor-map-status">
      <div className="mm-status-left">
        <GitFork size={12} />
        <span className="mm-status-summary">{summaryParts.join(" · ")}</span>
        {notice && <span className="mm-status-notice">{notice}</span>}
      </div>
      <span className="mm-status-right">{statusLabel}</span>
    </footer>
  );
}
