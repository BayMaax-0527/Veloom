import type React from "react";
import { useState } from "react";
import { CheckCircle2, Globe, Loader2, LogOut, Mail, Plus, RefreshCw, Trash2, Wifi } from "lucide-react";
import {
  MAIL_PROVIDER_PRESETS,
  hasSameMailCredentialBinding,
  type MailAccountConfig,
  type MailAccountUpsertInput,
  type MailConnectionTestResult,
  type MailProviderPreset,
} from "@veloom/shared/OfficeConnectorTypes";
import { getVeloomClient } from "../services/VeloomClient.js";
import { saveBeforeLoomScopeChange } from "./LoomEditorSaves.js";
import styles from "./OfficeConnectors.module.css";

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
    "hasPassword" | "enabled" | "lastError" | "authType" | "oauthNeedsReauth" | "capabilities"
  >
): string {
  if (!account.enabled) return "已停用";
  if (account.authType === "xoauth2") {
    if (account.oauthNeedsReauth || !account.hasPassword) return "需重新登录";
    if (account.lastError) return "需检查连接";
    if (account.capabilities && account.capabilities.smtp === false) return "已登录（仅只读）";
    return "已登录";
  }
  if (!account.hasPassword) return "需补充密码或授权码";
  return account.lastError ? "需检查凭据" : "账号已启用";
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
  const [showMailForm, setShowMailForm] = useState(false);
  const [mailForm, setMailForm] = useState<MailAccountUpsertInput>(EMPTY_MAIL_FORM);
  const [usernameEdited, setUsernameEdited] = useState(false);
  const [testingMail, setTestingMail] = useState(false);
  const [testResult, setTestResult] = useState<MailConnectionTestResult | null>(null);
  const [savingMail, setSavingMail] = useState(false);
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
        setOauthError(res.error || "浏览器 OAuth 登录未完成");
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

  async function handleRevokeOAuth(accountId: string) {
    if (!(await saveBeforeLoomScopeChange())) return;
    setOauthBusy(true);
    setOauthError(null);
    try {
      const client = getVeloomClient();
      const res = await client.extensions.revokeMailOAuth(accountId);
      if (!res.ok) {
        setOauthError("撤销 OAuth 授权失败");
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
    if (mailForm.id && !(await saveBeforeLoomScopeChange())) return;
    setSavingMail(true);
    try {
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
    } finally {
      setSavingMail(false);
    }
  }

  async function handleToggleMail(acc: MailAccountConfig) {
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
  }

  async function handleDeleteMail(id: string) {
    if (!(await saveBeforeLoomScopeChange())) return;
    const client = getVeloomClient();
    await client.extensions.deleteMailAccount(id);
    await onReload();
    onChanged?.();
  }

  const activePresetDef = MAIL_PROVIDER_PRESETS.find((item) => item.preset === mailForm.preset);
  const editingAccount = mailForm.id ? mailAccounts.find((a) => a.id === mailForm.id) : undefined;
  const isEditingOAuth = editingAccount?.authType === "xoauth2" || mailForm.authType === "xoauth2";
  const canReusePassword = Boolean(
    editingAccount && editingAccount.hasPassword && hasSameMailCredentialBinding(editingAccount, mailForm)
  );
  const supportsBrowserOAuth = isOAuthPreset(mailForm.preset);

  return (
    <section className={cardClass} aria-label="通用邮箱直连">
      <div className="lv2-card-title">
        <span className={styles.titleGroup}>
          <Mail size={15} />
          通用邮箱直连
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
            setShowMailForm((prev) => !prev);
          }}
        >
          <Plus size={13} />
          添加邮箱
        </button>
      </div>

      <p className={styles.intro}>
        默认不采集。请在「Loomi → 视野」核实并勾选账号，授权后才会通过 IMAP
        只读访问收件箱和已发送邮件，将正文交给所选模型整理。
        <br />
        <strong>外发前请核对收件人和正文。</strong>单独签发后，脉络可通过 SMTP
        在原线程回复原发件人，或向经原件核实的单一对象发送独立邮件，支持手动添加抄送（Cc）与附带已授权空间附件（不支持群发或密送）。
      </p>

      {oauthError && !showMailForm && (
        <div className="lv2-callout danger" role="status">
          {oauthError}
        </div>
      )}

      {showMailForm && (
        <form className={`lv2-thought-block ${styles.form}`} onSubmit={(e) => void handleSaveMail(e)}>
          <div className="lv2-chip-row">
            {MAIL_PROVIDER_PRESETS.map((item) => (
              <button
                key={item.preset}
                type="button"
                className={`lv2-btn sm ${mailForm.preset === item.preset ? "primary" : ""}`}
                onClick={() => applyMailPreset(item.preset)}
              >
                {item.label}
              </button>
            ))}
          </div>
          {activePresetDef && <span className={styles.hint}>{activePresetDef.hint}</span>}

          {supportsBrowserOAuth && (
            <div className={styles.oauthBanner}>
              <div className={styles.oauthBannerRow}>
                <div className={styles.oauthCopy}>
                  <strong>
                    {mailForm.preset === "gmail"
                      ? "Gmail OAuth 2.0 浏览器登录（推荐）"
                      : "Microsoft 365 / Outlook OAuth 2.0 浏览器登录（推荐）"}
                  </strong>
                  <span>
                    使用系统浏览器完成授权与 PKCE 校验，无需保存明文密码；令牌加密存储于本机，到期前自动刷新。
                  </span>
                </div>
                <button
                  type="button"
                  className="lv2-btn sm primary"
                  disabled={oauthBusy}
                  onClick={() => void handleOAuthBrowserLogin()}
                >
                  {oauthBusy ? <Loader2 size={13} className="spin" /> : <Globe size={13} />}
                  {oauthBusy ? "等待浏览器完成授权…" : isEditingOAuth ? "重新用浏览器登录" : "用浏览器登录"}
                </button>
              </div>
              <label className={styles.checkboxRow}>
                <input
                  type="checkbox"
                  checked={oauthIncludeSmtp}
                  onChange={(e) => setOauthIncludeSmtp(e.target.checked)}
                />
                <span>同时申请发件权限（取消勾选则仅只读收件箱与已发送）</span>
              </label>
              <details className={styles.advancedDetails}>
                <summary>高级：自定义桌面应用 Client ID（可选）</summary>
                <div className={styles.advancedBody}>
                  <input
                    className="lv2-input"
                    placeholder={
                      mailForm.preset === "gmail"
                        ? "Google Cloud Desktop OAuth Client ID（留空使用内置配置）"
                        : "Microsoft Entra 桌面应用 Client ID（留空使用内置配置）"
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
              <span>邮箱地址</span>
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
              <span>显示名称（可选）</span>
              <input
                className="lv2-input"
                placeholder="例如：工作邮箱"
                value={mailForm.name}
                onChange={(e) => setMailForm((p) => ({ ...p, name: e.target.value }))}
              />
            </label>
            <label className="lv2-field">
              <span>邮箱用途（工作与个人事项分开整理）</span>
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
                <option value="work">工作</option>
                <option value="personal">个人</option>
              </select>
            </label>
            <label className="lv2-field">
              <span>登录账号</span>
              <input
                className="lv2-input"
                placeholder="通常与邮箱地址相同"
                value={mailForm.username}
                onChange={(e) => {
                  setUsernameEdited(true);
                  setMailForm((p) => ({ ...p, username: e.target.value }));
                }}
              />
            </label>
            {!isEditingOAuth && (
              <label className="lv2-field">
                <span>应用专用密码 / 授权码</span>
                <input
                  className="lv2-input"
                  type="password"
                  placeholder={canReusePassword ? "留空沿用已保存的密码" : "填入应用专用密码或授权码"}
                  value={mailForm.password ?? ""}
                  onChange={(e) => setMailForm((p) => ({ ...p, password: e.target.value }))}
                />
              </label>
            )}
            <label className="lv2-field">
              <span>IMAP 服务器 : 端口</span>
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
              <span>SMTP 服务器 : 端口</span>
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
              {supportsBrowserOAuth
                ? "推荐使用上方「用浏览器登录」；若走应用密码模式，未填写密码时脉络无法读取邮件。"
                : "未填写密码或授权码时可以保存账号，但脉络无法读取邮件。"}
            </p>
          )}

          {oauthError && (
            <div className="lv2-callout danger" role="status">
              {oauthError}
            </div>
          )}

          {testResult && (
            <div className={testResult.ok ? "lv2-toast" : "lv2-callout danger"} role="status">
              {testResult.ok ? (
                <span>
                  <CheckCircle2 size={13} className={styles.statusIcon} />
                  连接校验通过（IMAP 正常
                  {typeof testResult.mailboxMessages === "number"
                    ? `，收件箱 ${testResult.mailboxMessages} 封`
                    : ""}
                  {testResult.sentOk ? "，已发箱可用" : ""}
                  {testResult.smtpOk
                    ? "，SMTP 连接正常，未发信"
                    : testResult.smtpRestrictedReason
                      ? `，仅只读（${testResult.smtpRestrictedReason}）`
                      : ""}
                  ）
                </span>
              ) : (
                <span>连接失败：{testResult.error || "请检查服务器地址、端口或凭据"}</span>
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
              {testingMail ? "测试中…" : "测试连接"}
            </button>
            <div className="lv2-action-group">
              <button type="button" className="lv2-btn sm" onClick={() => setShowMailForm(false)}>
                取消
              </button>
              <button type="submit" className="lv2-btn sm primary" disabled={savingMail}>
                {savingMail ? "保存中…" : "加密保存"}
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
                      {acc.domainScope === "personal" ? "个人" : "工作"}
                    </span>
                    <span className="lv2-badge">{isOAuth ? "OAuth 2.0" : "应用密码"}</span>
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
                        {needsRelogin ? "重新登录" : "刷新授权"}
                      </button>
                    )}
                    {isOAuth && acc.hasPassword && !acc.oauthNeedsReauth && (
                      <button
                        type="button"
                        className="lv2-btn sm"
                        disabled={oauthBusy}
                        aria-label={`撤销 ${acc.email} 的 OAuth 授权`}
                        onClick={() => void handleRevokeOAuth(acc.id)}
                      >
                        <LogOut size={12} />
                        撤销授权
                      </button>
                    )}
                    <button type="button" className="lv2-btn sm" onClick={() => startEditMail(acc)}>
                      编辑
                    </button>
                    <button type="button" className="lv2-btn sm" onClick={() => void handleToggleMail(acc)}>
                      {acc.enabled ? "停用" : "启用"}
                    </button>
                    <button
                      type="button"
                      className="lv2-btn sm danger"
                      data-tooltip={`删除邮箱 ${acc.email}`}
                      aria-label={`删除邮箱 ${acc.email}`}
                      onClick={() => void handleDeleteMail(acc.id)}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
                {acc.capabilities && (
                  <div className={styles.capRow}>
                    <span>收件箱：{acc.capabilities.inbox ? "可用" : "不可用"}</span>
                    <span>已发箱：{acc.capabilities.sent ? "可用" : "未就绪"}</span>
                    <span>
                      发件：
                      {acc.capabilities.smtp
                        ? "可用"
                        : `仅只读${acc.capabilities.smtpRestrictedReason ? `（${acc.capabilities.smtpRestrictedReason}）` : ""}`}
                    </span>
                  </div>
                )}
                {smtpRestricted && !acc.capabilities?.smtpRestrictedReason && (
                  <div className={styles.warnText}>
                    当前账号发件通道受限，已自动保持只读模式（不影响收发箱整理）。
                  </div>
                )}
                {acc.lastError && <div className={styles.errorText}>{acc.lastError}</div>}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
