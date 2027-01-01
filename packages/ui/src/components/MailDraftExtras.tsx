import {
  MAIL_ATTACHMENT_MAX_BYTES,
  MAIL_ATTACHMENT_MAX_FILES,
  MAIL_CC_MAX_COUNT,
  type AttachableWorkspaceFile,
} from "@veloom/shared/LoomDelivery";
import { Paperclip, Plus, Users, X } from "lucide-react";
import { useEffect, useState } from "react";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import { Button } from "../primitives/Button.js";
import { Input } from "../primitives/Input.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import styles from "./MailDraftExtras.module.css";

export function formatAttachmentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kib = bytes / 1024;
  return kib >= 100 ? `${Math.round(kib)} KiB` : `${kib.toFixed(1)} KiB`;
}

export function isValidMailAddress(raw: string): boolean {
  const value = raw.trim();
  if (!value || value.length > 254) return false;
  const [local, domain, extra] = value.split("@");
  return (
    extra === undefined &&
    Boolean(local) &&
    local.length <= 64 &&
    /^[a-z0-9!#$%&'*+/=?^_{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_{|}~-]+)*$/i.test(local) &&
    Boolean(domain) &&
    domain.includes(".") &&
    domain.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
  );
}

export function MailCcEditor({
  value,
  primaryRecipient,
  disabled,
  onChange,
  onPendingChange,
}: {
  value: string[];
  primaryRecipient?: string;
  disabled?: boolean;
  onChange: (next: string[]) => void;
  onPendingChange?: (pendingText: string) => void;
}) {
  const { t } = useT();
  const [input, setInput] = useState("");
  const [error, setError] = useState("");

  function updateInput(nextText: string) {
    setInput(nextText);
    onPendingChange?.(nextText);
  }

  function commitRaw(raw: string): boolean {
    const parts = raw
      .split(/[,，;\s]+/)
      .map((item) => item.trim())
      .filter(Boolean);
    if (!parts.length) return true;
    const primaryLower = primaryRecipient?.trim().toLowerCase() ?? "";
    const existing = new Set(value.map((item) => item.toLowerCase()));
    const next = [...value];
    for (const addr of parts) {
      if (!isValidMailAddress(addr)) {
        setError(t("dr.mail.ccInvalid", { addr }));
        return false;
      }
      const lower = addr.toLowerCase();
      if (primaryLower && lower === primaryLower) {
        setError(t("dr.mail.ccDupPrimary"));
        return false;
      }
      if (existing.has(lower)) {
        setError(t("dr.mail.ccAlreadyAdded", { addr }));
        return false;
      }
      if (next.length >= MAIL_CC_MAX_COUNT) {
        setError(t("dr.mail.ccMaxCount", { count: MAIL_CC_MAX_COUNT }));
        return false;
      }
      existing.add(lower);
      next.push(addr);
    }
    setError("");
    updateInput("");
    onChange(next);
    return true;
  }

  return (
    <section className={styles.section} aria-label={t("dr.field.ccParen")}>
      <div className={styles.header}>
        <span className={styles.title}>
          <Users size={13} />
          {t("delivery.mail.ccLabel")}
        </span>
        <span className={styles.meter}>
          {value.length} / {MAIL_CC_MAX_COUNT}
        </span>
      </div>
      <div className={styles.inputRow}>
        <Input
          aria-label={t("dr.mail.ccAddAria")}
          placeholder={t("delivery.mail.ccPlaceholder")}
          value={input}
          disabled={disabled || value.length >= MAIL_CC_MAX_COUNT}
          onChange={(e) => {
            updateInput(e.target.value);
            if (error) setError("");
          }}
          onBlur={() => {
            if (input.trim()) commitRaw(input);
          }}
          onKeyDown={(e) => {
            if ((e.key === "Enter" || e.key === ",") && !isImeComposing(e)) {
              e.preventDefault();
              commitRaw(input);
            }
          }}
        />
        <Button
          size="sm"
          disabled={disabled || !input.trim() || value.length >= MAIL_CC_MAX_COUNT}
          onClick={() => commitRaw(input)}
        >
          <Plus size={12} />
          {t("delivery.mail.ccAdd")}
        </Button>
      </div>
      {value.length > 0 && (
        <div className={styles.chipList}>
          {value.map((addr) => (
            <span key={addr} className={styles.chip}>
              <bdi dir="ltr">{addr}</bdi>
              <button
                type="button"
                className={styles.chipRemove}
                disabled={disabled}
                aria-label={t("dr.mail.ccRemoveAria", { addr })}
                onClick={() => onChange(value.filter((item) => item !== addr))}
              >
                <X size={12} />
              </button>
            </span>
          ))}
        </div>
      )}
      {error && (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      )}
      <p className={styles.hint}>{t("delivery.mail.ccHint")}</p>
    </section>
  );
}

export function MailAttachmentPicker({
  domain,
  selectedIds,
  disabled,
  files: providedFiles,
  onChange,
}: {
  domain: "work" | "personal";
  selectedIds: string[];
  disabled?: boolean;
  files?: AttachableWorkspaceFile[];
  onChange: (next: string[]) => void;
}) {
  const { t } = useT();
  const [loadedFiles, setLoadedFiles] = useState<AttachableWorkspaceFile[]>(providedFiles ?? []);
  const [loading, setLoading] = useState(!providedFiles);
  const [error, setError] = useState("");

  useEffect(() => {
    if (providedFiles) {
      setLoadedFiles(providedFiles);
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    const client = getVeloomClient();
    const listFn = client.loom2.listAttachableFiles;
    if (!listFn) {
      setLoadedFiles([]);
      setLoading(false);
      return;
    }
    void listFn(domain)
      .then((rows) => {
        if (active) setLoadedFiles(rows);
      })
      .catch(() => {
        if (active) setLoadedFiles([]);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [domain, providedFiles]);

  const byId = new Map(loadedFiles.map((f) => [f.originalId, f]));
  const selectedBytes = selectedIds.reduce((sum, id) => sum + (byId.get(id)?.bytes ?? 0), 0);
  const overLimit =
    selectedIds.length > MAIL_ATTACHMENT_MAX_FILES || selectedBytes > MAIL_ATTACHMENT_MAX_BYTES;
  const orphanIds = selectedIds.filter((id) => !byId.has(id));

  function toggleFile(file: AttachableWorkspaceFile) {
    if (disabled) return;
    if (selectedIds.includes(file.originalId)) {
      setError("");
      onChange(selectedIds.filter((id) => id !== file.originalId));
      return;
    }
    if (selectedIds.length >= MAIL_ATTACHMENT_MAX_FILES) {
      setError(t("dr.mail.attMaxFiles", { max: MAIL_ATTACHMENT_MAX_FILES }));
      return;
    }
    const lowerName = file.name.trim().toLowerCase();
    if (selectedIds.some((id) => byId.get(id)?.name.trim().toLowerCase() === lowerName)) {
      setError(t("dr.mail.attDupName", { name: file.name }));
      return;
    }
    if (selectedBytes + file.bytes > MAIL_ATTACHMENT_MAX_BYTES) {
      setError(t("dr.mail.attOverSize", { name: file.name, size: formatAttachmentSize(file.bytes) }));
      return;
    }
    setError("");
    onChange([...selectedIds, file.originalId]);
  }

  return (
    <section className={styles.section} aria-label={t("dr.mail.attSectionAria")}>
      <div className={styles.header}>
        <span className={styles.title}>
          <Paperclip size={13} />
          {t("delivery.mail.attachLabel")}
        </span>
        <span className={`${styles.meter}${overLimit ? ` ${styles.meterOver}` : ""}`}>
          {t("dr.mail.attMeter", {
            count: selectedIds.length,
            max: MAIL_ATTACHMENT_MAX_FILES,
            size: formatAttachmentSize(selectedBytes),
          })}
        </span>
      </div>
      {orphanIds.length > 0 && (
        <div className={styles.chipList}>
          {orphanIds.map((id) => (
            <span key={id} className={styles.chip}>
              <span>{t("dr.mail.attOrphan", { id: id.slice(0, 8) })}</span>
              <button
                type="button"
                className={styles.chipRemove}
                disabled={disabled}
                aria-label={t("dr.mail.attRemoveOrphanAria", { id })}
                onClick={() => onChange(selectedIds.filter((item) => item !== id))}
              >
                <X size={12} />
              </button>
            </span>
          ))}
        </div>
      )}
      {loading ? (
        <p className={styles.hint}>{t("dr.mail.attLoading")}</p>
      ) : loadedFiles.length === 0 ? (
        <p className={styles.hint}>{t("dr.mail.attEmpty")}</p>
      ) : (
        <div className={styles.fileList} role="group" aria-label={t("dr.mail.attListAria")}>
          {loadedFiles.map((file) => {
            const checked = selectedIds.includes(file.originalId);
            return (
              <label key={file.originalId} className={styles.fileRow}>
                <span className={styles.fileRowMain}>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={disabled}
                    onChange={() => toggleFile(file)}
                  />
                  <span className={styles.fileText}>
                    <span className={styles.fileName}>{file.name}</span>
                    <span className={styles.fileMeta}>
                      {file.projectName} · {file.locator} · SHA-256 {file.version.slice(0, 10)}
                    </span>
                  </span>
                </span>
                <span className={styles.meter}>{formatAttachmentSize(file.bytes)}</span>
              </label>
            );
          })}
        </div>
      )}
      {error && (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      )}
      <p className={styles.hint}>{t("dr.mail.attHint")}</p>
    </section>
  );
}
