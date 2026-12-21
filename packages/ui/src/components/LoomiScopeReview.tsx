import type { CoreOptions, CoreSelection, LoomDomain, SourceOption } from "@veloom/shared/LoomCoreTypes";
import { useEffect, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { saveLoomiSelection } from "../app/SaveLoomiSelection.js";
import { Button } from "../primitives/Button.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { cleanConnectorLabel } from "./CoreSettingsSources.js";
import { saveBeforeLoomScopeChange } from "./LoomEditorSaves.js";
import styles from "./LoomiScope.module.css";
import type { ReadReview } from "./LoomiScopePermissions.js";

export type LoomiScopeRefresh = () => Promise<unknown>;

export async function flushEditors() {
  if (!(await saveBeforeLoomScopeChange())) throw new Error("还有编辑尚未保存，请先核对后重试。");
}

export function useLoomiChanges(onRefresh: LoomiScopeRefresh) {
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
        setError("无法获取最新状态，请刷新后再操作。");
      }
    } catch (e) {
      setError(formatIpcError(e, "未能更新视野，请核对来源。"));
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
  const { review, options } = change;
  const [domain, setDomain] = useState<LoomDomain | undefined>(review?.domain);
  useEffect(() => {
    setDomain(review?.domain);
  }, [review]);

  const describe = (id: string, model?: string) =>
    [options.engines?.find((e) => e.id === id)?.label ?? id, model === "default" ? "默认模型" : model]
      .filter(Boolean)
      .join(" · ");
  const modelText = [
    describe(options.provider, options.model),
    options.defaultReader
      ? "初筛 " + describe(options.defaultReader.provider, options.defaultReader.model)
      : options.lightProvider && "初筛 " + describe(options.lightProvider, options.lightModel),
  ]
    .filter(Boolean)
    .join("，");

  return (
    <div className={styles.reviewCard}>
      {review && (
        <>
          <strong className={styles.reviewTitle}>{cleanReviewTitle(review.title)}</strong>
          <p className={styles.reviewCopy}>{review.detail}</p>
          {domain && review.setDomain && (
            <div className={styles.reviewDomainRow}>
              <span>归属范围</span>
              <div className={styles.segmented} role="group" aria-label="归属">
                {(
                  [
                    { value: "work", label: "工作" },
                    { value: "personal", label: "个人" },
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
            <p className={styles.reviewMeta}>将由 {modelText} 按工作/个人分区整理。</p>
          )}
        </>
      )}
      {options.scopeIssue && (
        <p className={styles.reviewCopy}>{options.scopeIssue}，确认后将移除失效授权。</p>
      )}
      {stale && (
        <p role="alert" className={styles.reviewCopy}>
          视野已变化，请取消后重新操作。
        </p>
      )}
      <div className={styles.reviewActions}>
        <Button size="sm" variant="ghost" disabled={locked} onClick={onCancel}>
          取消
        </Button>
        <Button size="sm" variant="primary" disabled={locked || stale} onClick={() => onConfirm(domain)}>
          {review ? "确认授权" : "确认移除失效授权"}
        </Button>
      </div>
    </div>
  );
}
