import type { SearchLocation } from "@veloom/shared";
import type { LiteCardView, LiteCitation } from "@veloom/shared/LoomLite";
import { ChevronDown, ChevronRight, Lightbulb } from "lucide-react";
import { useState } from "react";
import { useT } from "../app/UseLocale.js";
import type { AgentController } from "../app/UseProactiveAgent.js";
import { Button } from "../primitives/Button.js";
import {
  InlineFactEditor,
  workDateFormatter as date,
  WorkSources as Sources,
} from "./RightAgentWorkEditors.js";
import insp from "./RightAgentWorkInspector.module.css";
import cardStyles from "./LoomiCards.module.css";

interface RightAgentWorkEvidenceProps {
  agent: AgentController;
  card?: LiteCardView;
  originals: LiteCitation[];
  stale: boolean;
  defaultOpen?: boolean;
  project?: { id: string; path: string } | null;
  onOpenFile?: (filePath: string, location?: SearchLocation) => void;
}

export function RightAgentWorkEvidence({
  agent,
  card,
  originals,
  stale,
  defaultOpen = false,
  project,
  onOpenFile,
}: RightAgentWorkEvidenceProps) {
  const { t } = useT();
  const [open, setOpen] = useState(defaultOpen);
  const [editingFactId, setEditingFactId] = useState<string>();
  const facts = card?.facts ?? [];
  const isFactInspect = Boolean(card?.id.startsWith("fact-inspect:"));
  const allowFactActions = !stale || isFactInspect;
  const standaloneOriginals = originals.filter(
    (c) =>
      !facts.some((fact) => fact.citations.some((r) => r.originalId === c.originalId && r.quote === c.quote))
  );
  if (!facts.length && !standaloneOriginals.length) return null;

  const title = facts.length ? t("dr.ev.memoryAndBasis") : t("dr.ev.viewBasis");
  const countSummary = [
    facts.length ? t("dr.ev.factCount", { count: facts.length }) : "",
    originals.length ? t("dr.ev.originalCount", { count: originals.length }) : "",
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <article className={`${cardStyles.card} ${insp.paneCard}`} aria-label={title}>
      <button
        type="button"
        className={insp.evCardBtn}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={insp.evCardLeft}>
          <span className={insp.evCardIcon} aria-hidden="true">
            <Lightbulb size={13} />
          </span>
          <span className={insp.evCardTitle}>{title}</span>
          {countSummary && <span className={insp.evCardHint}>· {countSummary}</span>}
        </span>
        <span className={insp.evCardHint}>
          <span>{open ? t("common.collapse") : t("dr.expand")}</span>
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </span>
      </button>

      {open && (
        <div className={cardStyles.body}>
          {facts.map((fact) => (
            <div key={fact.id} className={insp.evFactCard}>
              {editingFactId === fact.id ? (
                <InlineFactEditor agent={agent} fact={fact} close={() => setEditingFactId(undefined)} />
              ) : (
                <>
                  <div className={insp.evFactText}>{fact.text}</div>
                  <div className={insp.evFactMeta}>
                    {fact.factKind === "preference" &&
                      (fact.basisKind === "owner" || fact.basisKind === "inferred") && (
                        <span>
                          {fact.basisKind === "owner"
                            ? t("lc.rich.ownerExplicit")
                            : t("lc.rich.inferredPreferenceBasis", {
                                count: fact.preferenceEvidenceCount ?? 1,
                              })}
                          {fact.scopeTarget
                            ? ` · ${t("lc.rich.preferenceTarget", { target: fact.scopeTarget })}`
                            : ""}
                        </span>
                      )}
                    <span>
                      {fact.invalidAt
                        ? t("dr.ev.validRange", {
                            from: date.format(fact.validFrom),
                            to: date.format(fact.invalidAt),
                          })
                        : t("dr.ev.validFrom", { from: date.format(fact.validFrom) })}
                    </span>
                    <span>
                      {fact.preferenceStopped
                        ? t("lc.rich.preferenceStopped")
                        : fact.recordedUntil
                          ? t("dr.ev.recordedRange", {
                              at: date.format(fact.createdAt),
                              until: date.format(fact.recordedUntil),
                            })
                          : t("dr.ev.recordedAt", { at: date.format(fact.createdAt) })}
                    </span>
                  </div>
                  <Sources list={fact.citations} project={project} onOpenFile={onOpenFile} />
                  {allowFactActions && !fact.recordedUntil && !fact.preferenceStopped && (
                    <div className={insp.evFactActions}>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={!!agent.pending}
                        onClick={() => setEditingFactId(fact.id)}
                      >
                        {t("dr.ev.correctMemory")}
                      </Button>
                      {fact.factKind === "preference" && fact.basisKind === "inferred" && (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={!!agent.pending}
                          onClick={() => void agent.run({ op: "stopPreference", factId: fact.id })}
                        >
                          {t("lc.rich.stopPreference")}
                        </Button>
                      )}
                      {fact.ownerCorrection && (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={!!agent.pending}
                          onClick={() => void agent.run({ op: "undo", factId: fact.id })}
                        >
                          {t("dr.ev.undoCorrection")}
                        </Button>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          ))}
          <Sources list={standaloneOriginals} project={project} onOpenFile={onOpenFile} />
        </div>
      )}
    </article>
  );
}
