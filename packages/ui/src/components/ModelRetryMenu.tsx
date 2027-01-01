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
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "../app/UseLocale.js";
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
  const { t } = useT();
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
  const chevronBtnRef = useRef<HTMLButtonElement | null>(null);
  const dropdownRef = useRef<HTMLDivElement | null>(null);
  const [dropdownStyle, setDropdownStyle] = useState<React.CSSProperties | undefined>(undefined);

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

  const updateDropdownPosition = useCallback(() => {
    const anchor = chevronBtnRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const width = Math.min(264, vw - 16);
    const measuredH = dropdownRef.current?.offsetHeight ?? 200;
    const gap = 4;
    const left = Math.max(8, Math.min(vw - width - 8, rect.left));
    const fitsTop = rect.top - gap - measuredH >= 8;
    const fitsBottom = rect.bottom + gap + measuredH <= vh - 8;
    const placeTop = fitsTop || !fitsBottom;
    if (placeTop) {
      setDropdownStyle({
        position: "fixed",
        left,
        bottom: Math.max(8, vh - rect.top + gap),
        top: "auto",
        width,
        maxHeight: Math.max(120, rect.top - gap - 8),
      });
    } else {
      setDropdownStyle({
        position: "fixed",
        left,
        top: Math.max(8, rect.bottom + gap),
        bottom: "auto",
        width,
        maxHeight: Math.max(120, vh - rect.bottom - gap - 8),
      });
    }
  }, []);

  useLayoutEffect(() => {
    if (!menuOpen) return;
    updateDropdownPosition();
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && dropdownRef.current) {
      ro = new ResizeObserver(() => updateDropdownPosition());
      ro.observe(dropdownRef.current);
    }
    window.addEventListener("resize", updateDropdownPosition);
    window.addEventListener("scroll", updateDropdownPosition, true);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", updateDropdownPosition);
      window.removeEventListener("scroll", updateDropdownPosition, true);
    };
  }, [menuOpen, updateDropdownPosition]);

  useEffect(() => {
    if (!menuOpen) return;
    void loadReadyModels();
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!wrapRef.current?.contains(target) && !dropdownRef.current?.contains(target)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setMenuOpen(false);
        chevronBtnRef.current?.focus();
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        const items = Array.from(
          dropdownRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []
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

  const previewSeqRef = useRef(0);

  const fetchPreview = useCallback(
    async (option: ReadyModelOption, nextMode: ModelRetryMode) => {
      const client = tryGetVeloomClient();
      if (!client?.chat?.previewModelRetry) return;
      const seq = ++previewSeqRef.current;
      setLoadingPreview(true);
      try {
        const res = await client.chat.previewModelRetry({
          sessionId,
          messageId,
          target: option.target,
          mode: nextMode,
        });
        if (seq === previewSeqRef.current) setPreview(res);
      } catch (error) {
        if (seq !== previewSeqRef.current) return;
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
        if (seq === previewSeqRef.current) setLoadingPreview(false);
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
    const targetReq: ModelRetryExecuteRequest = {
      sessionId,
      messageId,
      target: selectedOption.target,
      mode,
      confirmedDisclosure:
        preview.hasLocalOnlyMaterial && preview.disclosureWarnings.length > 0 ? confirmedDisclosure : true,
    };
    // Close before invoking so HistoryPreview never stacks behind this modal dialog.
    setSelectedOption(null);
    try {
      await onRetryWithModel(targetReq);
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

  const dropdownNode = menuOpen ? (
    <div
      ref={dropdownRef}
      className={styles.dropdown}
      style={dropdownStyle}
      role="menu"
      aria-label={t("cc.retry.menuAria")}
      data-vl-popover-portal="true"
    >
      {loadingOptions ? (
        <div className={styles.emptyText}>{t("cc.retry.loadingModels")}</div>
      ) : options.length === 0 ? (
        <div className={styles.emptyText}>{t("cc.retry.noModels")}</div>
      ) : (
        <>
          {apiOptions.length > 0 && (
            <>
              <div className={styles.groupLabel}>{t("cc.retry.apiGroup")}</div>
              {apiOptions.map((opt) => (
                <button
                  type="button"
                  role="menuitem"
                  key={opt.key}
                  className={styles.optionBtn}
                  onClick={() => handlePickOption(opt)}
                >
                  <span className={styles.optionLabel}>{opt.label}</span>
                  {opt.isCurrent && <span className={styles.optionTag}>{t("cc.common.current")}</span>}
                </button>
              ))}
            </>
          )}
          {acpOptions.length > 0 && (
            <>
              <div className={styles.groupLabel}>{t("cc.retry.acpGroup")}</div>
              {acpOptions.map((opt) => (
                <button
                  type="button"
                  role="menuitem"
                  key={opt.key}
                  className={styles.optionBtn}
                  onClick={() => handlePickOption(opt)}
                >
                  <span className={styles.optionLabel}>{opt.label}</span>
                  {opt.isCurrent && <span className={styles.optionTag}>{t("cc.common.current")}</span>}
                </button>
              ))}
            </>
          )}
        </>
      )}
    </div>
  ) : null;

  return (
    <span className={styles.splitWrap} ref={wrapRef}>
      <button
        ref={chevronBtnRef}
        type="button"
        className={styles.chevronBtn}
        disabled={disabled}
        title={t("cc.retry.trigger")}
        aria-label={t("cc.retry.trigger")}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={() => setMenuOpen((prev) => !prev)}
      >
        <ChevronDown size={13} />
      </button>

      {dropdownNode &&
        (typeof document !== "undefined" ? createPortal(dropdownNode, document.body) : dropdownNode)}

      <Dialog.Root
        open={Boolean(selectedOption)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !submitting) setSelectedOption(null);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className={styles.dialogOverlay} data-vl-modal-overlay="true" />
          <Dialog.Content
            className={styles.dialogPanel}
            aria-modal="true"
            aria-describedby="model-retry-desc"
          >
            <Dialog.Title className={styles.dialogTitle}>
              {t("cc.retry.dialogTitle", { label: selectedOption?.label ?? "" })}
            </Dialog.Title>
            <Dialog.Description id="model-retry-desc" className={styles.dialogDesc}>
              {t("cc.retry.dialogDesc")}
            </Dialog.Description>

            <div className={styles.modeGroup} role="radiogroup" aria-label={t("cc.retry.modeAria")}>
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
                  <span className={styles.modeCardTitle}>{t("cc.retry.newBranchRecommended")}</span>
                  <span className={styles.modeCardSub}>{t("cc.retry.newBranchSub")}</span>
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
                  <span className={styles.modeCardTitle}>{t("cc.retry.inPlace")}</span>
                  <span className={styles.modeCardSub}>{t("cc.retry.inPlaceSub")}</span>
                </span>
              </label>
            </div>

            {loadingPreview ? (
              <div className={styles.emptyText}>
                <Loader2 size={13} className="spin" /> {t("cc.retry.checkingPreview")}
              </div>
            ) : (
              preview && (
                <>
                  <div className={styles.summaryGrid}>
                    <div className={styles.summaryCell}>
                      <span className={styles.summaryKey}>{t("cc.retry.targetModel")}</span>
                      <span className={styles.summaryVal}>
                        {preview.targetModelId
                          ? `${preview.targetProviderLabel} · ${preview.targetModelId}`
                          : preview.targetProviderLabel}
                      </span>
                    </div>
                    <div className={styles.summaryCell}>
                      <span className={styles.summaryKey}>{t("cc.retry.historyScope")}</span>
                      <span className={styles.summaryVal}>
                        {t("cc.retry.historyCount", { count: preview.historyMessageCount })}
                      </span>
                    </div>
                    <div className={styles.summaryCell}>
                      <span className={styles.summaryKey}>{t("cc.retry.attachments")}</span>
                      <span className={styles.summaryVal}>
                        {preview.attachmentCount > 0
                          ? preview.imageAttachmentCount > 0
                            ? t("cc.retry.attachmentCountWithImages", {
                                count: preview.attachmentCount,
                                images: preview.imageAttachmentCount,
                              })
                            : t("cc.retry.attachmentCount", { count: preview.attachmentCount })
                          : t("cc.retry.noAttachments")}
                      </span>
                    </div>
                    <div className={styles.summaryCell}>
                      <span className={styles.summaryKey}>{t("cc.retry.channelKind")}</span>
                      <span className={styles.summaryVal}>
                        {preview.targetKind === "acp" ? t("cc.retry.channelAcp") : t("cc.retry.channelApi")}
                      </span>
                    </div>
                  </div>

                  {(!preview.ok || preview.capabilityError) && (
                    <div className={styles.errorBox} role="alert">
                      <AlertTriangle size={14} />
                      <span>{preview.capabilityError || preview.error || t("cc.retry.cannotSwitch")}</span>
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
                      <span>{t("cc.retry.confirmDisclosure")}</span>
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
                {t("cc.common.cancel")}
              </button>
              <button
                type="button"
                className={styles.btnPrimary}
                disabled={!canConfirm}
                onClick={() => void handleConfirm()}
              >
                {submitting
                  ? t("cc.retry.submitting")
                  : mode === "new_branch"
                    ? t("cc.retry.newBranch")
                    : t("cc.retry.inPlace")}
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
  const { t } = useT();
  if (!session.parentSessionId) return null;
  const parentId = session.parentSessionId;
  return (
    <div className={styles.originBanner} role="region" aria-label={t("cc.retry.originAria")}>
      <span className={styles.originMeta}>
        <GitBranch size={13} />
        <span>
          {t("cc.retry.branchLabel")}
          {session.branchModelLabel ? ` · ${session.branchModelLabel}` : ""}
        </span>
      </span>
      <button
        type="button"
        className={styles.originJumpBtn}
        onClick={() => onJumpToParent(parentId, session.parentMessageId ?? null)}
      >
        <ArrowLeft size={12} />
        <span>{t("cc.retry.returnOrigin")}</span>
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
  const { t } = useT();
  if (branches.length === 0) return null;
  return (
    <div className={styles.childStrip} role="region" aria-label={t("cc.retry.childBranchesAria")}>
      {branches.map((branch) => (
        <button
          type="button"
          key={branch.sessionId}
          className={styles.childPill}
          onClick={() => onJumpToBranch(branch.sessionId, branch.branchOriginMessageId)}
        >
          <GitBranch size={11} />
          <span>{t("cc.retry.viewBranch", { label: branch.branchModelLabel || branch.title })}</span>
          <ArrowUpRight size={11} />
        </button>
      ))}
    </div>
  );
}
