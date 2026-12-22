import { formatLocaleDateTime } from "@veloom/shared/I18n.js";
import type { CoreDocument } from "../../../shared/src/LoomCoreTypes.js";

const label = { risk: "风险", opportunity: "机会", problem: "问题", goal: "长期目标可能受影响" };
const dateText = (when: string) =>
  formatLocaleDateTime(new Date(when), { year: "numeric", month: "long", day: "numeric" });

export function CoreContextNotes({ doc, open }: { doc: CoreDocument; open(id: string): void }) {
  if (doc.status !== "current" || doc.pendingStage) return null;
  const facts = new Map(doc.evidence.map((e) => [e.id, e]));
  const previous = doc.lookback;
  const notes = doc.insights?.filter((item) => item.refs.length && item.refs.every((id) => facts.has(id)));
  return (
    <>
      {notes?.map((item) => (
        <section className="lc-summary" key={item.kind + "." + item.refs.join(".")}>
          <b>{label[item.kind]}</b>
          <p>{item.note}</p>
          <div className="lc-row">
            {item.refs.map((id, i) => (
              <button type="button" key={id} onClick={() => open(id)}>
                {notes.length === 1 && item.refs.length === 1 ? "查看依据" : "依据 " + (i + 1)} ·{" "}
                {facts.get(id)?.title.slice(0, 32)}
              </button>
            ))}
          </div>
        </section>
      ))}
      {previous && facts.has(previous.request) && (
        <section id="lc-lookback" className="lc-summary">
          <div className="lc-bar">
            <b>历史原件核对</b>
            <button type="button" onClick={() => open(previous.request)}>
              此次核对缘由
            </button>
          </div>
          {previous.status === "matched" && previous.quote ? (
            <>
              {previous.risk && (
                <p className="lc-risk">
                  <b>可能含敏感信息，请核对外发范围</b>
                </p>
              )}
              <p>{previous.quote}</p>
              <small>
                {dateText(previous.when)}的记录，{dateText(previous.checkedAt)}
                核对过原版本。仅供回顾，本期情况仍需依据本期材料判断。
              </small>
            </>
          ) : (
            <p>未能核实{dateText(previous.when)}的原版本。已停止补查，本期判断未引用这份材料。</p>
          )}
        </section>
      )}
    </>
  );
}
