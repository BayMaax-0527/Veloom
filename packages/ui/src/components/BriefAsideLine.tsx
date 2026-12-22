import { formatLocaleDateTime } from "@veloom/shared/I18n.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import type { BriefAside, BriefItem } from "../../../shared/src/LoomBrief.js";
import type { CoreDocument, CoreState } from "../../../shared/src/LoomCoreTypes.js";
import { useLearning } from "./CoreLearning.js";

interface Props {
  state: CoreState;
  item: BriefItem;
  aside: BriefAside;
  busy: boolean;
  refresh(): Promise<void>;
  dismiss(): void;
}

function current(state: CoreState, aside: BriefAside, item: BriefItem) {
  if (
    !state.options.enabled ||
    state.options.revision !== state.brief?.scope ||
    state.brief.aside?.id !== aside.id ||
    !state.brief.items.some(
      (i) => i.id === item.id && i.matter === item.matter && i.revision === item.revision
    )
  )
    return;
  return state.documents.find(
    (d) =>
      d.id === item.matter &&
      d.revision === item.revision &&
      d.status === "current" &&
      !d.pendingStage &&
      !d.risk &&
      d.proposals.some((p) => p.id === item.proposal && p.state !== "changed")
  );
}

export function BriefAsideLine(props: Props) {
  const { aside, item, state } = props;
  const doc = current(state, aside, item);
  if (!doc) return null;
  if (aside.kind === "training") {
    const course = state.documents.find(
      (d) =>
        d.id === aside.course.matter &&
        d.revision === aside.course.revision &&
        d.status === "current" &&
        !d.pendingStage
    );
    if (
      !course?.evidence.some((e) => e.id === aside.course.id) ||
      !doc.evidence.some((e) => e.id === aside.workRef)
    )
      return null;
    const when = formatLocaleDateTime(new Date(aside.start), { month: "long", day: "numeric" });
    return (
      <small className="lb-aside">
        {when}已报名的公开培训涵盖「{aside.topic}」，或许能帮你解决这个问题。
      </small>
    );
  }
  if (!doc.unknowns.some((note) => note.trim() === aside.text)) return null;
  return <OptionalAnswer {...props} doc={doc} question={aside.text} />;
}

function OptionalAnswer({
  doc,
  state,
  item,
  aside,
  question,
  busy,
  refresh,
  dismiss,
}: Props & { doc: CoreDocument; question: string }) {
  const [answering, setAnswering] = useState(false);
  const answer = useLearning({
    doc,
    disabled: busy,
    onRefresh: refresh,
    async beforeCommit() {
      const latest = await getVeloomClient().loom2.core.overview();
      if (
        latest.options.revision !== state.options.revision ||
        !current(latest, aside, item) ||
        latest.brief?.aside?.kind !== "question" ||
        latest.brief.aside.text !== question
      )
        throw new Error("相关内容已变化，这条补充没有写入。");
    },
    onCommitted() {
      dismiss();
    },
  });
  return (
    <Dialog.Root
      open={answering}
      onOpenChange={(open) => {
        if (!answer.working) setAnswering(open);
      }}
    >
      <Dialog.Trigger asChild>
        <button className="lb-aside vl-modal-text-btn" type="button" disabled={busy}>
          可选补充 · {question}
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="vl-dialog-overlay lb-supplement-shade" />
        <Dialog.Content className="vl-dialog-content lc lc-modal lb-supplement">
          <div className="lc-bar lc-modal-head">
            <Dialog.Title className="vl-dialog-title">补充说明</Dialog.Title>
            <Dialog.Close asChild>
              <button type="button" className="vl-settings-close" aria-label="关闭" disabled={answer.working}>
                <X size={16} />
              </button>
            </Dialog.Close>
          </div>
          <Dialog.Description className="vl-dialog-desc">{question}</Dialog.Description>
          <textarea
            aria-label="补充说明"
            rows={3}
            maxLength={240}
            value={answer.text}
            readOnly={answer.blocked}
            onChange={(event) => answer.write(event.target.value)}
          />
          {answer.error && <p className="lc-alert">{answer.error}</p>}
          <div className="lc-bar">
            <small>只补充这件事，不回答也不影响后续工作。</small>
            <button
              className="vl-modal-pill-btn is-primary lc-primary"
              type="button"
              disabled={answer.blocked || !answer.text.trim()}
              onClick={() => void answer.submit()}
            >
              记录补充
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
