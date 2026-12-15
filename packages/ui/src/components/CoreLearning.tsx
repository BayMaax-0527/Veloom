import { getVeloomClient } from "../services/VeloomClient.js";
import { optionalGap } from "../../../shared/src/LoomBrief.js";
import { useEffect, useRef, useState } from "react";
import type { CoreDocument } from "../../../shared/src/LoomCoreTypes.js";
import type { MemoryInput, MemoryKind, MemoryView } from "../../../shared/src/LoomMemoryTypes.js";
import { CoreRecheck } from "./CoreRecheck.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { requestFor, type RequestTicket } from "./CoreOverview.js";

export { CorePlanMap } from "./CoreLearningMap.js";

interface Props {
  expanded?: boolean;
  proposal?: string;
  feedbackOnly?: boolean;
  doc: CoreDocument;
  disabled: boolean;
  onRefresh(): Promise<void>;
  beforeCommit?(input: MemoryInput): Promise<void>;
  onCommitted?(input: MemoryInput): void;
}

const kinds = {
  correction: ["纠正本次判断", "仅用于这件事，下次更新时重新核对。", "例如，这次只统计正式成员。"],
  preference: ["同类偏好", "只在对象和情境相符时参考。", "例如，月报先列异常，再列原因。"],
  goal: ["长期目标", "只在相关事项中参考，更新目标可再写一条。", "例如，今年优先降低退单率。"],
  success: ["实际有效", "请写实际结果，供以后参考。", "例如，提前发提纲后，评审当天定稿了。"],
  failure: ["未奏效", "请写实际结果，供以后参考。", "例如，合并两份表后漏了候补。"],
  adopted: ["已采纳", "只记录你的反馈，成效可另行补充。", "采纳了哪项建议？"],
  sent: ["已发出", "只记录你的反馈，不会发送或确认送达。", "已发出了什么？"],
} satisfies Record<MemoryKind, [string, string, string]>;
const other = { idea: "待验证的想法", collaborator: "协作分工", case: "相关经验" };

function caption(kind: MemoryView["kind"]) {
  return kind === "idea" || kind === "case" || kind === "collaborator" ? other[kind] : kinds[kind][0];
}

/** The draft stays bound to the revision on which typing started, including after a failed write. */
export function useLearning({
  doc,
  disabled,
  onRefresh,
  beforeCommit,
  onCommitted,
  proposal,
  feedbackOnly,
}: Props) {
  const first = feedbackOnly ? "preference" : "correction";
  const [kind, setKind] = useState<MemoryKind>(first);
  const [text, setText] = useState("");
  const [base, setBase] = useState(doc.revision);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [reload, setReload] = useState(false);
  const [working, setWorking] = useState(false);
  const locked = useRef(false);
  const mounted = useRef(false);
  const saveTicket = useRef<RequestTicket | null>(null);
  const undoTicket = useRef<RequestTicket | null>(null);
  const stale = !!text.trim() && base !== doc.revision;
  const blocked = working || disabled || reload || doc.status === "restricted";

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  function write(value: string) {
    if (blocked) return;
    if (!text.trim()) setBase(doc.revision);
    setText(value);
    setError("");
    setNotice("");
  }
  function select(value: MemoryKind) {
    if (blocked) return;
    setKind(value);
    setError("");
    setNotice("");
  }

  async function refresh() {
    try {
      await onRefresh();
      if (mounted.current) {
        setReload(false);
        setError("");
      }
    } catch (e) {
      if (mounted.current) {
        setReload(true);
        setError("未能刷新事项。" + formatIpcError(e, "请重试"));
      }
    }
  }
  async function retryRefresh() {
    if (locked.current || disabled || !reload) return;
    locked.current = true;
    setWorking(true);
    try {
      await refresh();
    } finally {
      locked.current = false;
      if (mounted.current) setWorking(false);
    }
  }

  async function submit(entry?: string) {
    if (locked.current || blocked) return;
    const clean = text.trim();
    if (entry !== undefined) {
      if (!doc.memory?.some((row) => row.id === entry && row.canUndo)) return;
    } else if (!clean || clean.length > 240 || stale) return;

    locked.current = true;
    setWorking(true);
    setError("");
    setNotice("");
    const change = { id: doc.id, revision: doc.revision };
    const ticket = entry === undefined ? saveTicket : undoTicket;
    try {
      const input =
        entry === undefined
          ? { ...change, kind, text: clean, ...(kind === "correction" && proposal ? { proposal } : {}) }
          : { ...change, kind: "undo" as const, entry };
      const request = requestFor(ticket, input);
      if (beforeCommit) {
        await beforeCommit(request);
        if (!mounted.current) return;
      }
      await getVeloomClient().loom2.core.remember(request);
      if (!mounted.current) return;
      ticket.current = null;
      onCommitted?.(request);
      if (entry === undefined) {
        setText("");
        setKind(first);
      }
      setNotice(entry !== undefined ? "已撤销这条记录" : "已记录");
      // Once a write succeeds, even a failed read can only retry the read.
      await refresh();
    } catch (e) {
      if (!mounted.current) return;
      const message = formatIpcError(e, "操作失败，请重试");
      setError(message);
      if (message.includes("版本已变化")) setReload(true);
    } finally {
      locked.current = false;
      if (mounted.current) setWorking(false);
    }
  }

  return {
    kind,
    text,
    write,
    select,
    submit,
    blocked,
    working,
    stale,
    notice,
    error,
    reload,
    retryRefresh,
    acceptVersion() {
      if (!blocked && stale) setBase(doc.revision);
    },
  };
}

function LearningPanel(props: Props) {
  const { doc, disabled } = props;
  const [expanded, setExpanded] = useState(!!props.expanded);
  const rows = doc.memory ?? [];
  const state = useLearning(props);
  const { text, kind, blocked, working, stale, submit } = state;
  const [, hint, placeholder] = kinds[kind];
  const gap = expanded && !blocked && !stale && kind === "correction" && optionalGap(doc);
  const rowView = (row: MemoryView, index: number) => (
    <li key={row.id}>
      <div className="lc-bar">
        <small>
          <b>{caption(row.kind)}</b>
          {row.fromPeriod ? " · " + row.fromPeriod : row.canUndo ? " · 本人记录" : " · 脉络归纳"}
          {!row.active && " · 已不再参考"}
        </small>
        {row.canUndo && (
          <button
            className="vl-modal-text-btn"
            type="button"
            disabled={blocked}
            aria-label={"撤销第 " + (index + 1) + " 条记录"}
            onClick={() => void submit(row.id)}
          >
            撤销
          </button>
        )}
      </div>
      {row.risk && (
        <div className="lc-alert">
          <span>
            <b>可能含敏感信息，请核对外发范围</b>
            <br />
            {row.risk}
          </span>
        </div>
      )}
      <p>{row.text}</p>
    </li>
  );

  return (
    <>
      <CoreRecheck doc={doc} disabled={blocked || !!text} onRefresh={props.onRefresh} />
      <details
        className="lc-learning"
        open={props.expanded}
        onToggle={(e) => setExpanded(e.currentTarget.open)}
      >
        <summary>纠正与反馈{rows.length > 0 && " · " + rows.length}</summary>
        <div className="lc-row">
          <select
            className="vl-settings-select"
            aria-label="反馈类型"
            value={kind}
            disabled={blocked}
            onChange={(e) => state.select(e.target.value as MemoryKind)}
          >
            {(Object.keys(kinds) as MemoryKind[])
              .filter((key) => !props.feedbackOnly || key !== "correction")
              .map((key) => (
                <option value={key} key={key}>
                  {kinds[key][0]}
                </option>
              ))}
          </select>
          <small>{hint}</small>
        </div>
        {gap && <small className="lc-gap-note">可选补充 · {gap}</small>}
        <textarea
          aria-label="写一句反馈"
          placeholder={placeholder}
          value={text}
          rows={2}
          maxLength={240}
          readOnly={blocked}
          onChange={(e) => state.write(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            }
          }}
        />
        {stale && (
          <div className="lc-learning-version">
            <span>事项已更新，请先核对新内容。输入已保留。</span>
            <button
              className="vl-modal-pill-btn"
              type="button"
              disabled={blocked}
              onClick={state.acceptVersion}
            >
              已核对 v{doc.revision}
            </button>
          </div>
        )}
        <div className="lc-bar lc-learning-save">
          <small role="status">{working ? "处理中…" : state.notice || "不创建待办"}</small>
          <div className="lc-row">
            {text.length > 180 && <small>{text.length}/240</small>}
            {state.reload ? (
              <button
                className="vl-modal-pill-btn"
                type="button"
                disabled={working || disabled}
                onClick={() => void state.retryRefresh()}
              >
                刷新事项
              </button>
            ) : (
              <button
                className="vl-modal-pill-btn is-primary lc-primary"
                type="button"
                disabled={blocked || stale || !text.trim()}
                onClick={() => void submit()}
              >
                记录
              </button>
            )}
          </div>
        </div>
        {state.error && (
          <div className="lc-alert" role="alert">
            {state.error}
          </div>
        )}
        {!!rows.length && <ul className="lc-learning-notes">{rows.slice(0, 3).map(rowView)}</ul>}
        {rows.length > 3 && (
          <details>
            <summary>其余 {rows.length - 3} 条记录</summary>
            <ul className="lc-learning-notes">
              {rows.slice(3).map((row, index) => rowView(row, index + 3))}
            </ul>
          </details>
        )}
      </details>
    </>
  );
}

export function CoreLearning(props: Props) {
  return props.doc.status === "restricted" ? null : <LearningPanel key={props.doc.id} {...props} />;
}
