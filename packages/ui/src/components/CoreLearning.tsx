import type { I18nKey } from "@veloom/shared/I18n.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { optionalGap } from "../../../shared/src/LoomBrief.js";
import { useEffect, useRef, useState } from "react";
import type { CoreDocument } from "../../../shared/src/LoomCoreTypes.js";
import type { MemoryInput, MemoryKind, MemoryView } from "../../../shared/src/LoomMemoryTypes.js";
import { useT } from "../app/UseLocale.js";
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

const kindKeys = {
  correction: ["cc.learn.correction.label", "cc.learn.correction.hint", "cc.learn.correction.placeholder"],
  preference: ["cc.learn.preference.label", "cc.learn.preference.hint", "cc.learn.preference.placeholder"],
  goal: ["cc.learn.goal.label", "cc.learn.goal.hint", "cc.learn.goal.placeholder"],
  success: ["cc.learn.success.label", "cc.learn.success.hint", "cc.learn.success.placeholder"],
  failure: ["cc.learn.failure.label", "cc.learn.success.hint", "cc.learn.failure.placeholder"],
  adopted: ["cc.learn.adopted.label", "cc.learn.adopted.hint", "cc.learn.adopted.placeholder"],
  sent: ["cc.learn.sent.label", "cc.learn.sent.hint", "cc.learn.sent.placeholder"],
} satisfies Record<MemoryKind, [I18nKey, I18nKey, I18nKey]>;

const otherKeys = {
  idea: "cc.learn.other.idea",
  collaborator: "cc.learn.other.collaborator",
  case: "cc.learn.other.case",
} satisfies Record<"idea" | "collaborator" | "case", I18nKey>;

function captionKey(kind: MemoryView["kind"]): I18nKey {
  return kind === "idea" || kind === "case" || kind === "collaborator" ? otherKeys[kind] : kindKeys[kind][0];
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
  const { t } = useT();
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
        setError(t("cc.learn.refreshFailed", { detail: formatIpcError(e, t("cc.learn.retryPrompt")) }));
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
      setNotice(entry !== undefined ? t("cc.learn.undoneNotice") : t("cc.learn.recordedNotice"));
      // Once a write succeeds, even a failed read can only retry the read.
      await refresh();
    } catch (e) {
      if (!mounted.current) return;
      const message = formatIpcError(e, t("cc.common.actionFailedRetry"));
      setError(message);
      // i18n-allow-cjk: matches backend Loom core revision mismatch error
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
  const { t } = useT();
  const { doc, disabled } = props;
  const [expanded, setExpanded] = useState(!!props.expanded);
  const rows = doc.memory ?? [];
  const state = useLearning(props);
  const { text, kind, blocked, working, stale, submit } = state;
  const [, hintKey, placeholderKey] = kindKeys[kind];
  const gap = expanded && !blocked && !stale && kind === "correction" && optionalGap(doc);
  const rowView = (row: MemoryView, index: number) => (
    <li key={row.id}>
      <div className="lc-bar">
        <small>
          <b>{t(captionKey(row.kind))}</b>
          {row.fromPeriod
            ? " · " + row.fromPeriod
            : row.canUndo
              ? t("cc.learn.sourceUser")
              : t("cc.learn.sourceLoom")}
          {!row.active && t("cc.learn.inactiveSuffix")}
        </small>
        {row.canUndo && (
          <button
            className="vl-modal-text-btn"
            type="button"
            disabled={blocked}
            aria-label={t("cc.learn.undoAria", { index: index + 1 })}
            onClick={() => void submit(row.id)}
          >
            {t("cc.learn.undo")}
          </button>
        )}
      </div>
      {row.risk && (
        <div className="lc-alert">
          <span>
            <b>{t("cc.common.sensitiveCaution")}</b>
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
        <summary>
          {t("cc.learn.summaryTitle")}
          {rows.length > 0 && " · " + rows.length}
        </summary>
        <div className="lc-row">
          <select
            className="vl-settings-select"
            aria-label={t("cc.learn.kindAria")}
            value={kind}
            disabled={blocked}
            onChange={(e) => state.select(e.target.value as MemoryKind)}
          >
            {(Object.keys(kindKeys) as MemoryKind[])
              .filter((key) => !props.feedbackOnly || key !== "correction")
              .map((key) => (
                <option value={key} key={key}>
                  {t(kindKeys[key][0])}
                </option>
              ))}
          </select>
          <small>{t(hintKey)}</small>
        </div>
        {gap && <small className="lc-gap-note">{t("cc.learn.optionalGap", { gap })}</small>}
        <textarea
          aria-label={t("cc.learn.inputAria")}
          placeholder={t(placeholderKey)}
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
            <span>{t("cc.learn.staleNotice")}</span>
            <button
              className="vl-modal-pill-btn"
              type="button"
              disabled={blocked}
              onClick={state.acceptVersion}
            >
              {t("cc.learn.reviewedVersion", { revision: doc.revision })}
            </button>
          </div>
        )}
        <div className="lc-bar lc-learning-save">
          <small role="status">
            {working ? t("cc.learn.working") : state.notice || t("cc.learn.noTodoHint")}
          </small>
          <div className="lc-row">
            {text.length > 180 && <small>{text.length}/240</small>}
            {state.reload ? (
              <button
                className="vl-modal-pill-btn"
                type="button"
                disabled={working || disabled}
                onClick={() => void state.retryRefresh()}
              >
                {t("cc.learn.refreshBtn")}
              </button>
            ) : (
              <button
                className="vl-modal-pill-btn is-primary lc-primary"
                type="button"
                disabled={blocked || stale || !text.trim()}
                onClick={() => void submit()}
              >
                {t("cc.learn.recordBtn")}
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
            <summary>{t("cc.learn.moreRecords", { count: rows.length - 3 })}</summary>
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
