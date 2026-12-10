import React, { useCallback, useEffect, useState } from "react";
import { Calendar, CheckCircle2, Mail, Plus, Trash2, Wifi } from "lucide-react";
import {
  MAIL_PROVIDER_PRESETS,
  type CalendarFeedConfig,
  type CalendarSourceKind,
  type MailAccountConfig,
  type MailAccountUpsertInput,
  type MailConnectionTestResult,
  type MailProviderPreset,
} from "../../../shared/src/OfficeConnectorTypes.js";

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
  enabled: true,
  domainScope: "work",
};

export interface OfficeConnectorsPanelProps {
  mode?: "all" | "mail" | "calendar";
  embedded?: boolean;
  onChanged?: () => void;
}

export function OfficeConnectorsPanel({
  mode = "all",
  embedded = false,
  onChanged,
}: OfficeConnectorsPanelProps = {}) {
  const [mailAccounts, setMailAccounts] = useState<MailAccountConfig[]>([]);
  const [calendarFeeds, setCalendarFeeds] = useState<CalendarFeedConfig[]>([]);
  const [showMailForm, setShowMailForm] = useState(false);
  const [mailForm, setMailForm] = useState<MailAccountUpsertInput>(EMPTY_MAIL_FORM);
  const [testingMail, setTestingMail] = useState(false);
  const [testResult, setTestResult] = useState<MailConnectionTestResult | null>(null);
  const [savingMail, setSavingMail] = useState(false);

  const [showCalForm, setShowCalForm] = useState(false);
  const [calName, setCalName] = useState("");
  const [calKind, setCalKind] = useState<CalendarSourceKind>("ics_url");
  const [calLocation, setCalLocation] = useState("");
  const [calDomain, setCalDomain] = useState<"work" | "personal">("work");
  const [savingCal, setSavingCal] = useState(false);

  const reload = useCallback(async () => {
    try {
      const [mails, cals] = await Promise.all([
        window.veloom.extensions.listMailAccounts(),
        window.veloom.extensions.listCalendarFeeds(),
      ]);
      setMailAccounts(mails);
      setCalendarFeeds(cals);
    } catch {
      // ignore initial load error in test harnesses
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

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
    }));
    setTestResult(null);
  }

  function startEditMail(acc: MailAccountConfig) {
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
      enabled: acc.enabled,
      domainScope: acc.domainScope === "personal" ? "personal" : "work",
    });
    setTestResult(null);
    setShowMailForm(true);
  }

  async function handleTestMail() {
    setTestingMail(true);
    setTestResult(null);
    try {
      const res = await window.veloom.extensions.testMailAccount(mailForm);
      setTestResult(res);
    } catch (err) {
      setTestResult({ ok: false, imapOk: false, smtpOk: false, error: err instanceof Error ? err.message : String(err) });
    } finally {
      setTestingMail(false);
    }
  }

  async function handleSaveMail(event: React.FormEvent) {
    event.preventDefault();
    if (!mailForm.email.trim() || !mailForm.imapHost.trim()) return;
    setSavingMail(true);
    try {
      await window.veloom.extensions.upsertMailAccount({
        ...mailForm,
        username: mailForm.username.trim() || mailForm.email.trim(),
        name: mailForm.name.trim() || mailForm.email.trim(),
      });
      setShowMailForm(false);
      setMailForm(EMPTY_MAIL_FORM);
      setTestResult(null);
      await reload();
      onChanged?.();
    } finally {
      setSavingMail(false);
    }
  }

  async function handleToggleMail(acc: MailAccountConfig) {
    await window.veloom.extensions.upsertMailAccount({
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
      enabled: !acc.enabled,
      domainScope: acc.domainScope === "personal" ? "personal" : "work",
    });
    await reload();
    onChanged?.();
  }

  async function handleDeleteMail(id: string) {
    await window.veloom.extensions.deleteMailAccount(id);
    await reload();
    onChanged?.();
  }

  async function handleSaveCalendar(event: React.FormEvent) {
    event.preventDefault();
    if (!calName.trim()) return;
    if (calKind !== "macos_calendar" && !calLocation.trim()) return;
    setSavingCal(true);
    try {
      await window.veloom.extensions.upsertCalendarFeed({
        name: calName.trim(),
        sourceKind: calKind,
        location: calLocation.trim(),
        enabled: true,
        domainScope: calDomain,
      });
      setCalName("");
      setCalLocation("");
      setCalDomain("work");
      setShowCalForm(false);
      await reload();
      onChanged?.();
    } finally {
      setSavingCal(false);
    }
  }

  async function handleToggleCalendar(feed: CalendarFeedConfig) {
    await window.veloom.extensions.upsertCalendarFeed({
      id: feed.id,
      name: feed.name,
      sourceKind: feed.sourceKind,
      location: feed.location,
      enabled: !feed.enabled,
      domainScope: feed.domainScope === "personal" ? "personal" : "work",
    });
    await reload();
    onChanged?.();
  }

  const activePresetDef = MAIL_PROVIDER_PRESETS.find((item) => item.preset === mailForm.preset);
  const showMail = mode === "all" || mode === "mail";
  const showCal = mode === "all" || mode === "calendar";
  const cardClass = embedded ? "vl-connector-embedded" : "lv2-card";

  return (
    <>
      {showMail && (
      <section className={cardClass} aria-label="通用邮箱直连">
        <div className="lv2-card-title">
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <Mail size={15} />
            通用邮箱直连（IMAP 只读同步 + SMTP 确认发信）
          </span>
          <button
            type="button"
            className="lv2-btn sm"
            onClick={() => {
              setMailForm(EMPTY_MAIL_FORM);
              setTestResult(null);
              setShowMailForm((prev) => !prev);
            }}
          >
            <Plus size={13} />
            添加邮箱
          </button>
        </div>

        <p style={{ margin: 0, fontSize: 12.5, color: "var(--vl-muted)", lineHeight: 1.5 }}>
          本地直连任意标准 IMAP / SMTP 邮箱服务器，零第三方云端中转；凭据使用本机系统钥匙串加密保存，所有外发邮件必须经你在待办中心审批锁定后执行。
        </p>

        {showMailForm && (
          <form className="lv2-thought-block" style={{ gap: 10 }} onSubmit={(e) => void handleSaveMail(e)}>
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
            {activePresetDef && (
              <span style={{ fontSize: 12, color: "var(--vl-muted)" }}>{activePresetDef.hint}</span>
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
                  onChange={(e) => setMailForm((p) => ({ ...p, email: e.target.value, username: p.username || e.target.value }))}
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
                <span>归属域（待办与发信隔离）</span>
                <select
                  className="lv2-input"
                  value={mailForm.domainScope ?? "work"}
                  onChange={(e) => setMailForm((p) => ({ ...p, domainScope: e.target.value === "personal" ? "personal" : "work" }))}
                >
                  <option value="work">工作（仅用于工作待办与工作草稿）</option>
                  <option value="personal">个人（与工作事务隔离）</option>
                </select>
              </label>
              <label className="lv2-field">
                <span>登录账号</span>
                <input
                  className="lv2-input"
                  placeholder="通常与邮箱地址相同"
                  value={mailForm.username}
                  onChange={(e) => setMailForm((p) => ({ ...p, username: e.target.value }))}
                />
              </label>
              <label className="lv2-field">
                <span>应用专用密码 / 授权码</span>
                <input
                  className="lv2-input"
                  type="password"
                  placeholder={mailForm.id ? "沿用原账号与服务器时可留空" : "填入客户端专用密码"}
                  value={mailForm.password ?? ""}
                  onChange={(e) => setMailForm((p) => ({ ...p, password: e.target.value }))}
                />
              </label>
              <label className="lv2-field">
                <span>IMAP 服务器 : 端口</span>
                <div style={{ display: "flex", gap: 6 }}>
                  <input
                    className="lv2-input"
                    required
                    placeholder="imap.example.com"
                    value={mailForm.imapHost}
                    onChange={(e) => setMailForm((p) => ({ ...p, imapHost: e.target.value }))}
                  />
                  <input
                    className="lv2-input"
                    style={{ width: 78 }}
                    type="number"
                    value={mailForm.imapPort}
                    onChange={(e) => setMailForm((p) => ({ ...p, imapPort: Number(e.target.value) || 993 }))}
                  />
                </div>
              </label>
              <label className="lv2-field">
                <span>SMTP 服务器 : 端口</span>
                <div style={{ display: "flex", gap: 6 }}>
                  <input
                    className="lv2-input"
                    placeholder="smtp.example.com"
                    value={mailForm.smtpHost}
                    onChange={(e) => setMailForm((p) => ({ ...p, smtpHost: e.target.value }))}
                  />
                  <input
                    className="lv2-input"
                    style={{ width: 78 }}
                    type="number"
                    value={mailForm.smtpPort}
                    onChange={(e) => setMailForm((p) => ({ ...p, smtpPort: Number(e.target.value) || 465 }))}
                  />
                </div>
              </label>
            </div>
            {testResult && (
              <div className={testResult.ok ? "lv2-toast" : "lv2-callout danger"} role="status">
                {testResult.ok ? (
                  <span>
                    <CheckCircle2 size={13} style={{ verticalAlign: "middle", marginRight: 6 }} />
                    连接校验通过（IMAP 正常{typeof testResult.mailboxMessages === "number" ? `，收件箱 ${testResult.mailboxMessages} 封` : ""}
                    {testResult.smtpOk ? "，SMTP 发信鉴权正常" : ""}）
                  </span>
                ) : (
                  <span>连接失败：{testResult.error || "请检查服务器地址、端口或授权码"}</span>
                )}
              </div>
            )}
            <div className="lv2-action-group" style={{ justifyContent: "space-between" }}>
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
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {mailAccounts.map((acc) => (
              <div key={acc.id} className="lv2-rule-item">
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                  <div className="lv2-chip-row">
                    <strong>{acc.name}</strong>
                    <span className={`lv2-badge ${acc.domainScope === "personal" ? "tone-blue" : ""}`}>
                      {acc.domainScope === "personal" ? "个人" : "工作"}
                    </span>
                    <span style={{ fontSize: 12, color: "var(--vl-muted)" }}>{acc.email}</span>
                    <span className={`lv2-badge ${acc.lastError ? "tone-warn" : ""}`}>
                      {acc.lastError ? "需检查凭据" : acc.enabled ? "已开启同步" : "已停用"}
                    </span>
                  </div>
                  <div className="lv2-action-group">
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
                {acc.lastError && <div style={{ fontSize: 12, color: "var(--vl-danger)" }}>{acc.lastError}</div>}
              </div>
            ))}
          </div>
        )}
      </section>
      )}

      {showCal && (
      <section className={cardClass} aria-label="日历与会议上下文">
        <div className="lv2-card-title">
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <Calendar size={15} />
            日历与会议上下文（只读）
          </span>
          <button type="button" className="lv2-btn sm" onClick={() => setShowCalForm((v) => !v)}>
            <Plus size={13} />
            添加日程源
          </button>
        </div>

        <p style={{ margin: 0, fontSize: 12.5, color: "var(--vl-muted)", lineHeight: 1.5 }}>
          接入标准 .ics 日历订阅链接、本地 .ics 文件或本机系统日历，帮助脉络自动感知未来 72 小时会议议题与参会人并生成会前简报。
        </p>

        {showCalForm && (
          <form className="lv2-thought-block" style={{ gap: 10 }} onSubmit={(e) => void handleSaveCalendar(e)}>
            <div className="lv2-form-grid">
              <label className="lv2-field">
                <span>日程源名称</span>
                <input
                  className="lv2-input"
                  required
                  placeholder="例如：工作日历"
                  value={calName}
                  onChange={(e) => setCalName(e.target.value)}
                />
              </label>
              <label className="lv2-field">
                <span>接入方式</span>
                <select
                  className="lv2-input"
                  value={calKind}
                  onChange={(e) => setCalKind(e.target.value as CalendarSourceKind)}
                >
                  <option value="ics_url">.ics 订阅链接 (HTTPS)</option>
                  <option value="ics_file">本地 .ics 文件路径</option>
                  <option value="macos_calendar">macOS 系统「日历」应用（只读）</option>
                </select>
              </label>
              <label className="lv2-field">
                <span>归属域（待办与会前简报隔离）</span>
                <select
                  className="lv2-input"
                  value={calDomain}
                  onChange={(e) => setCalDomain(e.target.value === "personal" ? "personal" : "work")}
                >
                  <option value="work">工作日程</option>
                  <option value="personal">个人日程</option>
                </select>
              </label>
              <label className="lv2-field full">
                <span>
                  {calKind === "ics_url"
                    ? "ICS 订阅地址"
                    : calKind === "ics_file"
                      ? "本地 .ics 文件绝对路径"
                      : "日历名称过滤关键词（留空读取全部）"}
                </span>
                <input
                  className="lv2-input"
                  required={calKind !== "macos_calendar"}
                  placeholder={
                    calKind === "ics_url"
                      ? "https://calendar.example.com/private/basic.ics"
                      : calKind === "ics_file"
                        ? "/Users/.../schedule.ics"
                        : "例如：工作（可选）"
                  }
                  value={calLocation}
                  onChange={(e) => setCalLocation(e.target.value)}
                />
              </label>
            </div>
            <div className="lv2-action-group" style={{ justifyContent: "flex-end" }}>
              <button type="button" className="lv2-btn sm" onClick={() => setShowCalForm(false)}>
                取消
              </button>
              <button type="submit" className="lv2-btn sm primary" disabled={savingCal}>
                {savingCal ? "保存中…" : "保存日程源"}
              </button>
            </div>
          </form>
        )}

        {calendarFeeds.length > 0 && (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {calendarFeeds.map((feed) => (
              <div key={feed.id} className="lv2-rule-item">
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <div className="lv2-chip-row">
                    <strong>{feed.name}</strong>
                    <span className={`lv2-badge ${feed.domainScope === "personal" ? "tone-blue" : ""}`}>
                      {feed.domainScope === "personal" ? "个人" : "工作"}
                    </span>
                    <span className="lv2-badge">
                      {feed.sourceKind === "ics_url"
                        ? "ICS 订阅"
                        : feed.sourceKind === "ics_file"
                          ? "本地 ICS"
                          : "系统日历"}
                    </span>
                    <span className="lv2-badge">{feed.enabled ? "已启用" : "已停用"}</span>
                  </div>
                  <div className="lv2-action-group">
                    <button type="button" className="lv2-btn sm" onClick={() => void handleToggleCalendar(feed)}>
                      {feed.enabled ? "停用" : "启用"}
                    </button>
                    <button
                      type="button"
                      className="lv2-btn sm danger"
                      data-tooltip={`删除日程源 ${feed.name}`}
                      aria-label={`删除日程源 ${feed.name}`}
                      onClick={() => void window.veloom.extensions.deleteCalendarFeed(feed.id).then(() => { void reload(); onChanged?.(); })}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
                {feed.lastError && <div style={{ fontSize: 12, color: "var(--vl-danger)" }}>{feed.lastError}</div>}
              </div>
            ))}
          </div>
        )}
      </section>
      )}
    </>
  );
}
