import { formatLocaleDateTime, type I18nKey } from "@veloom/shared/I18n.js";
import type { CoreDocument } from "../../../shared/src/LoomCoreTypes.js";
import { useT } from "../app/UseLocale.js";

const labelKeys: Record<"risk" | "opportunity" | "problem" | "goal", I18nKey> = {
  risk: "cc.contextNotes.risk",
  opportunity: "cc.contextNotes.opportunity",
  problem: "cc.contextNotes.problem",
  goal: "cc.contextNotes.goal",
};
const dateText = (when: string) =>
  formatLocaleDateTime(new Date(when), { year: "numeric", month: "long", day: "numeric" });

export function CoreContextNotes({ doc, open }: { doc: CoreDocument; open(id: string): void }) {
  const { t } = useT();
  if (doc.status !== "current" || doc.pendingStage) return null;
  const facts = new Map(doc.evidence.map((e) => [e.id, e]));
  const previous = doc.lookback;
  const notes = doc.insights?.filter((item) => item.refs.length && item.refs.every((id) => facts.has(id)));
  return (
    <>
      {notes?.map((item) => (
        <section className="lc-summary" key={item.kind + "." + item.refs.join(".")}>
          <b>{t(labelKeys[item.kind])}</b>
          <p>{item.note}</p>
          <div className="lc-row">
            {item.refs.map((id, i) => (
              <button type="button" key={id} onClick={() => open(id)}>
                {notes.length === 1 && item.refs.length === 1
                  ? t("cc.contextNotes.viewEvidence")
                  : t("cc.contextNotes.evidenceN", { index: i + 1 })}{" "}
                · {facts.get(id)?.title.slice(0, 32)}
              </button>
            ))}
          </div>
        </section>
      ))}
      {previous && facts.has(previous.request) && (
        <section id="lc-lookback" className="lc-summary">
          <div className="lc-bar">
            <b>{t("cc.contextNotes.lookbackTitle")}</b>
            <button type="button" onClick={() => open(previous.request)}>
              {t("cc.contextNotes.lookbackReason")}
            </button>
          </div>
          {previous.status === "matched" && previous.quote ? (
            <>
              {previous.risk && (
                <p className="lc-risk">
                  <b>{t("cc.common.sensitiveCaution")}</b>
                </p>
              )}
              <p>{previous.quote}</p>
              <small>
                {t("cc.contextNotes.lookbackMatched", {
                  when: dateText(previous.when),
                  checkedAt: dateText(previous.checkedAt),
                })}
              </small>
            </>
          ) : (
            <p>{t("cc.contextNotes.lookbackUnmatched", { when: dateText(previous.when) })}</p>
          )}
        </section>
      )}
    </>
  );
}
