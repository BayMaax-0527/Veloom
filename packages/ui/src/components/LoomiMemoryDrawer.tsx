import type { LiteDomain, LiteFactView, LiteMemoryDrawerView } from "@veloom/shared/LoomLite.js";
import { Lock, Plus } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { Button } from "../primitives/Button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../primitives/Dialog.js";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../primitives/Tabs.js";
import { useVeloomClient } from "../services/VeloomClient.js";
import { pushFloatingToast } from "./FloatingToast.js";
import styles from "./LoomiMemoryDrawer.module.css";

interface LoomiMemoryDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  loomiName: string;
  initialDomain?: LiteDomain;
  onChanged?: () => void;
}

function formatDateTime(ts: number): string {
  try {
    return new Date(ts).toLocaleDateString(undefined, {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

export function LoomiMemoryDrawer({
  open,
  onOpenChange,
  loomiName,
  initialDomain = "work",
  onChanged,
}: LoomiMemoryDrawerProps) {
  const { t } = useT();
  const client = useVeloomClient();
  const [domain, setDomain] = useState<LiteDomain>(initialDomain);
  const [tab, setTab] = useState("rules");
  const [data, setData] = useState<LiteMemoryDrawerView | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftText, setDraftText] = useState("");
  const [addingStyle, setAddingStyle] = useState(false);
  const [styleScope, setStyleScope] = useState("");
  const [styleCategory, setStyleCategory] = useState<"tone" | "salutation" | "structure" | "reporting">(
    "tone"
  );
  const [styleText, setStyleText] = useState("");
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const domainRef = useRef<LiteDomain>(domain);
  domainRef.current = domain;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
    };
  }, []);

  const load = useCallback(
    async (targetDomain: LiteDomain) => {
      const seq = ++loadSeqRef.current;
      setLoading(true);
      try {
        const res = await client.loom2.core.lite({ op: "memoryDrawer", domain: targetDomain });
        if (!mountedRef.current || loadSeqRef.current !== seq) return;
        setData(res.memoryDrawer ?? null);
      } catch (error) {
        if (!mountedRef.current || loadSeqRef.current !== seq) return;
        pushFloatingToast(formatIpcError(error, t("error.actionFailed")), { tone: "error" });
      } finally {
        if (mountedRef.current && loadSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [client, t]
  );

  useEffect(() => {
    if (!open) {
      loadSeqRef.current += 1;
      setLoading(false);
      return;
    }
    setDomain(initialDomain);
    setEditingId(null);
    setAddingStyle(false);
  }, [open, initialDomain]);

  useEffect(() => {
    if (!open) return;
    setEditingId(null);
    void load(domain);
  }, [open, domain, load]);

  const mutate = async (keyId: string, fn: () => Promise<unknown>) => {
    if (busyId) return;
    setBusyId(keyId);
    try {
      await fn();
      if (!mountedRef.current) return;
      setEditingId(null);
      await load(domainRef.current);
      if (mountedRef.current) onChanged?.();
    } catch (error) {
      if (!mountedRef.current) return;
      pushFloatingToast(formatIpcError(error, t("error.actionFailed")), { tone: "error" });
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  const renderFactCard = (item: LiteFactView, isPreferenceList: boolean) => {
    const isEditing = editingId === item.id;
    const isPref = item.factKind === "preference";
    return (
      <article key={item.id} className={styles.rowCard}>
        {isEditing ? (
          <div className={styles.editBox}>
            <textarea
              className={styles.editArea}
              aria-label={t("lt.mem.editAreaAria")}
              value={draftText}
              onChange={(e) => setDraftText(e.target.value)}
            />
            <div className={styles.actions}>
              <Button
                size="sm"
                variant="primary"
                disabled={busyId !== null || !draftText.trim()}
                onClick={() =>
                  void mutate(item.id, () =>
                    client.loom2.core.lite({ op: "correct", factId: item.id, text: draftText.trim() })
                  )
                }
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
            <div className={styles.rowTop}>
              <p className={styles.rowText}>{item.text}</p>
              <div className={styles.actions}>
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
                {isPreferenceList && isPref ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busyId !== null}
                    onClick={() =>
                      void mutate(item.id, () =>
                        client.loom2.core.lite({ op: "stopPreference", factId: item.id })
                      )
                    }
                  >
                    {t("lt.mem.stopPrefAction")}
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busyId !== null}
                    onClick={() =>
                      void mutate(item.id, () =>
                        client.loom2.core.lite({ op: "withdrawFact", factId: item.id, domain })
                      )
                    }
                  >
                    {t("lt.mem.withdrawAction")}
                  </Button>
                )}
              </div>
            </div>
            <div className={styles.rowMeta}>
              {item.ownerCorrection ? (
                <span className={styles.badgeOwner}>
                  <Lock size={10} />
                  {t("lt.mem.ownerLocked")}
                </span>
              ) : (
                <span className={styles.badgeNeutral}>{t("lt.mem.inferredBadge")}</span>
              )}
              {item.styleCategory && (
                <span className={styles.badgeNeutral}>
                  {item.styleCategory === "salutation"
                    ? t("lt.style.catSalutation")
                    : item.styleCategory === "structure"
                      ? t("lt.style.catStructure")
                      : item.styleCategory === "reporting"
                        ? t("lt.style.catReporting")
                        : t("lt.style.catTone")}
                </span>
              )}
              {item.scopeTarget && item.scopeTarget !== "*" && (
                <span>{t("lt.mem.scopeLabel", { scope: item.scopeTarget })}</span>
              )}
              {typeof item.preferenceEvidenceCount === "number" && item.preferenceEvidenceCount > 0 && (
                <span>{t("lt.mem.evidenceCount", { count: item.preferenceEvidenceCount })}</span>
              )}
              <span>{t("lt.mem.effectiveAt", { time: formatDateTime(item.validFrom) })}</span>
              {item.citations[0]?.title && <span>· {item.citations[0].title}</span>}
            </div>
          </>
        )}
      </article>
    );
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        size="lg"
        className={styles.dialog}
        onEscapeKeyDown={(e) => {
          if (editingId) {
            e.preventDefault();
            setEditingId(null);
            return;
          }
          if (addingStyle) {
            e.preventDefault();
            setAddingStyle(false);
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{t("lt.mem.drawerTitle", { loomiName })}</DialogTitle>
          <DialogDescription>{t("lt.mem.drawerSubtitle")}</DialogDescription>
        </DialogHeader>

        <div className={styles.headerRow}>
          <div className={styles.domainGroup} role="group" aria-label={t("lt.mem.domainGroupAria")}>
            {(["work", "personal"] as const).map((d) => (
              <button
                key={d}
                type="button"
                className={styles.domainBtn}
                aria-pressed={domain === d}
                onClick={() => setDomain(d)}
              >
                {d === "work" ? t("lt.mem.domainWork") : t("lt.mem.domainPersonal")}
              </button>
            ))}
          </div>
        </div>

        <Tabs value={tab} onValueChange={setTab} variant="compact" className={styles.body}>
          <TabsList>
            <TabsTrigger value="rules">
              {t("lt.mem.tabRules")} ({data?.rulesAndPreferences.length ?? 0})
            </TabsTrigger>
            <TabsTrigger value="facts">
              {t("lt.mem.tabFacts")} ({data?.keyFacts.length ?? 0})
            </TabsTrigger>
            <TabsTrigger value="aliases">
              {t("lt.mem.tabAliases")} ({data?.aliases.length ?? 0})
            </TabsTrigger>
            <TabsTrigger value="muted">
              {t("lt.mem.tabMuted")} ({(data?.mutedWorks.length ?? 0) + (data?.downgradedTopics.length ?? 0)})
            </TabsTrigger>
          </TabsList>

          {loading && !data ? (
            <div className={styles.empty}>{t("lt.mem.loading")}</div>
          ) : (
            <>
              <TabsContent value="rules" className={styles.listScroll}>
                <div className={styles.styleToolbar}>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busyId !== null}
                    onClick={() => setAddingStyle((v) => !v)}
                  >
                    <Plus size={12} />
                    {t("lt.style.addBtn")}
                  </Button>
                </div>
                {addingStyle && (
                  <div className={styles.styleForm}>
                    <div className={styles.styleRow}>
                      <input
                        type="text"
                        className={styles.styleInput}
                        aria-label={t("lt.style.scopeAria")}
                        placeholder={t("lt.style.scopePlaceholder")}
                        value={styleScope}
                        onChange={(e) => setStyleScope(e.target.value)}
                      />
                      <select
                        className={styles.styleSelect}
                        aria-label={t("lt.style.categoryAria")}
                        value={styleCategory}
                        onChange={(e) =>
                          setStyleCategory(
                            e.target.value as "tone" | "salutation" | "structure" | "reporting"
                          )
                        }
                      >
                        <option value="tone">{t("lt.style.catTone")}</option>
                        <option value="salutation">{t("lt.style.catSalutation")}</option>
                        <option value="structure">{t("lt.style.catStructure")}</option>
                        <option value="reporting">{t("lt.style.catReporting")}</option>
                      </select>
                    </div>
                    <textarea
                      className={styles.editArea}
                      aria-label={t("lt.style.textAria")}
                      placeholder={t("lt.style.textPlaceholder")}
                      value={styleText}
                      onChange={(e) => setStyleText(e.target.value)}
                    />
                    <div className={styles.actions}>
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={busyId !== null || styleText.trim().length < 2}
                        onClick={() =>
                          void mutate("add-style", async () => {
                            await client.loom2.core.lite({
                              op: "addStyleRule",
                              domain,
                              scopeTarget: styleScope.trim() || undefined,
                              styleCategory,
                              text: styleText.trim(),
                            });
                            setStyleScope("");
                            setStyleText("");
                            setAddingStyle(false);
                          })
                        }
                      >
                        {t("lt.style.saveBtn")}
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setAddingStyle(false)}>
                        {t("lt.mem.cancelAction")}
                      </Button>
                    </div>
                  </div>
                )}
                {data && data.rulesAndPreferences.length > 0 ? (
                  data.rulesAndPreferences.map((f) => renderFactCard(f, true))
                ) : (
                  <div className={styles.empty}>{t("lt.mem.emptyRules")}</div>
                )}
              </TabsContent>

              <TabsContent value="facts" className={styles.listScroll}>
                {data && data.keyFacts.length > 0 ? (
                  data.keyFacts.map((f) => renderFactCard(f, false))
                ) : (
                  <div className={styles.empty}>{t("lt.mem.emptyFacts")}</div>
                )}
              </TabsContent>

              <TabsContent value="aliases" className={styles.listScroll}>
                {data && data.aliases.length > 0 ? (
                  data.aliases.map((group) => (
                    <article key={group.canonical} className={styles.rowCard}>
                      <div className={styles.rowMeta}>
                        <span className={styles.badgeOwner}>{group.canonical}</span>
                      </div>
                      <div className={styles.memberChips}>
                        {group.members.map((member) => (
                          <span key={member} className={styles.memberChip}>
                            <span>{member}</span>
                            {member !== group.canonical && (
                              <button
                                type="button"
                                className={styles.unbindLink}
                                disabled={busyId !== null}
                                onClick={() =>
                                  void mutate(`${group.canonical}:${member}`, () =>
                                    client.loom2.core.lite({
                                      op: "unbindAlias",
                                      domain,
                                      left: group.canonical,
                                      right: member,
                                    })
                                  )
                                }
                              >
                                {t("lt.mem.unbindAction")}
                              </button>
                            )}
                          </span>
                        ))}
                      </div>
                    </article>
                  ))
                ) : (
                  <div className={styles.empty}>{t("lt.mem.emptyAliases")}</div>
                )}

                {data && data.unboundAliases.length > 0 && (
                  <>
                    <h4 className={styles.sectionTitle}>{t("lt.mem.unboundHeading")}</h4>
                    {data.unboundAliases.map((pair) => (
                      <article key={pair.factId} className={styles.rowCard}>
                        <div className={styles.rowTop}>
                          <p className={styles.rowText}>
                            {pair.left} ≠ {pair.right}
                          </p>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busyId !== null}
                            onClick={() =>
                              void mutate(pair.factId, () =>
                                client.loom2.core.lite({ op: "rebindAlias", factId: pair.factId, domain })
                              )
                            }
                          >
                            {t("lt.mem.rebindAction")}
                          </Button>
                        </div>
                      </article>
                    ))}
                  </>
                )}
              </TabsContent>

              <TabsContent value="muted" className={styles.listScroll}>
                {!data || (data.mutedWorks.length === 0 && data.downgradedTopics.length === 0) ? (
                  <div className={styles.empty}>{t("lt.mem.emptyMuted")}</div>
                ) : (
                  <>
                    {data.mutedWorks.length > 0 && (
                      <>
                        <h4 className={styles.sectionTitle}>{t("lt.mem.mutedWorksHeading")}</h4>
                        {data.mutedWorks.map((w) => (
                          <article key={w.workId} className={styles.rowCard}>
                            <div className={styles.rowTop}>
                              <p className={styles.rowText}>{w.title}</p>
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={busyId !== null}
                                onClick={() =>
                                  void mutate(w.workId, () =>
                                    client.loom2.core.lite({
                                      op: "update",
                                      workId: w.workId,
                                      revision: w.revision,
                                      muted: false,
                                    })
                                  )
                                }
                              >
                                {t("lt.mem.unmuteAction")}
                              </Button>
                            </div>
                          </article>
                        ))}
                      </>
                    )}
                    {data.downgradedTopics.length > 0 && (
                      <>
                        <h4 className={styles.sectionTitle}>{t("lt.mem.downgradedHeading")}</h4>
                        {data.downgradedTopics.map((item) => (
                          <article key={item.id} className={styles.rowCard}>
                            <div className={styles.rowTop}>
                              <p className={styles.rowText}>{item.text}</p>
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={busyId !== null}
                                onClick={() =>
                                  void mutate(item.id, () =>
                                    client.loom2.core.lite({ op: "stopPreference", factId: item.id })
                                  )
                                }
                              >
                                {t("lt.mem.restoreNotifyAction")}
                              </Button>
                            </div>
                          </article>
                        ))}
                      </>
                    )}
                  </>
                )}
              </TabsContent>
            </>
          )}
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
