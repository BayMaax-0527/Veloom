import type { ActionCardAction, ActionCardItem } from "@veloom/shared";
import { CheckCircle2, FileText, Send, Settings, Sparkles, X } from "lucide-react";
import { useState } from "react";
import { useT } from "../app/UseLocale.js";
import { Badge, Button, Card, CardBody, CardHeader } from "../primitives/Index.js";
import styles from "./ActionCardTail.module.css";

export interface ActionCardTailProps {
  cards: readonly ActionCardItem[];
  projectRoot?: string | null;
  onOpenFile?: (filePath: string, line?: number) => void;
  onSendPrompt?: (prompt: string) => void;
  onOpenSettings?: (section?: string) => void;
  onResolveCard: (
    cardId: string,
    resolution: { status: "applied" | "dismissed"; actionId?: string }
  ) => Promise<{ ok: boolean; error?: string } | void> | void;
}

function resolveProjectFilePath(rawPath: string, projectRoot?: string | null): string | null {
  const cleaned = rawPath.trim();
  if (!cleaned) return null;
  if (cleaned.startsWith("/") || /^[A-Za-z]:[\\/]/.test(cleaned)) {
    return cleaned;
  }
  if (!projectRoot) return null;
  const base = projectRoot.replace(/[\\/]+$/, "");
  return `${base}/${cleaned.replace(/^\/+/, "")}`;
}

function renderCardIcon(kind: ActionCardItem["kind"]) {
  switch (kind) {
    case "open_file":
      return <FileText size={14} />;
    case "send_prompt":
      return <Send size={14} />;
    case "open_settings":
      return <Settings size={14} />;
    default:
      return <Sparkles size={14} />;
  }
}

function renderActionIcon(kind: ActionCardAction["kind"]) {
  switch (kind) {
    case "open_file":
      return <FileText size={13} aria-hidden="true" />;
    case "send_prompt":
      return <Send size={13} aria-hidden="true" />;
    case "open_settings":
      return <Settings size={13} aria-hidden="true" />;
    default:
      return null;
  }
}

export function ActionCardTail({
  cards,
  projectRoot = null,
  onOpenFile,
  onSendPrompt,
  onOpenSettings,
  onResolveCard,
}: ActionCardTailProps) {
  const { t } = useT();
  const [busyCardIds, setBusyCardIds] = useState<ReadonlySet<string>>(() => new Set());

  const visibleCards = cards.filter((card) => card.status !== "dismissed");
  if (visibleCards.length === 0) return null;

  const handleActionClick = async (card: ActionCardItem, action: ActionCardAction) => {
    if (busyCardIds.has(card.id)) return;
    setBusyCardIds((prev) => new Set(prev).add(card.id));
    try {
      if (action.kind === "dismiss") {
        await onResolveCard(card.id, { status: "dismissed", actionId: action.id });
        return;
      }

      if (action.kind === "open_file") {
        const rawPath = action.payload?.path || action.payload?.filePath || "";
        const resolved = resolveProjectFilePath(rawPath, projectRoot);
        const rawLine = action.payload?.line ? Number.parseInt(action.payload.line, 10) : undefined;
        const line = rawLine && Number.isFinite(rawLine) && rawLine > 0 ? rawLine : undefined;
        if (resolved) {
          onOpenFile?.(resolved, line);
        }
        await onResolveCard(card.id, { status: "applied", actionId: action.id });
        return;
      }

      if (action.kind === "send_prompt") {
        const promptText = (action.payload?.prompt || action.payload?.text || action.label).trim();
        if (promptText) {
          onSendPrompt?.(promptText);
        }
        await onResolveCard(card.id, { status: "applied", actionId: action.id });
        return;
      }

      if (action.kind === "open_settings") {
        onOpenSettings?.(action.payload?.section || undefined);
        await onResolveCard(card.id, { status: "applied", actionId: action.id });
      }
    } finally {
      setBusyCardIds((prev) => {
        const next = new Set(prev);
        next.delete(card.id);
        return next;
      });
    }
  };

  return (
    <div className={styles.tailRoot} role="region" aria-label={t("aw.actionCard.regionAria")}>
      {visibleCards.map((card) => {
        const isApplied = card.status === "applied";
        const isBusy = busyCardIds.has(card.id);
        const dismissAction = card.actions.find((action) => action.kind === "dismiss");
        const interactiveActions = card.actions.filter((action) => action.kind !== "dismiss");
        return (
          <Card
            key={card.id}
            tone={isApplied ? "tinted" : "default"}
            padding="sm"
            className={[styles.card, isApplied ? styles.cardApplied : ""].filter(Boolean).join(" ")}
          >
            <CardHeader
              title={
                <span className={styles.titleRow}>
                  <span className={styles.iconWrap} aria-hidden="true">
                    {isApplied ? <CheckCircle2 size={14} /> : renderCardIcon(card.kind)}
                  </span>
                  <span>{card.title}</span>
                  {isApplied && (
                    <Badge tone="success" size="sm">
                      {t("aw.actionCard.appliedBadge")}
                    </Badge>
                  )}
                </span>
              }
              subtitle={card.summary}
              trailing={
                <Button
                  variant="ghost"
                  size="sm"
                  iconOnly
                  className={styles.dismissBtn}
                  disabled={isBusy}
                  title={t("aw.actionCard.dismissAria")}
                  aria-label={t("aw.actionCard.dismissAria")}
                  onClick={() =>
                    void onResolveCard(
                      card.id,
                      dismissAction
                        ? { status: "dismissed", actionId: dismissAction.id }
                        : { status: "dismissed" }
                    )
                  }
                >
                  <X size={13} />
                </Button>
              }
            />
            {interactiveActions.length > 0 && (
              <CardBody>
                <div className={styles.actionsRow}>
                  {interactiveActions.map((action) => {
                    const variant = action.primary && !isApplied ? "primary" : "secondary";
                    return (
                      <Button
                        key={action.id}
                        variant={variant}
                        size="sm"
                        disabled={isBusy}
                        onClick={() => void handleActionClick(card, action)}
                      >
                        {renderActionIcon(action.kind)}
                        <span>{action.label}</span>
                      </Button>
                    );
                  })}
                </div>
              </CardBody>
            )}
          </Card>
        );
      })}
    </div>
  );
}
