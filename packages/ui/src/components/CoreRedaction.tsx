import React, { useLayoutEffect, useMemo, useState } from "react";
import { redactionPreview } from "../../../shared/src/LoomRedaction.js";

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
  const positions = [...new Set(locations.map(item => "第 " + item.line + " 行" + item.kind))].slice(0, 3);
  const expanded = open && !disabled;
  return <>
    <div className="lc-bar lc-redaction-line">
      <span className="lc-warn"><b>请核对外发范围</b> · {positions.join("、")}
        {locations.length > positions.length && "等 " + locations.length + " 处"}</span>
      <button className="vl-modal-pill-btn" type="button" disabled={disabled} aria-expanded={expanded} onClick={() => setOpen(!expanded)}>
        {expanded ? "保留原稿" : "预览遮盖建议"}
      </button>
    </div>
    {expanded && <div>
      <div className="lc-diff" aria-label="本地遮盖预览">{masked}</div>
      <div className="lc-bar lc-redaction-line">
        <small>仅遮盖标出的内容，仍需检查其他敏感信息。采用后原稿保留在历史中。</small>
        <button className="vl-modal-pill-btn" type="button" disabled={disabled} onClick={() => {
          setOpen(false);
          onApply(masked);
        }}>采用遮盖建议</button>
      </div>
    </div>}
  </>;
}
