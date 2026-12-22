import { CalendarClock, ChevronRight, FolderOpen, ListTodo, MessageSquarePlus } from "lucide-react";
import { useT } from "../app/UseLocale.js";
import { matterCaption } from "./CoreOverview.js";
import { LoomiNavIcon } from "./LoomiNavIcon.js";
import type { WelcomeCardRow, WelcomeLaunchpadCard } from "./ChatWelcomeLaunchpadModel.js";

export interface ChatWelcomeLaunchpadProps {
  cards: readonly WelcomeLaunchpadCard[];
  onOpenHeader: (target: WelcomeLaunchpadCard["headerTarget"]) => void;
  onOpenRow: (row: WelcomeCardRow) => void;
  onInsertPrompt?: (prompt: string, row: WelcomeCardRow) => void;
}

function CardIcon({ id }: { id: WelcomeLaunchpadCard["id"] }) {
  switch (id) {
    case "todos":
      return <ListTodo size={14} strokeWidth={1.75} />;
    case "loom":
      return <LoomiNavIcon size={14} strokeWidth={1.75} />;
    case "schedule":
      return <CalendarClock size={14} strokeWidth={1.75} />;
    case "files":
      return <FolderOpen size={14} strokeWidth={1.75} />;
  }
}

export function ChatWelcomeLaunchpad({
  cards,
  onOpenHeader,
  onOpenRow,
  onInsertPrompt,
}: ChatWelcomeLaunchpadProps) {
  const { t } = useT();
  if (cards.length === 0) return null;

  return (
    <section
      className="vl-welcome-launchpad"
      data-card-count={cards.length}
      aria-label={t("chat.welcome.launchpadAria")}
    >
      {/* Wide & standard desktop layout: 1-3 restrained translucent cards */}
      <div className="vl-welcome-card-grid" data-count={cards.length}>
        {cards.map((card) => (
          <div key={card.id} className="vl-welcome-card">
            <button
              type="button"
              className="vl-welcome-card-head"
              onClick={() => onOpenHeader(card.headerTarget)}
              title={t("chat.welcome.viewAll", { title: card.title })}
            >
              <span className="vl-welcome-card-title-wrap">
                <span className="vl-welcome-card-icon" aria-hidden="true">
                  <CardIcon id={card.id} />
                </span>
                <span className="vl-welcome-card-title">{card.title}</span>
              </span>
              <span className="vl-welcome-card-head-right">
                {card.headerMeta && <span className="vl-welcome-card-meta">{card.headerMeta}</span>}
                <ChevronRight size={13} strokeWidth={1.75} className="vl-welcome-card-chevron" />
              </span>
            </button>

            <div className="vl-welcome-card-rows">
              {card.rows.map((row) => (
                <div key={row.id} className="vl-welcome-row-shell">
                  <button
                    type="button"
                    className="vl-welcome-row"
                    onClick={() => onOpenRow(row)}
                    title={row.title}
                    aria-label={
                      row.target.kind === "loom_doc"
                        ? [row.title, row.badge].filter(Boolean).join(" · ")
                        : undefined
                    }
                  >
                    <span className="vl-welcome-row-title">
                      {row.target.kind === "loom_doc" && !row.target.docId.startsWith("doc:")
                        ? matterCaption(row.title)
                        : row.title}
                    </span>
                    {row.badge && (
                      <span className={`vl-welcome-row-badge tone-${row.badgeTone ?? "neutral"}`}>
                        {row.badge}
                      </span>
                    )}
                    {!row.badge && row.meta && <span className="vl-welcome-row-meta">{row.meta}</span>}
                  </button>
                  {onInsertPrompt && row.chatPrompt && (
                    <button
                      type="button"
                      className="vl-welcome-row-ask"
                      title={t("chat.welcome.insertPrompt")}
                      aria-label={t("chat.welcome.insertPromptAria", { title: row.title })}
                      onClick={(e) => {
                        e.stopPropagation();
                        onInsertPrompt(row.chatPrompt!, row);
                      }}
                    >
                      <MessageSquarePlus size={12.5} strokeWidth={1.75} />
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>

      {/* Narrow chat column fallback (e.g., when Right Workbench Pane is docked open) */}
      <div
        className="vl-welcome-compact-strip"
        role="navigation"
        aria-label={t("chat.welcome.quickEntriesAria")}
      >
        {cards.map((card) => (
          <button
            key={card.id}
            type="button"
            className="vl-welcome-compact-pill"
            onClick={() => onOpenHeader(card.headerTarget)}
            title={t("chat.welcome.view", { title: card.title })}
          >
            <span className="vl-welcome-card-icon" aria-hidden="true">
              <CardIcon id={card.id} />
            </span>
            <span className="vl-welcome-compact-label">{card.title}</span>
            {card.headerMeta && <span className="vl-welcome-compact-meta">{card.headerMeta}</span>}
          </button>
        ))}
      </div>
    </section>
  );
}
