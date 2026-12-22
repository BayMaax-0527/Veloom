import { useDeferredValue, useEffect, useMemo, useState } from "react";
import { BookOpen, ChevronDown, X } from "lucide-react";
import { useT } from "../app/UseLocale.js";
import type { PromptAttachment } from "../../../shared/src/CoreTypes.js";
import { libraryAttachment } from "../../../shared/src/LibraryAccess.js";
import { suggestParagraph, type RecallTarget } from "../../../shared/src/LibraryRecall.js";
import type { CoreState } from "../../../shared/src/LoomCoreTypes.js";

interface Props extends RecallTarget {
  state: CoreState;
  input: string;
  blocked: boolean;
  onPick(item: PromptAttachment): void;
}

/** Never fill the draft on match. The user previews a single paragraph, can ignore it, or
 * attach its version; the normal composer then makes that selection visible and removable. */
export function LibrarySuggestion({ state, input, blocked, projectId, providerId, modelId, onPick }: Props) {
  const { t } = useT();
  const text = useDeferredValue(input);
  const [ignored, setIgnored] = useState(false);
  useEffect(() => {
    if (!input.trim()) setIgnored(false);
  }, [input]);
  const match = useMemo(
    () => !blocked && !ignored && suggestParagraph(state, text, { projectId, providerId, modelId }),
    [state, text, blocked, ignored, projectId, providerId, modelId]
  );
  if (!match || text !== input) return null;
  const { document, paragraph, caution } = match;
  return (
    <div className="vl-library-hint">
      <details key={paragraph.id + "/" + paragraph.revision}>
        <summary title={t("cm.libSug.summaryTitle", { title: document.title })}>
          <BookOpen size={14} aria-hidden="true" />
          <span>{caution || t("cm.libSug.relatedNote")}</span>
          <b>{document.title}</b>
          <ChevronDown size={13} aria-hidden="true" />
        </summary>
        <div className="vl-library-excerpt">
          <p>{paragraph.text}</p>
          <div>
            <span>
              {t(paragraph.human ? "cm.libSug.metaHuman" : "cm.libSug.metaDefault", {
                revision: document.revision,
                modelId: modelId ?? "",
              })}
            </span>
            <button
              type="button"
              onClick={() => {
                onPick(libraryAttachment(document, paragraph));
                setIgnored(true);
              }}
            >
              {t("cm.libSug.quoteSectionBtn")}
            </button>
          </div>
        </div>
      </details>
      <button type="button" aria-label={t("cm.libSug.dismissAria")} onClick={() => setIgnored(true)}>
        <X size={14} />
      </button>
    </div>
  );
}
