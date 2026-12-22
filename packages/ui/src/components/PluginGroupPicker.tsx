import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2, Plus, RefreshCw, Search, Users, X } from "lucide-react";
import {
  MAX_CONNECTOR_GROUPS_PER_ACCOUNT,
  parseMultiSelectSetting,
  serializeMultiSelectSetting,
  type PluginSettingFieldSpec,
  type PluginSettingOptionItem,
  type PluginSettingOptionProbeResult,
  type SelectedPluginOptionEntry,
} from "@veloom/shared/PluginMarketplaceTypes";
import { getVeloomClient } from "../services/VeloomClient.js";
import styles from "./PluginGroupPicker.module.css";

export interface PluginGroupPickerProps {
  pluginId: string;
  field: PluginSettingFieldSpec;
  value: string;
  savedValue: string;
  activeProfile?: string;
  disabled?: boolean;
  saving?: boolean;
  onChange: (nextSerialized: string) => void;
  onSave: (serialized: string) => Promise<void>;
}

function shortGroupId(id: string): string {
  return id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}

export function PluginGroupPicker({
  pluginId,
  field,
  value,
  savedValue,
  activeProfile,
  disabled,
  saving,
  onChange,
  onSave,
}: PluginGroupPickerProps) {
  const maxSelections = Math.min(
    MAX_CONNECTOR_GROUPS_PER_ACCOUNT,
    Math.max(1, field.maxSelections ?? MAX_CONNECTOR_GROUPS_PER_ACCOUNT)
  );
  const normalizedProfile = activeProfile?.trim() || undefined;
  const allEntries = useMemo(() => parseMultiSelectSetting(value, { maxItems: 100 }), [value]);
  const selected = useMemo(
    () =>
      parseMultiSelectSetting(value, {
        account: normalizedProfile,
        maxItems: maxSelections,
      }),
    [value, normalizedProfile, maxSelections]
  );
  const selectedIds = useMemo(() => new Set(selected.map((item) => item.id)), [selected]);
  const isDirty = value !== savedValue;

  const [candidates, setCandidates] = useState<PluginSettingOptionItem[]>([]);
  const [probeMeta, setProbeMeta] = useState<Pick<
    PluginSettingOptionProbeResult,
    "accountLabel" | "nextCursor" | "truncated" | "manualFallbackRecommended"
  > | null>(null);
  const [loading, setLoading] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [manualId, setManualId] = useState("");
  const [manualLabel, setManualLabel] = useState("");
  const requestEpochRef = useRef(0);
  const scopeKey = `${pluginId}:${field.key}:${normalizedProfile ?? ""}`;
  const lastScopeKeyRef = useRef(scopeKey);

  // Clear cached candidates and invalidate in-flight probes whenever plugin, setting key, or active account/profile changes
  useEffect(() => {
    if (lastScopeKeyRef.current === scopeKey) return;
    lastScopeKeyRef.current = scopeKey;
    requestEpochRef.current += 1;
    setLoading(false);
    setCandidates([]);
    setProbeMeta(null);
    setProbeError(null);
    setSearchQuery("");
  }, [scopeKey]);

  async function fetchOptions(opts?: { cursor?: string; append?: boolean; query?: string }) {
    if (!field.optionProbe) return;
    const epoch = ++requestEpochRef.current;
    setLoading(true);
    setProbeError(null);
    try {
      const client = getVeloomClient();
      const res = await client.extensions.probePluginSettingOptions({
        pluginId,
        settingKey: field.key,
        profile: normalizedProfile,
        query: (opts?.query ?? searchQuery).trim() || undefined,
        cursor: opts?.cursor,
      });
      if (epoch !== requestEpochRef.current) return;
      if (!res.ok) {
        setProbeError(res.error || "未能拉取群列表，可先使用下方手动添加群 ID。");
        setProbeMeta({
          accountLabel: res.accountLabel,
          manualFallbackRecommended: res.manualFallbackRecommended,
        });
        return;
      }
      setCandidates((prev) => {
        if (!opts?.append) return res.items;
        const merged = [...prev];
        const seen = new Set(prev.map((item) => item.value));
        for (const item of res.items) {
          if (!seen.has(item.value)) {
            seen.add(item.value);
            merged.push(item);
          }
        }
        return merged;
      });
      setProbeMeta({
        accountLabel: res.accountLabel,
        nextCursor: res.nextCursor ?? null,
        truncated: res.truncated,
        manualFallbackRecommended: res.manualFallbackRecommended,
      });
    } catch (err) {
      if (epoch !== requestEpochRef.current) return;
      setProbeError(err instanceof Error ? err.message : String(err));
    } finally {
      if (epoch === requestEpochRef.current) {
        setLoading(false);
      }
    }
  }

  function updateSelected(nextForAccount: SelectedPluginOptionEntry[]) {
    const otherAccountEntries = normalizedProfile
      ? allEntries.filter((e) => e.account && e.account !== normalizedProfile)
      : allEntries.filter((e) => Boolean(e.account));
    const combined = [...otherAccountEntries, ...nextForAccount.slice(0, maxSelections)];
    onChange(serializeMultiSelectSetting(combined, Math.max(maxSelections, combined.length)));
  }

  function toggleCandidate(item: PluginSettingOptionItem) {
    if (selectedIds.has(item.value)) {
      updateSelected(selected.filter((entry) => entry.id !== item.value));
      return;
    }
    if (selected.length >= maxSelections) return;
    updateSelected([
      ...selected,
      {
        id: item.value,
        label: item.label,
        subtitle: item.subtitle,
        org: item.org,
        identityKind: item.identityKind,
        account: normalizedProfile,
      },
    ]);
  }

  function handleAddManual() {
    const trimmedId = manualId.trim();
    if (!trimmedId || selectedIds.has(trimmedId) || selected.length >= maxSelections) return;
    updateSelected([
      ...selected,
      {
        id: trimmedId,
        label: manualLabel.trim() || trimmedId,
        account: normalizedProfile,
      },
    ]);
    setManualId("");
    setManualLabel("");
  }

  const filteredCandidates = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return candidates;
    return candidates.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.value.toLowerCase().includes(q) ||
        (item.subtitle ?? "").toLowerCase().includes(q) ||
        (item.org ?? "").toLowerCase().includes(q)
    );
  }, [candidates, searchQuery]);

  const atLimit = selected.length >= maxSelections;

  return (
    <div className={styles.root} role="group" aria-label={field.label}>
      <div className={styles.header}>
        <div className={styles.titleRow}>
          <Users size={14} />
          <span>{field.label}</span>
          <span className={styles.counter}>
            已选 {selected.length} / {maxSelections} 个群
          </span>
        </div>
        {field.optionProbe && (
          <div className={styles.titleRow}>
            {loading && (
              <button
                type="button"
                className="vl-mp-secondary-btn"
                onClick={() => {
                  requestEpochRef.current += 1;
                  setLoading(false);
                }}
              >
                取消拉取
              </button>
            )}
            <button
              type="button"
              className="vl-mp-secondary-btn"
              disabled={disabled || loading}
              onClick={() => void fetchOptions({ append: false })}
            >
              {loading ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}
              <span>{candidates.length > 0 ? "刷新群列表" : "拉取群列表"}</span>
            </button>
          </div>
        )}
      </div>

      {probeMeta && (probeMeta.accountLabel || probeMeta.truncated) && (
        <div className={styles.metaBar}>
          {probeMeta.accountLabel && <span className={styles.badge}>账号：{probeMeta.accountLabel}</span>}
          {probeMeta.truncated && (
            <span className={styles.hint}>仅展示前批候选，可输入关键词筛选或使用下方手动添加。</span>
          )}
        </div>
      )}

      {selected.length > 0 && (
        <div className={styles.selectedList} role="group" aria-label="已选群列表">
          {selected.map((entry) => (
            <span key={entry.id} className={styles.chip}>
              <span className={styles.chipLabel}>{entry.label || entry.id}</span>
              <span className={styles.chipId}>
                {[entry.org, entry.subtitle, shortGroupId(entry.id)].filter(Boolean).join(" · ")}
              </span>
              <button
                type="button"
                className={styles.chipRemove}
                aria-label={`移除群 ${entry.label || entry.id}`}
                disabled={disabled}
                onClick={() => updateSelected(selected.filter((item) => item.id !== entry.id))}
              >
                <X size={12} />
              </button>
            </span>
          ))}
        </div>
      )}

      {probeError && (
        <div className={styles.errorText} role="status">
          {probeError}
        </div>
      )}

      {(field.optionProbe || candidates.length > 0) && (
        <div className={styles.searchRow}>
          <Search size={13} />
          <input
            type="search"
            className={`lv2-input ${styles.searchInput}`}
            aria-label="筛选候选群列表"
            placeholder="搜索群名称、组织或群 ID…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                !e.nativeEvent.isComposing &&
                field.optionProbe &&
                !disabled &&
                !loading
              ) {
                e.preventDefault();
                void fetchOptions({ append: false, query: searchQuery });
              }
            }}
          />
          {field.optionProbe && (
            <button
              type="button"
              className="vl-mp-secondary-btn"
              disabled={disabled || loading}
              onClick={() => void fetchOptions({ append: false, query: searchQuery })}
            >
              远程检索
            </button>
          )}
        </div>
      )}

      {candidates.length > 0 && (
        <>
          <div className={styles.candidateList} role="group" aria-label="可选群列表">
            {filteredCandidates.map((item) => {
              const checked = selectedIds.has(item.value);
              const rowDisabled = Boolean(disabled) || (!checked && atLimit);
              const identityTag =
                item.identityKind === "bot"
                  ? "机器人身份"
                  : item.identityKind === "user"
                    ? "个人身份"
                    : undefined;
              const metaParts = [
                item.org,
                item.subtitle,
                identityTag,
                `ID: ${shortGroupId(item.value)}`,
              ].filter(Boolean);
              return (
                <label
                  key={item.value}
                  className={`${styles.candidateRow} ${rowDisabled ? styles.candidateRowDisabled : ""}`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={rowDisabled}
                    onChange={() => toggleCandidate(item)}
                  />
                  <span className={styles.candidateBody}>
                    <span className={styles.candidateTitle}>{item.label}</span>
                    <span className={styles.candidateMeta}>{metaParts.join(" · ")}</span>
                  </span>
                </label>
              );
            })}
            {filteredCandidates.length === 0 && (
              <span className={styles.hint}>当前筛选条件下无匹配群聊。</span>
            )}
          </div>
          {probeMeta?.nextCursor && (
            <div>
              <button
                type="button"
                className="vl-mp-secondary-btn"
                disabled={disabled || loading}
                onClick={() => void fetchOptions({ cursor: probeMeta.nextCursor ?? undefined, append: true })}
              >
                {loading ? "加载中…" : "加载更多群"}
              </button>
            </div>
          )}
        </>
      )}

      {field.manualEntryFallback !== false && (
        <>
          <div className={styles.manualRow}>
            <input
              type="text"
              className={`lv2-input ${styles.manualId}`}
              aria-label="手动输入群 ID"
              placeholder={field.placeholder || "手动输入群 ID（接口受限时备用）"}
              value={manualId}
              disabled={disabled || atLimit}
              onChange={(e) => setManualId(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  handleAddManual();
                }
              }}
            />
            <input
              type="text"
              className={`lv2-input ${styles.manualLabel}`}
              aria-label="手动群聊备注名称"
              placeholder="群名称备注（可选）"
              value={manualLabel}
              disabled={disabled || atLimit}
              onChange={(e) => setManualLabel(e.target.value)}
            />
            <button
              type="button"
              className="vl-mp-secondary-btn"
              disabled={disabled || atLimit || !manualId.trim() || selectedIds.has(manualId.trim())}
              onClick={handleAddManual}
            >
              <Plus size={13} />
              <span>添加群 ID</span>
            </button>
          </div>
          {manualId.trim() && selectedIds.has(manualId.trim()) && (
            <div className={styles.hint} role="status">
              该群 ID 已在当前已选列表中。
            </div>
          )}
        </>
      )}

      <div className={styles.footer}>
        <span className={styles.hint}>
          {atLimit
            ? `已达到单账号最多 ${maxSelections} 个群的上限；取消勾选部分群后可添加新群。`
            : isDirty
              ? "群列表修改尚未保存，点击右侧「保存群列表」生效。"
              : field.description || "每个已选群均独立保存读取授权与同步游标。"}
        </span>
        <button
          type="button"
          className={isDirty ? "vl-mp-primary-btn" : "vl-mp-secondary-btn"}
          disabled={disabled || saving || !isDirty}
          onClick={() => void onSave(value)}
        >
          {saving ? "保存中…" : isDirty ? "保存群列表" : "已保存"}
        </button>
      </div>
    </div>
  );
}
