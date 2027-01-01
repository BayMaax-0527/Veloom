import { type I18nKey, t as translate } from "@veloom/shared/I18n.js";
import {
  hasSameMailCredentialBinding,
  MAIL_PROVIDER_PRESETS,
  type MailAccountConfig,
  type MailAccountUpsertInput,
  type MailConnectionTestResult,
  type MailProviderPreset,
} from "@veloom/shared/OfficeConnectorTypes";
import { CheckCircle2, Globe, Loader2, LogOut, Mail, Plus, RefreshCw, Trash2, Wifi } from "lucide-react";
import type React from "react";
import { useState } from "react";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { confirmAction } from "./ConfirmDialog.js";
import { saveBeforeLoomScopeChange } from "./LoomEditorSaves.js";
import styles from "./OfficeConnectors.module.css";

const MAIL_PRESET_KEYS: Record<MailProviderPreset, { label: I18nKey; hint: I18nKey }> = {
  gmail: { label: "pc.mail.preset.gmail.label", hint: "pc.mail.preset.gmail.hint" },
  outlook: { label: "pc.mail.preset.outlook.label", hint: "pc.mail.preset.outlook.hint" },
  aliyun_ent: { label: "pc.mail.preset.aliyun_ent.label", hint: "pc.mail.preset.aliyun_ent.hint" },
  tencent_ent: { label: "pc.mail.preset.tencent_ent.label", hint: "pc.mail.preset.tencent_ent.hint" },
  qq: { label: "pc.mail.preset.qq.label", hint: "pc.mail.preset.qq.hint" },
  netease_163: { label: "pc.mail.preset.netease_163.label", hint: "pc.mail.preset.netease_163.hint" },
  custom: { label: "pc.mail.preset.custom.label", hint: "pc.mail.preset.custom.hint" },
};

const EMPTY_MAIL_FORM: MailAccountUpsertInput = {
  name: "",
  preset: "gmail",
  email: "",
  imapHost: "imap.gmail.com",
  imapPort: 993,
  imapTls: true,
  smtpHost: "smtp.gmail.com",
  smtpPort: 465,
  smtpTls: true,
  username: "",
  password: "",
  authType: "password",
  enabled: true,
  domainScope: "work",
};

export function mailAccountStatus(
  account: Pick<
    MailAccountConfig,
    | "hasPassword"
    | "enabled"
    | "lastError"
    | "authType"
    | "oauthNeedsReauth"
    | "credentialsUnavailable"
    | "capabilities"
  >
): string {
  if (!account.enabled) return translate("common.disabled");
  if (account.credentialsUnavailable) return translate("pc.mail.statusCredentialsUnavailable");
  if (account.authType === "xoauth2") {
    if (account.oauthNeedsReauth || !account.hasPassword)
      return translate("connector.mail.oauthNeedsReauthBadge");
    if (account.lastError) return translate("pc.mail.statusCheckConnection");
    if (account.capabilities && account.capabilities.smtp === false)
      return translate("connector.mail.oauthReadOnlyBadge");
    return translate("connector.mail.oauthLoggedInBadge");
  }
  if (!account.hasPassword) return translate("pc.mail.statusNeedPassword");
  return account.lastError ? translate("pc.mail.statusCheckCredentials") : translate("pc.mail.statusEnabled");
}

function isOAuthPreset(preset: MailProviderPreset): preset is "gmail" | "outlook" {
  return preset === "gmail" || preset === "outlook";
}

export interface MailConnectorSettingsProps {
  mailAccounts: MailAccountConfig[];
  cardClass: string;
  onReload: () => Promise<void>;
  onChanged?: () => void;
}

export function MailConnectorSettings({
  mailAccounts,
  cardClass,
  onReload,
  onChanged,
}: MailConnectorSettingsProps) {
  const { t } = useT();
  const [showMailForm, setShowMailForm] = useState(false);
  const [mailForm, setMailForm] = useState<MailAccountUpsertInput>(EMPTY_MAIL_FORM);
  const [usernameEdited, setUsernameEdited] = useState(false);
  const [testingMail, setTestingMail] = useState(false);
  const [testResult, setTestResult] = useState<MailConnectionTestResult | null>(null);
  const [savingMail, setSavingMail] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyAccountIds, setBusyAccountIds] = useState<ReadonlySet<string>>(() => new Set());
  const [oauthBusy, setOauthBusy] = useState(false);
  const [oauthError, setOauthError] = useState<string | null>(null);
  const [oauthIncludeSmtp, setOauthIncludeSmtp] = useState(true);
  const [oauthClientId, setOauthClientId] = useState("");
  const [reloginAccountId, setReloginAccountId] = useState<string | null>(null);

  function applyMailPreset(preset: MailProviderPreset) {
    const def = MAIL_PROVIDER_PRESETS.find((item) => item.preset === preset);
    if (!def) return;
    setMailForm((prev) => ({
      ...prev,
      preset,
      imapHost: def.imapHost || prev.imapHost,
      imapPort: def.imapPort,
      imapTls: def.imapTls,
      smtpHost: def.smtpHost || prev.smtpHost,
      smtpPort: def.smtpPort,
      smtpTls: def.smtpTls,
      authType: prev.authType === "xoauth2" && isOAuthPreset(preset) ? "xoauth2" : "password",
    }));
    setTestResult(null);
    setOauthError(null);
    setActionError(null);
  }

  function startEditMail(acc: MailAccountConfig) {
    setUsernameEdited(Boolean(acc.username && acc.username !== acc.email));
    setMailForm({
      id: acc.id,
      name: acc.name,
      preset: acc.preset,
      email: acc.email,
      imapHost: acc.imapHost,
      imapPort: acc.imapPort,
      imapTls: acc.imapTls,
      smtpHost: acc.smtpHost,
      smtpPort: acc.smtpPort,
      smtpTls: acc.smtpTls,
      username: acc.username,
      password: "",
      authType: acc.authType ?? "password",
      oauthProvider: acc.oauthProvider,
      oauthClientId: acc.oauthClientId,
      enabled: acc.enabled,
      domainScope: acc.domainScope === "personal" ? "personal" : "work",
    });
    setOauthClientId(acc.oauthClientId ?? "");
    setOauthIncludeSmtp(acc.capabilities?.smtp !== false);
    setTestResult(null);
    setOauthError(null);
    setActionError(null);
    setShowMailForm(true);
  }

  async function handleOAuthBrowserLogin(overrideAccount?: MailAccountConfig) {
    const targetPreset = overrideAccount?.preset ?? mailForm.preset;
    if (!isOAuthPreset(targetPreset)) return;
    if (overrideAccount && !(await saveBeforeLoomScopeChange())) return;
    if (!overrideAccount && mailForm.id && !(await saveBeforeLoomScopeChange())) return;
    setOauthBusy(true);
    setReloginAccountId(overrideAccount?.id ?? null);
    setOauthError(null);
    setTestResult(null);
    try {
      const client = getVeloomClient();
      const res = await client.extensions.startMailOAuthLogin({
        accountId: overrideAccount?.id ?? mailForm.id,
        preset: targetPreset,
        emailHint: (overrideAccount?.email ?? mailForm.email).trim() || undefined,
        name: (overrideAccount?.name ?? mailForm.name).trim() || undefined,
        clientId: (overrideAccount?.oauthClientId ?? oauthClientId).trim() || undefined,
        domainScope: overrideAccount?.domainScope ?? mailForm.domainScope ?? "work",
        includeSmtp: overrideAccount
          ? overrideAccount.capabilities?.smtp !== false || Boolean(overrideAccount.oauthNeedsReauth)
          : oauthIncludeSmtp,
      });
      if (!res.ok) {
        setOauthError(res.error || t("pc.mail.oauthIncomplete"));
        return;
      }
      if (res.testResult) setTestResult(res.testResult);
      setShowMailForm(false);
      setMailForm(EMPTY_MAIL_FORM);
      setOauthClientId("");
      await onReload();
      onChanged?.();
    } catch (err) {
      setOauthError(err instanceof Error ? err.message : String(err));
    } finally {
      setOauthBusy(false);
      setReloginAccountId(null);
    }
  }

  async function handleRevokeOAuth(acc: MailAccountConfig) {
    const ok = await confirmAction({
      title: t("pc.mail.revokeConfirmTitle", { email: acc.email }),
      description: t("pc.mail.revokeConfirmDesc"),
      confirmLabel: t("pc.mail.revokeBtn"),
      tone: "danger",
    });
    if (!ok) return;
    if (!(await saveBeforeLoomScopeChange())) return;
    setOauthBusy(true);
    setOauthError(null);
    try {
      const client = getVeloomClient();
      const res = await client.extensions.revokeMailOAuth(acc.id);
      if (!res.ok) {
        setOauthError(t("pc.mail.oauthRevokeFailed"));
        return;
      }
      await onReload();
      onChanged?.();
    } catch (err) {
      setOauthError(err instanceof Error ? err.message : String(err));
    } finally {
      setOauthBusy(false);
    }
  }

  async function handleTestMail() {
    setTestingMail(true);
    setTestResult(null);
    setOauthError(null);
    try {
      const client = getVeloomClient();
      const res = await client.extensions.testMailAccount({
        ...mailForm,
        ...(supportsBrowserOAuth ? { oauthClientId: oauthClientId.trim() || undefined } : {}),
      });
      setTestResult(res);
      if (mailForm.id) {
        await onReload();
      }
    } catch (err) {
      setTestResult({
        ok: false,
        imapOk: false,
        smtpOk: false,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTestingMail(false);
    }
  }

  async function handleSaveMail(event: React.FormEvent) {
    event.preventDefault();
    if (!mailForm.email.trim() || !mailForm.imapHost.trim()) return;
    setActionError(null);
    setSavingMail(true);
    try {
      if (mailForm.id && !(await saveBeforeLoomScopeChange())) return;
      const client = getVeloomClient();
      await client.extensions.upsertMailAccount({
        ...mailForm,
        ...(supportsBrowserOAuth ? { oauthClientId: oauthClientId.trim() || undefined } : {}),
        username: mailForm.username.trim() || mailForm.email.trim(),
        name: mailForm.name.trim() || mailForm.email.trim(),
      });
      setShowMailForm(false);
      setMailForm(EMPTY_MAIL_FORM);
      setTestResult(null);
      setOauthError(null);
      await onReload();
      onChanged?.();
    } catch (err) {
      setActionError(err instanceof Error && err.message.trim() ? err.message : t("error.saveFailed"));
    } finally {
      setSavingMail(false);
    }
  }

  async function handleToggleMail(acc: MailAccountConfig) {
    if (busyAccountIds.has(acc.id)) return;
    setActionError(null);
    setBusyAccountIds((prev) => new Set(prev).add(acc.id));
    try {
      if (acc.enabled && !(await saveBeforeLoomScopeChange())) return;
      const client = getVeloomClient();
      await client.extensions.upsertMailAccount({
        id: acc.id,
        name: acc.name,
        preset: acc.preset,
        email: acc.email,
        imapHost: acc.imapHost,
        imapPort: acc.imapPort,
        imapTls: acc.imapTls,
        smtpHost: acc.smtpHost,
        smtpPort: acc.smtpPort,
        smtpTls: acc.smtpTls,
        username: acc.username,
        authType: acc.authType,
        oauthProvider: acc.oauthProvider,
        oauthClientId: acc.oauthClientId,
        enabled: !acc.enabled,
        domainScope: acc.domainScope === "personal" ? "personal" : "work",
      });
      await onReload();
      onChanged?.();
    } catch (err) {
      setActionError(err instanceof Error && err.message.trim() ? err.message : t("error.actionFailed"));
    } finally {
      setBusyAccountIds((prev) => {
        const next = new Set(prev);
        next.delete(acc.id);
        return next;
      });
    }
  }

  async function handleDeleteMail(acc: MailAccountConfig) {
    if (busyAccountIds.has(acc.id)) return;
    const ok = await confirmAction({
      title: t("pc.mail.deleteConfirmTitle", { email: acc.email }),
      description: t("pc.mail.deleteConfirmDesc"),
      confirmLabel: t("pc.common.delete"),
      tone: "danger",
    });
    if (!ok) return;
    setActionError(null);
    setBusyAccountIds((prev) => new Set(prev).add(acc.id));
    try {
      if (!(await saveBeforeLoomScopeChange())) return;
      const client = getVeloomClient();
      await client.extensions.deleteMailAccount(acc.id);
      await onReload();
      onChanged?.();
    } catch (err) {
      setActionError(err instanceof Error && err.message.trim() ? err.message : t("error.actionFailed"));
    } finally {
      setBusyAccountIds((prev) => {
        const next = new Set(prev);
        next.delete(acc.id);
        return next;
      });
    }
  }

  const activePresetDef = MAIL_PROVIDER_PRESETS.find((item) => item.preset === mailForm.preset);
  const editingAccount = mailForm.id ? mailAccounts.find((a) => a.id === mailForm.id) : undefined;
  const isEditingOAuth = editingAccount?.authType === "xoauth2" || mailForm.authType === "xoauth2";
  const canReusePassword = Boolean(
    editingAccount && editingAccount.hasPassword && hasSameMailCredentialBinding(editingAccount, mailForm)
  );
  const supportsBrowserOAuth = isOAuthPreset(mailForm.preset);

  const testPassedDetails = testResult?.ok
    ? [
        t("pc.mail.testImapOk"),
        ...(typeof testResult.mailboxMessages === "number"
          ? [t("pc.mail.testInboxCount", { count: testResult.mailboxMessages })]
          : []),
        ...(testResult.sentOk ? [t("pc.mail.testSentOk")] : []),
        ...(testResult.smtpOk
          ? [t("pc.mail.testSmtpOk")]
          : testResult.smtpRestrictedReason
            ? [t("pc.mail.testReadOnlyReason", { reason: testResult.smtpRestrictedReason })]
            : []),
      ].join(t("pc.sep.comma"))
    : "";

  return (
    <section className={cardClass} aria-label={t("pc.mail.title")}>
      <div className="lv2-card-title">
        <span className={styles.titleGroup}>
          <Mail size={15} />
          {t("pc.mail.title")}
        </span>
        <button
          type="button"
          className="lv2-btn sm"
          onClick={() => {
            setUsernameEdited(false);
            setMailForm(EMPTY_MAIL_FORM);
            setOauthClientId("");
            setOauthIncludeSmtp(true);
            setTestResult(null);
            setOauthError(null);
            setActionError(null);
            setShowMailForm((prev) => !prev);
          }}
        >
          <Plus size={13} />
          {t("pc.mail.add")}
        </button>
      </div>

      <p className={styles.intro}>
        {t("pc.mail.introRead")}
        <br />
        <strong>{t("pc.mail.introSendStrong")}</strong>
        {t("pc.mail.introSendDetail")}
      </p>

      {oauthError && !showMailForm && (
        <div className="lv2-callout danger" role="alert">
          {oauthError}
        </div>
      )}

      {actionError && !showMailForm && (
        <div className="lv2-callout danger" role="alert">
          {actionError}
        </div>
      )}

      {showMailForm && (
        <form className={`lv2-thought-block ${styles.form}`} onSubmit={(e) => void handleSaveMail(e)}>
          <div className="lv2-chip-row">
            {MAIL_PROVIDER_PRESETS.map((item) => {
              const presetKeys = MAIL_PRESET_KEYS[item.preset];
              return (
                <button
                  key={item.preset}
                  type="button"
                  className={`lv2-btn sm ${mailForm.preset === item.preset ? "primary" : ""}`}
                  onClick={() => applyMailPreset(item.preset)}
                >
                  {presetKeys ? t(presetKeys.label) : item.label}
                </button>
              );
            })}
          </div>
          {activePresetDef && (
            <span className={styles.hint}>
              {MAIL_PRESET_KEYS[activePresetDef.preset]
                ? t(MAIL_PRESET_KEYS[activePresetDef.preset].hint)
                : activePresetDef.hint}
            </span>
          )}

          {supportsBrowserOAuth && (
            <div className={styles.oauthBanner}>
              <div className={styles.oauthBannerRow}>
                <div className={styles.oauthCopy}>
                  <strong>
                    {mailForm.preset === "gmail"
                      ? t("pc.mail.oauthBannerGmailTitle")
                      : t("pc.mail.oauthBannerOutlookTitle")}
                  </strong>
                  <span>{t("pc.mail.oauthBannerDesc")}</span>
                </div>
                <button
                  type="button"
                  className="lv2-btn sm primary"
                  disabled={oauthBusy}
                  onClick={() => void handleOAuthBrowserLogin()}
                >
                  {oauthBusy ? <Loader2 size={13} className="spin" /> : <Globe size={13} />}
                  {oauthBusy
                    ? t("connector.mail.oauthLoggingIn")
                    : isEditingOAuth
                      ? t("connector.mail.relogin")
                      : t("connector.mail.browserLogin")}
                </button>
              </div>
              <label className={styles.checkboxRow}>
                <input
                  type="checkbox"
                  checked={oauthIncludeSmtp}
                  onChange={(e) => setOauthIncludeSmtp(e.target.checked)}
                />
                <span>{t("pc.mail.oauthIncludeSmtp")}</span>
              </label>
              <details className={styles.advancedDetails}>
                <summary>{t("pc.mail.oauthAdvancedSummary")}</summary>
                <div className={styles.advancedBody}>
                  <input
                    className="lv2-input"
                    placeholder={
                      mailForm.preset === "gmail"
                        ? t("pc.mail.oauthClientIdGmailPlaceholder")
                        : t("pc.mail.oauthClientIdOutlookPlaceholder")
                    }
                    value={oauthClientId}
                    onChange={(e) => setOauthClientId(e.target.value)}
                  />
                </div>
              </details>
            </div>
          )}

          <div className="lv2-form-grid">
            <label className="lv2-field">
              <span>{t("pc.mail.fieldEmail")}</span>
              <input
                className="lv2-input"
                required
                type="email"
                placeholder="name@company.com"
                value={mailForm.email}
                onChange={(e) =>
                  setMailForm((p) => ({
                    ...p,
                    email: e.target.value,
                    username: usernameEdited ? p.username : e.target.value,
                  }))
                }
              />
            </label>
            <label className="lv2-field">
              <span>{t("pc.mail.fieldName")}</span>
              <input
                className="lv2-input"
                placeholder={t("pc.mail.fieldNamePlaceholder")}
                value={mailForm.name}
                onChange={(e) => setMailForm((p) => ({ ...p, name: e.target.value }))}
              />
            </label>
            <label className="lv2-field">
              <span>{t("pc.mail.fieldScope")}</span>
              <select
                className="lv2-input"
                value={mailForm.domainScope ?? "work"}
                onChange={(e) =>
                  setMailForm((p) => ({
                    ...p,
                    domainScope: e.target.value === "personal" ? "personal" : "work",
                  }))
                }
              >
                <option value="work">{t("common.work")}</option>
                <option value="personal">{t("common.personal")}</option>
              </select>
            </label>
            <label className="lv2-field">
              <span>{t("pc.mail.fieldUsername")}</span>
              <input
                className="lv2-input"
                placeholder={t("pc.mail.fieldUsernamePlaceholder")}
                value={mailForm.username}
                onChange={(e) => {
                  setUsernameEdited(true);
                  setMailForm((p) => ({ ...p, username: e.target.value }));
                }}
              />
            </label>
            {!isEditingOAuth && (
              <label className="lv2-field">
                <span>{t("pc.mail.fieldPassword")}</span>
                <input
                  className="lv2-input"
                  type="password"
                  placeholder={
                    canReusePassword
                      ? t("pc.mail.passwordReusePlaceholder")
                      : t("pc.mail.passwordPlaceholder")
                  }
                  value={mailForm.password ?? ""}
                  onChange={(e) => setMailForm((p) => ({ ...p, password: e.target.value }))}
                />
              </label>
            )}
            <label className="lv2-field">
              <span>{t("pc.mail.fieldImap")}</span>
              <div className={styles.inlineRow}>
                <input
                  className="lv2-input"
                  required
                  placeholder="imap.example.com"
                  value={mailForm.imapHost}
                  onChange={(e) => setMailForm((p) => ({ ...p, imapHost: e.target.value }))}
                />
                <input
                  className={`lv2-input ${styles.portInput}`}
                  type="number"
                  value={mailForm.imapPort}
                  onChange={(e) => setMailForm((p) => ({ ...p, imapPort: Number(e.target.value) || 993 }))}
                />
              </div>
            </label>
            <label className="lv2-field">
              <span>{t("pc.mail.fieldSmtp")}</span>
              <div className={styles.inlineRow}>
                <input
                  className="lv2-input"
                  placeholder="smtp.example.com"
                  value={mailForm.smtpHost}
                  onChange={(e) => setMailForm((p) => ({ ...p, smtpHost: e.target.value }))}
                />
                <input
                  className={`lv2-input ${styles.portInput}`}
                  type="number"
                  value={mailForm.smtpPort}
                  onChange={(e) => setMailForm((p) => ({ ...p, smtpPort: Number(e.target.value) || 465 }))}
                />
              </div>
            </label>
          </div>

          {!isEditingOAuth && !canReusePassword && !mailForm.password?.trim() && (
            <p className="vl-field-hint">
              {supportsBrowserOAuth ? t("pc.mail.hintNoPasswordOAuth") : t("pc.mail.hintNoPassword")}
            </p>
          )}

          {oauthError && (
            <div className="lv2-callout danger" role="alert">
              {oauthError}
            </div>
          )}

          {actionError && (
            <div className="lv2-callout danger" role="alert">
              {actionError}
            </div>
          )}

          {testResult && (
            <div
              className={testResult.ok ? "lv2-toast" : "lv2-callout danger"}
              role={testResult.ok ? "status" : "alert"}
            >
              {testResult.ok ? (
                <span>
                  <CheckCircle2 size={13} className={styles.statusIcon} />
                  {t("pc.mail.testPassed", { details: testPassedDetails })}
                </span>
              ) : (
                <span>
                  {t("pc.mail.testFailed", { error: testResult.error || t("pc.mail.testFailedDefault") })}
                </span>
              )}
            </div>
          )}

          <div className={`lv2-action-group ${styles.footerRow}`}>
            <button
              type="button"
              className="lv2-btn sm"
              disabled={testingMail || !mailForm.imapHost.trim()}
              onClick={() => void handleTestMail()}
            >
              <Wifi size={13} />
              {testingMail ? t("pc.common.testing") : t("pc.common.testConnection")}
            </button>
            <div className="lv2-action-group">
              <button type="button" className="lv2-btn sm" onClick={() => setShowMailForm(false)}>
                {t("common.cancel")}
              </button>
              <button type="submit" className="lv2-btn sm primary" disabled={savingMail}>
                {savingMail ? t("pc.common.saving") : t("pc.mail.saveEncrypted")}
              </button>
            </div>
          </div>
        </form>
      )}

      {mailAccounts.length > 0 && (
        <div className={styles.listStack}>
          {mailAccounts.map((acc) => {
            const isOAuth = acc.authType === "xoauth2";
            const needsRelogin = isOAuth && (acc.oauthNeedsReauth || !acc.hasPassword);
            const hasWarn = acc.enabled && (!acc.hasPassword || Boolean(acc.lastError) || needsRelogin);
            const smtpRestricted = acc.capabilities?.smtp === false;
            return (
              <div key={acc.id} className="lv2-rule-item">
                <div className={styles.itemHeader}>
                  <div className="lv2-chip-row">
                    <strong>{acc.name}</strong>
                    <span className={`lv2-badge ${acc.domainScope === "personal" ? "tone-blue" : ""}`}>
                      {acc.domainScope === "personal" ? t("common.personal") : t("common.work")}
                    </span>
                    <span className="lv2-badge">{isOAuth ? "OAuth 2.0" : t("pc.mail.authAppPassword")}</span>
                    <span className={styles.mutedMeta}>{acc.email}</span>
                    <span className={`lv2-badge ${hasWarn ? "tone-warn" : ""}`}>
                      {mailAccountStatus(acc)}
                    </span>
                  </div>
                  <div className="lv2-action-group">
                    {isOAuth && isOAuthPreset(acc.preset) && (
                      <button
                        type="button"
                        className={`lv2-btn sm ${needsRelogin ? "primary" : ""}`}
                        disabled={oauthBusy}
                        onClick={() => void handleOAuthBrowserLogin(acc)}
                      >
                        {reloginAccountId === acc.id ? (
                          <Loader2 size={12} className="spin" />
                        ) : (
                          <RefreshCw size={12} />
                        )}
                        {needsRelogin ? t("pc.mail.reloginBtn") : t("pc.mail.refreshAuthBtn")}
                      </button>
                    )}
                    {isOAuth && acc.hasPassword && !acc.oauthNeedsReauth && (
                      <button
                        type="button"
                        className="lv2-btn sm"
                        disabled={oauthBusy}
                        aria-label={t("pc.mail.revokeAria", { email: acc.email })}
                        onClick={() => void handleRevokeOAuth(acc)}
                      >
                        <LogOut size={12} />
                        {t("pc.mail.revokeBtn")}
                      </button>
                    )}
                    <button type="button" className="lv2-btn sm" onClick={() => startEditMail(acc)}>
                      {t("pc.common.edit")}
                    </button>
                    <button
                      type="button"
                      className="lv2-btn sm"
                      disabled={busyAccountIds.has(acc.id)}
                      onClick={() => void handleToggleMail(acc)}
                    >
                      {acc.enabled ? t("pc.common.disable") : t("pc.common.enable")}
                    </button>
                    <button
                      type="button"
                      className="lv2-btn sm danger"
                      disabled={busyAccountIds.has(acc.id)}
                      data-tooltip={t("pc.mail.deleteAria", { email: acc.email })}
                      aria-label={t("pc.mail.deleteAria", { email: acc.email })}
                      onClick={() => void handleDeleteMail(acc)}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
                {acc.capabilities && (
                  <div className={styles.capRow}>
                    <span>
                      {t("pc.mail.capInboxStatus", {
                        status: acc.capabilities.inbox
                          ? t("pc.common.available")
                          : t("pc.common.unavailable"),
                      })}
                    </span>
                    <span>
                      {t("pc.mail.capSentStatus", {
                        status: acc.capabilities.sent ? t("pc.common.available") : t("pc.common.notReady"),
                      })}
                    </span>
                    <span>
                      {t("pc.mail.capSmtpStatus", {
                        status: acc.capabilities.smtp
                          ? t("pc.common.available")
                          : acc.capabilities.smtpRestrictedReason
                            ? t("pc.mail.testReadOnlyReason", {
                                reason: acc.capabilities.smtpRestrictedReason,
                              })
                            : t("pc.mail.readOnlyOnly"),
                      })}
                    </span>
                  </div>
                )}
                {smtpRestricted && !acc.capabilities?.smtpRestrictedReason && (
                  <div className={styles.warnText}>{t("pc.mail.smtpRestrictedWarn")}</div>
                )}
                {acc.lastError && (
                  <div className={styles.errorText} role="alert">
                    {acc.lastError}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
