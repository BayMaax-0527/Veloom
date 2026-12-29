import { useLayoutEffect, useMemo, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { findRedactions, redactionPreview, redactionSummary } from "@veloom/shared/LoomRedaction.js";
import { useT } from "../app/UseLocale.js";

interface Props {
  body: string;
  disabled: boolean;
  onApply(next: string): void;
}

/** Only the existing editor may save a change. A new body always needs a fresh preview. */
export function CoreRedaction({ body, disabled, onApply }: Props) {
  const { t } = useT();
  const preview = useMemo(() => redactionPreview(body), [body]);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => setOpen(false), [body, disabled]);
  if (!preview) return null;
  const { locations, masked } = preview;
  const positions = redactionSummary(locations);
  const expanded = open && !disabled;
  return (
    <>
      <div className="lc-bar lc-redaction-line">
        <span className="lc-warn">
          <b>{t("lt.common.checkOutboundScope")}</b> · {positions}
        </span>
        <button
          className="vl-modal-pill-btn"
          type="button"
          disabled={disabled}
          aria-expanded={expanded}
          onClick={() => setOpen(!expanded)}
        >
          {expanded ? t("lt.redaction.keepOriginal") : t("lt.common.previewRedaction")}
        </button>
      </div>
      {expanded && (
        <div>
          <div className="lc-diff" role="region" aria-label={t("lt.redaction.localPreviewAria")}>
            {masked}
          </div>
          <div className="lc-bar lc-redaction-line">
            <small>{t("lt.redaction.hint")}</small>
            <button
              className="vl-modal-pill-btn"
              type="button"
              disabled={disabled}
              onClick={() => {
                setOpen(false);
                onApply(masked);
              }}
            >
              {t("lt.common.applyRedaction")}
            </button>
          </div>
        </div>
      )}
    </>
  );
}

/** Recheck the displayed text and current envelope every time either changes.
 * Advice never enters a preview body, routing decision or grant. */
export function DisclosureNotice({
  body,
  risk,
  recipient,
  file = false,
}: {
  body: string;
  risk?: string;
  recipient?: string;
  file?: boolean;
}) {
  const { t } = useT();
  const positions = useMemo(() => redactionSummary(findRedactions(body)), [body]);
  if (!positions && !risk) return null;
  const note = positions && !risk?.includes(positions) ? positions : "";
  const [recipientBefore, recipientAfter] = recipient
    ? t("lt.redaction.confirmRecipient", { recipient: "\u0000" }).split("\u0000")
    : ["", ""];
  return (
    <div className="lc-alert" role="alert">
      <AlertTriangle size={16} />
      <span>
        <b>{t(file ? "lt.redaction.checkFileShare" : "lt.common.maybeSensitiveCheck")}</b>
        {!!risk && (
          <>
            <br />
            {risk}
          </>
        )}
        {note && (
          <>
            <br />
            {note}
          </>
        )}
        {recipient && (
          <>
            <br />
            {recipientBefore}
            <bdi dir="ltr">{recipient}</bdi>
            {recipientAfter}
          </>
        )}
      </span>
    </div>
  );
}
