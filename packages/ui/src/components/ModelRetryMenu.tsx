import * as Dialog from "@radix-ui/react-dialog";
import {
  isBlockedApiProfile,
  isBlockedCliProviderId,
  isBlockedModelId,
} from "@veloom/shared/BlockedProviders.js";
import type {
  ModelRetryExecuteRequest,
  ModelRetryMode,
  ModelRetryPreviewResult,
  ModelRetryTarget,
  ProviderId,
  SessionBranchLink,
  SessionRecord,
} from "@veloom/shared/Types.js";
import { AlertTriangle, ArrowLeft, ArrowUpRight, ChevronDown, GitBranch, Loader2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import styles from "./ModelRetryMenu.module.css";

interface ReadyModelOption {
  key: string;
  target: ModelRetryTarget;
  label: string;
  kind: "api" | "acp";
  isCurrent: boolean;
}

export interface ModelRetryMenuProps {
  sessionId: string;
  messageId: string;
  currentProviderId?: ProviderId | null;
  currentModelId?: string | null;
  disabled?: boolean;
  onRetryWithModel: (req: ModelRetryExecuteRequest) => Promise<boolean>;
}

export function ModelRetryMenu({
  sessionId,
  messageId,
  currentProviderId = null,
  currentModelId = null,
  disabled = false,
  onRetryWithModel,
}: ModelRetryMenuProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [loadingOptions, setLoadingOptions] = useState(false);
  const [options, setOptions] = useState<ReadyModelOption[]>([]);
  const [selectedOption, setSelectedOption] = useState<ReadyModelOption | null>(null);
  const [mode, setMode] = useState<ModelRetryMode>("new_branch");
  const [preview, setPreview] = useState<ModelRetryPreviewResult | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [confirmedDisclosure, setConfirmedDisclosure] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  const loadReadyModels = useCallback(async () => {
    const client = tryGetVeloomClient();
    if (!client?.providers) return;
    setLoadingOptions(true);
    try {
      const [providers, apiProfiles] = await Promise.all([
        client.providers.list().catch(() => []),
        client.providers.listApiProfiles().catch(() => []),
      ]);
      const next: ReadyModelOption[] = [];
      for (const profile of apiProfiles) {
        if (!profile.enabled || profile.credentialsUnavailable || isBlockedApiProfile(profile)) continue;
        const modelIds = profile.models.length
          ? profile.models
          : profile.defaultModel
            ? [profile.defaultModel]
            : [];
        for (const modelId of modelIds) {
          if (!modelId || isBlockedModelId(modelId)) continue;
          const providerId: ProviderId = `api:${profile.id}`;
          const effectiveCurrentModel =
            currentModelId || (providerId === currentProviderId ? profile.defaultModel : null);
          next.push({
            key: `${providerId}|${modelId}`,
            target: { providerId, modelId },
            label: `${profile.name} · ${modelId}`,
            kind: "api",
            isCurrent: providerId === currentProviderId && modelId === effectiveCurrentModel,
          });
        }
      }
      for (const provider of providers) {
        if (provider.kind === "api" || provider.hidden || !provider.ready) continue;
        if (isBlockedCliProviderId(provider.id)) continue;
        next.push({
          key: `${provider.id}|default`,
          target: { providerId: provider.id, modelId: null },
          label: provider.label,
          kind: "acp",
          isCurrent: provider.id === currentProviderId,
        });
      }
      setOptions(next);
    } finally {
      setLoadingOptions(false);
    }
  }, [currentProviderId, currentModelId]);

  useEffect(() => {
    if (!menuOpen) return;
    void loadReadyModels();
    const onMouseDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setMenuOpen(false);
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        const items = Array.from(
          wrapRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []
        );
        if (items.length === 0) return;
        event.preventDefault();
        const activeIdx = items.indexOf(document.activeElement as HTMLButtonElement);
        const nextIdx =
          event.key === "ArrowDown"
            ? (activeIdx + 1) % items.length
            : (activeIdx - 1 + items.length) % items.length;
        items[nextIdx]?.focus();
      }
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen, loadReadyModels]);

  const fetchPreview = useCallback(
    async (option: ReadyModelOption, nextMode: ModelRetryMode) => {
      const client = tryGetVeloomClient();
      if (!client?.chat?.previewModelRetry) return;
      setLoadingPreview(true);
      try {
        const res = await client.chat.previewModelRetry({
          sessionId,
          messageId,
          target: option.target,
          mode: nextMode,
        });
        setPreview(res);
      } catch (error) {
        setPreview({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          historyMessageCount: 0,
          attachmentCount: 0,
          imageAttachmentCount: 0,
          hasLocalOnlyMaterial: false,
          subsequentTurnsCount: 0,
          sourceProviderLabel: "",
          sourceModelId: null,
          targetProviderLabel: option.label,
          targetModelId: option.target.modelId,
          targetKind: option.kind,
          disclosureWarnings: [],
        });
      } finally {
        setLoadingPreview(false);
      }
    },
    [sessionId, messageId]
  );

  function handlePickOption(option: ReadyModelOption) {
    setMenuOpen(false);
    setSelectedOption(option);
    setMode("new_branch");
    setConfirmedDisclosure(false);
    setPreview(null);
    void fetchPreview(option, "new_branch");
  }

  function handleChangeMode(nextMode: ModelRetryMode) {
    setMode(nextMode);
    if (selectedOption) {
      void fetchPreview(selectedOption, nextMode);
    }
  }

  async function handleConfirm() {
    if (!selectedOption || submittingRef.current || loadingPreview) return;
    if (!preview?.ok) return;
    if (preview.hasLocalOnlyMaterial && preview.disclosureWarnings.length > 0 && !confirmedDisclosure) {
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const targetReq: ModelRetryExecuteRequest = {
        sessionId,
        messageId,
        target: selectedOption.target,
        mode,
        confirmedDisclosure:
          preview.hasLocalOnlyMaterial && preview.disclosureWarnings.length > 0 ? confirmedDisclosure : true,
      };
      const ok = await onRetryWithModel(targetReq);
      if (ok) setSelectedOption(null);
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  const apiOptions = options.filter((o) => o.kind === "api");
  const acpOptions = options.filter((o) => o.kind === "acp");
  const needsLocalOnlyCheck = Boolean(preview?.hasLocalOnlyMaterial && preview.disclosureWarnings.length > 0);
  const canConfirm =
    Boolean(preview?.ok) && !loadingPreview && !submitting && (!needsLocalOnlyCheck || confirmedDisclosure);

  return (
    <span className={styles.splitWrap} ref={wrapRef}>
      <button
        type="button"
        className={styles.chevronBtn}
        disabled={disabled}
        title="换模型重答"
        aria-label="换模型重答"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={() => setMenuOpen((prev) => !prev)}
      >
        <ChevronDown size={13} />
      </button>

      {menuOpen && (
        <div className={styles.dropdown} role="menu" aria-label="选择可用模型重答">
          {loadingOptions ? (
            <div className={styles.emptyText}>正在加载可用模型…</div>
          ) : options.length === 0 ? (
            <div className={styles.emptyText}>暂无其他已就绪的可用模型</div>
          ) : (
            <>
              {apiOptions.length > 0 && (
                <>
                  <div className={styles.groupLabel}>直连 API 模型</div>
                  {apiOptions.map((opt) => (
                    <button
                      type="button"
                      role="menuitem"
                      key={opt.key}
                      className={styles.optionBtn}
                      onClick={() => handlePickOption(opt)}
                    >
                      <span className={styles.optionLabel}>{opt.label}</span>
                      {opt.isCurrent && <span className={styles.optionTag}>当前</span>}
                    </button>
                  ))}
                </>
              )}
              {acpOptions.length > 0 && (
                <>
                  <div className={styles.groupLabel}>本机 CLI (ACP) 引擎</div>
                  {acpOptions.map((opt) => (
                    <button
                      type="button"
                      role="menuitem"
                      key={opt.key}
                      className={styles.optionBtn}
                      onClick={() => handlePickOption(opt)}
                    >
                      <span className={styles.optionLabel}>{opt.label}</span>
                      {opt.isCurrent && <span className={styles.optionTag}>当前</span>}
                    </button>
                  ))}
                </>
              )}
            </>
          )}
        </div>
      )}

      <Dialog.Root
        open={Boolean(selectedOption)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !submitting) setSelectedOption(null);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className={styles.dialogOverlay} />
          <Dialog.Content className={styles.dialogPanel} aria-describedby="model-retry-desc">
            <Dialog.Title className={styles.dialogTitle}>
              使用「{selectedOption?.label ?? ""}」重答
            </Dialog.Title>
            <Dialog.Description id="model-retry-desc" className={styles.dialogDesc}>
              将以此轮用户提问为锚点，不携带原模型回答及后续对话。确认前请核对范围与权限变化。
            </Dialog.Description>

            <div className={styles.modeGroup} role="radiogroup" aria-label="重答方式">
              <label
                className={`${styles.modeCard}${mode === "new_branch" ? ` ${styles.modeCardActive}` : ""}`}
              >
                <input
                  type="radio"
                  name="model-retry-mode"
                  checked={mode === "new_branch"}
                  onChange={() => handleChangeMode("new_branch")}
                />
                <span className={styles.modeCardCopy}>
                  <span className={styles.modeCardTitle}>在新分支回答（推荐）</span>
                  <span className={styles.modeCardSub}>
                    保留原对话与原模型设置完整不变，建立双向跳转分支方便并排对比。
                  </span>
                </span>
              </label>

              <label
                className={`${styles.modeCard}${mode === "in_place" ? ` ${styles.modeCardActive}` : ""}`}
              >
                <input
                  type="radio"
                  name="model-retry-mode"
                  checked={mode === "in_place"}
                  onChange={() => handleChangeMode("in_place")}
                />
                <span className={styles.modeCardCopy}>
                  <span className={styles.modeCardTitle}>在当前会话重答</span>
                  <span className={styles.modeCardSub}>
                    新回复成功后才更新当前会话与模型配置；若存在后续轮次将自动先备份原对话。
                  </span>
                </span>
              </label>
            </div>

            {loadingPreview ? (
              <div className={styles.emptyText}>
                <Loader2 size={13} className="spin" /> 正在核对模型能力、附件与权限边界…
              </div>
            ) : (
              preview && (
                <>
                  <div className={styles.summaryGrid}>
                    <div className={styles.summaryCell}>
                      <span className={styles.summaryKey}>目标模型</span>
                      <span className={styles.summaryVal}>
                        {preview.targetModelId
                          ? `${preview.targetProviderLabel} · ${preview.targetModelId}`
                          : preview.targetProviderLabel}
                      </span>
                    </div>
                    <div className={styles.summaryCell}>
                      <span className={styles.summaryKey}>携带历史范围</span>
                      <span className={styles.summaryVal}>前 {preview.historyMessageCount} 条消息</span>
                    </div>
                    <div className={styles.summaryCell}>
                      <span className={styles.summaryKey}>携带附件</span>
                      <span className={styles.summaryVal}>
                        {preview.attachmentCount > 0
                          ? `${preview.attachmentCount} 个${preview.imageAttachmentCount > 0 ? `（含 ${preview.imageAttachmentCount} 张图片）` : ""}`
                          : "无附件"}
                      </span>
                    </div>
                    <div className={styles.summaryCell}>
                      <span className={styles.summaryKey}>通道类型</span>
                      <span className={styles.summaryVal}>
                        {preview.targetKind === "acp" ? "本机 CLI (ACP)" : "直连 API"}
                      </span>
                    </div>
                  </div>

                  {(!preview.ok || preview.capabilityError) && (
                    <div className={styles.errorBox} role="alert">
                      <AlertTriangle size={14} />
                      <span>{preview.capabilityError || preview.error || "无法切换至目标模型"}</span>
                    </div>
                  )}

                  {preview.disclosureWarnings.length > 0 && (
                    <div className={styles.warningList}>
                      {preview.disclosureWarnings.map((warn) => (
                        <div className={styles.warningItem} key={warn}>
                          <AlertTriangle size={14} />
                          <span>{warn}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  {needsLocalOnlyCheck && (
                    <label className={styles.confirmCheck}>
                      <input
                        type="checkbox"
                        checked={confirmedDisclosure}
                        onChange={(e) => setConfirmedDisclosure(e.target.checked)}
                      />
                      <span>我已核对并确认将上述历史消息与附件发送给目标模型。</span>
                    </label>
                  )}
                </>
              )
            )}

            <div className={styles.dialogActions}>
              <button
                type="button"
                className={styles.btnGhost}
                disabled={submitting}
                onClick={() => setSelectedOption(null)}
              >
                取消
              </button>
              <button
                type="button"
                className={styles.btnPrimary}
                disabled={!canConfirm}
                onClick={() => void handleConfirm()}
              >
                {submitting ? "正在提交…" : mode === "new_branch" ? "在新分支回答" : "在当前会话重答"}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </span>
  );
}

export function BranchOriginBanner({
  session,
  onJumpToParent,
}: {
  session: SessionRecord;
  onJumpToParent: (parentSessionId: string, parentMessageId: string | null) => void;
}) {
  if (!session.parentSessionId) return null;
  const parentId = session.parentSessionId;
  return (
    <div className={styles.originBanner} role="region" aria-label="分支来源">
      <span className={styles.originMeta}>
        <GitBranch size={13} />
        <span>换模型分支{session.branchModelLabel ? ` · ${session.branchModelLabel}` : ""}</span>
      </span>
      <button
        type="button"
        className={styles.originJumpBtn}
        onClick={() => onJumpToParent(parentId, session.parentMessageId ?? null)}
      >
        <ArrowLeft size={12} />
        <span>回到原问题</span>
      </button>
    </div>
  );
}

export function ChildBranchesStrip({
  branches,
  onJumpToBranch,
}: {
  branches: SessionBranchLink[];
  onJumpToBranch: (branchSessionId: string, branchOriginMessageId: string | null) => void;
}) {
  if (branches.length === 0) return null;
  return (
    <div className={styles.childStrip} role="region" aria-label="其他模型分支回答">
      {branches.map((branch) => (
        <button
          type="button"
          key={branch.sessionId}
          className={styles.childPill}
          onClick={() => onJumpToBranch(branch.sessionId, branch.branchOriginMessageId)}
        >
          <GitBranch size={11} />
          <span>查看分支回答 · {branch.branchModelLabel || branch.title}</span>
          <ArrowUpRight size={11} />
        </button>
      ))}
    </div>
  );
}
