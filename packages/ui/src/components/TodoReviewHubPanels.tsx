import { useState } from "react";
import { AlertTriangle, Check, FilePenLine, FolderOpen, Plus, ShieldAlert } from "lucide-react";
import type { LoomActionItem, LoomDispatchAuditRecord, LoomDomainScope } from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";
import { extractUserTodoNotes, isUserOrigin, resolveEditedTodoDueAt } from "./TodoReviewHubHelpers.js";
import { TodoUserDetailEditor } from "./TodoUserDetailEditor.js";

export interface TodoNoticeState {
  text: string;
  docLink?: { docId: string; anchorId?: string };
  actionLinkId?: string;
  spaceFilePath?: string;
}

export function TodoNoProjectEmptyState({ onPickProject }: { onPickProject: () => void }) {
  const { t } = useT();
  return (
    <div className="lv2-page">
      <div className="lv2-empty-stage">
        <FolderOpen size={28} />
        <h3>{t("lt.panels.openProjectTitle")}</h3>
        <p>{t("lt.panels.openProjectDesc")}</p>
        <button type="button" className="lv2-btn primary" onClick={onPickProject}>
          {t("lt.panels.openProjectBtn")}
        </button>
      </div>
    </div>
  );
}

export function TodoManualCreateStage({
  defaultDomain,
  onCreated,
  onCancel,
}: {
  defaultDomain: LoomDomainScope;
  onCreated: (action: LoomActionItem) => void;
  onCancel: () => void;
}) {
  const { t } = useT();
  const [title, setTitle] = useState("");
  const [domain, setDomain] = useState<LoomDomainScope>(defaultDomain);
  const [dueDate, setDueDate] = useState("");
  const [time, setTime] = useState("");
  const [notes, setNotes] = useState("");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function handleSubmit() {
    const cleanTitle = title.trim();
    if (!cleanTitle || saving) return;
    setSaving(true);
    setErr(null);
    try {
      const created = await window.veloom.loom2.createManualTodo({
        title: cleanTitle,
        domainScope: domain,
        notes: notes || undefined,
        dueAt: resolveEditedTodoDueAt(null, dueDate, time),
      });
      onCreated(created);
    } catch (reason) {
      setErr(reason instanceof Error ? reason.message : t("lt.common.createTodoFailed"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      className="lv2-page vl-management-page"
      onSubmit={(event) => {
        event.preventDefault();
        void handleSubmit();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing && !saving)
          onCancel();
      }}
    >
      <div className="vl-catalog-toolbar" role="toolbar" aria-label={t("lt.todoList.newTodo")}>
        <div className="vl-catalog-start" />
        <div className="vl-catalog-actions">
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral"
            disabled={saving}
            onClick={onCancel}
          >
            {t("lt.common.cancel")}
          </button>
          <button
            type="submit"
            className="vl-capsule-pill vl-capsule-primary"
            disabled={saving || !title.trim()}
          >
            <Plus size={14} />
            {saving ? t("lt.panels.creating") : t("lt.panels.createTodo")}
          </button>
        </div>
      </div>
      {err && (
        <div className="lc">
          <div role="alert" className="lc-alert">
            {err}
          </div>
        </div>
      )}
      <div className="lc-scroll">
        <div className="lc-wrap">
          <TodoUserDetailEditor
            creating
            title={title}
            domain={domain}
            dueDate={dueDate}
            dueTime={time}
            notes={notes}
            dirty={!!title.trim()}
            busy={saving}
            isClosed={false}
            onChangeTitle={setTitle}
            onChangeDomain={setDomain}
            onChangeDueDate={(date) => {
              setDueDate(date);
              if (!date) setTime("");
            }}
            onChangeDueTime={setTime}
            onChangeNotes={setNotes}
            onSaveShortcut={() => void handleSubmit()}
          />
        </div>
      </div>
    </form>
  );
}

interface TodoActionBriefAndAlertsProps {
  action: LoomActionItem;
  busy: boolean;
  hideHeadingAndBrief?: boolean;
  cycleFeedback?: { tone: "info" | "error"; text: string } | null;
  onClearCycleFeedback?: () => void;
  notice: TodoNoticeState | null;
  onClearNotice: () => void;
  error: string | null;
  unknownAttempt: LoomDispatchAuditRecord | null;
  reconcileReceiptId: string;
  onChangeReconcileReceiptId: (value: string) => void;
  onReconcile: (resolvedStatus: "dispatched" | "failed") => void;
  onSelectAction?: (actionId: string) => void;
  onOpenLoomDoc: (docId: string, anchorId?: string | null) => void;
  onOpenSpaceFile?: (relOrAbsPath: string) => void;
}

export function TodoActionBriefAndAlerts({
  action,
  busy,
  hideHeadingAndBrief = false,
  cycleFeedback,
  onClearCycleFeedback,
  notice,
  onClearNotice,
  error,
  unknownAttempt,
  reconcileReceiptId,
  onChangeReconcileReceiptId,
  onReconcile,
  onSelectAction,
  onOpenLoomDoc,
  onOpenSpaceFile,
}: TodoActionBriefAndAlertsProps) {
  const { t } = useT();
  return (
    <>
      {cycleFeedback && (
        <div className={cycleFeedback.tone === "error" ? "lv2-callout danger" : "lv2-toast"} role="status">
          <div className="lv2-callout-body">{cycleFeedback.text}</div>
          {onClearCycleFeedback && (
            <button type="button" className="lv2-btn sm subtle" onClick={onClearCycleFeedback}>
              {t("lt.common.gotIt")}
            </button>
          )}
        </div>
      )}

      {notice && (
        <div className="lv2-toast" role="status">
          <span>{notice.text}</span>
          <div className="lv2-action-group">
            {notice.spaceFilePath && onOpenSpaceFile && (
              <button
                type="button"
                className="lv2-btn sm accent"
                onClick={() => {
                  const target = notice.spaceFilePath!;
                  onClearNotice();
                  onOpenSpaceFile(target);
                }}
              >
                {t("lt.panels.openInSpace")}
              </button>
            )}
            {notice.actionLinkId && onSelectAction && (
              <button
                type="button"
                className="lv2-btn sm accent"
                onClick={() => {
                  const targetId = notice.actionLinkId!;
                  onClearNotice();
                  onSelectAction(targetId);
                }}
              >
                {t("lt.panels.viewNotifyDraft")}
              </button>
            )}
            {notice.docLink && (
              <button
                type="button"
                className="lv2-btn sm accent"
                onClick={() => onOpenLoomDoc(notice.docLink!.docId, notice.docLink!.anchorId)}
              >
                {t("lt.panels.openLoomDoc")}
              </button>
            )}
            <button type="button" className="lv2-btn sm subtle" onClick={onClearNotice}>
              {t("lt.common.gotIt")}
            </button>
          </div>
        </div>
      )}

      {error && (
        <div className="lv2-callout danger" role="alert">
          <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
          <div className="lv2-callout-body">{error}</div>
        </div>
      )}

      {!hideHeadingAndBrief && (
        <>
          <header className="lv2-action-heading">
            <h2 className="lv2-page-h2">{action.title}</h2>
          </header>

          {/* Brief section: clean note view for user-created todos, full provenance brief for AI-generated todos */}
          {isUserOrigin(action) ? (
            (() => {
              const userNotes = extractUserTodoNotes(action);
              return (
                <section className="lv2-brief" aria-label={t("lt.panels.todoNotesAria")}>
                  <div className="lv2-brief-head">
                    <span className="lv2-brief-title">{t("lt.panels.todoNotesAria")}</span>
                  </div>
                  {userNotes ? (
                    <p className="lv2-brief-line" style={{ whiteSpace: "pre-wrap" }}>
                      {userNotes}
                    </p>
                  ) : (
                    <p className="lv2-brief-sub">{t("lt.panels.noNotes")}</p>
                  )}
                </section>
              );
            })()
          ) : (
            <section className="lv2-brief" aria-label={t("lt.panels.reasoningAria")}>
              <div className="lv2-brief-head">
                <span className="lv2-brief-title">{t("lt.panels.originAndGoal")}</span>
                <span className="lv2-brief-provenance">
                  {t("lt.panels.provenance", {
                    anchors: action.compiledAnchorIds.length,
                    evidence: action.evidenceVersionIds.length,
                  })}
                </span>
              </div>
              <p className="lv2-brief-line">
                {action.reasoningView.origin}
                {action.reasoningView.goal ? ` — ${action.reasoningView.goal}` : ""}
              </p>
              {action.reasoningView.considerations && (
                <p className="lv2-brief-sub">{action.reasoningView.considerations}</p>
              )}
              {(action.reasoningView.appliedRules.length > 0 || action.reasoningView.risks.length > 0) && (
                <div className="lv2-chip-row">
                  {action.reasoningView.appliedRules.map((rule, i) => (
                    <span key={`r-${i}`} className="lv2-badge tone-blue">
                      {t("lt.panels.appliedRule", { rule })}
                    </span>
                  ))}
                  {action.reasoningView.risks.map((risk, i) => (
                    <span key={`k-${i}`} className="lv2-badge tone-warn">
                      {t("lt.panels.riskLabel", { risk })}
                    </span>
                  ))}
                </div>
              )}
              {action.reasoningView.simulationCheck && (
                <details className="lv2-brief-check">
                  <summary>{t("lt.panels.simulationCheck")}</summary>
                  <p>{action.reasoningView.simulationCheck}</p>
                </details>
              )}
            </section>
          )}
        </>
      )}

      {/* Stale Source Warning */}
      {action.staleNeedsRefresh && (
        <div className="lv2-callout warn">
          <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
          <div className="lv2-callout-body">
            <strong>{t("lt.panels.staleTitle")}</strong>
            <span>{action.staleReason || t("lt.panels.staleDefault")}</span>
          </div>
        </div>
      )}

      {/* Human-edit Soft Protection Conflict Transparency */}
      {action.reasoningView.humanEditConflictNotes &&
        action.reasoningView.humanEditConflictNotes.length > 0 && (
          <div className="lv2-callout warn">
            <ShieldAlert size={16} style={{ flexShrink: 0, marginTop: 2 }} />
            <div className="lv2-callout-body">
              <strong>{t("lt.panels.humanConflictTitle")}</strong>
              {action.reasoningView.humanEditConflictNotes.map((note, idx) => (
                <span key={idx}>{note}</span>
              ))}
            </div>
          </div>
        )}

      {/* Unknown Dispatch Lock Reconciliation */}
      {action.status === "unknown" && (
        <div className="lv2-callout danger">
          <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
          <div className="lv2-callout-body">
            <strong>{t("lt.panels.unknownTitle")}</strong>
            <span>{unknownAttempt?.errorMessage || t("lt.panels.unknownDefault")}</span>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 6, alignItems: "center" }}>
              <input
                className="lv2-input"
                style={{ maxWidth: 240, height: "var(--vl-control-md)", fontSize: "var(--vl-text-xs)" }}
                placeholder={t("lt.panels.reconcilePlaceholder")}
                value={reconcileReceiptId}
                onChange={(e) => onChangeReconcileReceiptId(e.target.value)}
              />
              <button
                type="button"
                className="lv2-btn sm primary"
                disabled={busy}
                onClick={() => onReconcile("dispatched")}
              >
                <Check size={13} />
                {t("lt.panels.reconcileSent")}
              </button>
              <button
                type="button"
                className="lv2-btn sm"
                disabled={busy}
                onClick={() => onReconcile("failed")}
              >
                {t("lt.panels.reconcileNotSent")}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

interface TodoDecisionCardProps {
  action: LoomActionItem;
  isClosed: boolean;
  busy: boolean;
  chosenOptionId: string;
  customSummary: string;
  decisionRationale: string;
  onSelectOption: (optionId: string) => void;
  onChangeCustomSummary: (value: string) => void;
  onChangeRationale: (value: string) => void;
  onDecide: () => void;
}

export function TodoDecisionCard({
  action,
  isClosed,
  busy,
  chosenOptionId,
  customSummary,
  decisionRationale,
  onSelectOption,
  onChangeCustomSummary,
  onChangeRationale,
  onDecide,
}: TodoDecisionCardProps) {
  const { t } = useT();
  return (
    <section className="lv2-card" aria-label={t("lt.panels.decisionAria")}>
      <div className="lv2-card-title">
        <span>{t("lt.panels.decisionTitle")}</span>
      </div>

      {action.decisionOptions.length > 0 && (
        <div className="lv2-options-grid">
          {action.decisionOptions.map((opt) => {
            const selected = !customSummary.trim() && chosenOptionId === opt.optionId;
            return (
              <button
                key={opt.optionId}
                type="button"
                disabled={isClosed}
                className={`lv2-option-card${selected ? " is-selected" : ""}`}
                onClick={() => onSelectOption(opt.optionId)}
              >
                <div
                  style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}
                >
                  <strong style={{ fontSize: "var(--vl-text-sm)" }}>{opt.label}</strong>
                  {selected && <Check size={14} style={{ color: "var(--vl-accent)" }} />}
                </div>
                <div className="lv2-option-quote">{opt.quote}</div>
                {opt.sourceLabel?.trim() && (
                  <span style={{ fontSize: "var(--vl-text-2xs)", color: "var(--vl-muted)" }}>
                    {t("lt.panels.optionSource", { source: opt.sourceLabel.trim() })}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      <label className="lv2-field">
        <span>{t("lt.panels.customDecisionLabel")}</span>
        <input
          className="lv2-input"
          disabled={isClosed}
          placeholder={t("lt.panels.customDecisionPlaceholder")}
          value={customSummary}
          onChange={(e) => onChangeCustomSummary(e.target.value)}
        />
      </label>

      <label className="lv2-field">
        <span>{t("lt.panels.rationaleLabel")}</span>
        <input
          className="lv2-input"
          disabled={isClosed}
          placeholder={t("lt.panels.rationalePlaceholder")}
          value={decisionRationale}
          onChange={(e) => onChangeRationale(e.target.value)}
        />
      </label>

      {!isClosed && (
        <div className="lv2-action-bar">
          <span style={{ fontSize: "var(--vl-text-xs)", color: "var(--vl-muted)" }}>
            {t("lt.panels.decisionFooterHint")}
          </span>
          <button type="button" className="lv2-btn primary" disabled={busy} onClick={onDecide}>
            <Check size={14} />
            {busy ? t("lt.panels.writing") : t("lt.panels.adoptDecision")}
          </button>
        </div>
      )}
    </section>
  );
}

interface TodoInlineActionPromptsProps {
  isUserCreated?: boolean;
  busy: boolean;
  dismissOpen: boolean;
  suppressCategory: boolean;
  suppressStatement: string;
  rejectOpen: boolean;
  rejectReason: string;
  deleteConfirmOpen: boolean;
  onCloseDelete: () => void;
  onCloseDismiss: () => void;
  onCloseReject: () => void;
  onChangeSuppressCategory: (checked: boolean) => void;
  onChangeSuppressStatement: (value: string) => void;
  onChangeRejectReason: (value: string) => void;
  onConfirmDelete: () => void;
  onConfirmDismiss: () => void;
  onConfirmReject: () => void;
}

export function TodoInlineActionPrompts({
  isUserCreated = false,
  busy,
  dismissOpen,
  suppressCategory,
  suppressStatement,
  rejectOpen,
  rejectReason,
  deleteConfirmOpen,
  onCloseDelete,
  onCloseDismiss,
  onCloseReject,
  onChangeSuppressCategory,
  onChangeSuppressStatement,
  onChangeRejectReason,
  onConfirmDelete,
  onConfirmDismiss,
  onConfirmReject,
}: TodoInlineActionPromptsProps) {
  const { t } = useT();
  if (!deleteConfirmOpen && !dismissOpen && !rejectOpen) return null;
  return (
    <div className="vl-todo-inline-prompts">
      {deleteConfirmOpen && (
        <div className="lv2-inline-confirm">
          <span>{isUserCreated ? t("lt.panels.deleteUserConfirm") : t("lt.panels.deleteAiConfirm")}</span>
          <div className="lv2-action-group">
            <button type="button" className="lv2-btn sm" onClick={onCloseDelete}>
              {t("lt.common.cancel")}
            </button>
            <button type="button" className="lv2-btn sm danger" disabled={busy} onClick={onConfirmDelete}>
              {t("lt.panels.confirmDelete")}
            </button>
          </div>
        </div>
      )}

      {dismissOpen && !isUserCreated && (
        <div className="lv2-thought-block" style={{ gap: 8 }}>
          <label
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              fontSize: "var(--vl-text-xs)",
              cursor: "pointer",
            }}
          >
            <input
              type="checkbox"
              checked={suppressCategory}
              onChange={(e) => onChangeSuppressCategory(e.target.checked)}
            />
            <span>{t("lt.panels.suppressCheckbox")}</span>
          </label>
          {suppressCategory && (
            <input
              className="lv2-input"
              value={suppressStatement}
              onChange={(e) => onChangeSuppressStatement(e.target.value)}
            />
          )}
          <div className="lv2-action-group" style={{ justifyContent: "flex-end" }}>
            <button type="button" className="lv2-btn sm" onClick={onCloseDismiss}>
              {t("lt.common.cancel")}
            </button>
            <button type="button" className="lv2-btn sm primary" disabled={busy} onClick={onConfirmDismiss}>
              {t("lt.panels.confirmDismiss")}
            </button>
          </div>
        </div>
      )}

      {rejectOpen && !isUserCreated && (
        <div className="lv2-thought-block" style={{ gap: 8 }}>
          <label className="lv2-field">
            <span>{t("lt.panels.rejectLabel")}</span>
            <input
              className="lv2-input"
              placeholder={t("lt.panels.rejectPlaceholder")}
              value={rejectReason}
              onChange={(e) => onChangeRejectReason(e.target.value)}
            />
          </label>
          <div className="lv2-action-group" style={{ justifyContent: "flex-end" }}>
            <button type="button" className="lv2-btn sm" onClick={onCloseReject}>
              {t("lt.common.cancel")}
            </button>
            <button type="button" className="lv2-btn sm danger" disabled={busy} onClick={onConfirmReject}>
              <FilePenLine size={13} />
              {t("lt.panels.confirmReject")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
