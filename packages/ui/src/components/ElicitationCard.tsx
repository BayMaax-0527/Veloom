import { t } from "@veloom/shared/I18n.js";
import type React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ExternalLink, HelpCircle } from "lucide-react";
import { useT } from "../app/UseLocale.js";
import type {
  ElicitationContentValue,
  ElicitationDecisionPayload,
  ElicitationFieldSpec,
  ElicitationRequestPayload,
} from "../../../shared/src/Types.js";

export type FormDraftValue = string | boolean | string[];

const EMAIL_FORMAT_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE_FORMAT_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RFC3339_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
const NESTED_QUANTIFIER_RE = /\([^()]*[+*][^()]*\)[+*{]/;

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
    } else if (field.format === "date" && !DATE_FORMAT_RE.test(text.trim())) {
      return { ok: false, error: t("cm.elicit.errDate", { title: field.title }) };
    } else if (field.format === "email" && !EMAIL_FORMAT_RE.test(text.trim())) {
      return { ok: false, error: t("cm.elicit.errEmail", { title: field.title }) };
    } else if (field.format === "uri") {
      try {
        const u = new URL(text.trim());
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
    if (field.pattern && field.pattern.length <= 256 && !NESTED_QUANTIFIER_RE.test(field.pattern)) {
      try {
        if (!new RegExp(field.pattern).test(text)) {
          return { ok: false, error: t("cm.elicit.errPattern", { title: field.title }) };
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
    return {
      host: parsed.host,
      isPunycode: parsed.hostname.split(".").some((part) => part.toLowerCase().startsWith("xn--")),
      href: parsed.href,
    };
  } catch {
    return null;
  }
}

export function ElicitationCard({
  request,
  queueCount = 1,
  onDecision,
  onOpenExternalUrl,
}: {
  request: ElicitationRequestPayload;
  queueCount?: number;
  onDecision: (requestId: string, decision: ElicitationDecisionPayload) => Promise<void> | void;
  onOpenExternalUrl: (url: string) => Promise<boolean> | void;
}) {
  const { t: tr } = useT();
  const [draft, setDraft] = useState<Record<string, FormDraftValue>>(() => buildInitialDraft(request.fields));
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [openedExternal, setOpenedExternal] = useState(false);

  const parsedUrl = useMemo(() => inspectDisplayUrl(request.url), [request.url]);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  async function submitDecision(decision: ElicitationDecisionPayload) {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onDecision(request.requestId, decision);
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : tr("cm.elicit.submitFailed"));
      }
    } finally {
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
    if (!request.url) return;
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

  if (request.mode === "url") {
    return (
      <div className="perm-card elicit-card" role="region" aria-label={request.title}>
        <div className="perm-title">
          <ExternalLink size={16} />
          <span>{request.title}</span>
          {queueCount > 1 && <span className="elicit-queue-badge">1 / {queueCount}</span>}
        </div>
        <div className="perm-summary">{request.message}</div>
        {parsedUrl && (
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
                disabled={submitting}
                onClick={() => void handleOpenUrl()}
              >
                <ExternalLink size={13} />
                <span>{openedExternal ? tr("cm.elicit.reopenBrowser") : tr("cm.elicit.openInBrowser")}</span>
              </button>
            </div>
          </div>
        )}
        {openedExternal && <div className="elicit-hint">{tr("cm.elicit.openedBrowserHint")}</div>}
        {error && <div className="elicit-error">{error}</div>}
        <div className="perm-actions">
          <button
            type="button"
            className={openedExternal ? "btn-primary" : "btn-ghost"}
            disabled={submitting}
            onClick={() => void submitDecision({ action: "accept" })}
          >
            {submitting ? tr("cm.elicit.submitting") : tr("cm.elicit.doneAndContinue")}
          </button>
          <button
            type="button"
            className="btn-ghost"
            disabled={submitting}
            onClick={() => void submitDecision({ action: "decline" })}
          >
            {tr("cm.common.decline")}
          </button>
          <button
            type="button"
            className="btn-ghost"
            disabled={submitting}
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
      <div className="perm-title">
        <HelpCircle size={16} />
        <span>{request.title}</span>
        {queueCount > 1 && <span className="elicit-queue-badge">1 / {queueCount}</span>}
      </div>
      <div className="perm-summary">{request.message}</div>
      {request.description && <div className="elicit-desc">{request.description}</div>}

      <div className="elicit-fields">
        {(request.fields ?? []).map((field) => {
          const val = draft[field.name];
          const fieldId = `elicit-${request.requestId}-${field.name}`;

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
                    {field.title}
                    {field.required && <span className="elicit-req">*</span>}
                  </span>
                  {field.description && <span className="elicit-hint">{field.description}</span>}
                </span>
              </label>
            );
          }

          if (field.type === "array" && field.options && field.options.length > 0) {
            const selected = Array.isArray(val) ? val : [];
            return (
              <div className="elicit-field" key={field.name}>
                <div className="elicit-label">
                  {field.title}
                  {field.required && <span className="elicit-req">*</span>}
                </div>
                {field.description && <div className="elicit-hint">{field.description}</div>}
                <div className="elicit-options">
                  {field.options.map((opt) => {
                    const checked = selected.includes(opt.value);
                    return (
                      <button
                        type="button"
                        key={opt.value}
                        aria-pressed={checked}
                        disabled={submitting}
                        className={`elicit-option-chip${checked ? " is-selected" : ""}`}
                        onClick={() => toggleArrayOption(field.name, opt.value)}
                      >
                        <span>{opt.label}</span>
                        {opt.description && <span className="elicit-option-desc">{opt.description}</span>}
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
                  {field.title}
                  {field.required && <span className="elicit-req">*</span>}
                </label>
                {field.description && <div className="elicit-hint">{field.description}</div>}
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
                  {field.title}
                  {field.required && <span className="elicit-req">*</span>}
                </label>
                {field.description && <div className="elicit-hint">{field.description}</div>}
                {field.options.length <= 5 ? (
                  <div className="elicit-options">
                    {field.options.map((opt) => {
                      const selected = strVal === opt.value;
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
                          <span>{opt.label}</span>
                          {opt.description && <span className="elicit-option-desc">{opt.description}</span>}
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
                        {opt.label}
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
                {field.title}
                {field.required && <span className="elicit-req">*</span>}
              </label>
              {field.description && <div className="elicit-hint">{field.description}</div>}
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

      {error && <div className="elicit-error">{error}</div>}

      <div className="perm-actions">
        <button type="submit" className="btn-primary" disabled={submitting}>
          {submitting ? tr("cm.elicit.submitting") : tr("cm.elicit.submitAndContinue")}
        </button>
        <button
          type="button"
          className="btn-ghost"
          disabled={submitting}
          onClick={() => void submitDecision({ action: "decline" })}
        >
          {tr("cm.common.decline")}
        </button>
        <button
          type="button"
          className="btn-ghost"
          disabled={submitting}
          onClick={() => void submitDecision({ action: "cancel" })}
        >
          {tr("common.cancel")}
        </button>
      </div>
    </form>
  );
}
