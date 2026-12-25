import type { ActionCardAction, ActionCardItem } from "@veloom/shared";
import { CheckCircle2, FileText, Send, Settings, Sparkles, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { Badge, Button, Card, CardBody, CardHeader } from "../primitives/Index.js";
import { sanitizeTrustDisplayText } from "./ComputerUseAuthCard.js";
import styles from "./ActionCardTail.module.css";

const DEFAULT_SENSITIVE_FILE_PATTERNS = [
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "credentials.json",
  ".netrc",
  ".npmrc",
  ".pypirc",
] as const;

const SENSITIVE_DIR_SEGMENTS = new Set([".ssh", ".aws", ".gnupg", ".kube"]);

function matchLinearGlob(input: string, pattern: string): boolean {
  const s = input.toLowerCase();
  const p = pattern.toLowerCase();
  let si = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (si < s.length) {
    if (pi < p.length && (p[pi] === "?" || p[pi] === s[si])) {
      si += 1;
      pi += 1;
    } else if (pi < p.length && p[pi] === "*") {
      starIdx = pi;
      matchIdx = si;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      si = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === "*") pi += 1;
  return pi === p.length;
}

function normalizePosixLikePath(rawPath: string): { normalized: string; isAbsolute: boolean } | null {
  const cleaned = rawPath.trim().replaceAll("\\", "/");
  if (!cleaned || cleaned.includes("\0")) return null;
  const winDriveMatch = /^([A-Za-z]:)(?:\/(.*))?$/.exec(cleaned);
  const isAbsolute = Boolean(winDriveMatch) || cleaned.startsWith("/");
  const prefix = winDriveMatch ? winDriveMatch[1]! : isAbsolute ? "" : "";
  const rest = winDriveMatch ? (winDriveMatch[2] ?? "") : cleaned;
  const stack: string[] = [];
  for (const seg of rest.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0) stack.pop();
      else if (!isAbsolute) return null;
    } else {
      stack.push(seg);
    }
  }
  if (winDriveMatch) {
    return { normalized: `${prefix}/${stack.join("/")}`, isAbsolute: true };
  }
  return {
    normalized: isAbsolute ? `/${stack.join("/")}` : stack.join("/"),
    isAbsolute,
  };
}

function isProtectedActionCardPath(normalizedPath: string, extraPatterns?: readonly string[]): boolean {
  const lower = normalizedPath.toLowerCase();
  if (lower.includes("/.config/gh/") || lower.includes("/library/keychains/")) {
    return true;
  }
  const segments = normalizedPath.split("/").filter(Boolean);
  if (segments.some((seg) => SENSITIVE_DIR_SEGMENTS.has(seg.toLowerCase()))) {
    return true;
  }
  const base = segments[segments.length - 1] ?? "";
  const patterns = extraPatterns?.length
    ? [...DEFAULT_SENSITIVE_FILE_PATTERNS, ...extraPatterns]
    : DEFAULT_SENSITIVE_FILE_PATTERNS;
  for (const rawRule of patterns) {
    const rule = rawRule.trim();
    if (!rule) continue;
    if (
      matchLinearGlob(base, rule) ||
      matchLinearGlob(normalizedPath, rule) ||
      segments.some((seg) => matchLinearGlob(seg, rule))
    ) {
      return true;
    }
  }
  return false;
}

export function resolveSafeActionCardFilePath(
  rawPath: string,
  projectRoot?: string | null,
  protectedFilePatterns?: readonly string[]
): string | null {
  const cleaned = sanitizeTrustDisplayText(rawPath).text.trim();
  if (!cleaned || !projectRoot?.trim()) return null;
  const rootInfo = normalizePosixLikePath(projectRoot);
  if (!rootInfo || !rootInfo.isAbsolute) return null;
  const rootNorm = rootInfo.normalized.replace(/\/+$/, "");
  const isWinRoot = /^[A-Za-z]:/.test(rootNorm);

  const rawNorm = cleaned.replaceAll("\\", "/");
  const isRawAbs = rawNorm.startsWith("/") || /^[A-Za-z]:\//.test(rawNorm);
  const candidateInput = isRawAbs ? rawNorm : `${rootNorm}/${rawNorm}`;
  const resolvedInfo = normalizePosixLikePath(candidateInput);
  if (!resolvedInfo || !resolvedInfo.isAbsolute) return null;
  const resolved = resolvedInfo.normalized;

  const cmpRoot = isWinRoot ? rootNorm.toLowerCase() : rootNorm;
  const cmpResolved = isWinRoot ? resolved.toLowerCase() : resolved;
  if (cmpResolved !== cmpRoot && !cmpResolved.startsWith(`${cmpRoot}/`)) {
    return null;
  }
  if (cmpResolved === cmpRoot) return null;

  const relativePath = resolved.slice(rootNorm.length + 1);
  if (isProtectedActionCardPath(relativePath, protectedFilePatterns)) {
    return null;
  }
  if (isProtectedActionCardPath(resolved, protectedFilePatterns)) {
    return null;
  }
  return resolved;
}

export interface ActionCardTailProps {
  cards: readonly ActionCardItem[];
  projectRoot?: string | null;
  protectedFilePatterns?: readonly string[];
  onOpenFile?: (filePath: string, line?: number) => void;
  onSendPrompt?: (prompt: string) => void;
  onOpenSettings?: (section?: string) => void;
  onResolveCard: (
    cardId: string,
    resolution: { status: "applied" | "dismissed"; actionId?: string }
  ) => Promise<{ ok: boolean; error?: string } | void> | void;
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

function getActionPromptText(action: ActionCardAction): string {
  return sanitizeTrustDisplayText(action.payload?.prompt || action.payload?.text || action.label, {
    multiline: true,
  }).text.trim();
}

export function ActionCardTail({
  cards,
  projectRoot = null,
  protectedFilePatterns,
  onOpenFile,
  onSendPrompt,
  onOpenSettings,
  onResolveCard,
}: ActionCardTailProps) {
  const { t } = useT();
  const [busyCardIds, setBusyCardIds] = useState<ReadonlySet<string>>(() => new Set());
  const [blockedErrorByCard, setBlockedErrorByCard] = useState<Record<string, string>>({});
  const busyCardIdsRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const visibleCards = cards.filter((card) => card.status !== "dismissed");
  if (visibleCards.length === 0) return null;

  const runWithCardLock = async (
    cardId: string,
    work: () => Promise<{ ok: boolean; error?: string } | void> | void
  ) => {
    if (busyCardIdsRef.current.has(cardId)) return;
    busyCardIdsRef.current.add(cardId);
    setBusyCardIds(new Set(busyCardIdsRef.current));
    setBlockedErrorByCard((prev) => {
      if (!(cardId in prev)) return prev;
      const next = { ...prev };
      delete next[cardId];
      return next;
    });
    try {
      const res = await work();
      if (mountedRef.current && res && typeof res === "object" && "ok" in res && !res.ok && res.error) {
        setBlockedErrorByCard((prev) => ({ ...prev, [cardId]: res.error! }));
      }
    } catch (err) {
      if (mountedRef.current) {
        setBlockedErrorByCard((prev) => ({
          ...prev,
          [cardId]: err instanceof Error ? err.message : t("ah.sendFailed"),
        }));
      }
    } finally {
      busyCardIdsRef.current.delete(cardId);
      if (mountedRef.current) {
        setBusyCardIds(new Set(busyCardIdsRef.current));
      }
    }
  };

  const handleActionClick = (card: ActionCardItem, action: ActionCardAction) =>
    runWithCardLock(card.id, async () => {
      if (action.kind === "dismiss") {
        return onResolveCard(card.id, { status: "dismissed", actionId: action.id });
      }

      if (action.kind === "open_file") {
        // Strictly read ONLY host-validated `payload.path` (never fall back to unverified `payload.filePath`),
        // and enforce workspace confinement + sensitive file protection on the client as defense-in-depth.
        const rawPath = action.payload?.path ?? "";
        const resolved = resolveSafeActionCardFilePath(rawPath, projectRoot, protectedFilePatterns);
        if (!resolved) {
          if (mountedRef.current) {
            setBlockedErrorByCard((prev) => ({ ...prev, [card.id]: t("chat.actionCard.fileBlocked") }));
          }
          return;
        }
        const rawLine = action.payload?.line ? Number.parseInt(action.payload.line, 10) : undefined;
        const line = rawLine && Number.isFinite(rawLine) && rawLine > 0 ? rawLine : undefined;
        onOpenFile?.(resolved, line);
        return onResolveCard(card.id, { status: "applied", actionId: action.id });
      }

      if (action.kind === "send_prompt") {
        const promptText = getActionPromptText(action);
        if (promptText) {
          onSendPrompt?.(promptText);
        }
        return onResolveCard(card.id, { status: "applied", actionId: action.id });
      }

      if (action.kind === "open_settings") {
        onOpenSettings?.(action.payload?.section || undefined);
        return onResolveCard(card.id, { status: "applied", actionId: action.id });
      }
    });

  const handleDismissClick = (card: ActionCardItem, dismissAction?: ActionCardAction) =>
    runWithCardLock(card.id, () =>
      onResolveCard(
        card.id,
        dismissAction ? { status: "dismissed", actionId: dismissAction.id } : { status: "dismissed" }
      )
    );

  return (
    <div className={styles.tailRoot} role="region" aria-label={t("aw.actionCard.regionAria")}>
      {visibleCards.map((card) => {
        const isApplied = card.status === "applied";
        const isBusy = busyCardIds.has(card.id);
        const dismissAction = card.actions.find((action) => action.kind === "dismiss");
        const interactiveActions = card.actions.filter((action) => action.kind !== "dismiss");
        const safeCardTitle = sanitizeTrustDisplayText(card.title);
        const safeCardSummary = card.summary
          ? sanitizeTrustDisplayText(card.summary, { multiline: true })
          : null;
        let strippedCount = safeCardTitle.strippedCount + (safeCardSummary?.strippedCount ?? 0);
        for (const action of interactiveActions) {
          strippedCount += sanitizeTrustDisplayText(action.label).strippedCount;
          if (action.kind === "send_prompt") {
            strippedCount += sanitizeTrustDisplayText(action.payload?.prompt || action.payload?.text || "", {
              multiline: true,
            }).strippedCount;
          }
        }
        const promptPreviewActions = interactiveActions.filter((a) => a.kind === "send_prompt");
        const blockedError = blockedErrorByCard[card.id];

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
                  <span>{safeCardTitle.text}</span>
                  {isApplied && (
                    <Badge tone="success" size="sm">
                      {t("aw.actionCard.appliedBadge")}
                    </Badge>
                  )}
                  {strippedCount > 0 && (
                    <Badge tone="warn" size="sm" data-bidi-sanitized="true">
                      {t("permission.bidiSanitizedNotice", { count: strippedCount })}
                    </Badge>
                  )}
                </span>
              }
              subtitle={safeCardSummary?.text}
              trailing={
                <Button
                  variant="ghost"
                  size="sm"
                  iconOnly
                  className={styles.dismissBtn}
                  disabled={isBusy}
                  title={t("aw.actionCard.dismissAria")}
                  aria-label={t("aw.actionCard.dismissAria")}
                  onClick={() => void handleDismissClick(card, dismissAction)}
                >
                  <X size={13} />
                </Button>
              }
            />
            {interactiveActions.length > 0 && (
              <CardBody>
                {promptPreviewActions.length > 0 && (
                  <div
                    data-action-card-prompt-preview="true"
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: "var(--vl-space-1)",
                      marginBottom: "var(--vl-space-2)",
                    }}
                  >
                    {promptPreviewActions.map((action) => {
                      const safeLabel = sanitizeTrustDisplayText(action.label).text;
                      const promptText = getActionPromptText(action);
                      return (
                        <div
                          key={`preview-${action.id}`}
                          style={{
                            padding: "var(--vl-space-2)",
                            borderRadius: "var(--vl-radius-sm)",
                            border: "var(--vl-border-width) solid var(--vl-border-l2)",
                            background: "var(--vl-subtle)",
                            fontSize: "var(--vl-text-xs)",
                            color: "var(--vl-ink-2)",
                          }}
                        >
                          <div style={{ color: "var(--vl-muted)", marginBottom: "var(--vl-space-1)" }}>
                            {t("chat.actionCard.promptPreviewLabel", { label: safeLabel })}
                          </div>
                          <div
                            style={{
                              whiteSpace: "pre-wrap",
                              overflowWrap: "anywhere",
                              maxHeight: 160,
                              overflowY: "auto",
                              color: "var(--vl-ink)",
                            }}
                          >
                            {promptText}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
                {blockedError && (
                  <div
                    role="alert"
                    style={{
                      marginBottom: "var(--vl-space-2)",
                      fontSize: "var(--vl-text-xs)",
                      color: "var(--vl-danger)",
                    }}
                  >
                    {blockedError}
                  </div>
                )}
                <div className={styles.actionsRow}>
                  {interactiveActions.map((action) => {
                    const variant = action.primary && !isApplied ? "primary" : "secondary";
                    const safeLabel = sanitizeTrustDisplayText(action.label).text;
                    const safeFilePath =
                      action.kind === "open_file"
                        ? resolveSafeActionCardFilePath(
                            action.payload?.path ?? "",
                            projectRoot,
                            protectedFilePatterns
                          )
                        : null;
                    const isBlockedFile = action.kind === "open_file" && !safeFilePath;
                    const tooltip =
                      action.kind === "send_prompt"
                        ? getActionPromptText(action)
                        : action.kind === "open_file"
                          ? safeFilePath || t("chat.actionCard.fileBlocked")
                          : undefined;
                    return (
                      <Button
                        key={action.id}
                        variant={variant}
                        size="sm"
                        disabled={isBusy || isBlockedFile}
                        title={tooltip}
                        onClick={() => void handleActionClick(card, action)}
                      >
                        {renderActionIcon(action.kind)}
                        <span>{safeLabel}</span>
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
