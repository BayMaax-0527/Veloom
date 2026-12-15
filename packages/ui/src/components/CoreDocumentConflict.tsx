import { getVeloomClient } from "../services/VeloomClient.js";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CoreRevision } from "../../../shared/src/LoomCoreTypes.js";
import {
  invalidMerge,
  planDocumentMerge,
  reviewedHead,
  type Choices,
  type DocumentMerge,
  type DocumentText,
} from "./CoreDocumentMerge.js";

interface ReviewProps {
  base: DocumentText;
  mine: DocumentText;
  latest: CoreRevision;
  disabled: boolean;
  onSave: (latest: CoreRevision, merged: DocumentText) => void;
}

function excerpt(value: string | undefined) {
  if (value === undefined) return <em>删除此段</em>;
  return value === "" ? <em>空白段落</em> : value;
}

export function DocumentMergeReview({ base, mine, latest, disabled, onSave }: ReviewProps) {
  const plan = useMemo(() => planDocumentMerge(base, mine, latest), [base, mine.title, mine.body, latest]);
  const [picked, setPicked] = useState<{ plan: DocumentMerge; choices: Choices }>();
  if (!plan)
    return (
      <>
        <p className="lc-alert">
          无法确定段落的对应关系，已暂停保存。请参照库中内容调整下方输入。如果双方在同一处新增内容，请按原顺序保留库中新增的段落。
        </p>
        <details>
          <summary>编辑前的内容</summary>
          <div className="lc-diff">
            {base.title}
            {"\n\n"}
            {base.body}
          </div>
        </details>
        <details open>
          <summary>库中内容 · v{latest.revision}</summary>
          <div className="lc-diff">
            {latest.title}
            {"\n\n"}
            {latest.body}
          </div>
        </details>
      </>
    );
  // Even a small edit can change the correspondence between paragraphs.
  const choices = picked?.plan === plan ? picked.choices : {};
  const merged = plan.resolve(choices);
  const invalid = merged && invalidMerge(merged);
  return (
    <>
      <div className="lc-bar">
        <b>核对修改 · 库中 v{latest.revision}</b>
        <small>
          {plan.conflicts.length
            ? "已选 " + Object.keys(choices).length + " / " + plan.conflicts.length
            : "没有重叠修改"}
        </small>
      </div>
      <small>已合并双方各自的修改。{plan.conflicts.length > 0 && "请逐处选择要保留的内容。"}</small>
      {plan.conflicts.map((c) => (
        <div role="group" aria-label={c.label} key={c.index}>
          <h4>{c.label}</h4>
          <small style={{ whiteSpace: "pre-wrap", maxHeight: "18vh", overflow: "auto" }}>
            原文 · {excerpt(c.original)}
          </small>
          <div className="lc-choices">
            {(["latest", "mine"] as const).map((side) => {
              const selected = choices[c.index] === side;
              const caption = side === "mine" ? "我的输入" : "库中内容";
              return (
                <div key={side}>
                  <b>{caption}</b>
                  <p style={{ whiteSpace: "pre-wrap", maxHeight: "30vh", overflow: "auto" }}>
                    {excerpt(c[side])}
                  </p>
                  <button
                    type="button"
                    disabled={disabled}
                    aria-pressed={selected}
                    className={selected ? "vl-modal-pill-btn is-primary lc-primary" : "vl-modal-pill-btn"}
                    onClick={() => setPicked({ plan, choices: { ...choices, [c.index]: side } })}
                  >
                    {selected ? "已选" : "选用"}
                    {caption}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      ))}
      {merged && (
        <details open>
          <summary>合并预览</summary>
          <div className="lc-diff">
            {merged.title}
            {"\n\n"}
            {merged.body}
          </div>
        </details>
      )}
      {invalid && (
        <p role="alert" className="lc-alert">
          {invalid}
        </p>
      )}
      <div className="lc-footer" style={{ marginTop: 12 }}>
        <button
          type="button"
          className="vl-modal-pill-btn is-primary lc-primary"
          disabled={!merged || !!invalid || disabled}
          onClick={() => merged && onSave(latest, merged)}
        >
          保存合并结果
        </button>
      </div>
    </>
  );
}

/** Remounted by the editor on every document, grant, status or review change. */
export function CoreDocumentConflict({
  original,
  minimum,
  onRead,
  onUnavailable,
  ...review
}: Omit<ReviewProps, "latest"> & {
  original: CoreRevision;
  minimum: number;
  onRead: (head: CoreRevision) => void;
  onUnavailable: () => void;
}) {
  const section = useRef<HTMLElement>(null);
  const [latest, setLatest] = useState<CoreRevision>();
  useLayoutEffect(() => {
    let active = true;
    // The sticky toolbar includes the warning and may wrap in the right pane.
    section.current?.closest("article")?.scrollIntoView({ block: "start" });
    setLatest(undefined);
    getVeloomClient()
      .loom2.core.history(original.id)
      .then((items) => reviewedHead(items, original, minimum))
      .then((head) => {
        if (active) {
          onRead(head);
          setLatest(head);
        }
      })
      .catch(() => {
        if (active) onUnavailable();
      });
    return () => {
      active = false;
    };
  }, [original, minimum]);
  return (
    <section ref={section} className="lc-versions" aria-label="核对并合并修改">
      {latest ? (
        <DocumentMergeReview {...review} latest={latest} />
      ) : (
        <small role="status">正在核对最新版本…</small>
      )}
    </section>
  );
}
