import { useLayoutEffect, useMemo, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { findRedactions, redactionPreview, redactionSummary } from "../../../shared/src/LoomRedaction.js";

interface Props {
  body: string;
  disabled: boolean;
  onApply(next: string): void;
}

/** Only the existing editor may save a change. A new body always needs a fresh preview. */
export function CoreRedaction({ body, disabled, onApply }: Props) {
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
          <b>请核对外发范围</b> · {positions}
        </span>
        <button
          className="vl-modal-pill-btn"
          type="button"
          disabled={disabled}
          aria-expanded={expanded}
          onClick={() => setOpen(!expanded)}
        >
          {expanded ? "保留原稿" : "预览遮盖建议"}
        </button>
      </div>
      {expanded && (
        <div>
          <div className="lc-diff" aria-label="本地遮盖预览">
            {masked}
          </div>
          <div className="lc-bar lc-redaction-line">
            <small>仅遮盖标出的内容，仍需检查其他敏感信息。采用后原稿保留在历史中。</small>
            <button
              className="vl-modal-pill-btn"
              type="button"
              disabled={disabled}
              onClick={() => {
                setOpen(false);
                onApply(masked);
              }}
            >
              采用遮盖建议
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
  const positions = useMemo(() => redactionSummary(findRedactions(body)), [body]);
  if (!positions && !risk) return null;
  const note = positions && !risk?.includes(positions) ? positions : "";
  return (
    <div className="lc-alert" role="alert">
      <AlertTriangle size={16} />
      <span>
        <b>可能含敏感信息，请核对{file ? "文件共享范围" : "外发范围"}</b>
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
            请确认收件人 <bdi dir="ltr">{recipient}</bdi> 是否需要了解这些内容。
          </>
        )}
      </span>
    </div>
  );
}
