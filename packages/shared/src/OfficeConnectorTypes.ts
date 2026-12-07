export type MailProviderPreset =
  | "gmail"
  | "outlook"
  | "aliyun_ent"
  | "tencent_ent"
  | "qq"
  | "netease_163"
  | "custom";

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
  hasPassword: boolean;
  enabled: boolean;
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
  /** Leave empty when editing to preserve existing encrypted password. */
  password?: string;
  enabled: boolean;
}

export interface MailConnectionTestResult {
  ok: boolean;
  imapOk: boolean;
  smtpOk: boolean;
  mailboxMessages?: number;
  error?: string;
}

export type CalendarSourceKind = "ics_url" | "ics_file" | "macos_calendar";

export interface CalendarFeedConfig {
  id: string;
  name: string;
  sourceKind: CalendarSourceKind;
  /** HTTP(S) URL for ics_url, local file path for ics_file, optional calendar name filter for macos_calendar. */
  location: string;
  enabled: boolean;
  lastSyncAt?: string | null;
  lastError?: string | null;
}

export interface CalendarFeedUpsertInput {
  id?: string;
  name: string;
  sourceKind: CalendarSourceKind;
  location: string;
  enabled: boolean;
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

export interface LoomMeetingImportInput {
  title: string;
  content: string;
  meetingDate?: string;
  participants?: string;
  triggerFastCycle?: boolean;
}

export interface LoomMeetingImportResult {
  ok: boolean;
  path?: string;
  relativePath?: string;
  cycleTriggered?: boolean;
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
    hint: "请在 Google 账号安全设置中开启两步验证并生成 16 位「应用专用密码」。",
  },
  {
    preset: "outlook",
    label: "Outlook / Office 365",
    imapHost: "outlook.office365.com",
    imapPort: 993,
    imapTls: true,
    smtpHost: "smtp.office365.com",
    smtpPort: 587,
    smtpTls: false,
    hint: "587 端口自动使用 STARTTLS 加密传输。",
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
