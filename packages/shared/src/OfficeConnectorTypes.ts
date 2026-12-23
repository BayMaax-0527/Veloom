export const BUILTIN_MAIL_PLUGIN_ID = "veloom.connector.mail";
export const BUILTIN_CALENDAR_PLUGIN_ID = "veloom.connector.calendar";

export type MailProviderPreset =
  "gmail" | "outlook" | "aliyun_ent" | "tencent_ent" | "qq" | "netease_163" | "custom";

export type MailOAuthProvider = "google" | "microsoft";

export type ConnectorAccountHealth =
  "logged_in" | "no_sources" | "no_new_records" | "incomplete" | "needs_reauth";

export interface MailAccountCapabilities {
  inbox: boolean;
  sent: boolean;
  smtp: boolean;
  smtpRestrictedReason?: string | null;
}

export interface MailAccountConfig {
  id: string;
  name: string;
  preset: MailProviderPreset;
  email: string;
  imapHost: string;
  imapPort: number;
  imapTls: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpTls: boolean;
  username: string;
  /** Always empty when serialized to renderer; hydrated only in desktop main process. */
  password?: string;
  /** Authentication mechanism; defaults to "password" (PLAIN/LOGIN). "xoauth2" uses OAuth bearer token. */
  authType?: "password" | "xoauth2";
  /** Ephemeral OAuth2 access token hydrated in main process when authType === "xoauth2". */
  oauthAccessToken?: string;
  /** Encrypted at rest; hydrated only in desktop main process, never sent to renderer. */
  oauthRefreshToken?: string;
  oauthProvider?: MailOAuthProvider;
  oauthClientId?: string;
  oauthScopes?: string[];
  oauthExpiresAt?: string | null;
  hasOauthRefreshToken?: boolean;
  oauthNeedsReauth?: boolean;
  credentialsUnavailable?: boolean;
  capabilities?: MailAccountCapabilities;
  hasPassword: boolean;
  enabled: boolean;
  /** Work vs Personal isolation scope for messages & replies from this account. */
  domainScope?: "work" | "personal";
  lastSyncAt?: string | null;
  lastError?: string | null;
}

export interface MailAccountUpsertInput {
  id?: string;
  name: string;
  preset: MailProviderPreset;
  email: string;
  imapHost: string;
  imapPort: number;
  imapTls: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpTls: boolean;
  username: string;
  /** An empty password can reuse the saved credential only for the same identity and servers. */
  password?: string;
  authType?: "password" | "xoauth2";
  oauthAccessToken?: string;
  oauthRefreshToken?: string;
  oauthProvider?: MailOAuthProvider;
  oauthClientId?: string;
  oauthScopes?: string[];
  oauthExpiresAt?: string | null;
  oauthNeedsReauth?: boolean;
  capabilities?: MailAccountCapabilities;
  enabled: boolean;
  domainScope?: "work" | "personal";
}

export interface MailConnectionTestResult {
  ok: boolean;
  imapOk: boolean;
  sentOk?: boolean;
  smtpOk: boolean;
  smtpRestrictedReason?: string | null;
  authMode?: "password" | "xoauth2";
  capabilities?: MailAccountCapabilities;
  mailboxMessages?: number;
  error?: string;
}

export interface MailOAuthLoginInput {
  accountId?: string;
  preset: "gmail" | "outlook";
  emailHint?: string;
  name?: string;
  clientId?: string;
  domainScope?: "work" | "personal";
  includeSmtp?: boolean;
}

export interface MailOAuthLoginResult {
  ok: boolean;
  account?: MailAccountConfig;
  testResult?: MailConnectionTestResult;
  error?: string;
}

type MailConnectionSettings = Pick<
  MailAccountConfig,
  | "email"
  | "username"
  | "imapHost"
  | "imapPort"
  | "imapTls"
  | "smtpHost"
  | "smtpPort"
  | "smtpTls"
  | "authType"
  | "oauthProvider"
  | "oauthClientId"
>;

export function normalizeMailConnection(
  input: MailConnectionSettings
): Pick<
  MailAccountConfig,
  "email" | "username" | "imapHost" | "imapPort" | "imapTls" | "smtpHost" | "smtpPort" | "smtpTls"
> {
  const email = input.email.trim();
  return {
    email,
    username: input.username?.trim() || email,
    imapHost: input.imapHost.trim().toLowerCase(),
    imapPort: Number(input.imapPort) || 993,
    imapTls: Boolean(input.imapTls),
    smtpHost: input.smtpHost.trim().toLowerCase(),
    smtpPort: Number(input.smtpPort) || 465,
    smtpTls: Boolean(input.smtpTls),
  };
}

export function hasSameMailCredentialBinding(
  saved: MailConnectionSettings,
  input: MailConnectionSettings
): boolean {
  const sameNet =
    JSON.stringify(normalizeMailConnection(saved)) === JSON.stringify(normalizeMailConnection(input));
  if (!sameNet) return false;
  const savedAuth = saved.authType ?? "password";
  const inputAuth = input.authType ?? savedAuth;
  if (savedAuth !== inputAuth) return false;
  if (savedAuth === "xoauth2") {
    if (input.oauthProvider !== undefined && (saved.oauthProvider ?? "") !== (input.oauthProvider ?? "")) {
      return false;
    }
    if (
      input.oauthClientId !== undefined &&
      (saved.oauthClientId ?? "").trim() !== (input.oauthClientId ?? "").trim()
    ) {
      return false;
    }
  }
  return true;
}

export function canDispatchMail(account: MailAccountConfig): boolean {
  if (!account.enabled || !account.smtpHost || !account.hasPassword) return false;
  if (account.oauthNeedsReauth) return false;
  if (account.capabilities && account.capabilities.smtp === false) return false;
  return true;
}

export function eligibleMailSenders(
  accounts: readonly MailAccountConfig[],
  plugins?: readonly { id: string; enabled: boolean }[],
  domainScope?: "work" | "personal"
): MailAccountConfig[] {
  if (plugins && !plugins.some((p) => p.id === BUILTIN_MAIL_PLUGIN_ID && p.enabled)) return [];
  return accounts.filter(
    (account) => canDispatchMail(account) && (!domainScope || (account.domainScope ?? "work") === domainScope)
  );
}

export function formatMailSender(account: MailAccountConfig): string {
  return account.name && account.name !== account.email
    ? `${account.name} <${account.email}>`
    : account.email;
}

export function isNativeMailPreview(preview?: { adapterKind: string; actionName: string } | null): boolean {
  return (
    preview?.adapterKind === "native_channel" && ["send_mail", "reply_mail"].includes(preview.actionName)
  );
}

export type CalendarSourceKind = "ics_url" | "ics_file" | "macos_calendar";

export interface MacCalendarOption {
  calendarIdentifier: string;
  title: string;
  sourceTitle: string;
  sourceIdentifier: string;
  allowsContentModifications: boolean;
  isSubscribed?: boolean;
}

export interface MacCalendarListResult {
  ok: boolean;
  permissionDenied?: boolean;
  unsupportedPlatform?: boolean;
  calendars: MacCalendarOption[];
  error?: string;
}

export interface CalendarFeedConfig {
  id: string;
  name: string;
  sourceKind: CalendarSourceKind;
  /** HTTP(S) URL for ics_url, local file path for ics_file, calendar title or identifier for macos_calendar. */
  location: string;
  /** Immutable macOS EventKit calendarIdentifier when bound on macOS (B2-04). */
  calendarIdentifier?: string;
  /** Account/source group label on macOS EventKit (e.g. iCloud, Exchange, On My Mac). */
  sourceTitle?: string;
  /** Immutable macOS EventKit sourceIdentifier when bound on macOS (B2-04). */
  sourceIdentifier?: string;
  /** Whether the selected macOS calendar supports writing events. */
  allowsWrite?: boolean;
  enabled: boolean;
  /** Work vs Personal isolation scope for meetings & reminders from this calendar. */
  domainScope?: "work" | "personal";
  lastSyncAt?: string | null;
  lastError?: string | null;
}

export interface CalendarFeedUpsertInput {
  id?: string;
  name: string;
  sourceKind: CalendarSourceKind;
  location: string;
  calendarIdentifier?: string;
  sourceTitle?: string;
  sourceIdentifier?: string;
  allowsWrite?: boolean;
  enabled: boolean;
  domainScope?: "work" | "personal";
}

export interface CalendarFeedTestResult {
  ok: boolean;
  eventCount?: number;
  sampleTitles?: string[];
  migratedCalendarIdentifier?: string;
  sourceTitle?: string;
  sourceIdentifier?: string;
  allowsWrite?: boolean;
  error?: string;
}

export interface LoomActionDeliverableExportInput {
  actionId: string;
  format: "markdown" | "docx" | "pptx";
  relativePath?: string;
}

export interface LoomActionDeliverableExportResult {
  ok: boolean;
  path?: string;
  relativePath?: string;
  bytes?: number;
  error?: string;
}

export interface MailPresetDefinition {
  preset: MailProviderPreset;
  label: string;
  imapHost: string;
  imapPort: number;
  imapTls: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpTls: boolean;
  oauthProvider?: MailOAuthProvider;
  hint: string;
}

export const MAIL_PROVIDER_PRESETS: MailPresetDefinition[] = [
  {
    preset: "gmail",
    label: "Gmail",
    imapHost: "imap.gmail.com",
    imapPort: 993,
    imapTls: true,
    smtpHost: "smtp.gmail.com",
    smtpPort: 465,
    smtpTls: true,
    oauthProvider: "google",
    hint: "首选「用浏览器登录」（OAuth 2.0 + PKCE，无需明文密码）；也支持在 Google 账号安全设置中生成 16 位应用专用密码。",
  },
  {
    preset: "outlook",
    label: "Outlook / Microsoft 365",
    imapHost: "outlook.office365.com",
    imapPort: 993,
    imapTls: true,
    smtpHost: "smtp.office365.com",
    smtpPort: 587,
    smtpTls: false,
    oauthProvider: "microsoft",
    hint: "首选「用浏览器登录」（Microsoft OAuth 2.0 + PKCE，587 端口自动 STARTTLS）；若企业租户禁用了 SMTP AUTH，仍可正常只读收发箱。",
  },
  {
    preset: "aliyun_ent",
    label: "阿里企业邮",
    imapHost: "imap.qiye.aliyun.com",
    imapPort: 993,
    imapTls: true,
    smtpHost: "smtp.qiye.aliyun.com",
    smtpPort: 465,
    smtpTls: true,
    hint: "使用企业邮箱完整地址与客户端专用密码（若开启安全登录）。",
  },
  {
    preset: "tencent_ent",
    label: "腾讯企业邮",
    imapHost: "imap.exmail.qq.com",
    imapPort: 993,
    imapTls: true,
    smtpHost: "smtp.exmail.qq.com",
    smtpPort: 465,
    smtpTls: true,
    hint: "可在企业邮箱网页端「设置 → 客户端设置」生成客户端专用密码。",
  },
  {
    preset: "qq",
    label: "QQ 邮箱",
    imapHost: "imap.qq.com",
    imapPort: 993,
    imapTls: true,
    smtpHost: "smtp.qq.com",
    smtpPort: 465,
    smtpTls: true,
    hint: "需在 QQ 邮箱设置开启 IMAP/SMTP 服务并填写 16 位授权码（非 QQ 登录密码）。",
  },
  {
    preset: "netease_163",
    label: "163 邮箱",
    imapHost: "imap.163.com",
    imapPort: 993,
    imapTls: true,
    smtpHost: "smtp.163.com",
    smtpPort: 465,
    smtpTls: true,
    hint: "需在 163 邮箱设置开启 IMAP/SMTP 服务并使用授权密码。",
  },
  {
    preset: "custom",
    label: "自定义 IMAP / SMTP",
    imapHost: "",
    imapPort: 993,
    imapTls: true,
    smtpHost: "",
    smtpPort: 465,
    smtpTls: true,
    hint: "支持任意标准 IMAP4rev1 + SMTP 邮箱服务器，零第三方云端中转。",
  },
];
