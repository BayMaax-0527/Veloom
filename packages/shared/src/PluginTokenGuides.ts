import { getActiveLocale, type VeloomLocale } from "./I18nRuntime.js";

export interface EnvKeyGuideSpec {
  key: string;
  label: string;
  placeholder: string;
  isSecret: boolean;
  browserUrl?: string;
  browserLabel?: string;
}

export interface RemoteMcpTokenGuide {
  providerLabel: string;
  browserTokenUrl?: string;
  browserButtonLabel?: string;
  supportsLocalGhCli?: boolean;
  tokenPlaceholder: string;
}

interface BilingualEnvKeyEntry {
  zh: { label: string; placeholder: string };
  en: { label: string; placeholder: string };
  isSecret: boolean;
}

const ENV_KEY_LABELS: Readonly<Record<string, BilingualEnvKeyEntry>> = {
  YUQUE_TOKEN: {
    zh: {
      label: "语雀个人访问令牌 (YUQUE_TOKEN)",
      placeholder: "粘贴语雀 Personal Access Token",
    },
    en: {
      label: "Yuque Personal Access Token (YUQUE_TOKEN)",
      placeholder: "Paste Yuque Personal Access Token",
    },
    isSecret: true,
  },
  GITEE_ACCESS_TOKEN: {
    zh: {
      label: "Gitee 私人令牌 (GITEE_ACCESS_TOKEN)",
      placeholder: "粘贴 Gitee 私人令牌",
    },
    en: {
      label: "Gitee Personal Access Token (GITEE_ACCESS_TOKEN)",
      placeholder: "Paste Gitee personal access token",
    },
    isSecret: true,
  },
  AMAP_MAPS_API_KEY: {
    zh: {
      label: "高德开放平台 Web 服务 Key (AMAP_MAPS_API_KEY)",
      placeholder: "粘贴高德 Web 服务 API Key",
    },
    en: {
      label: "Amap Web Service API Key (AMAP_MAPS_API_KEY)",
      placeholder: "Paste Amap Web Service API Key",
    },
    isSecret: true,
  },
  BAIDU_MAP_API_KEY: {
    zh: {
      label: "百度地图服务端 AK (BAIDU_MAP_API_KEY)",
      placeholder: "粘贴百度地图服务端 AK",
    },
    en: {
      label: "Baidu Maps Server AK (BAIDU_MAP_API_KEY)",
      placeholder: "Paste Baidu Maps server AK",
    },
    isSecret: true,
  },
  MG_MCP_TOKEN: {
    zh: {
      label: "MasterGo 个人访问令牌 (MG_MCP_TOKEN)",
      placeholder: "粘贴 MasterGo MCP Token",
    },
    en: {
      label: "MasterGo Personal Access Token (MG_MCP_TOKEN)",
      placeholder: "Paste MasterGo MCP Token",
    },
    isSecret: true,
  },
  MINIMAX_API_KEY: {
    zh: {
      label: "MiniMax 接口密钥 (MINIMAX_API_KEY)",
      placeholder: "粘贴 MiniMax API Key",
    },
    en: {
      label: "MiniMax API Key (MINIMAX_API_KEY)",
      placeholder: "Paste MiniMax API Key",
    },
    isSecret: true,
  },
  MINIMAX_API_HOST: {
    zh: {
      label: "MiniMax 接口地址 (MINIMAX_API_HOST)",
      placeholder: "填写接口域名地址",
    },
    en: {
      label: "MiniMax API Host (MINIMAX_API_HOST)",
      placeholder: "Enter API endpoint host",
    },
    isSecret: false,
  },
  EDGEONE_PAGES_API_TOKEN: {
    zh: {
      label: "腾讯云 EdgeOne API Token (EDGEONE_PAGES_API_TOKEN)",
      placeholder: "粘贴 EdgeOne Pages API Token（可选）",
    },
    en: {
      label: "Tencent Cloud EdgeOne API Token (EDGEONE_PAGES_API_TOKEN)",
      placeholder: "Paste EdgeOne Pages API Token (optional)",
    },
    isSecret: true,
  },
  GITHUB_PERSONAL_ACCESS_TOKEN: {
    zh: {
      label: "GitHub 个人访问令牌 (GITHUB_PERSONAL_ACCESS_TOKEN)",
      placeholder: "粘贴 GitHub Personal Access Token",
    },
    en: {
      label: "GitHub Personal Access Token (GITHUB_PERSONAL_ACCESS_TOKEN)",
      placeholder: "Paste GitHub Personal Access Token",
    },
    isSecret: true,
  },
  HOST: {
    zh: {
      label: "服务端点地址 (HOST)",
      placeholder: "填写开放平台服务端点地址",
    },
    en: {
      label: "Service Endpoint Host (HOST)",
      placeholder: "Enter platform service endpoint host",
    },
    isSecret: false,
  },
  APP_ID: {
    zh: {
      label: "应用 App ID (APP_ID)",
      placeholder: "填写开放平台应用 ID",
    },
    en: {
      label: "Application App ID (APP_ID)",
      placeholder: "Enter platform application ID",
    },
    isSecret: false,
  },
  APP_SECRET: {
    zh: {
      label: "应用密钥 (APP_SECRET)",
      placeholder: "填写开放平台 App Secret",
    },
    en: {
      label: "Application Secret (APP_SECRET)",
      placeholder: "Enter platform App Secret",
    },
    isSecret: true,
  },
  AP_APP_ID: {
    zh: {
      label: "支付宝应用 APPID (AP_APP_ID)",
      placeholder: "填写支付宝开放平台 APPID",
    },
    en: {
      label: "Alipay App ID (AP_APP_ID)",
      placeholder: "Enter Alipay Open Platform APPID",
    },
    isSecret: false,
  },
  AP_APP_KEY: {
    zh: {
      label: "商户应用私钥 (AP_APP_KEY)",
      placeholder: "粘贴商户应用 RSA2 私钥",
    },
    en: {
      label: "Merchant Private Key (AP_APP_KEY)",
      placeholder: "Paste merchant RSA2 private key",
    },
    isSecret: true,
  },
  AP_PUB_KEY: {
    zh: {
      label: "支付宝公钥 (AP_PUB_KEY)",
      placeholder: "粘贴支付宝公钥",
    },
    en: {
      label: "Alipay Public Key (AP_PUB_KEY)",
      placeholder: "Paste Alipay public key",
    },
    isSecret: true,
  },
  ALIBABA_CLOUD_ACCESS_KEY_ID: {
    zh: {
      label: "阿里云 AccessKey ID",
      placeholder: "LTAI...",
    },
    en: {
      label: "Alibaba Cloud AccessKey ID",
      placeholder: "LTAI...",
    },
    isSecret: false,
  },
  ALIBABA_CLOUD_ACCESS_KEY_SECRET: {
    zh: {
      label: "阿里云 AccessKey Secret",
      placeholder: "粘贴阿里云 AccessKey Secret",
    },
    en: {
      label: "Alibaba Cloud AccessKey Secret",
      placeholder: "Paste Alibaba Cloud AccessKey Secret",
    },
    isSecret: true,
  },
  ALIYUN_DM_REGION_ID: {
    zh: {
      label: "阿里云区域 ID (ALIYUN_DM_REGION_ID)",
      placeholder: "cn-hangzhou",
    },
    en: {
      label: "Alibaba Cloud Region ID (ALIYUN_DM_REGION_ID)",
      placeholder: "cn-hangzhou",
    },
    isSecret: false,
  },
};

function normalizeSafeHttpsUrl(raw?: string): string | undefined {
  const trimmed = (raw ?? "").trim();
  const parsed = URL.parse(trimmed);
  if (!parsed || parsed.protocol !== "https:") return undefined;
  return parsed.href;
}

export function isSecretEnvKeyName(key: string): boolean {
  const known = ENV_KEY_LABELS[key];
  if (known !== undefined) return known.isSecret;
  return (
    /(?:TOKEN|SECRET|PASSWORD|PRIVATE|KEY|CREDENTIAL|AUTH)/i.test(key) &&
    !/(?:HOST|URL|PORT|REGION|USER|ID)$/i.test(key)
  );
}

export function resolveEnvKeyGuide(
  key: string,
  homepageUrl?: string,
  locale?: VeloomLocale
): EnvKeyGuideSpec {
  const isEn = (locale ?? getActiveLocale()) === "en-US";
  const known = ENV_KEY_LABELS[key];
  const copy = known ? (isEn ? known.en : known.zh) : undefined;
  const safeHome = normalizeSafeHttpsUrl(homepageUrl);
  const isSecret = known ? known.isSecret : isSecretEnvKeyName(key);
  return {
    key,
    label: copy ? copy.label : key,
    placeholder: copy
      ? copy.placeholder
      : isSecret
        ? isEn
          ? `Paste ${key} (stored encrypted)`
          : `粘贴 ${key}（加密存储）`
        : isEn
          ? `Enter ${key}`
          : `填写 ${key}`,
    isSecret,
    browserUrl: safeHome,
    browserLabel: safeHome
      ? isEn
        ? "Open official docs & key portal in browser"
        : "在默认浏览器打开官方文档与密钥入口"
      : undefined,
  };
}

export function isGitHubRemoteMcpUrl(rawUrl?: string): boolean {
  const parsed = URL.parse((rawUrl ?? "").trim());
  if (!parsed || parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  return host === "api.githubcopilot.com" || host.endsWith(".githubcopilot.com");
}

export function resolveRemoteMcpTokenGuide(
  rawUrl?: string,
  homepageUrl?: string,
  locale?: VeloomLocale
): RemoteMcpTokenGuide {
  const isEn = (locale ?? getActiveLocale()) === "en-US";
  const trimmed = (rawUrl ?? "").trim();
  const parsed = URL.parse(trimmed);
  const host = parsed?.hostname.toLowerCase() ?? "";
  const safeHome = normalizeSafeHttpsUrl(homepageUrl);
  if (isGitHubRemoteMcpUrl(trimmed)) {
    return {
      providerLabel: "GitHub",
      supportsLocalGhCli: true,
      browserTokenUrl: safeHome,
      browserButtonLabel: safeHome
        ? isEn
          ? "Open official authorization guide in browser"
          : "在默认浏览器查看官方授权指引"
        : undefined,
      tokenPlaceholder: isEn
        ? "Paste GitHub Personal Access Token (ghp_... / github_pat_...)"
        : "粘贴 GitHub Personal Access Token (ghp_... / github_pat_...)",
    };
  }
  if (host === "qiye.aliyun.com" || host.endsWith(".qiye.aliyun.com")) {
    return {
      providerLabel: isEn ? "Alibaba Enterprise Mail" : "阿里企业邮箱",
      browserTokenUrl: safeHome,
      browserButtonLabel: safeHome
        ? isEn
          ? "Open Alibaba Enterprise Mail in browser"
          : "在默认浏览器打开阿里企业邮箱"
        : undefined,
      tokenPlaceholder: isEn
        ? "Paste Alibaba Enterprise Mail MCP Bearer token"
        : "粘贴阿里企业邮箱 MCP Bearer 授权令牌",
    };
  }
  if (host === "mcp.slack.com" || host.endsWith(".slack.com")) {
    return {
      providerLabel: "Slack",
      browserTokenUrl: safeHome,
      browserButtonLabel: safeHome ? (isEn ? "Open Slack in browser" : "在默认浏览器打开 Slack") : undefined,
      tokenPlaceholder: isEn
        ? "Paste Slack OAuth / User Bearer Token"
        : "粘贴 Slack OAuth / User Bearer Token",
    };
  }
  if (host === "mcp.exa.ai" || host.endsWith(".exa.ai")) {
    return {
      providerLabel: "Exa",
      browserTokenUrl: safeHome,
      browserButtonLabel: safeHome
        ? isEn
          ? "Open Exa MCP docs & API key in browser"
          : "在默认浏览器查看 Exa MCP 文档与密钥"
        : undefined,
      tokenPlaceholder: isEn
        ? "Optional: paste Exa API Key (free tier works without a key; sent as Bearer when set)"
        : "可选：粘贴 Exa API Key（免费额度免填，填写后自动以 Bearer 鉴权）",
    };
  }
  if (host.endsWith(".googleapis.com")) {
    return {
      providerLabel: "Google",
      browserTokenUrl: safeHome,
      browserButtonLabel: safeHome
        ? isEn
          ? "Open service homepage in browser"
          : "在默认浏览器打开服务主页"
        : undefined,
      tokenPlaceholder: isEn
        ? "Paste OAuth Access Token (or expand Advanced below to configure OAuth Client ID for auto-refresh)"
        : "粘贴 OAuth Access Token（或展开下方配置 OAuth Client ID 自动续期）",
    };
  }
  return {
    providerLabel: isEn ? "Remote Service" : "远程服务",
    browserTokenUrl: safeHome,
    browserButtonLabel: safeHome
      ? isEn
        ? "Open service homepage in browser"
        : "在默认浏览器打开服务主页"
      : undefined,
    tokenPlaceholder: isEn
      ? "Paste Bearer access token (stored encrypted; omit the Authorization prefix)"
      : "粘贴 Bearer 访问令牌（加密保存，无需手写 Authorization 前缀）",
  };
}
