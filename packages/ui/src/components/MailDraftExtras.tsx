import {
  MAIL_ATTACHMENT_MAX_BYTES,
  MAIL_ATTACHMENT_MAX_FILES,
  MAIL_CC_MAX_COUNT,
  type AttachableWorkspaceFile,
} from "@veloom/shared/LoomDelivery";
import { Paperclip, Plus, Users, X } from "lucide-react";
import { useEffect, useState } from "react";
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
        setError(`抄送邮箱格式无效：${addr}`);
        return false;
      }
      const lower = addr.toLowerCase();
      if (primaryLower && lower === primaryLower) {
        setError("抄送地址不能与主收件人重复");
        return false;
      }
      if (existing.has(lower)) {
        setError(`抄送地址已添加：${addr}`);
        return false;
      }
      if (next.length >= MAIL_CC_MAX_COUNT) {
        setError(`抄送人数最多 ${MAIL_CC_MAX_COUNT} 人`);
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
    <section className={styles.section} aria-label="抄送 (Cc)">
      <div className={styles.header}>
        <span className={styles.title}>
          <Users size={13} />
          抄送（Cc）
        </span>
        <span className={styles.meter}>
          {value.length} / {MAIL_CC_MAX_COUNT}
        </span>
      </div>
      <div className={styles.inputRow}>
        <Input
          aria-label="添加抄送邮箱"
          placeholder="输入抄送邮箱（不支持密送），按回车添加"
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
            if ((e.key === "Enter" || e.key === ",") && !e.nativeEvent.isComposing) {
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
          添加抄送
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
                aria-label={`移除抄送 ${addr}`}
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
      <p className={styles.hint}>抄送人仅由本人手动添加，不支持密送（Bcc），发送前须逐一核对。</p>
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
      setError(`最多附带 ${MAIL_ATTACHMENT_MAX_FILES} 个空间文件，请先移除已有附件。`);
      return;
    }
    const lowerName = file.name.trim().toLowerCase();
    if (selectedIds.some((id) => byId.get(id)?.name.trim().toLowerCase() === lowerName)) {
      setError(`已选附件中存在同名文件「${file.name}」，请勿重复附带同名文件。`);
      return;
    }
    if (selectedBytes + file.bytes > MAIL_ATTACHMENT_MAX_BYTES) {
      setError(
        `添加「${file.name}」（${formatAttachmentSize(file.bytes)}）将超过 512 KiB 回执可核验上限，请减少文件或改用受控链接。`
      );
      return;
    }
    setError("");
    onChange([...selectedIds, file.originalId]);
  }

  return (
    <section className={styles.section} aria-label="附带已授权空间文件">
      <div className={styles.header}>
        <span className={styles.title}>
          <Paperclip size={13} />
          附带空间文件（仅限已授权空间原件）
        </span>
        <span className={`${styles.meter}${overLimit ? ` ${styles.meterOver}` : ""}`}>
          已选 {selectedIds.length} / {MAIL_ATTACHMENT_MAX_FILES} 个 · {formatAttachmentSize(selectedBytes)} /
          512 KiB
        </span>
      </div>
      {orphanIds.length > 0 && (
        <div className={styles.chipList}>
          {orphanIds.map((id) => (
            <span key={id} className={styles.chip}>
              <span>已选附件（{id.slice(0, 8)}… 当前未在已授权清单中）</span>
              <button
                type="button"
                className={styles.chipRemove}
                disabled={disabled}
                aria-label={`移除不可用附件 ${id}`}
                onClick={() => onChange(selectedIds.filter((item) => item !== id))}
              >
                <X size={12} />
              </button>
            </span>
          ))}
        </div>
      )}
      {loading ? (
        <p className={styles.hint}>正在加载已授权空间文件…</p>
      ) : loadedFiles.length === 0 ? (
        <p className={styles.hint}>
          当前领域暂无可附带的已授权空间文件；请先在「Loomi → 视野」授权空间并同步。
        </p>
      ) : (
        <div className={styles.fileList} role="group" aria-label="可选空间附件清单">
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
      <p className={styles.hint}>
        仅支持从已授权空间中手动勾选；最多 4 个文件且合计不超过 512 KiB，发送前由主进程复核 SHA-256 版本。
      </p>
    </section>
  );
}
