import type { UserQuestionRequest, UserQuestionSubmitInput } from "@veloom/shared";
import { Check, ChevronDown, Clock, HelpCircle } from "lucide-react";
import type React from "react";
import { useEffect, useRef, useState } from "react";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import { Badge, Button, Card, CardBody, CardHeader, Input } from "../primitives/Index.js";
import styles from "./ComposerInteractionTakeover.module.css";
import { MarkdownView } from "./MarkdownView.js";

export interface QuestionComposerCardProps {
  request: UserQuestionRequest;
  onAnswer: (input: UserQuestionSubmitInput) => Promise<{ ok: boolean; error?: string } | void> | void;
  onMinimize?: () => void;
}

export function QuestionComposerCard({ request, onAnswer, onMinimize }: QuestionComposerCardProps) {
  const { t } = useT();
  const options = request.options ?? [];
  const hasOptions = options.length > 0;
  const isMulti = Boolean(request.multiSelect);
  const allowCustom = request.allowCustom !== false;

  const [trackedRequestId, setTrackedRequestId] = useState(request.id);
  const [selectedValues, setSelectedValues] = useState<string[]>([]);
  const [customText, setCustomText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  const activeIdRef = useRef(request.id);
  activeIdRef.current = request.id;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  if (trackedRequestId !== request.id) {
    submittingRef.current = false;
    setTrackedRequestId(request.id);
    setSelectedValues([]);
    setCustomText("");
    setError(null);
    setSubmitting(false);
  }

  const trimmedCustom = customText.trim();
  const canSubmit = !submitting && (selectedValues.length > 0 || trimmedCustom.length > 0);

  const toggleOption = (optionValue: string) => {
    if (submitting || submittingRef.current) return;
    setError(null);
    setSelectedValues((prev) => {
      if (isMulti) {
        return prev.includes(optionValue) ? prev.filter((v) => v !== optionValue) : [...prev, optionValue];
      }
      return prev.includes(optionValue) ? [] : [optionValue];
    });
  };

  const submitPayload = async (payload: UserQuestionSubmitInput) => {
    if (submittingRef.current) return;
    const reqId = request.id;
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const result = await onAnswer(payload);
      if (!mountedRef.current || activeIdRef.current !== reqId) return;
      if (result && !result.ok) {
        setError(result.error || t("error.actionFailed"));
      }
    } catch (err) {
      if (!mountedRef.current || activeIdRef.current !== reqId) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (activeIdRef.current === reqId) {
        submittingRef.current = false;
        if (mountedRef.current) setSubmitting(false);
      }
    }
  };

  const handleSubmit = () => {
    if (!canSubmit) return;
    void submitPayload({
      requestId: request.id,
      ...(selectedValues.length > 0 ? { selectedOptions: selectedValues } : {}),
      ...(trimmedCustom ? { customText: trimmedCustom } : {}),
    });
  };

  const handleSkip = () => {
    void submitPayload({
      requestId: request.id,
      skipped: true,
    });
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (isImeComposing(e)) return;
    if (e.key === "Escape") {
      e.preventDefault();
      onMinimize?.();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      handleSubmit();
    }
  };

  const headerTitle =
    [request.header, request.title].find((value) => value && value.trim() !== request.question.trim()) ||
    t("aw.question.defaultTitle");

  return (
    <Card
      tone="default"
      padding="md"
      elevated
      className={styles.takeoverCard}
      data-question-id={request.id}
      role="region"
      aria-label={t("aw.question.regionAria")}
    >
      <CardHeader
        title={
          <span className={styles.headerTitleRow}>
            <span className={styles.accentIcon} aria-hidden="true">
              <HelpCircle size={15} />
            </span>
            <span>{headerTitle}</span>
            {isMulti && hasOptions && (
              <Badge tone="neutral" size="sm">
                {t("aw.question.multiHint")}
              </Badge>
            )}
          </span>
        }
        trailing={
          onMinimize ? (
            <Button
              variant="ghost"
              size="sm"
              title={t("aw.question.minimizeTitle")}
              aria-label={t("aw.question.minimizeAria")}
              onClick={onMinimize}
            >
              <ChevronDown size={13} aria-hidden="true" />
              <span>{t("aw.question.minimizeLabel")}</span>
            </Button>
          ) : undefined
        }
      />

      <CardBody>
        {request.timedOut && (
          <div className={styles.timedOutRow}>
            <Badge tone="warn" size="sm">
              <Clock size={11} aria-hidden="true" />
              <span>{t("aw.question.timedOutBadge")}</span>
            </Badge>
          </div>
        )}

        <MarkdownView content={request.question} passive className={styles.questionPrompt} />
        {request.description && request.description.trim() !== request.question.trim() && (
          <MarkdownView content={request.description} passive className={styles.description} />
        )}

        {hasOptions ? (
          <>
            {isMulti ? (
              <div className={styles.optionList} role="group" aria-label={headerTitle}>
                {options.map((opt, idx) => {
                  const optionValue = opt.value || opt.label;
                  const checked = selectedValues.includes(optionValue);
                  return (
                    <button
                      key={opt.id ?? `${optionValue}-${idx}`}
                      type="button"
                      role="checkbox"
                      aria-checked={checked}
                      disabled={submitting}
                      className={[styles.optionBtn, checked ? styles.optionBtnSelected : ""]
                        .filter(Boolean)
                        .join(" ")}
                      onClick={() => toggleOption(optionValue)}
                    >
                      <span
                        className={[styles.optionIndicator, checked ? styles.optionIndicatorChecked : ""]
                          .filter(Boolean)
                          .join(" ")}
                        aria-hidden="true"
                      >
                        {checked && <Check size={11} strokeWidth={2.5} />}
                      </span>
                      <span className={styles.optionCopy}>
                        <span className={styles.optionLabel}>{opt.label}</span>
                        {opt.description && <span className={styles.optionDesc}>{opt.description}</span>}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className={styles.optionList} role="radiogroup" aria-label={headerTitle}>
                {options.map((opt, idx) => {
                  const optionValue = opt.value || opt.label;
                  const checked = selectedValues.includes(optionValue);
                  return (
                    <button
                      key={opt.id ?? `${optionValue}-${idx}`}
                      type="button"
                      role="radio"
                      aria-checked={checked}
                      disabled={submitting}
                      className={[styles.optionBtn, checked ? styles.optionBtnSelected : ""]
                        .filter(Boolean)
                        .join(" ")}
                      onClick={() => toggleOption(optionValue)}
                    >
                      <span
                        className={[
                          styles.optionIndicator,
                          styles.optionIndicatorRadio,
                          checked ? styles.optionIndicatorChecked : "",
                        ]
                          .filter(Boolean)
                          .join(" ")}
                        aria-hidden="true"
                      >
                        {checked && <Check size={11} strokeWidth={2.5} />}
                      </span>
                      <span className={styles.optionCopy}>
                        <span className={styles.optionLabel}>{opt.label}</span>
                        {opt.description && <span className={styles.optionDesc}>{opt.description}</span>}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            {allowCustom && (
              <div className={styles.otherWrap}>
                <Input
                  size="md"
                  value={customText}
                  disabled={submitting}
                  aria-label={t("aw.question.otherLabel")}
                  placeholder={t("aw.question.otherPlaceholder")}
                  onChange={(e) => {
                    setCustomText(e.target.value);
                    if (error) setError(null);
                  }}
                  onKeyDown={handleInputKeyDown}
                />
              </div>
            )}
          </>
        ) : (
          <textarea
            className={styles.textarea}
            rows={3}
            autoFocus
            disabled={submitting}
            aria-label={request.question}
            placeholder={t("aw.question.openPlaceholder")}
            value={customText}
            onChange={(e) => {
              setCustomText(e.target.value);
              if (error) setError(null);
            }}
            onKeyDown={handleInputKeyDown}
          />
        )}

        {error && (
          <div className={styles.errorText} role="alert">
            {error}
          </div>
        )}

        <div className={styles.footerRow}>
          <div className={styles.footerActions}>
            <Button variant="ghost" size="sm" disabled={submitting} onClick={handleSkip}>
              {t("aw.question.skip")}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={!canSubmit}
              loading={submitting}
              onClick={handleSubmit}
            >
              {submitting ? t("aw.question.submitting") : t("aw.question.submit")}
            </Button>
          </div>
        </div>
      </CardBody>
    </Card>
  );
}
