import React, { useEffect, useState } from "react";
import { ExternalLink, HelpCircle } from "lucide-react";
import type {
  ElicitationContentValue,
  ElicitationDecisionPayload,
  ElicitationFieldSpec,
  ElicitationRequestPayload,
} from "../../../shared/src/Types.js";

type FormDraftValue = string | boolean | string[];

function buildInitialDraft(fields: ElicitationFieldSpec[] | undefined): Record<string, FormDraftValue> {
  const next: Record<string, FormDraftValue> = {};
  for (const field of fields ?? []) {
    if (field.type === "boolean") {
      next[field.name] = typeof field.defaultValue === "boolean" ? field.defaultValue : false;
    } else if (field.type === "array") {
      next[field.name] = Array.isArray(field.defaultValue) ? [...field.defaultValue] : [];
    } else if (field.type === "number" || field.type === "integer") {
      next[field.name] = typeof field.defaultValue === "number" ? String(field.defaultValue) : "";
    } else {
      next[field.name] = typeof field.defaultValue === "string" ? field.defaultValue : "";
    }
  }
  return next;
}

function validateAndCollect(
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
      const selected = Array.isArray(raw) ? raw : [];
      if (field.required && selected.length === 0) {
        return { ok: false, error: `请至少选择一项「${field.title}」` };
      }
      if (selected.length > 0) {
        if (field.minItems !== undefined && selected.length < field.minItems) {
          return { ok: false, error: `「${field.title}」至少需要选择 ${field.minItems} 项` };
        }
        if (field.maxItems !== undefined && selected.length > field.maxItems) {
          return { ok: false, error: `「${field.title}」最多只能选择 ${field.maxItems} 项` };
        }
        content[field.name] = selected;
      } else if (field.required) {
        content[field.name] = [];
      }
      continue;
    }
    if (field.type === "number" || field.type === "integer") {
      const text = typeof raw === "string" ? raw.trim() : "";
      if (!text) {
        if (field.required) return { ok: false, error: `请填写「${field.title}」` };
        continue;
      }
      const num = Number(text);
      if (!Number.isFinite(num)) {
        return { ok: false, error: `「${field.title}」必须为有效数字` };
      }
      if (field.type === "integer" && !Number.isInteger(num)) {
        return { ok: false, error: `「${field.title}」必须为整数` };
      }
      if (field.minimum !== undefined && num < field.minimum) {
        return { ok: false, error: `「${field.title}」不能小于 ${field.minimum}` };
      }
      if (field.maximum !== undefined && num > field.maximum) {
        return { ok: false, error: `「${field.title}」不能大于 ${field.maximum}` };
      }
      content[field.name] = num;
      continue;
    }
    const text = typeof raw === "string" ? raw : "";
    if (!text.trim()) {
      if (field.required) return { ok: false, error: `请填写「${field.title}」` };
      continue;
    }
    if (field.minLength !== undefined && text.length < field.minLength) {
      return { ok: false, error: `「${field.title}」长度不能少于 ${field.minLength} 个字符` };
    }
    if (field.maxLength !== undefined && text.length > field.maxLength) {
      return { ok: false, error: `「${field.title}」长度不能超过 ${field.maxLength} 个字符` };
    }
    if (field.pattern) {
      try {
        if (!new RegExp(field.pattern).test(text)) {
          return { ok: false, error: `「${field.title}」格式不符合要求` };
        }
      } catch {
        // Ignore malformed server regex patterns rather than blocking submission
      }
    }
    content[field.name] = text;
  }
  return { ok: true, content };
}

export function ElicitationCard({
  request,
  onDecision,
  onOpenExternalUrl,
}: {
  request: ElicitationRequestPayload;
  onDecision: (decision: ElicitationDecisionPayload) => void;
  onOpenExternalUrl: (url: string) => void;
}) {
  const [draft, setDraft] = useState<Record<string, FormDraftValue>>(() => buildInitialDraft(request.fields));
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(buildInitialDraft(request.fields));
    setValidationError(null);
  }, [request.requestId]);

  function updateField(name: string, value: FormDraftValue) {
    setDraft((prev) => ({ ...prev, [name]: value }));
    if (validationError) setValidationError(null);
  }

  function handleFormSubmit(e: React.FormEvent) {
    e.preventDefault();
    const checked = validateAndCollect(request.fields, draft);
    if (!checked.ok) {
      setValidationError(checked.error);
      return;
    }
    onDecision({ action: "accept", content: checked.content });
  }

  if (request.mode === "url") {
    return (
      <div className="perm-card elicit-card">
        <div className="perm-title">
          <ExternalLink size={16} />
          <span>{request.title}</span>
        </div>
        <div className="perm-summary">{request.message}</div>
        {request.url && (
          <div className="elicit-url-row">
            <code className="elicit-url-code">{request.url}</code>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => onOpenExternalUrl(request.url!)}
            >
              <ExternalLink size={13} />
              <span>在浏览器打开</span>
            </button>
          </div>
        )}
        <div className="perm-actions">
          <button
            type="button"
            className="btn-primary"
            onClick={() => onDecision({ action: "accept" })}
          >
            已完成并继续
          </button>
          <button
            type="button"
            className="btn-ghost"
            onClick={() => onDecision({ action: "decline" })}
          >
            拒绝
          </button>
          <button
            type="button"
            className="btn-ghost"
            onClick={() => onDecision({ action: "cancel" })}
          >
            取消
          </button>
        </div>
      </div>
    );
  }

  const fields = request.fields ?? [];

  return (
    <form className="perm-card elicit-card" onSubmit={handleFormSubmit}>
      <div className="perm-title">
        <HelpCircle size={16} />
        <span>{request.title}</span>
      </div>
      <div className="perm-summary">{request.message}</div>
      {request.description && <div className="elicit-desc">{request.description}</div>}

      {fields.length > 0 && (
        <div className="elicit-fields">
          {fields.map((field) => {
            const val = draft[field.name];
            if (field.type === "boolean") {
              return (
                <label className="elicit-bool-row" key={field.name}>
                  <input
                    type="checkbox"
                    checked={Boolean(val)}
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
                        <label
                          key={opt.value}
                          className={`elicit-option-chip${checked ? " is-selected" : ""}`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => {
                              const next = checked
                                ? selected.filter((item) => item !== opt.value)
                                : [...selected, opt.value];
                              updateField(field.name, next);
                            }}
                          />
                          <span>{opt.label}</span>
                          {opt.description && <span className="elicit-option-desc">{opt.description}</span>}
                        </label>
                      );
                    })}
                  </div>
                </div>
              );
            }

            if (field.type === "string" && field.options && field.options.length > 0) {
              const current = typeof val === "string" ? val : "";
              return (
                <div className="elicit-field" key={field.name}>
                  <div className="elicit-label">
                    {field.title}
                    {field.required && <span className="elicit-req">*</span>}
                  </div>
                  {field.description && <div className="elicit-hint">{field.description}</div>}
                  {field.options.length <= 5 ? (
                    <div className="elicit-options">
                      {field.options.map((opt) => {
                        const selected = current === opt.value;
                        return (
                          <button
                            type="button"
                            key={opt.value}
                            className={`elicit-option-chip${selected ? " is-selected" : ""}`}
                            onClick={() => updateField(field.name, opt.value)}
                          >
                            <span>{opt.label}</span>
                            {opt.description && <span className="elicit-option-desc">{opt.description}</span>}
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <select
                      className="elicit-input"
                      value={current}
                      onChange={(e) => updateField(field.name, e.target.value)}
                    >
                      <option value="">请选择…</option>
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
                ? "number"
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
              <label className="elicit-field" key={field.name}>
                <span className="elicit-label">
                  {field.title}
                  {field.required && <span className="elicit-req">*</span>}
                </span>
                {field.description && <span className="elicit-hint">{field.description}</span>}
                <input
                  className="elicit-input"
                  type={inputType}
                  step={field.type === "integer" ? 1 : field.type === "number" ? "any" : undefined}
                  min={field.minimum}
                  max={field.maximum}
                  minLength={field.minLength}
                  maxLength={field.maxLength}
                  value={typeof val === "string" ? val : ""}
                  onChange={(e) => updateField(field.name, e.target.value)}
                />
              </label>
            );
          })}
        </div>
      )}

      {validationError && <div className="elicit-error">{validationError}</div>}

      <div className="perm-actions">
        <button type="submit" className="btn-primary">
          提交并继续
        </button>
        <button
          type="button"
          className="btn-ghost"
          onClick={() => onDecision({ action: "decline" })}
        >
          拒绝
        </button>
        <button
          type="button"
          className="btn-ghost"
          onClick={() => onDecision({ action: "cancel" })}
        >
          取消
        </button>
      </div>
    </form>
  );
}
