import type { LiteCardView, LiteCitation } from "@veloom/shared/LoomLite";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useState } from "react";
import type { AgentController } from "../app/UseProactiveAgent.js";
import { Button } from "../primitives/Button.js";
import {
  InlineFactEditor,
  workDateFormatter as date,
  WorkSources as Sources,
} from "./RightAgentWorkEditors.js";
import insp from "./RightAgentWorkInspector.module.css";

interface RightAgentWorkEvidenceProps {
  agent: AgentController;
  card?: LiteCardView;
  originals: LiteCitation[];
  stale: boolean;
  defaultOpen?: boolean;
}

export function RightAgentWorkEvidence({
  agent,
  card,
  originals,
  stale,
  defaultOpen = false,
}: RightAgentWorkEvidenceProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [editingFactId, setEditingFactId] = useState<string>();
  const facts = card?.facts ?? [];
  const standaloneOriginals = originals.filter(
    (c) =>
      !facts.some((fact) => fact.citations.some((r) => r.originalId === c.originalId && r.quote === c.quote))
  );
  if (!facts.length && !standaloneOriginals.length) return null;

  const title = facts.length ? "记忆与依据" : "查看依据";
  const countSummary = [
    facts.length ? `${facts.length} 条事实` : "",
    originals.length ? `${originals.length} 条原件` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <section className={insp.evSection} aria-label={title}>
      <button type="button" className={insp.evToggle} aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className={insp.evToggleLeft}>
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <span>{title}</span>
          {countSummary && <span className={insp.evToggleHint}>· {countSummary}</span>}
        </span>
        <span className={insp.evToggleHint}>{open ? "收起" : "展开"}</span>
      </button>

      {open && (
        <div className={insp.evBody}>
          {facts.map((fact) => (
            <div key={fact.id} className={insp.evFactCard}>
              {editingFactId === fact.id ? (
                <InlineFactEditor agent={agent} fact={fact} close={() => setEditingFactId(undefined)} />
              ) : (
                <>
                  <div className={insp.evFactText}>{fact.text}</div>
                  <div className={insp.evFactMeta}>
                    <span>
                      适用期 {date.format(fact.validFrom)} 起
                      {fact.invalidAt ? `，至 ${date.format(fact.invalidAt)}` : ""}
                    </span>
                    <span>
                      {date.format(fact.createdAt)} 记录
                      {fact.recordedUntil ? `，于 ${date.format(fact.recordedUntil)} 更新` : ""}
                    </span>
                  </div>
                  <Sources list={fact.citations} />
                  {!stale && !fact.recordedUntil && (
                    <div className={insp.evFactActions}>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={!!agent.pending}
                        onClick={() => setEditingFactId(fact.id)}
                      >
                        更正记忆
                      </Button>
                      {fact.ownerCorrection && (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={!!agent.pending}
                          onClick={() => void agent.run({ op: "undo", factId: fact.id })}
                        >
                          撤销更正
                        </Button>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          ))}
          <Sources list={standaloneOriginals} />
        </div>
      )}
    </section>
  );
}
