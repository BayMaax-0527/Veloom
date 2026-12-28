import { CopyPlus, LayoutGrid, List, Plus, Redo2, Search, StickyNote, Trash2, Undo2 } from "lucide-react";
import { useT } from "../app/UseLocale.js";
import { EditorToolStrip } from "./EditorTools.js";

const PPT_TOOL_PRIORITY = [
  "undo",
  "redo",
  "find",
  "add-slide",
  "dup-slide",
  "del-slide",
  "surface",
  "notes",
] as const;

export interface PptEditToolbarProps {
  canUndo: boolean;
  canRedo: boolean;
  hasCurrentSlide: boolean;
  canDeleteSlide: boolean;
  saving: boolean;
  findOpen: boolean;
  editSurface: "canvas" | "outline";
  notesOpen: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onToggleFind: () => void;
  onAddSlide: () => void;
  onDuplicateSlide: () => void;
  onDeleteSlide: () => void;
  onToggleSurface: () => void;
  onToggleNotes: () => void;
}

export function PptEditToolbar({
  canUndo,
  canRedo,
  hasCurrentSlide,
  canDeleteSlide,
  saving,
  findOpen,
  editSurface,
  notesOpen,
  onUndo,
  onRedo,
  onToggleFind,
  onAddSlide,
  onDuplicateSlide,
  onDeleteSlide,
  onToggleSurface,
  onToggleNotes,
}: PptEditToolbarProps) {
  const { t } = useT();
  return (
    <EditorToolStrip
      label={t("sf.officeEdit.pptx.slideActionsAria")}
      priority={PPT_TOOL_PRIORITY}
      labeledThreshold={400}
    >
      <button
        type="button"
        data-tool-id="undo"
        className="mde-fmt-btn"
        disabled={!canUndo || saving}
        title={t("sf.officeEdit.undo")}
        aria-label={t("sf.officeEdit.undo")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onUndo}
      >
        <Undo2 size={13} />
      </button>
      <button
        type="button"
        data-tool-id="redo"
        className="mde-fmt-btn"
        disabled={!canRedo || saving}
        title={t("sf.officeEdit.redo")}
        aria-label={t("sf.officeEdit.redo")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onRedo}
      >
        <Redo2 size={13} />
      </button>
      <button
        type="button"
        data-tool-id="find"
        className={`mde-fmt-btn${findOpen ? " active" : ""}`}
        aria-pressed={findOpen}
        title={t("sf.officeEdit.find.toggleTitle")}
        aria-label={t("sf.officeEdit.find.toggleTitle")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onToggleFind}
      >
        <Search size={13} />
      </button>
      <button
        type="button"
        data-tool-id="add-slide"
        className="mde-fmt-btn vl-fmt-pill"
        disabled={saving}
        title={t("sf.officeEdit.pptx.addSlide")}
        aria-label={t("sf.officeEdit.pptx.addSlide")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onAddSlide}
      >
        <Plus size={12} />
        <span>{t("sf.officeEdit.pptx.addSlide")}</span>
      </button>
      <button
        type="button"
        data-tool-id="dup-slide"
        className="mde-fmt-btn vl-fmt-pill"
        disabled={!hasCurrentSlide || saving}
        title={t("sf.officeEdit.pptx.duplicateSlide")}
        aria-label={t("sf.officeEdit.pptx.duplicateSlide")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onDuplicateSlide}
      >
        <CopyPlus size={12} />
        <span>{t("sf.officeEdit.pptx.duplicateSlide")}</span>
      </button>
      <button
        type="button"
        data-tool-id="del-slide"
        className="mde-fmt-btn vl-fmt-pill vl-fmt-danger"
        disabled={!canDeleteSlide || saving}
        title={t("sf.officeEdit.pptx.deleteSlide")}
        aria-label={t("sf.officeEdit.pptx.deleteSlide")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onDeleteSlide}
      >
        <Trash2 size={12} />
        <span>{t("sf.officeEdit.pptx.deleteSlide")}</span>
      </button>
      <button
        type="button"
        data-tool-id="surface"
        className={`mde-fmt-btn vl-fmt-pill${editSurface === "outline" ? " active" : ""}`}
        aria-pressed={editSurface === "outline"}
        title={t("sf.officeEdit.pptx.surfaceToggleTitle")}
        aria-label={t("sf.officeEdit.pptx.surfaceToggleTitle")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onToggleSurface}
      >
        {editSurface === "outline" ? <LayoutGrid size={12} /> : <List size={12} />}
        <span>
          {editSurface === "outline"
            ? t("sf.officeEdit.pptx.surfaceCanvas")
            : t("sf.officeEdit.pptx.surfaceOutline")}
        </span>
      </button>
      <button
        type="button"
        data-tool-id="notes"
        className={`mde-fmt-btn vl-fmt-pill${notesOpen ? " active" : ""}`}
        aria-pressed={notesOpen}
        title={t("sf.officeEdit.pptx.notesToggle")}
        aria-label={t("sf.officeEdit.pptx.notesToggle")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onToggleNotes}
      >
        <StickyNote size={12} />
        <span>{t("sf.officeEdit.pptx.notesToggle")}</span>
      </button>
    </EditorToolStrip>
  );
}
