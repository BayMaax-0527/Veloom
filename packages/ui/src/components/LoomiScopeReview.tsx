import { t as translate } from "@veloom/shared/I18n.js";
import type { CoreOptions, CoreSelection, LoomDomain, SourceOption } from "@veloom/shared/LoomCoreTypes";
import { useEffect, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { saveLoomiSelection } from "../app/SaveLoomiSelection.js";
import { useT } from "../app/UseLocale.js";
import { Button } from "../primitives/Button.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { cleanConnectorLabel } from "./CoreSettingsSources.js";
import { saveBeforeLoomScopeChange } from "./LoomEditorSaves.js";
import styles from "./LoomiScope.module.css";
import type { ReadReview } from "./LoomiScopePermissions.js";

export type LoomiScopeRefresh = () => Promise<unknown>;

export async function flushEditors() {
  if (!(await saveBeforeLoomScopeChange())) throw new Error(translate("lc.scope.unsavedEditors"));
}

export function useLoomiChanges(onRefresh: LoomiScopeRefresh) {
  const { t } = useT();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [outdated, setOutdated] = useState(false);
  const writing = useRef(false);
  async function commit(action: () => Promise<boolean | void>, done?: () => void) {
    if (writing.current) return;
    writing.current = true;
    setSaving(true);
    setError("");
    try {
      if ((await action()) === false) return;
      done?.();
      try {
        await onRefresh();
        setOutdated(false);
      } catch {
        setOutdated(true);
        setError(t("lc.scope.refreshNeeded"));
      }
    } catch (e) {
      setError(formatIpcError(e, t("lc.scope.updateFailed")));
    } finally {
      setSaving(false);
      writing.current = false;
    }
  }
  function save(
    options: CoreOptions,
    patch: Partial<CoreSelection>,
    acceptMissing = false,
    done?: () => void
  ) {
    return commit(() => saveLoomiSelection(options, patch, acceptMissing), done);
  }
  function clear(options: CoreOptions, item: SourceOption) {
    return commit(async () => {
      await flushEditors();
      const result = await getVeloomClient().loom2.core.clearSource(item.source, options.revision);
      return result.cleared;
    });
  }
  function refresh() {
    return commit(async () => {});
  }
  return { save, clear, commit, refresh, saving, error, setError, outdated };
}

export type LoomiScopeChange = {
  options: CoreOptions;
  patch: Partial<CoreSelection>;
  review?: ReadReview;
  approvedPlan?: string;
};

function cleanReviewTitle(title: string): string {
  // Strip verbose absolute path suffixes in quick review header while keeping human project/account name
  const parts = title.split(" · ");
  if (parts.length === 2 && (parts[1]?.startsWith("/") || parts[1]?.includes(":\\"))) {
    return parts[0]!;
  }
  return cleanConnectorLabel(title);
}

export function QuickReviewCard({
  change,
  stale,
  locked,
  onCancel,
  onConfirm,
}: {
  change: LoomiScopeChange;
  stale: boolean;
  locked: boolean;
  onCancel: () => void;
  onConfirm: (domain?: LoomDomain) => void;
}) {
  const { t } = useT();
  const { review, options } = change;
  const [domain, setDomain] = useState<LoomDomain | undefined>(review?.domain);
  useEffect(() => {
    setDomain(review?.domain);
  }, [review]);

  const describe = (id: string, model?: string) =>
    [
      options.engines?.find((e) => e.id === id)?.label ?? id,
      model === "default" ? t("lc.defaultModel") : model,
    ]
      .filter(Boolean)
      .join(" · ");
  const modelText = [
    describe(options.provider, options.model),
    options.defaultReader
      ? t("lc.readerPrefix", { model: describe(options.defaultReader.provider, options.defaultReader.model) })
      : options.lightProvider &&
        t("lc.readerPrefix", { model: describe(options.lightProvider, options.lightModel) }),
  ]
    .filter(Boolean)
    .join(t("lc.commaSep"));

  return (
    <div className={styles.reviewCard}>
      {review && (
        <>
          <strong className={styles.reviewTitle}>{cleanReviewTitle(review.title)}</strong>
          <p className={styles.reviewCopy}>{review.detail}</p>
          {domain && review.setDomain && (
            <div className={styles.reviewDomainRow}>
              <span>{t("lc.scope.domainScope")}</span>
              <div className={styles.segmented} role="group" aria-label={t("lc.domainLabel")}>
                {(
                  [
                    { value: "work", label: t("common.work") },
                    { value: "personal", label: t("common.personal") },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.value}
                    type="button"
                    className={styles.segBtn}
                    aria-pressed={domain === item.value}
                    onClick={() => setDomain(item.value)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
          )}
          {!review.localOnly && modelText && (
            <p className={styles.reviewMeta}>{t("lc.scope.modelOrganizeHint", { models: modelText })}</p>
          )}
        </>
      )}
      {options.scopeIssue && (
        <p className={styles.reviewCopy}>{t("lc.scope.issueRemoveHint", { issue: options.scopeIssue })}</p>
      )}
      {stale && (
        <p role="alert" className={styles.reviewCopy}>
          {t("lc.scope.staleCancel")}
        </p>
      )}
      <div className={styles.reviewActions}>
        <Button size="sm" variant="ghost" disabled={locked} onClick={onCancel}>
          {t("common.cancel")}
        </Button>
        <Button size="sm" variant="primary" disabled={locked || stale} onClick={() => onConfirm(domain)}>
          {review ? t("lc.confirmAuth") : t("lc.confirmRemoveStale")}
        </Button>
      </div>
    </div>
  );
}
