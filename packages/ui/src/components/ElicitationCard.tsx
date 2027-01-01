import type {
  ElicitationContentValue,
  ElicitationDecisionPayload,
  ElicitationFieldSpec,
  ElicitationRequestPayload,
} from "@veloom/shared";
import { t } from "@veloom/shared/I18n.js";
import { AlertTriangle, ExternalLink, HelpCircle, ShieldAlert } from "lucide-react";
import type React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { isSafeElicitationRegex, sanitizeTrustDisplayText } from "./ComputerUseAuthCard.js";

export { isSafeElicitationRegex };

export type FormDraftValue = string | boolean | string[];

const EMAIL_FORMAT_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE_FORMAT_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RFC3339_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_PATTERN_TEST_INPUT_LEN = 1024;

type ElicitationRequestWithOptionalOrigin = ElicitationRequestPayload & {
  sourceLabel?: string;
  serverName?: string;
  toolName?: string;
};

function resolveElicitationOrigin(
  request: ElicitationRequestWithOptionalOrigin,
  tr: (key: Parameters<typeof t>[0], vars?: Record<string, string | number>) => string
): { label: string; verified: boolean; strippedCount: number } {
  const rawSourceLabel = typeof request.sourceLabel === "string" ? request.sourceLabel.trim() : "";
  if (rawSourceLabel) {
    const clean = sanitizeTrustDisplayText(rawSourceLabel);
    if (clean.text.trim())
      return { label: clean.text.trim(), verified: true, strippedCount: clean.strippedCount };
  }
  const rawServer = typeof request.serverName === "string" ? request.serverName.trim() : "";
  const rawTool = typeof request.toolName === "string" ? request.toolName.trim() : "";
  if (rawServer) {
    const combined = rawTool ? `${rawServer} / ${rawTool}` : rawServer;
    const clean = sanitizeTrustDisplayText(combined);
    if (clean.text.trim())
      return { label: clean.text.trim(), verified: true, strippedCount: clean.strippedCount };
  }
  if (request.toolCallId?.trim()) {
    const cleanId = sanitizeTrustDisplayText(request.toolCallId.trim());
    return {
      label: tr("chat.elicit.sourceToolCall", { id: cleanId.text }),
      verified: false,
      strippedCount: cleanId.strippedCount,
    };
  }
  return { label: tr("chat.elicit.sourceExternalUnknown"), verified: false, strippedCount: 0 };
}

function rfc3339ToLocalInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(trimmed)) return trimmed;
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function localInputToRfc3339(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (DATETIME_RFC3339_RE.test(trimmed)) return trimmed;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

function parseFreeformArrayText(raw: string): string[] {
  return raw
    .split(/[\n,，]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function buildInitialDraft(
  fields: ElicitationFieldSpec[] | undefined
): Record<string, FormDraftValue> {
  const next: Record<string, FormDraftValue> = {};
  for (const field of fields ?? []) {
    if (field.type === "boolean") {
      next[field.name] = typeof field.defaultValue === "boolean" ? field.defaultValue : false;
    } else if (field.type === "array") {
      const defaults = Array.isArray(field.defaultValue) ? [...field.defaultValue] : [];
      next[field.name] = field.options && field.options.length > 0 ? defaults : defaults.join(", ");
    } else if (field.type === "number" || field.type === "integer") {
      next[field.name] = typeof field.defaultValue === "number" ? String(field.defaultValue) : "";
    } else if (field.format === "date-time" && typeof field.defaultValue === "string") {
      next[field.name] = rfc3339ToLocalInput(field.defaultValue);
    } else {
      const def = typeof field.defaultValue === "string" ? field.defaultValue : "";
      if (field.options && field.options.length > 0 && def && !field.options.some((o) => o.value === def)) {
        next[field.name] = "";
      } else {
        next[field.name] = def;
      }
    }
  }
  return next;
}

export function validateAndCollect(
  fields: ElicitationFieldSpec[] | undefined,
  draft: Record<string, FormDraftValue>
): { ok: true; content: Record<string, ElicitationContentValue> } | { ok: false; error: string } {
  const content: Record<string, ElicitationContentValue> = {};
  for (const field of fields ?? []) {
    const raw = draft[field.name];
    if (field.type === "boolean") {
      content[field.name] = Boolean(raw);
      continue;
    }
    if (field.type === "array") {
      const hasOptions = Boolean(field.options && field.options.length > 0);
      const selected = Array.isArray(raw)
        ? raw
        : typeof raw === "string" && !hasOptions
          ? parseFreeformArrayText(raw)
          : [];
      const minRequired = field.minItems !== undefined ? field.minItems : field.required ? 1 : 0;
      if (selected.length < minRequired) {
        return {
          ok: false,
          error:
            minRequired > 1
              ? t("cm.elicit.errMinItems", { title: field.title, count: minRequired })
              : t(hasOptions ? "cm.elicit.errSelectOne" : "cm.elicit.errFillOne", { title: field.title }),
        };
      }
      if (field.maxItems !== undefined && selected.length > field.maxItems) {
        return {
          ok: false,
          error: t("cm.elicit.errMaxItems", { title: field.title, count: field.maxItems }),
        };
      }
      if (hasOptions) {
        const allowed = new Set(field.options!.map((o) => o.value));
        if (selected.some((v) => !allowed.has(v))) {
          return { ok: false, error: t("cm.elicit.errInvalidOption", { title: field.title }) };
        }
      }
      if (selected.length > 0 || field.required) {
        content[field.name] = selected;
      }
      continue;
    }
    if (field.type === "number" || field.type === "integer") {
      const text = typeof raw === "string" ? raw.trim() : "";
      if (!text) {
        if (field.required) return { ok: false, error: t("cm.elicit.errRequired", { title: field.title }) };
        continue;
      }
      const num = Number(text);
      if (!Number.isFinite(num)) {
        return { ok: false, error: t("cm.elicit.errNumber", { title: field.title }) };
      }
      if (field.type === "integer" && !Number.isInteger(num)) {
        return { ok: false, error: t("cm.elicit.errInteger", { title: field.title }) };
      }
      if (field.minimum !== undefined && num < field.minimum) {
        return { ok: false, error: t("cm.elicit.errMinVal", { title: field.title, min: field.minimum }) };
      }
      if (field.maximum !== undefined && num > field.maximum) {
        return { ok: false, error: t("cm.elicit.errMaxVal", { title: field.title, max: field.maximum }) };
      }
      content[field.name] = num;
      continue;
    }

    let text = typeof raw === "string" ? raw : "";
    if (!text.trim()) {
      if (field.required) return { ok: false, error: t("cm.elicit.errRequired", { title: field.title }) };
      continue;
    }
    if (field.format === "date-time") {
      const iso = localInputToRfc3339(text);
      if (!iso) {
        return { ok: false, error: t("cm.elicit.errDateTime", { title: field.title }) };
      }
      text = iso;
    } else if (field.format === "date") {
      text = text.trim();
      if (!DATE_FORMAT_RE.test(text)) {
        return { ok: false, error: t("cm.elicit.errDate", { title: field.title }) };
      }
    } else if (field.format === "email") {
      text = text.trim();
      if (!EMAIL_FORMAT_RE.test(text)) {
        return { ok: false, error: t("cm.elicit.errEmail", { title: field.title }) };
      }
    } else if (field.format === "uri") {
      text = text.trim();
      try {
        const u = new URL(text);
        if (!u.protocol) throw new Error("missing protocol");
      } catch {
        return { ok: false, error: t("cm.elicit.errUri", { title: field.title }) };
      }
    }

    if (field.options && field.options.length > 0 && !field.options.some((o) => o.value === text)) {
      return { ok: false, error: t("cm.elicit.errSelectValid", { title: field.title }) };
    }
    if (field.minLength !== undefined && text.length < field.minLength) {
      return {
        ok: false,
        error: t("cm.elicit.errMinLength", { title: field.title, count: field.minLength }),
      };
    }
    if (field.maxLength !== undefined && text.length > field.maxLength) {
      return {
        ok: false,
        error: t("cm.elicit.errMaxLength", { title: field.title, count: field.maxLength }),
      };
    }
    if (field.pattern && isSafeElicitationRegex(field.pattern)) {
      if (text.length > MAX_PATTERN_TEST_INPUT_LEN) {
        return {
          ok: false,
          error: t("cm.elicit.errPatternTooLong", {
            title: sanitizeTrustDisplayText(field.title).text,
            count: MAX_PATTERN_TEST_INPUT_LEN,
          }),
        };
      }
      try {
        if (!new RegExp(field.pattern).test(text)) {
          return {
            ok: false,
            error: t("cm.elicit.errPattern", { title: sanitizeTrustDisplayText(field.title).text }),
          };
        }
      } catch {
        // Ignore malformed server regex patterns rather than blocking submission
      }
    }
    content[field.name] = text;
  }
  return { ok: true, content };
}

function inspectDisplayUrl(
  rawUrl: string | undefined
): { host: string; isPunycode: boolean; href: string } | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.host) return null;
    return {
      host: sanitizeTrustDisplayText(parsed.host).text,
      isPunycode: parsed.hostname.split(".").some((part) => part.toLowerCase().startsWith("xn--")),
      href: sanitizeTrustDisplayText(parsed.href).text,
    };
  } catch {
    return null;
  }
}

export function ElicitationCard({
  request,
  queueCount = 1,
  cooldownMs = 0,
  onDecision,
  onOpenExternalUrl,
}: {
  request: ElicitationRequestPayload;
  queueCount?: number;
  cooldownMs?: number;
  onDecision: (requestId: string, decision: ElicitationDecisionPayload) => Promise<void> | void;
  onOpenExternalUrl: (url: string) => Promise<boolean> | void;
}) {
  const { t: tr } = useT();
  const [draft, setDraft] = useState<Record<string, FormDraftValue>>(() => buildInitialDraft(request.fields));
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [inCooldown, setInCooldown] = useState(cooldownMs > 0);
  const [openedExternal, setOpenedExternal] = useState(false);
  const submittingRef = useRef(false);

  const parsedUrl = useMemo(() => inspectDisplayUrl(request.url), [request.url]);
  const originInfo = useMemo(
    () => resolveElicitationOrigin(request as ElicitationRequestWithOptionalOrigin, tr),
    [request, tr]
  );
  const safeTitle = useMemo(() => sanitizeTrustDisplayText(request.title), [request.title]);
  const safeMessage = useMemo(
    () => sanitizeTrustDisplayText(request.message, { multiline: true }),
    [request.message]
  );
  const safeDescription = useMemo(
    () => (request.description ? sanitizeTrustDisplayText(request.description, { multiline: true }) : null),
    [request.description]
  );
  const hasSecretField = useMemo(() => Boolean(request.fields?.some((f) => f.secret)), [request.fields]);
  const totalStripped = useMemo(() => {
    let count =
      originInfo.strippedCount +
      safeTitle.strippedCount +
      safeMessage.strippedCount +
      (safeDescription?.strippedCount ?? 0);
    for (const f of request.fields ?? []) {
      count += sanitizeTrustDisplayText(f.title).strippedCount;
      if (f.description) count += sanitizeTrustDisplayText(f.description, { multiline: true }).strippedCount;
      for (const opt of f.options ?? []) {
        count += sanitizeTrustDisplayText(opt.label).strippedCount;
        if (opt.description) count += sanitizeTrustDisplayText(opt.description).strippedCount;
      }
    }
    return count;
  }, [originInfo.strippedCount, safeTitle, safeMessage, safeDescription, request.fields]);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!request.requestId || cooldownMs <= 0) {
      setInCooldown(false);
      return;
    }
    setInCooldown(true);
    const timer = window.setTimeout(() => {
      if (mountedRef.current) setInCooldown(false);
    }, cooldownMs);
    return () => window.clearTimeout(timer);
  }, [request.requestId, cooldownMs]);

  const actionDisabled = submitting || inCooldown;

  async function submitDecision(decision: ElicitationDecisionPayload) {
    if (actionDisabled || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      await onDecision(request.requestId, decision);
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : tr("cm.elicit.submitFailed"));
      }
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) setSubmitting(false);
    }
  }

  function updateField(name: string, value: FormDraftValue) {
    setDraft((prev) => ({ ...prev, [name]: value }));
    if (error) setError(null);
  }

  function toggleArrayOption(name: string, optionValue: string) {
    setDraft((prev) => {
      const current = Array.isArray(prev[name]) ? prev[name] : [];
      const next = current.includes(optionValue)
        ? current.filter((v) => v !== optionValue)
        : [...current, optionValue];
      return { ...prev, [name]: next };
    });
    if (error) setError(null);
  }

  function handleFormSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting) return;
    const result = validateAndCollect(request.fields, draft);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    void submitDecision({ action: "accept", content: result.content });
  }

  async function handleOpenUrl() {
    if (!parsedUrl || !request.url) return;
    setError(null);
    try {
      const ok = await onOpenExternalUrl(request.url);
      if (ok === false) {
        setError(tr("cm.elicit.openUrlCheckError"));
        return;
      }
      setOpenedExternal(true);
    } catch {
      setError(tr("cm.elicit.openUrlRetryError"));
    }
  }

  const originBanner = (
    <div
      className="elicit-url-origin-row"
      data-elicit-source-banner="true"
      data-elicit-source-verified={originInfo.verified ? "true" : "false"}
      style={{
        padding: "var(--vl-space-1) var(--vl-space-2)",
        borderRadius: "var(--vl-radius-sm)",
        background: "var(--vl-subtle)",
        border: "var(--vl-border-width) solid var(--vl-border-l2)",
      }}
    >
      <ShieldAlert size={13} aria-hidden="true" />
      <span className="elicit-url-origin-label">{tr("chat.elicit.originLabel")}</span>
      <strong className="elicit-url-host">{originInfo.label}</strong>
      {totalStripped > 0 && (
        <span className="elicit-url-punycode-warn" data-bidi-sanitized="true">
          {tr("permission.bidiSanitizedNotice", { count: totalStripped })}
        </span>
      )}
    </div>
  );

  if (request.mode === "url") {
    return (
      <div className="perm-card elicit-card" role="region" aria-label={safeTitle.text}>
        {originBanner}
        <div className="perm-title">
          <ExternalLink size={16} />
          <span>{safeTitle.text}</span>
          {queueCount > 1 && <span className="elicit-queue-badge">1 / {queueCount}</span>}
        </div>
        <div className="perm-summary">{safeMessage.text}</div>
        {parsedUrl ? (
          <div className="elicit-url-panel">
            <div className="elicit-url-origin-row">
              <span className="elicit-url-origin-label">{tr("cm.elicit.targetDomain")}</span>
              <strong className="elicit-url-host">{parsedUrl.host}</strong>
              {parsedUrl.isPunycode && (
                <span className="elicit-url-punycode-warn" title={tr("cm.elicit.punycodeWarnTitle")}>
                  <AlertTriangle size={12} />
                  {tr("cm.elicit.punycodeBadge")}
                </span>
              )}
            </div>
            <div className="elicit-url-row">
              <code className="elicit-url-code">{parsedUrl.href}</code>
              <button
                type="button"
                className={`${openedExternal ? "btn-ghost" : "btn-primary"} btn-sm elicit-open-btn`}
                disabled={actionDisabled}
                onClick={() => void handleOpenUrl()}
              >
                <ExternalLink size={13} />
                <span>{openedExternal ? tr("cm.elicit.reopenBrowser") : tr("cm.elicit.openInBrowser")}</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="elicit-error" role="alert">
            {tr("cm.elicit.errInvalidUrl")}
          </div>
        )}
        {openedExternal && <div className="elicit-hint">{tr("cm.elicit.openedBrowserHint")}</div>}
        {error && (
          <div className="elicit-error" role="alert">
            {error}
          </div>
        )}
        {inCooldown && <div className="elicit-hint">{tr("permission.cooldownHint")}</div>}
        <div className="perm-actions">
          <button
            type="button"
            className={openedExternal ? "btn-primary" : "btn-ghost"}
            disabled={actionDisabled || !parsedUrl}
            onClick={() => void submitDecision({ action: "accept" })}
          >
            {submitting ? tr("cm.elicit.submitting") : tr("cm.elicit.doneAndContinue")}
          </button>
          <button
            type="button"
            className="btn-ghost"
            disabled={actionDisabled}
            onClick={() => void submitDecision({ action: "decline" })}
          >
            {tr("cm.common.decline")}
          </button>
          <button
            type="button"
            className="btn-ghost"
            disabled={actionDisabled}
            onClick={() => void submitDecision({ action: "cancel" })}
          >
            {tr("common.cancel")}
          </button>
        </div>
      </div>
    );
  }

  return (
    <form className="perm-card elicit-card" noValidate onSubmit={handleFormSubmit}>
      {originBanner}
      <div className="perm-title">
        <HelpCircle size={16} />
        <span>{safeTitle.text}</span>
        {queueCount > 1 && <span className="elicit-queue-badge">1 / {queueCount}</span>}
      </div>
      <div className="perm-summary">{safeMessage.text}</div>
      {safeDescription?.text && <div className="elicit-desc">{safeDescription.text}</div>}
      {hasSecretField && (
        <div
          className="elicit-url-punycode-warn"
          data-elicit-secret-warning="true"
          role="note"
          style={{
            borderRadius: "var(--vl-radius-sm)",
            padding: "var(--vl-space-2) var(--vl-space-3)",
            alignItems: "flex-start",
          }}
        >
          <AlertTriangle size={14} aria-hidden="true" style={{ flexShrink: 0, marginTop: 2 }} />
          <span>{tr("chat.elicit.secretFieldWarning", { source: originInfo.label })}</span>
        </div>
      )}

      <div className="elicit-fields">
        {(request.fields ?? []).map((field) => {
          const val = draft[field.name];
          const fieldId = `elicit-${request.requestId}-${field.name}`;
          const fieldTitle = sanitizeTrustDisplayText(field.title).text;
          const fieldDesc = field.description
            ? sanitizeTrustDisplayText(field.description, { multiline: true }).text
            : undefined;

          if (field.type === "boolean") {
            return (
              <label className="elicit-bool-row" key={field.name} htmlFor={fieldId}>
                <input
                  id={fieldId}
                  type="checkbox"
                  checked={Boolean(val)}
                  disabled={submitting}
                  onChange={(e) => updateField(field.name, e.target.checked)}
                />
                <span className="elicit-bool-body">
                  <span className="elicit-label">
                    {fieldTitle}
                    {field.required && <span className="elicit-req">*</span>}
                  </span>
                  {fieldDesc && <span className="elicit-hint">{fieldDesc}</span>}
                </span>
              </label>
            );
          }

          if (field.type === "array" && field.options && field.options.length > 0) {
            const selected = Array.isArray(val) ? val : [];
            return (
              <div className="elicit-field" key={field.name}>
                <div className="elicit-label">
                  {fieldTitle}
                  {field.required && <span className="elicit-req">*</span>}
                </div>
                {fieldDesc && <div className="elicit-hint">{fieldDesc}</div>}
                <div className="elicit-options">
                  {field.options.map((opt) => {
                    const checked = selected.includes(opt.value);
                    const optLabel = sanitizeTrustDisplayText(opt.label).text;
                    const optDesc = opt.description
                      ? sanitizeTrustDisplayText(opt.description).text
                      : undefined;
                    return (
                      <button
                        type="button"
                        key={opt.value}
                        aria-pressed={checked}
                        disabled={submitting}
                        className={`elicit-option-chip${checked ? " is-selected" : ""}`}
                        onClick={() => toggleArrayOption(field.name, opt.value)}
                      >
                        <span>{optLabel}</span>
                        {optDesc && <span className="elicit-option-desc">{optDesc}</span>}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          }

          if (field.type === "array") {
            return (
              <div className="elicit-field" key={field.name}>
                <label className="elicit-label" htmlFor={fieldId}>
                  {fieldTitle}
                  {field.required && <span className="elicit-req">*</span>}
                </label>
                {fieldDesc && <div className="elicit-hint">{fieldDesc}</div>}
                <textarea
                  id={fieldId}
                  rows={2}
                  className="elicit-input"
                  placeholder={tr("cm.elicit.multiValuePlaceholder")}
                  value={typeof val === "string" ? val : ""}
                  disabled={submitting}
                  onChange={(e) => updateField(field.name, e.target.value)}
                />
              </div>
            );
          }

          if (field.type === "string" && field.options && field.options.length > 0) {
            const strVal = typeof val === "string" ? val : "";
            return (
              <div className="elicit-field" key={field.name}>
                <label className="elicit-label" htmlFor={fieldId}>
                  {fieldTitle}
                  {field.required && <span className="elicit-req">*</span>}
                </label>
                {fieldDesc && <div className="elicit-hint">{fieldDesc}</div>}
                {field.options.length <= 5 ? (
                  <div className="elicit-options">
                    {field.options.map((opt) => {
                      const selected = strVal === opt.value;
                      const optLabel = sanitizeTrustDisplayText(opt.label).text;
                      const optDesc = opt.description
                        ? sanitizeTrustDisplayText(opt.description).text
                        : undefined;
                      return (
                        <button
                          type="button"
                          key={opt.value}
                          aria-pressed={selected}
                          disabled={submitting}
                          className={`elicit-option-chip${selected ? " is-selected" : ""}`}
                          onClick={() =>
                            updateField(field.name, !field.required && selected ? "" : opt.value)
                          }
                        >
                          <span>{optLabel}</span>
                          {optDesc && <span className="elicit-option-desc">{optDesc}</span>}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <select
                    id={fieldId}
                    className="elicit-input"
                    value={strVal}
                    disabled={submitting}
                    onChange={(e) => updateField(field.name, e.target.value)}
                  >
                    <option value="">{tr("cm.elicit.selectPlaceholder")}</option>
                    {field.options.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {sanitizeTrustDisplayText(opt.label).text}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            );
          }

          const inputType = field.secret
            ? "password"
            : field.type === "number" || field.type === "integer"
              ? "text"
              : field.format === "email"
                ? "email"
                : field.format === "uri"
                  ? "url"
                  : field.format === "date"
                    ? "date"
                    : field.format === "date-time"
                      ? "datetime-local"
                      : "text";

          return (
            <div className="elicit-field" key={field.name}>
              <label className="elicit-label" htmlFor={fieldId}>
                {fieldTitle}
                {field.required && <span className="elicit-req">*</span>}
              </label>
              {fieldDesc && <div className="elicit-hint">{fieldDesc}</div>}
              <input
                id={fieldId}
                type={inputType}
                inputMode={
                  field.type === "integer" ? "numeric" : field.type === "number" ? "decimal" : undefined
                }
                className="elicit-input"
                value={typeof val === "string" ? val : ""}
                disabled={submitting}
                autoComplete={field.secret ? "off" : undefined}
                onChange={(e) => updateField(field.name, e.target.value)}
              />
            </div>
          );
        })}
      </div>

      {error && (
        <div className="elicit-error" role="alert">
          {error}
        </div>
      )}
      {inCooldown && <div className="elicit-hint">{tr("permission.cooldownHint")}</div>}

      <div className="perm-actions">
        <button type="submit" className="btn-primary" disabled={actionDisabled}>
          {submitting ? tr("cm.elicit.submitting") : tr("cm.elicit.submitAndContinue")}
        </button>
        <button
          type="button"
          className="btn-ghost"
          disabled={actionDisabled}
          onClick={() => void submitDecision({ action: "decline" })}
        >
          {tr("cm.common.decline")}
        </button>
        <button
          type="button"
          className="btn-ghost"
          disabled={actionDisabled}
          onClick={() => void submitDecision({ action: "cancel" })}
        >
          {tr("common.cancel")}
        </button>
      </div>
    </form>
  );
}
