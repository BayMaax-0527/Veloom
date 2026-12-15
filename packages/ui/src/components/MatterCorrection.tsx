import { getVeloomClient } from "../services/VeloomClient.js";
import type React from "react";
import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import type { CoreDocument, CoreState } from "../../../shared/src/LoomCoreTypes.js";
import type { MemoryInput } from "../../../shared/src/LoomMemoryTypes.js";
import type { LoomActionItem, PromptAttachment } from "../../../shared/src/Types.js";
import type { AppState } from "../app/UseAppState.js";
import { CoreRecheck } from "./CoreRecheck.js";
import { useLearning } from "./CoreLearning.js";
import { isSensitiveMatter } from "./CoreOverview.js";
import {
  correctionScope,
  correctionTargets,
  ownCorrection,
  referenceKey,
  sameTarget,
  todoKey,
  proposalKey,
  type CorrectionTarget,
} from "./CorrectionTargets.js";

type Context = {
  targets: Map<string, CorrectionTarget>;
  open(target: CorrectionTarget, origin: HTMLButtonElement): void;
};
const CorrectionContext = createContext<Context | null>(null);

function Trigger({ lookup, showTitle }: { lookup: string; showTitle?: boolean }) {
  const ctx = useContext(CorrectionContext);
  const target = ctx?.targets.get(lookup);
  if (!ctx || !target) return null;
  const label = "纠正「" + target.subject + "」的脉络判断";
  return (
    <button
      type="button"
      className="vl-correct"
      title={label}
      aria-label={label}
      aria-haspopup="dialog"
      onClick={(event) => {
        event.stopPropagation();
        ctx.open(target, event.currentTarget);
      }}
    >
      {showTitle ? "纠正「" + target.subject + "」" : "纠正"}
    </button>
  );
}

export function TodoCorrection({ item }: { item: LoomActionItem }) {
  return item.origin === "ai" ? <Trigger lookup={todoKey(item)} /> : null;
}
export function useTodoCorrection(item: LoomActionItem, proposal: string) {
  const ctx = useContext(CorrectionContext);
  const target = ctx?.targets.get(proposalKey(item, proposal));
  return ctx && target ? (button: HTMLButtonElement) => ctx.open(target, button) : undefined;
}
export function ChatCorrection({ item, showTitle }: { item: PromptAttachment; showTitle?: boolean }) {
  return item.kind === "loom_note" ? <Trigger lookup={referenceKey(item)} showTitle={showTitle} /> : null;
}

type Session = { target: CorrectionTarget; origin: HTMLButtonElement };
type ProviderInput = Pick<
  AppState,
  | "activeProjectId"
  | "activeSessionId"
  | "activeSession"
  | "navTab"
  | "draftLoomRef"
  | "attachments"
  | "quickAttachments"
  | "quickSources"
  | "loom"
  | "nav"
>;

/** A successful correction withdraws the old suggestion and chat handle. Keep the receipt above
 * those ephemeral controls, and discard everything as soon as the access scope changes. */
export function MatterCorrectionProvider({
  app,
  children,
}: {
  app: ProviderInput;
  children: React.ReactNode;
}) {
  const [session, setSession] = useState<Session>();
  const { activeProjectId: project, activeSessionId: id, activeSession, navTab: tab, loom } = app;
  const chatEnabled = id
    ? activeSession?.id === id && activeSession.projectId === project && !!activeSession.loomReferenceEnabled
    : !activeSession && app.draftLoomRef;
  const quick = app.nav.quickVisible;
  const state = loom.loom2Snapshot;
  const files = quick ? app.quickAttachments : app.attachments;
  const owner = useMemo(
    () => ({ project, session: id, chatEnabled, tab, quick }),
    [project, id, chatEnabled, tab, quick]
  );
  const sources = app.quickSources;
  const targets = useMemo(
    () => correctionTargets(state, owner, files, sources),
    [state, owner, files, sources]
  );
  const ctx = useMemo<Context>(
    () => ({
      targets,
      open: (target, origin) => setSession({ target, origin }),
    }),
    [targets]
  );
  const scope = correctionScope(state, owner);
  const doc =
    session && session.target.scope === scope
      ? state?.documents.find((d) => d.id === session.target.id && d.status !== "restricted")
      : undefined;
  useLayoutEffect(() => {
    if (session && !doc) setSession(undefined);
  }, [session, doc]);

  return (
    <CorrectionContext.Provider value={ctx}>
      {children}
      {session && doc && (
        <CorrectionDialog
          session={session}
          doc={doc}
          current={sameTarget(session.target, targets.get(session.target.key))}
          validate={(fresh, undo) =>
            correctionScope(fresh, owner) === scope &&
            (undo ||
              sameTarget(
                session.target,
                correctionTargets(fresh, owner, files, sources).get(session.target.key)
              ))
          }
          close={() => setSession(undefined)}
          refresh={loom.refreshLoom2State}
        />
      )}
    </CorrectionContext.Provider>
  );
}

interface DialogProps {
  session: Session;
  doc: CoreDocument;
  current: boolean;
  validate(state: CoreState, undo: boolean): boolean;
  close(): void;
  refresh(): Promise<void>;
}
function CorrectionDialog({ session, doc, current, validate, close, refresh }: DialogProps) {
  const { target, origin } = session;
  const editor = useRef<HTMLTextAreaElement>(null);
  const [saved, setSaved] = useState("");
  const [undone, setUndone] = useState(false);
  const [entry, setEntry] = useState<string>();
  const [expired, setExpired] = useState(false);
  const live = useRef<{ revision: number; current: boolean } | null>(null);
  useLayoutEffect(() => {
    if (!current) setExpired(true);
    live.current = { revision: doc.revision, current: current && !expired };
    return () => {
      live.current = null;
    };
  }, [current, expired, doc.revision]);

  const row =
    saved && !undone && (entry || doc.revision === target.revision + 1)
      ? ownCorrection(doc, saved, entry, target.proposal)
      : undefined;
  useLayoutEffect(() => {
    if (row && !entry) setEntry(row.id);
  }, [row, entry]);

  const changed = !current || expired;
  const state = useLearning({
    doc,
    proposal: target.proposal,
    disabled: !saved && changed,
    onRefresh: refresh,
    async beforeCommit(request) {
      // Recheck the read-only projection on the user's click. The writer still validates the pinned revision.
      const fresh = await getVeloomClient().loom2.core.overview();
      if (!live.current) throw Error("已离开本次纠正");
      const next = fresh.documents.find((d) => d.id === target.id && d.status !== "restricted");
      const undo = request.kind === "undo";
      if (
        !next ||
        live.current.revision !== request.revision ||
        (!undo && !live.current.current) ||
        next.revision !== request.revision ||
        !validate(fresh, undo) ||
        (undo && !ownCorrection(next, saved, request.entry, target.proposal))
      ) {
        setExpired(true);
        await refresh();
        throw Error("事项或权限已变化，请重新核对。");
      }
      const same = !undo && ownCorrection(next, request.text, undefined, target.proposal);
      if (same && !same.canReassert) throw Error("已有这句纠正，未新增记录。");
    },
    onCommitted(request: MemoryInput) {
      if (request.kind === "undo") setUndone(true);
      else setSaved(request.text);
    },
  });
  const { working, blocked, text, error, submit } = state;
  const chat = target.origin === "chat";
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !working) close();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="vl-dialog-overlay" />
        <Dialog.Content
          className="vl-dialog-content lc lc-modal vl-correction"
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            editor.current?.focus();
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            if (origin.isConnected) origin.focus({ preventScroll: true });
          }}
        >
          <div>
            <Dialog.Title className="vl-dialog-title">
              {target.proposal ? "纠正事实" : "纠正脉络的判断"}
            </Dialog.Title>
            <Dialog.Description asChild>
              <div className="lc-secondary">
                {target.proposal ? (
                  target.subject
                ) : (
                  <>
                    {target.title} · v{target.revision}
                  </>
                )}
                {!target.proposal && target.subject !== target.title && <div>{target.subject}</div>}
              </div>
            </Dialog.Description>
          </div>
          {(row?.risk || isSensitiveMatter(doc)) && (
            <div className="lc-alert">
              <b>可能含敏感信息，请核对外发范围</b>
            </div>
          )}
          {saved ? (
            <div role="status">
              <strong>{undone ? "已撤销这次纠正" : "已记录这次纠正"}</strong>
              {!undone && <p>{saved}</p>}
              <small>
                {doc.status === "pending" &&
                  (doc.recheck ? "将用已读材料重新核对。" : "等待更新后重新核对。")}
                {chat && "发送前请重新核对引用。"}
              </small>
            </div>
          ) : (
            <>
              <textarea
                ref={editor}
                aria-label="写一句纠正"
                placeholder="这件事哪里需要纠正？"
                rows={3}
                readOnly={blocked}
                value={text}
                maxLength={240}
                onChange={(event) => state.write(event.target.value)}
                onKeyDown={(event) => {
                  if (
                    event.key === "Enter" &&
                    (event.metaKey || event.ctrlKey) &&
                    !event.nativeEvent.isComposing
                  ) {
                    event.preventDefault();
                    void submit();
                  }
                }}
              />
              {!changed && (
                <small>
                  {chat
                    ? "仅用于这件事，不会发送对话。旧引用失效后需重新选择。"
                    : "仅用于这件事。原建议会暂时撤下，等待重新核对。"}
                </small>
              )}
            </>
          )}
          {!!saved && <CoreRecheck doc={doc} disabled={blocked} onRefresh={refresh} />}
          {((!saved && changed) || error) && (
            <div role="alert" className="lc-alert">
              {error || "事项已变化。请关闭后重新选择要纠正的事项。"}
            </div>
          )}
          <div className="lc-bar">
            <small role="status">
              {working ? "处理中…" : !saved && text.length > 180 ? text.length + "/240" : ""}
            </small>
            <div className="lc-row vl-dialog-footer">
              {row && (
                <button type="button" disabled={blocked} onClick={() => void submit(row.id)}>
                  撤销这次纠正
                </button>
              )}
              <Dialog.Close asChild>
                <button className="vl-modal-text-btn" type="button" disabled={working}>
                  {saved || changed ? "关闭" : "取消"}
                </button>
              </Dialog.Close>
              {state.reload && (saved || !changed) && (
                <button type="button" disabled={working} onClick={() => void state.retryRefresh()}>
                  刷新事项
                </button>
              )}
              {!saved && !changed && !state.reload && (
                <button
                  className="vl-modal-pill-btn is-primary lc-primary"
                  type="button"
                  disabled={blocked || !text.trim() || state.stale}
                  onClick={() => void submit()}
                >
                  记录纠正
                </button>
              )}
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
