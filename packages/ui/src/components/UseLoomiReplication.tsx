import type {
  LiteDomain,
  LiteExecution,
  LoomiReplicationAction,
  LoomiReplicationState,
} from "@veloom/shared/LoomLite";
import { type ComponentProps, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { useVeloomClient } from "../services/VeloomClient.js";
import styles from "./ComposerInteractionTakeover.module.css";
import { MinimizedQuestionPill } from "./ComposerWorkflowControls.js";
import { GoalBar } from "./GoalBar.js";
import type { LoomiComposer } from "./LoomiComposer.js";
import { readSavedLoomiModelChoice } from "./LoomiModelChoice.js";
import { QuestionComposerCard } from "./QuestionComposerCard.js";

type Conversation = ComponentProps<typeof LoomiComposer>["agent"];

export function useLoomiReplication(
  agent: Conversation,
  enabled: boolean,
  projectId: string | undefined,
  defaultDomain: LiteDomain,
  executions: LiteExecution[] | undefined,
  hasApproval: boolean,
  popup?: {
    onReply: (
      reply: Awaited<ReturnType<import("@veloom/shared/Types.js").VeloomApi["loomiPopup"]["chat"]>>
    ) => void;
    onExecution: (execution: LiteExecution) => void;
  }
) {
  const { loomiPopup } = useVeloomClient();
  const current = agent.current(enabled);
  const domain = agent.focusedDomain || current.draft.domain || defaultDomain;
  const focusedCardId = agent.card?.id;
  const focusedTurnId = agent.brief?.id;
  const focusedCardIds = agent.brief?.cardIds;
  const productId = agent.product?.id;
  const workId = agent.work?.id;
  const scope = useMemo(
    () => ({ projectId, domain, focusedCardId, focusedCardIds, focusedTurnId, productId, workId }),
    [projectId, domain, focusedCardId, focusedCardIds, focusedTurnId, productId, workId]
  );
  const [snapshot, setSnapshot] = useState<{ scope: typeof scope; state: LoomiReplicationState }>();
  const [minimized, setMinimized] = useState<string>();
  const [saving, setSaving] = useState(false);
  const locked = useRef(false);
  const observeRun = useEffectEvent(async (sessionId: string) => {
    if (!popup || executions?.length) return;
    const context = await loomiPopup.context();
    const execution = context.executions?.find(
      (item) => item.origin === "popup" && item.sessionId === sessionId
    );
    if (execution) popup.onExecution(execution);
  });
  useEffect(() => {
    if (!enabled || !loomiPopup?.getReplication) return;
    let version = 0;
    function load() {
      const request = ++version;
      void loomiPopup
        .getReplication(scope)
        .then((state) => {
          if (request === version) setSnapshot({ scope, state });
        })
        .catch(() => {
          if (request === version) setSnapshot(undefined);
        });
    }
    const unsubscribe = loomiPopup.onReplicationChanged((sessionId) => {
      load();
      void observeRun(sessionId).catch(() => {});
    });
    load();
    return () => {
      version++;
      unsubscribe();
    };
  }, [enabled, loomiPopup, scope]);

  const state = enabled && current.mode === "chat" && snapshot?.scope === scope ? snapshot.state : null;
  const goal = state?.goal;
  async function control(sessionId: string, action: LoomiReplicationAction) {
    const result = await loomiPopup.controlReplication(sessionId, action);
    if (result.reply) popup?.onReply(result.reply);
    return result;
  }
  const question = goal?.status === "waiting_user" ? (state?.pendingQuestion ?? goal.question) : undefined;
  const answering = Boolean(question && minimized !== question.id && !hasApproval);
  function minimize() {
    setMinimized(question?.id);
    requestAnimationFrame(() => document.getElementById("agent-input")?.focus());
  }
  const slot = goal ? (
    <div className={styles.loomiDock}>
      <GoalBar
        goal={goal}
        onPause={(id) => control(id, "pause")}
        onResume={(id) => {
          const savedModel = readSavedLoomiModelChoice();
          return control(id, savedModel ? { action: "resume", ...savedModel } : "resume");
        }}
        onClear={(id) => control(id, "clear")}
      />
      {question &&
        !hasApproval &&
        (answering ? (
          <QuestionComposerCard
            key={question.id}
            request={question}
            onAnswer={(answer) => control(goal.sessionId, { ...answer, ...readSavedLoomiModelChoice() })}
            onMinimize={minimize}
          />
        ) : (
          <MinimizedQuestionPill visible onReopen={() => setMinimized(undefined)} />
        ))}
    </div>
  ) : null;

  // The current run still owns its submitted draft and lock while ask_user
  // waits. Keep new text and files separate so neither send clears the other.
  let composer = agent;
  if (question && goal) {
    const live = executions?.some((execution) => execution.sessionId)
      ? executions.some((execution) => execution.sessionId === goal.sessionId)
      : agent.pending === "chat" || agent.chatPending;
    const key = "supplement:" + goal.sessionId;
    const draft = agent.read(key);
    if (live || draft.text || draft.attachments.length) {
      composer = {
        ...agent,
        locked,
        saving,
        setSaving,
        chatPending: false,
        pending: agent.pending === "chat" ? undefined : agent.pending,
        current: () => ({ mode: "chat", key, draft }),
        run: async (request) => {
          if (!live || request.op !== "chat") return agent.run(request);
          const { text, attachments, privacyProtected, providerId, modelId, modeId } = request;
          const result = await control(goal.sessionId, {
            text,
            attachments,
            ...(privacyProtected !== undefined ? { privacyProtected } : {}),
            ...(providerId !== undefined ? { providerId } : {}),
            ...(modelId !== undefined ? { modelId } : {}),
            ...(modeId !== undefined ? { modeId } : {}),
          });
          if (!result.ok && result.error) agent.setError(result.error);
          return result.ok;
        },
      };
    }
  }
  return {
    slot,
    answering,
    composer,
    minimize,
    waiting: Boolean(question),
    supplement: goal?.status === "waiting_user" ? goal.replication?.mode : undefined,
  };
}
