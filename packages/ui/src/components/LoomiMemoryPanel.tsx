import type { LiteDomain, LiteFactView, LiteMemoryDrawerView } from "@veloom/shared/LoomLite.js";
import { ArrowLeftRight, ChevronRight } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import { Button } from "../primitives/Button.js";
import { Input } from "../primitives/Input.js";
import { useOptionalVeloomClient } from "../services/VeloomClient.js";
import { confirmAction } from "./ConfirmDialog.js";
import { pushFloatingToast } from "./FloatingToast.js";
import styles from "./LoomiMemoryPanel.module.css";

export interface LoomiMemoryPanelProps {
  domain?: LiteDomain;
  loomiName?: string;
  active?: boolean;
  enabled?: boolean;
  onChanged?: () => void;
}

interface FlatMemoryItem {
  id: string;
  text: string;
  listKind: "preference" | "fact";
  fact: LiteFactView;
}

interface SavedReceipt {
  text: string;
  factId: string | null;
}

export function LoomiMemoryPanel({
  domain: defaultDomain = "work",
  loomiName = "Loomi",
  active = true,
  enabled = true,
  onChanged,
}: LoomiMemoryPanelProps) {
  const { t } = useT();
  const client = useOptionalVeloomClient();
  const [data, setData] = useState<LiteMemoryDrawerView | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [domain, setDomain] = useState(defaultDomain);
  const [target, setTarget] = useState<string | null>(null);
  const [quickText, setQuickText] = useState("");
  useEffect(() => setDomain(defaultDomain), [defaultDomain]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftText, setDraftText] = useState("");
  const [receipt, setReceipt] = useState<SavedReceipt | null>(null);

  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const domainRef = useRef<LiteDomain>(domain);
  const editInputRef = useRef<HTMLInputElement>(null);
  const editRowRef = useRef<HTMLDivElement>(null);
  domainRef.current = domain;

  useEffect(() => {
    if (!editingId) return;
    editInputRef.current?.focus();
    const onCaptureKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const rowEl = editRowRef.current;
      if (!rowEl) return;
      const targetInRow = event.target instanceof Node && rowEl.contains(event.target);
      const activeInRow = document.activeElement instanceof Node && rowEl.contains(document.activeElement);
      if (!targetInRow && !activeInRow) return;
      event.preventDefault();
      event.stopPropagation();
      if (!isImeComposing(event)) {
        setEditingId(null);
      }
    };
    window.addEventListener("keydown", onCaptureKeyDown, true);
    return () => window.removeEventListener("keydown", onCaptureKeyDown, true);
  }, [editingId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
    };
  }, []);

  const load = useCallback(
    async (targetDomain: LiteDomain): Promise<LiteMemoryDrawerView | null> => {
      if (!client) return null;
      const seq = ++loadSeqRef.current;
      setLoading(true);
      try {
        const res = await client.loom2.core.lite({ op: "memoryDrawer", domain: targetDomain });
        if (!mountedRef.current || loadSeqRef.current !== seq) return null;
        const next = res.memoryDrawer ?? null;
        setData(next);
        return next;
      } catch (error) {
        if (!mountedRef.current || loadSeqRef.current !== seq) return null;
        pushFloatingToast(formatIpcError(error, t("error.actionFailed")), { tone: "error" });
        return null;
      } finally {
        if (mountedRef.current && loadSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [client, t]
  );

  useEffect(() => {
    if (!active || !enabled) {
      loadSeqRef.current += 1;
      setLoading(false);
      return;
    }
    setEditingId(null);
    setData(null);
    setTarget(null);
    setReceipt(null);
    void load(domain);
  }, [active, enabled, domain, load]);

  const mutate = async (
    keyId: string,
    fn: (veloom: NonNullable<typeof client>) => Promise<unknown>,
    onAfterReload?: (reloaded: LiteMemoryDrawerView | null) => void
  ) => {
    if (busyId !== null || !client) return;
    setBusyId(keyId);
    try {
      await fn(client);
      if (!mountedRef.current) return;
      setEditingId(null);
      const reloaded = await load(domainRef.current);
      if (!mountedRef.current) return;
      onAfterReload?.(reloaded);
      onChanged?.();
    } catch (error) {
      if (!mountedRef.current) return;
      pushFloatingToast(formatIpcError(error, t("error.actionFailed")), { tone: "error" });
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  const handleQuickAdd = () => {
    const trimmed = quickText.trim();
    if (busyId !== null || trimmed.length < 2) return;
    const priorIds = new Set((data?.rulesAndPreferences ?? []).map((item) => item.id));
    setReceipt(null);
    void mutate(
      "quick-add",
      async (veloom) => {
        await veloom.loom2.core.lite({
          op: "addStyleRule",
          domain: domainRef.current,
          text: trimmed,
          ...(target?.trim() ? { scopeTarget: target.trim() } : {}),
        });
        if (mountedRef.current) {
          setQuickText("");
          setTarget(null);
        }
      },
      (reloaded) => {
        const rules = reloaded?.rulesAndPreferences ?? [];
        const created =
          rules.find((item) => !priorIds.has(item.id)) ?? rules.find((item) => item.text === trimmed);
        setReceipt({ text: trimmed, factId: created?.id ?? null });
      }
    );
  };

  const handleSaveEdit = (item: FlatMemoryItem) => {
    const trimmed = draftText.trim();
    if (busyId !== null || !trimmed) return;
    void mutate(item.id, (veloom) =>
      veloom.loom2.core.lite({ op: "correct", factId: item.id, text: trimmed })
    );
  };

  const handleForget = (item: FlatMemoryItem) => {
    void confirmAction({
      title: t("lt.mem.forgetConfirmTitle"),
      description: item.text,
      confirmLabel: t("lt.mem.forgetAction"),
      tone: "danger",
    }).then((ok) => {
      if (!ok) return;
      const useStopPref = item.listKind === "preference" && item.fact.factKind === "preference";
      void mutate(item.id, (veloom) =>
        useStopPref
          ? veloom.loom2.core.lite({ op: "stopPreference", factId: item.id })
          : veloom.loom2.core.lite({ op: "withdrawFact", factId: item.id, domain: domainRef.current })
      );
    });
  };

  const flatItems = useMemo<FlatMemoryItem[]>(() => {
    if (!data) return [];
    const seen = new Set<string>();
    const combined: FlatMemoryItem[] = [];
    for (const fact of data.rulesAndPreferences) {
      if (seen.has(fact.id)) continue;
      seen.add(fact.id);
      combined.push({ id: fact.id, text: fact.text, listKind: "preference", fact });
    }
    for (const fact of data.keyFacts) {
      if (seen.has(fact.id)) continue;
      seen.add(fact.id);
      combined.push({ id: fact.id, text: fact.text, listKind: "fact", fact });
    }
    return combined;
  }, [data]);

  const aliases =
    data?.aliases.flatMap((group) =>
      group.members.filter((m) => m !== group.canonical).map((right) => ({ left: group.canonical, right }))
    ) ?? [];
  const separated = data?.unboundAliases ?? [];
  const nextDomain = domain === "work" ? "personal" : "work";
  const mutedWorks = data?.mutedWorks ?? [];
  const downgradedTopics = data?.downgradedTopics ?? [];
  const quietCount = mutedWorks.length + downgradedTopics.length;

  if (!enabled) {
    return (
      <div className={styles.root}>
        <div className={styles.empty}>{t("lt.mem.loomiDisabledGate", { loomiName })}</div>
      </div>
    );
  }

  return (
    <div className={styles.root}>
      <div className={styles.quickAddRow}>
        <Button
          size="sm"
          variant="ghost"
          disabled={busyId !== null}
          title={t("lt.mem.switchDomain", {
            domain: t(nextDomain === "work" ? "lt.common.work" : "lt.common.personal"),
          })}
          onClick={() => setDomain(nextDomain)}
        >
          {t(domain === "work" ? "lt.common.work" : "lt.common.personal")} <ArrowLeftRight size={12} />
        </Button>
        <Input
          size="sm"
          pill
          containerClassName={styles.quickAddInput}
          value={quickText}
          onChange={(e) => setQuickText(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return;
            if (e.key === "Enter") {
              e.preventDefault();
              handleQuickAdd();
            }
          }}
          placeholder={t("lt.mem.quickAddPlaceholder", { loomiName })}
          aria-label={t("lt.mem.quickAddAria")}
        />
        <Button
          size="sm"
          variant="ghost"
          disabled={busyId !== null}
          aria-expanded={target !== null}
          onClick={() => setTarget(target === null ? "" : null)}
        >
          {target === null ? t("lt.mem.target") : t("lt.mem.cancelAction")}
        </Button>
        <Button
          variant="primary"
          size="sm"
          disabled={busyId !== null || quickText.trim().length < 2}
          onClick={handleQuickAdd}
        >
          {t("lt.mem.quickAddBtn")}
        </Button>
      </div>
      <div className={styles.empty}>{t("lt.mem.styleRuleHint")}</div>

      {target !== null && (
        <Input
          size="sm"
          value={target}
          onChange={(e) => setTarget(e.target.value)}
          placeholder={t("lt.mem.targetHint")}
          aria-label={t("lt.mem.targetHint")}
          onKeyDown={(e) => {
            if (!isImeComposing(e) && e.key === "Enter") {
              e.preventDefault();
              handleQuickAdd();
            }
          }}
        />
      )}
      {receipt && (
        <div role="status" className={styles.receiptBar}>
          <span className={styles.receiptText}>{t("lt.mem.savedReceipt", { text: receipt.text })}</span>
          {receipt.factId && (
            <Button
              variant="ghost"
              size="sm"
              disabled={busyId !== null}
              onClick={() => {
                const targetId = receipt.factId;
                if (!targetId) return;
                void mutate(
                  `undo:${targetId}`,
                  (veloom) => veloom.loom2.core.lite({ op: "stopPreference", factId: targetId }),
                  () => setReceipt(null)
                );
              }}
            >
              {t("lt.mem.undoAction")}
            </Button>
          )}
        </div>
      )}

      {loading && !data ? (
        <div className={styles.empty}>{t("lt.mem.loading")}</div>
      ) : flatItems.length === 0 && !aliases.length && !separated.length ? (
        <div className={styles.empty}>{t("lt.mem.emptyList")}</div>
      ) : (
        <div className={styles.list}>
          {flatItems.map((item) => {
            const isEditing = editingId === item.id;
            return (
              <div key={item.id} className={styles.row}>
                {isEditing ? (
                  <div ref={editRowRef} className={styles.editRow}>
                    <Input
                      ref={editInputRef}
                      size="sm"
                      containerClassName={styles.editInputWrap}
                      aria-label={t("lt.mem.editAreaAria")}
                      value={draftText}
                      onChange={(e) => setDraftText(e.target.value)}
                      onKeyDown={(e) => {
                        if (isImeComposing(e)) {
                          if (e.key === "Escape") {
                            e.stopPropagation();
                            e.nativeEvent.stopPropagation();
                          }
                          return;
                        }
                        if (e.key === "Enter") {
                          e.preventDefault();
                          handleSaveEdit(item);
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          e.stopPropagation();
                          e.nativeEvent.stopPropagation();
                          setEditingId(null);
                        }
                      }}
                    />
                    <div className={styles.rowActions}>
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={busyId !== null || !draftText.trim()}
                        onClick={() => handleSaveEdit(item)}
                      >
                        {t("lt.mem.saveAction")}
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setEditingId(null)}>
                        {t("lt.mem.cancelAction")}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className={styles.rowText}>
                      <span>{item.text}</span>
                      {item.fact.scopeTarget && item.fact.scopeTarget !== "*" && (
                        <p className={styles.quietText}>
                          {t("lt.mem.appliesTo", { target: item.fact.scopeTarget })}
                        </p>
                      )}
                    </div>
                    <div className={styles.rowActions}>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busyId !== null}
                        onClick={() => {
                          setEditingId(item.id);
                          setDraftText(item.text);
                        }}
                      >
                        {t("lt.mem.editAction")}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busyId !== null}
                        onClick={() => handleForget(item)}
                      >
                        {t("lt.mem.forgetAction")}
                      </Button>
                    </div>
                  </>
                )}
              </div>
            );
          })}
          {aliases.map(({ left, right }) => (
            <div className={styles.row} key={JSON.stringify([left, right])}>
              <p className={styles.rowText}>{t("lt.mem.aliasPair", { left, right })}</p>
              <Button
                size="sm"
                variant="ghost"
                disabled={busyId !== null}
                onClick={() =>
                  void mutate(right, (v) => v.loom2.core.lite({ op: "unbindAlias", domain, left, right }))
                }
              >
                {t("lt.mem.unbind")}
              </Button>
            </div>
          ))}
          {separated.map(({ factId, left, right }) => (
            <div className={styles.row} key={factId}>
              <p className={styles.quietText}>{t("lt.mem.separated", { left, right })}</p>
              <Button
                size="sm"
                variant="ghost"
                disabled={busyId !== null}
                onClick={() =>
                  void mutate(factId, (v) => v.loom2.core.lite({ op: "rebindAlias", domain, factId }))
                }
              >
                {t("lt.mem.rebind")}
              </Button>
            </div>
          ))}
        </div>
      )}

      {quietCount > 0 && (
        <details className={styles.quietFold}>
          <summary className={styles.quietSummary}>
            <ChevronRight size={12} className={styles.quietChevron} aria-hidden="true" />
            <span>{t("lt.mem.quietDisclosure", { count: quietCount })}</span>
          </summary>
          <div className={styles.quietList}>
            {mutedWorks.map((w) => (
              <div key={w.workId} className={styles.row}>
                <p className={styles.quietText}>{w.title}</p>
                <div className={styles.rowActions}>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busyId !== null}
                    onClick={() =>
                      void mutate(w.workId, (veloom) =>
                        veloom.loom2.core.lite({
                          op: "update",
                          workId: w.workId,
                          revision: w.revision,
                          muted: false,
                        })
                      )
                    }
                  >
                    {t("lt.mem.restoreAction")}
                  </Button>
                </div>
              </div>
            ))}
            {downgradedTopics.map((topic) => (
              <div key={topic.id} className={styles.row}>
                <p className={styles.quietText}>{topic.text}</p>
                <div className={styles.rowActions}>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busyId !== null}
                    onClick={() =>
                      void mutate(topic.id, (veloom) =>
                        veloom.loom2.core.lite({ op: "stopPreference", factId: topic.id })
                      )
                    }
                  >
                    {t("lt.mem.restoreAction")}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}
