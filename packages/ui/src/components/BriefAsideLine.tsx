import { formatLocaleDateTime } from "@veloom/shared/I18n.js";
import { useT } from "../app/UseLocale.js";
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
  const { t } = useT();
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
    return <small className="lb-aside">{t("cm.aside.trainingHint", { when, topic: aside.topic })}</small>;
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
  const { t } = useT();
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
        throw new Error(t("cm.aside.contentChanged"));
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
          {t("cm.aside.optionalPrefix", { question })}
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="vl-dialog-overlay lb-supplement-shade" />
        <Dialog.Content className="vl-dialog-content lc lc-modal lb-supplement">
          <div className="lc-bar lc-modal-head">
            <Dialog.Title className="vl-dialog-title">{t("cm.aside.dialogTitle")}</Dialog.Title>
            <Dialog.Close asChild>
              <button
                type="button"
                className="vl-settings-close"
                aria-label={t("common.close")}
                disabled={answer.working}
              >
                <X size={16} />
              </button>
            </Dialog.Close>
          </div>
          <Dialog.Description className="vl-dialog-desc">{question}</Dialog.Description>
          <textarea
            aria-label={t("cm.aside.dialogTitle")}
            rows={3}
            maxLength={240}
            value={answer.text}
            readOnly={answer.blocked}
            onChange={(event) => answer.write(event.target.value)}
          />
          {answer.error && <p className="lc-alert">{answer.error}</p>}
          <div className="lc-bar">
            <small>{t("cm.aside.optionalFootnote")}</small>
            <button
              className="vl-modal-pill-btn is-primary lc-primary"
              type="button"
              disabled={answer.blocked || !answer.text.trim()}
              onClick={() => void answer.submit()}
            >
              {t("cm.aside.submitBtn")}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
