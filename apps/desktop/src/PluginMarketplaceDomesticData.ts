import type { CuratedPluginSeed } from "./PluginMarketplaceCuratedData.js";

/**
 * Deduplication map for first-party Chinese official repositories that may also appear in live registries.
 */
export const DOMESTIC_OFFICIAL_REPO_TO_CURATED_ID: Readonly<Record<string, string>> = {
  "larksuite/cli": "cli:feishu",
  "wecomteam/wecom-cli": "cli:wecom",
  "yuque/yuque-mcp-server": "mcp:yuque",
  "antvis/mcp-server-chart": "mcp:antv-chart",
  "mastergo-design/mastergo-magic-mcp": "mcp:mastergo",
  "minimax-ai/minimax-mcp-js": "mcp:minimax",
  "tencentcloudbase/cloudbase-ai-toolkit": "mcp:cloudbase",
  "volcengine/volcengine-cli": "cli:volcengine",
  "huaweicloud/huaweicloud-devkit": "mcp:huaweicloud-devkit",
};

/**
 * Direct mapping from reverse-DNS registry names to curated domestic first-party cards.
 */
export const DOMESTIC_OFFICIAL_NAME_TO_CURATED_ID: Readonly<Record<string, string>> = {
  "io.github.antvis/mcp-server-chart": "mcp:antv-chart",
  "io.github.yuque/yuque-mcp-server": "mcp:yuque",
  "io.github.tencentcloudbase/cloudbase-ai-toolkit": "mcp:cloudbase",
  "io.github.minimax-ai/minimax-mcp-js": "mcp:minimax",
  "io.github.mastergo-design/mastergo-magic-mcp": "mcp:mastergo",
  "io.github.amap-maps/amap-maps-mcp-server": "mcp:amap",
  "io.github.baidu-maps/mcp": "mcp:baidumap",
};

/**
 * Verified first-party official Chinese office, productivity, map, cloud, and design plugins.
 * Every entry points strictly to an official CLI package, official npm MCP package, or official Remote MCP URL,
 * and is placed directly into its matching existing category (ranked within Top 6 via `domesticPriority`).
 */
export const CURATED_DOMESTIC_OFFICIAL_CATALOG: ReadonlyArray<CuratedPluginSeed> = [
  // =========================================================================
  // 协作与办公 (6 domestic official leaders -> fills Top 6)
  // =========================================================================
  {
    id: "cli:dingtalk",
    name: "dingtalk-dws",
    displayName: "钉钉（DingTalk）",
    shortDescription: "接入钉钉官方 CLI（dws）与技能，读写群聊、待办、文档、AI 听记与定时巡检",
    longDescription:
      "钉钉官方命令行与 Agent Skills 套件（dws），安装后自动注册为 Veloom 连接器：支持读取群消息、待办、日程、云文档与 AI 听记，支持多组织账号切换、脉络定时增量巡检与经审批后的安全回发。",
    developer: "钉钉（DingTalk）",
    category: "协作与办公",
    engineScope: "all",
    capabilities: ["cli", "skill"],
    capabilityLabels: ["官方 CLI", "Skill", "脉络巡检"],
    brandColor: "#007FFF",
    logoUrl: "https://img.alicdn.com/imgextra/i3/O1CN01WMvMRG1ks3Ixc9x1v_!!6000000004738-55-tps-32-32.svg",
    logoFallbacks: [
      "https://g.alicdn.com/dingding/web/0.2.6/img/oldIcon.ico",
      "https://github.com/open-dingtalk.png?size=128",
    ],
    homepageUrl: "https://open.dingtalk.com",
    defaultPrompts: [
      "帮我汇总今天钉钉里的待办事项和最近一次 AI 听记结论",
      "查看我钉钉里本周需要跟进的群聊决策并整理进脉络",
    ],
    installSpec: {
      kind: "cli_connector",
      pluginId: "veloom.connector.dingtalk",
      templateName: "dingtalk",
      command: "dws",
      versionArgs: ["--version"],
      installCommandPreview: "curl -fsSL https://get.dingtalk.com/dws/install.sh | sh",
      loginCommandPreview: "dws login",
    },
    featured: true,
    benchmarkAligned: true,
    domesticPriority: 6,
  },
  {
    id: "cli:feishu",
    name: "feishu-lark-cli",
    displayName: "飞书（Feishu / Lark）",
    shortDescription: "接入飞书官方 CLI（@larksuite/cli），覆盖云文档、多维表格、消息、日历与任务",
    longDescription:
      "飞书官方推出的 @larksuite/cli（lark-cli）与 Agent Skills 套件，涵盖 200+ 官方指令，支持云文档与知识库读写、多维表格查询、日历日程、群聊消息、飞书邮箱与任务协作。一键安装将自动托管安装官方 npm 包，首次使用请在终端执行 lark-cli config init && lark-cli auth login。",
    developer: "飞书（Lark）",
    category: "协作与办公",
    engineScope: "all",
    capabilities: ["cli", "skill"],
    capabilityLabels: ["官方 CLI", "Skill"],
    brandColor: "#3370FF",
    logoUrl: "https://github.com/larksuite.png?size=128",
    logoFallbacks: [
      "https://www.feishu.cn/favicon.ico",
      "https://t3.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=https%3A%2F%2Fwww.feishu.cn&size=128",
    ],
    homepageUrl: "https://github.com/larksuite/cli",
    defaultPrompts: [
      "用 lark-cli 汇总我今天在飞书上的日程和待办任务",
      "搜索飞书云文档中与当前项目相关的最新方案并提炼要点",
    ],
    installSpec: {
      kind: "cli_connector",
      pluginId: "veloom.connector.feishu",
      templateName: "feishu",
      command: "lark-cli",
      versionArgs: ["--version"],
      npmPackage: "@larksuite/cli",
      installCommandPreview: "npm install -g @larksuite/cli",
      loginCommandPreview: "lark-cli config init && lark-cli auth login",
    },
    featured: true,
    benchmarkAligned: true,
    domesticPriority: 5,
  },
  {
    id: "cli:wecom",
    name: "wecom-cli",
    displayName: "企业微信（WeCom）",
    shortDescription: "接入企业微信官方 CLI（@wecom/cli），覆盖消息、日程、会议、文档、审批与微盘",
    longDescription:
      "企业微信官方发布的 @wecom/cli（wecom-cli）连接器，覆盖消息、日程、会议、文档、智能表格、微盘、审批、汇报与通讯录十大模块，并内置标准 MCP 服务模式。一键安装将自动安装官方 npm 包，首次使用请在终端执行 wecom-cli auth login 完成授权。",
    developer: "企业微信（WeCom）",
    category: "协作与办公",
    engineScope: "all",
    capabilities: ["cli", "skill"],
    capabilityLabels: ["官方 CLI", "Skill"],
    brandColor: "#2B7AFB",
    logoUrl: "https://github.com/WecomTeam.png?size=128",
    logoFallbacks: [
      "https://work.weixin.qq.com/favicon.ico",
      "https://t3.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=https%3A%2F%2Fwork.weixin.qq.com&size=128",
    ],
    homepageUrl: "https://github.com/WecomTeam/wecom-cli",
    defaultPrompts: [
      "用 wecom-cli 查看我今天企业微信的待审批与会议日程",
      "整理企业微信最近的工作汇报与微盘文档变更",
    ],
    installSpec: {
      kind: "cli_connector",
      pluginId: "veloom.connector.wecom",
      templateName: "wecom",
      command: "wecom-cli",
      versionArgs: ["--version"],
      npmPackage: "@wecom/cli",
      installCommandPreview: "npm install -g @wecom/cli",
      loginCommandPreview: "wecom-cli auth login",
    },
    featured: true,
    benchmarkAligned: true,
    domesticPriority: 4,
  },
  {
    id: "mcp:esign",
    name: "mcp-server-esign",
    displayName: "e签宝（eSign）",
    shortDescription: "电子合同签署、签署流程查询、合同模板与实名认证官方 MCP 服务",
    longDescription:
      "e签宝官方开源电子签约 MCP 服务（mcp-server-esign），支持查询企业/个人实名认证状态、发起与追踪电子合同签署流程、检索合同模板与下载归档文件。安装后请在配置面板填写 HOST（生产环境 https://openapi.esign.cn）、APP_ID 与 APP_SECRET。",
    developer: "e签宝（eSign）",
    category: "协作与办公",
    engineScope: "all",
    capabilities: ["mcp"],
    capabilityLabels: ["Read", "Write", "Local MCP"],
    brandColor: "#E60012",
    logoUrl: "https://www.esign.cn/favicon.ico",
    logoFallbacks: [
      "https://t3.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=https%3A%2F%2Fwww.esign.cn&size=128",
    ],
    homepageUrl: "https://www.npmjs.com/package/mcp-server-esign",
    defaultPrompts: [
      "查询我最近发起的 e签宝电子合同签署状态和未签方",
      "帮我检查一份合作协议发起 e签宝签署前所需的模板参数",
    ],
    installSpec: {
      kind: "mcp_stdio",
      command: "npx",
      args: ["-y", "mcp-server-esign"],
      envKeys: ["HOST", "APP_ID", "APP_SECRET"],
      serverName: "e签宝",
    },
    featured: true,
    benchmarkAligned: true,
    domesticPriority: 3,
  },
  {
    id: "mcp:alimail",
    name: "alibaba-mail-mcp",
    displayName: "阿里企业邮箱",
    shortDescription: "阿里企业邮箱官方 Remote MCP，支持智能邮件检索、摘要归纳与草稿协作",
    longDescription:
      "阿里云企业邮箱（AI 版）官方托管 Streamable HTTP MCP 服务，无需部署本地进程，支持按语义与条件检索企业邮箱邮件、提取关键跟进事项与起草回复草稿。需开通阿里企业邮箱 AI 版并在配置中填写官方 Bearer 授权令牌。",
    developer: "阿里云（Alibaba Cloud）",
    category: "协作与办公",
    engineScope: "all",
    capabilities: ["mcp"],
    capabilityLabels: ["Read", "Write", "Remote MCP"],
    brandColor: "#FF6A00",
    logoUrl: "https://github.com/aliyun.png?size=128",
    logoFallbacks: [
      "https://www.aliyun.com/favicon.ico",
      "https://t3.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=https%3A%2F%2Fqiye.aliyun.com&size=128",
    ],
    homepageUrl: "https://qiye.aliyun.com",
    defaultPrompts: [
      "检索阿里企业邮箱里本周来自客户方的重点邮件并汇总待办",
      "帮我基于最近往来邮件起草一封项目进度同步回信",
    ],
    installSpec: {
      kind: "mcp_http",
      url: "https://qiye.aliyun.com/mcp/streamable",
      authRequired: true,
      serverName: "阿里企业邮箱",
    },
    featured: true,
    benchmarkAligned: true,
    domesticPriority: 2,
  },
  {
    id: "mcp:aliyun-direct-mail",
    name: "alibabacloud-direct-mail-mcp",
    displayName: "阿里云邮件推送",
    shortDescription: "阿里云 Direct Mail 官方 MCP，支持事务/通知邮件发送、发信域名与投递追踪",
    longDescription:
      "阿里云邮件推送（Direct Mail）官方 MCP 服务（alibabacloud-direct-mail-mcp），适合研发与运营团队通过自然语言管理发信域名、发信地址、触发单发/批量通知邮件并排查投递状态。安装后请配置阿里云 AccessKey 与地域（如 cn-hangzhou）。",
    developer: "阿里云（Alibaba Cloud）",
    category: "协作与办公",
    engineScope: "all",
    capabilities: ["mcp"],
    capabilityLabels: ["Read", "Write", "Local MCP"],
    brandColor: "#FF6A00",
    logoUrl: "https://github.com/aliyun.png?size=128",
    logoFallbacks: [
      "https://www.aliyun.com/favicon.ico",
      "https://t3.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=https%3A%2F%2Fwww.aliyun.com&size=128",
    ],
    homepageUrl: "https://www.npmjs.com/package/alibabacloud-direct-mail-mcp",
    defaultPrompts: [
      "查看当前阿里云邮件推送可用的发信地址与昨日投递统计",
      "帮我检查发信域名的 SPF/DKIM 配置状态",
    ],
    installSpec: {
      kind: "mcp_stdio",
      command: "npx",
      args: ["-y", "alibabacloud-direct-mail-mcp"],
      envKeys: [
        "ALIBABA_CLOUD_ACCESS_KEY_ID",
        "ALIBABA_CLOUD_ACCESS_KEY_SECRET",
        "ALIYUN_DM_REGION_ID",
      ],
      serverName: "阿里云邮件推送",
    },
    featured: true,
    benchmarkAligned: true,
    domesticPriority: 1,
  },

  // =========================================================================
  // 知识与文档 (Yuque #1 alongside Notion, Context7, etc.)
  // =========================================================================
  {
    id: "mcp:yuque",
    name: "yuque-mcp",
    displayName: "语雀（Yuque）",
    shortDescription: "语雀官方 MCP 服务，读写个人与团队知识库文档、目录检索与内容沉淀",
    longDescription:
      "蚂蚁集团语雀官方开源 MCP 服务（yuque-mcp），支持浏览知识库目录、全文检索文档、阅读与新建/更新 Markdown 文档，方便将会议纪要、项目方案与「脉络」结论双向联动。安装后请在配置面板填写语雀个人访问令牌 YUQUE_TOKEN。",
    developer: "语雀（蚂蚁集团）",
    category: "知识与文档",
    engineScope: "all",
    capabilities: ["mcp"],
    capabilityLabels: ["Read", "Write", "Local MCP"],
    brandColor: "#00B96B",
    logoUrl: "https://github.com/yuque.png?size=128",
    logoFallbacks: [
      "https://www.yuque.com/favicon.ico",
      "https://t3.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=https%3A%2F%2Fwww.yuque.com&size=128",
    ],
    homepageUrl: "https://github.com/yuque/yuque-mcp-server",
    defaultPrompts: [
      "在语雀知识库中搜索最新的产品需求文档并总结关键变更",
      "把本次讨论纪要整理成结构化文档草稿准备写入语雀",
    ],
    installSpec: {
      kind: "mcp_stdio",
      command: "npx",
      args: ["-y", "yuque-mcp"],
      envKeys: ["YUQUE_TOKEN"],
      serverName: "语雀",
    },
    featured: true,
    benchmarkAligned: true,
    domesticPriority: 6,
  },

  // =========================================================================
  // 开发与代码 (Gitee #1 alongside GitHub, Playwright, Serena, etc.)
  // =========================================================================
  {
    id: "mcp:gitee",
    name: "gitee-mcp",
    displayName: "Gitee（码云）",
    shortDescription: "Gitee 官方 MCP 服务，管理仓库、Issues、Pull Requests、代码检索与发行版",
    longDescription:
      "开源中国 Gitee 官方发布的 MCP 服务（@gitee/mcp-gitee），支持检索与管理个人及企业仓库、读取与创建 Issue、审阅与合并 Pull Request、查看提交记录和 Releases。安装后请在配置中填写 Gitee 私人令牌 GITEE_ACCESS_TOKEN。",
    developer: "Gitee（开源中国）",
    category: "开发与代码",
    engineScope: "all",
    capabilities: ["mcp"],
    capabilityLabels: ["Read", "Write", "Local MCP"],
    brandColor: "#C71D23",
    logoUrl: "https://gitee.com/favicon.ico",
    logoFallbacks: [
      "https://t3.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=https%3A%2F%2Fgitee.com&size=128",
    ],
    homepageUrl: "https://gitee.com/oschina/mcp-gitee",
    defaultPrompts: [
      "列出我当前 Gitee 仓库中待处理的 Issues 和 Pull Requests",
      "帮我审查 Gitee 上最近一个 PR 的变更要点并生成评审意见",
    ],
    installSpec: {
      kind: "mcp_stdio",
      command: "npx",
      args: ["-y", "@gitee/mcp-gitee"],
      envKeys: ["GITEE_ACCESS_TOKEN"],
      serverName: "Gitee",
    },
    featured: true,
    benchmarkAligned: true,
    domesticPriority: 6,
  },

  // =========================================================================
  // 数据与数据库 (AntV Chart + Alipay Open Platform in Top 6)
  // =========================================================================
  {
    id: "mcp:antv-chart",
    name: "antv-mcp-server-chart",
    displayName: "AntV 图表（蚂蚁集团）",
    shortDescription: "蚂蚁 AntV 官方可视化 MCP，免密钥一键生成 25+ 类统计图表、流程图与地图",
    longDescription:
      "蚂蚁集团数据可视化团队 AntV 官方开源 MCP 服务（@antv/mcp-server-chart），开箱即用无需配置 API Key，支持一键生成折线图、柱状图、桑基图、雷达图、词云、鱼骨图、思维导图、组织架构图及中国行政区划地图等 25+ 种专业图表。",
    developer: "AntV（蚂蚁集团）",
    category: "数据与数据库",
    engineScope: "all",
    capabilities: ["mcp"],
    capabilityLabels: ["Visualize", "Local MCP"],
    brandColor: "#873BF4",
    logoUrl: "https://gw.alipayobjects.com/zos/antfincdn/FLrTNDvlna/antv.png",
    logoFallbacks: [
      "https://github.com/antvis.png?size=128",
      "https://t3.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=https%3A%2F%2Fantv.antgroup.com&size=128",
    ],
    homepageUrl: "https://github.com/antvis/mcp-server-chart",
    defaultPrompts: [
      "根据这份季度营收数据用 AntV 生成对比柱状图与趋势折线图",
      "把当前业务流程用 AntV 生成一张清晰的分层流程图",
    ],
    installSpec: {
      kind: "mcp_stdio",
      command: "npx",
      args: ["-y", "@antv/mcp-server-chart"],
      serverName: "AntV 图表",
    },
    featured: true,
    benchmarkAligned: true,
    domesticPriority: 6,
  },
  {
    id: "mcp:alipay",
    name: "alipay-mcp-server",
    displayName: "支付宝开放平台（商户收单）",
    shortDescription: "支付宝官方商户支付 MCP，支持收单建单、交易查询、退款处理与对账核验",
    longDescription:
      "支付宝开放平台官方 MCP 服务（@alipay/mcp-server-alipay），面向商户/开发者应用，提供当面付/网页支付创建、交易状态查询、退款发起与退款查询等能力（不支持读取个人支付宝消费账单）。安装后请配置商户应用 AP_APP_ID、应用私钥 AP_APP_KEY 与支付宝公钥 AP_PUB_KEY。",
    developer: "支付宝（Alipay）",
    category: "数据与数据库",
    engineScope: "all",
    capabilities: ["mcp"],
    capabilityLabels: ["Read", "Write", "Local MCP"],
    brandColor: "#1677FF",
    logoUrl: "https://github.com/alipay.png?size=128",
    logoFallbacks: [
      "https://open.alipay.com/favicon.ico",
      "https://t3.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=https%3A%2F%2Fopen.alipay.com&size=128",
    ],
    homepageUrl: "https://www.npmjs.com/package/@alipay/mcp-server-alipay",
    defaultPrompts: [
      "查询支付宝商户订单号对应的交易状态与实付金额",
      "核对这笔异常订单的支付宝退款进度",
    ],
    installSpec: {
      kind: "mcp_stdio",
      command: "npx",
      args: ["-y", "@alipay/mcp-server-alipay"],
      envKeys: ["AP_APP_ID", "AP_APP_KEY", "AP_PUB_KEY"],
      serverName: "支付宝开放平台",
    },
    featured: true,
    benchmarkAligned: true,
    domesticPriority: 5,
  },

  // =========================================================================
  // 搜索与联网 (AMap + Baidu Maps + Tencent LBS in Top 6)
  // =========================================================================
  {
    id: "mcp:amap",
    name: "amap-maps-mcp-server",
    displayName: "高德地图（AMap）",
    shortDescription: "高德地图官方 MCP，提供地理编码、POI 搜索、驾车/公交/步行路线与实时天气",
    longDescription:
      "高德开放平台官方 MCP 服务（@amap/amap-maps-mcp-server），提供全国精准地址解析、周边 POI 检索、IP 定位、多模式路径规划（驾车/骑行/步行/公交）、距离测算与城市天气查询。安装后请在配置面板填写高德 Web 服务 Key（AMAP_MAPS_API_KEY）。",
    developer: "高德地图（AMap）",
    category: "搜索与联网",
    engineScope: "all",
    capabilities: ["mcp"],
    capabilityLabels: ["Search", "Geo", "Local MCP"],
    brandColor: "#1E88E5",
    logoUrl: "https://www.amap.com/favicon.ico",
    logoFallbacks: [
      "https://lbs.amap.com/favicon.ico",
      "https://t3.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=https%3A%2F%2Flbs.amap.com&size=128",
    ],
    homepageUrl: "https://lbs.amap.com/api/mcp-server/summary",
    defaultPrompts: [
      "用高德地图帮我规划明天上午去客户公司的通勤路线并查一下天气",
      "搜索目标写字楼附近 1 公里内适合商务简餐的餐厅",
    ],
    installSpec: {
      kind: "mcp_stdio",
      command: "npx",
      args: ["-y", "@amap/amap-maps-mcp-server"],
      envKeys: ["AMAP_MAPS_API_KEY"],
      serverName: "高德地图",
    },
    featured: true,
    benchmarkAligned: true,
    domesticPriority: 6,
  },
  {
    id: "mcp:baidumap",
    name: "baidu-map-mcp-server",
    displayName: "百度地图（Baidu Maps）",
    shortDescription: "百度地图官方 MCP，支持地点检索、地理逆编码、路况预测、路线规划与天气",
    longDescription:
      "百度地图开放平台官方 MCP 服务（@baidumap/mcp-server-baidu-map），涵盖地点搜索、地理编码/逆编码、多方式路线规划、实时路况查询、行政区划天气与坐标转换等高频地理能力。安装后请填写百度地图服务端 AK（BAIDU_MAP_API_KEY）。",
    developer: "百度地图（Baidu Maps）",
    category: "搜索与联网",
    engineScope: "all",
    capabilities: ["mcp"],
    capabilityLabels: ["Search", "Geo", "Local MCP"],
    brandColor: "#3385FF",
    logoUrl: "https://map.baidu.com/favicon.ico",
    logoFallbacks: [
      "https://lbsyun.baidu.com/favicon.ico",
      "https://t3.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=https%3A%2F%2Flbsyun.baidu.com&size=128",
    ],
    homepageUrl: "https://lbsyun.baidu.com/faq/api?title=mcpserver/base",
    defaultPrompts: [
      "用百度地图查一下去虹桥火车站的实时路况与预计耗时",
      "查询目标城市未来三天的天气变化以安排差旅行程",
    ],
    installSpec: {
      kind: "mcp_stdio",
      command: "npx",
      args: ["-y", "@baidumap/mcp-server-baidu-map"],
      envKeys: ["BAIDU_MAP_API_KEY"],
      serverName: "百度地图",
    },
    featured: true,
    benchmarkAligned: true,
    domesticPriority: 5,
  },
  {
    id: "mcp:tencent-lbs",
    name: "tencent-lbs-mcp",
    displayName: "腾讯位置服务",
    shortDescription: "腾讯地图官方托管 Remote MCP，提供地点搜索、路线规划、距离矩阵与逆地理解析",
    longDescription:
      "腾讯位置服务官方托管 SSE Remote MCP（https://mcp.map.qq.com/sse），免本地安装即可调用地点检索、周边探索、路径规划、IP 定位与行政区划解析。安装后请在配置面板将服务端点 URL 补充为 https://mcp.map.qq.com/sse?key=<你的WebServiceKey>。",
    developer: "腾讯位置服务（Tencent LBS）",
    category: "搜索与联网",
    engineScope: "all",
    capabilities: ["mcp"],
    capabilityLabels: ["Search", "Geo", "Remote MCP"],
    brandColor: "#0052D9",
    logoUrl: "https://lbs.qq.com/favicon.ico",
    logoFallbacks: [
      "https://map.qq.com/favicon.ico",
      "https://t3.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=https%3A%2F%2Flbs.qq.com&size=128",
    ],
    homepageUrl: "https://lbs.qq.com/service/MCPServer/MCPServerGuide/mcpserver",
    defaultPrompts: [
      "用腾讯位置服务查询会场周边交通与步行可达的酒店",
      "计算多个拜访点之间的驾车距离矩阵以优化拜访顺序",
    ],
    installSpec: {
      kind: "mcp_http",
      url: "https://mcp.map.qq.com/sse",
      httpMode: "sse",
      authRequired: false,
      serverName: "腾讯位置服务",
    },
    featured: true,
    benchmarkAligned: true,
    domesticPriority: 4,
  },

  // =========================================================================
  // 云服务与运维 (CloudBase + EdgeOne Pages + Volcengine CLI + HuaweiCloud DevKit in Top 6)
  // =========================================================================
  {
    id: "mcp:cloudbase",
    name: "tencent-cloudbase-mcp",
    displayName: "腾讯云 CloudBase",
    shortDescription: "腾讯云开发官方 MCP，一站式管理云函数、数据库、静态托管、云托管与小程序后端",
    longDescription:
      "腾讯云开发（CloudBase）官方 AI 工具链 MCP 服务（@cloudbase/cloudbase-mcp），支持环境查询、文档型/关系型数据库读写、云函数部署、静态网站托管与小程序全栈研发调试，支持交互式扫码登录或环境变量密钥鉴权。",
    developer: "腾讯云（Tencent Cloud）",
    category: "云服务与运维",
    engineScope: "all",
    capabilities: ["mcp"],
    capabilityLabels: ["Deploy", "Cloud", "Local MCP"],
    brandColor: "#006EFF",
    logoUrl: "https://github.com/TencentCloudBase.png?size=128",
    logoFallbacks: [
      "https://cloud.tencent.com/favicon.ico",
      "https://t3.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=https%3A%2F%2Fcloud.tencent.com&size=128",
    ],
    homepageUrl: "https://github.com/TencentCloudBase/CloudBase-AI-Toolkit",
    defaultPrompts: [
      "列出我当前 CloudBase 云开发环境与已部署的云函数状态",
      "把当前前端静态站点一键发布到腾讯云开发静态托管",
    ],
    installSpec: {
      kind: "mcp_stdio",
      command: "npx",
      args: ["-y", "@cloudbase/cloudbase-mcp"],
      serverName: "腾讯云 CloudBase",
    },
    featured: true,
    benchmarkAligned: true,
    domesticPriority: 6,
  },
  {
    id: "mcp:edgeone-pages",
    name: "tencent-edgeone-pages-mcp",
    displayName: "腾讯云 EdgeOne Pages",
    shortDescription: "腾讯云 EdgeOne 官方边缘部署 MCP，将 HTML、静态站与全栈应用秒级发布至边缘节点",
    longDescription:
      "腾讯云 EdgeOne Pages 官方 MCP 服务（@edgeone/makers-mcp，中国区节点），支持把单页 HTML、构建产物目录或全栈站点秒级部署至边缘网络并直接返回公网访问预览链接，可选配置 EDGEONE_PAGES_API_TOKEN 绑定自有项目域名。",
    developer: "腾讯云 EdgeOne",
    category: "云服务与运维",
    engineScope: "all",
    capabilities: ["mcp"],
    capabilityLabels: ["Deploy", "Edge", "Local MCP"],
    brandColor: "#0052D9",
    logoUrl: "https://edgeone.ai/favicon.ico",
    logoFallbacks: [
      "https://cloud.tencent.com/favicon.ico",
      "https://t3.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=https%3A%2F%2Fedgeone.ai&size=128",
    ],
    homepageUrl: "https://edgeone.ai/document/176695784979144704",
    defaultPrompts: [
      "把刚才生成的演示页面一键部署到腾讯云 EdgeOne Pages 并返回预览链接",
      "将当前项目的静态构建目录发布到 EdgeOne 边缘节点",
    ],
    installSpec: {
      kind: "mcp_stdio",
      command: "npx",
      args: ["-y", "@edgeone/makers-mcp@latest", "--region", "china"],
      serverName: "腾讯云 EdgeOne Pages",
    },
    featured: true,
    benchmarkAligned: true,
    domesticPriority: 5,
  },
  {
    id: "cli:volcengine",
    name: "volcengine-cli",
    displayName: "火山引擎 CLI（ve）",
    shortDescription: "火山引擎官方 CLI（@volcengine/cli），管理火山方舟、ECS、TOS 与全量云资源 OpenAPI",
    longDescription:
      "字节跳动火山引擎官方发布的 @volcengine/cli（ve），支持统一调用火山方舟、云服务器 ECS、对象存储 TOS、VPC 与日志服务等全量 OpenAPI，并适配 Agent 自动化巡检。一键安装将自动托管安装官方 npm 包，首次使用请在终端执行 ve configure 完成凭证配置。",
    developer: "火山引擎（Volcengine）",
    category: "云服务与运维",
    engineScope: "all",
    capabilities: ["cli", "skill"],
    capabilityLabels: ["官方 CLI", "Cloud", "Skill"],
    brandColor: "#1664FF",
    logoUrl: "https://github.com/volcengine.png?size=128",
    logoFallbacks: [
      "https://www.volcengine.com/favicon.ico",
      "https://t3.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=https%3A%2F%2Fwww.volcengine.com&size=128",
    ],
    homepageUrl: "https://github.com/volcengine/volcengine-cli",
    defaultPrompts: [
      "用 ve CLI 检查当前账号在火山引擎上的 ECS 实例与运行状态",
      "列出我火山引擎对象存储 TOS 的存储桶与区域配置",
    ],
    installSpec: {
      kind: "cli_connector",
      pluginId: "veloom.connector.volcengine",
      templateName: "volcengine",
      command: "ve",
      versionArgs: ["--version"],
      npmPackage: "@volcengine/cli",
      installCommandPreview: "npm install -g @volcengine/cli",
      loginCommandPreview: "ve configure",
    },
    featured: true,
    benchmarkAligned: true,
    domesticPriority: 4,
  },
  {
    id: "mcp:huaweicloud-devkit",
    name: "huaweicloud-devkit-mcp",
    displayName: "华为云 DevKit",
    shortDescription: "华为云官方研发工具链 MCP，提供云原生架构检查、代码迁移与鲲鹏/昇腾开发支持",
    longDescription:
      "华为云官方推出的 DevKit MCP 服务（huaweicloud-devkit-mcp），覆盖云原生开发、代码质量扫描、依赖兼容分析与华为云服务接入辅助能力，通过 npx 按需启动即可接入 Veloom 对话与代码审查流程。",
    developer: "华为云（Huawei Cloud）",
    category: "云服务与运维",
    engineScope: "all",
    capabilities: ["mcp"],
    capabilityLabels: ["DevOps", "Cloud", "Local MCP"],
    brandColor: "#C7000B",
    logoUrl: "https://github.com/huaweicloud.png?size=128",
    logoFallbacks: [
      "https://www.huaweicloud.com/favicon.ico",
      "https://t3.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=https%3A%2F%2Fwww.huaweicloud.com&size=128",
    ],
    homepageUrl: "https://github.com/huaweicloud/huaweicloud-devkit",
    defaultPrompts: [
      "用华为云 DevKit 检查当前仓库的依赖兼容性与构建建议",
      "列出华为云 DevKit 当前可用的研发诊断工具清单",
    ],
    installSpec: {
      kind: "mcp_stdio",
      command: "npx",
      args: ["-y", "-p", "huaweicloud-devkit", "huaweicloud-devkit-mcp"],
      serverName: "华为云 DevKit",
    },
    featured: true,
    benchmarkAligned: true,
    domesticPriority: 3,
  },

  // =========================================================================
  // 设计与媒体 (MasterGo + MiniMax in Top 6 alongside Figma, Canva, etc.)
  // =========================================================================
  {
    id: "mcp:mastergo",
    name: "mastergo-magic-mcp",
    displayName: "MasterGo（莫高设计）",
    shortDescription: "MasterGo 官方设计转代码 MCP，读取设计稿图层结构、样式变量与切图规范",
    longDescription:
      "国产协同设计平台 MasterGo 官方开源 MCP 服务（@mastergo/magic-mcp），可直接解析 MasterGo 设计稿链接的组件层级、设计 Token、布局规范与文本内容，辅助前端高保真还原界面。安装后请在配置面板填写个人令牌 MG_MCP_TOKEN。",
    developer: "MasterGo（蓝湖）",
    category: "设计与媒体",
    engineScope: "all",
    capabilities: ["mcp"],
    capabilityLabels: ["Design", "Read", "Local MCP"],
    brandColor: "#2F54EB",
    logoUrl: "https://github.com/mastergo-design.png?size=128",
    logoFallbacks: [
      "https://mastergo.com/favicon.ico",
      "https://t3.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=https%3A%2F%2Fmastergo.com&size=128",
    ],
    homepageUrl: "https://github.com/mastergo-design/mastergo-magic-mcp",
    defaultPrompts: [
      "读取这个 MasterGo 设计稿链接的布局结构和色彩 Token 并生成 React 组件",
      "提取当前 MasterGo 页面中的全部文案与组件间距规范",
    ],
    installSpec: {
      kind: "mcp_stdio",
      command: "npx",
      args: ["-y", "@mastergo/magic-mcp"],
      envKeys: ["MG_MCP_TOKEN"],
      serverName: "MasterGo",
    },
    featured: true,
    benchmarkAligned: true,
    domesticPriority: 6,
  },
  {
    id: "mcp:minimax",
    name: "minimax-mcp-js",
    displayName: "MiniMax 多模态（海螺）",
    shortDescription: "MiniMax 官方多模态 MCP，支持图像生成、海螺视频生成、语音合成（TTS）与音色克隆",
    longDescription:
      "MiniMax 官方开源 MCP 服务（minimax-mcp-js），提供高质量文生图、海螺文生视频/图生视频、多语种拟真语音合成（TTS）与声音克隆等全套多模态创作能力。安装后请填写 MINIMAX_API_KEY 与对应区域 MINIMAX_API_HOST（国内版 https://api.minimax.chat）。",
    developer: "MiniMax",
    category: "设计与媒体",
    engineScope: "all",
    capabilities: ["mcp"],
    capabilityLabels: ["Media", "Audio", "Video", "Local MCP"],
    brandColor: "#FF3366",
    logoUrl: "https://github.com/MiniMax-AI.png?size=128",
    logoFallbacks: [
      "https://platform.minimaxi.com/favicon.ico",
      "https://t3.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=https%3A%2F%2Fplatform.minimaxi.com&size=128",
    ],
    homepageUrl: "https://github.com/MiniMax-AI/MiniMax-MCP-JS",
    defaultPrompts: [
      "用 MiniMax 把这段产品发布脚本合成为自然播音风格的中文配音",
      "根据这份分镜文案用 MiniMax 生成一张主视觉封面图",
    ],
    installSpec: {
      kind: "mcp_stdio",
      command: "npx",
      args: ["-y", "minimax-mcp-js"],
      envKeys: ["MINIMAX_API_KEY", "MINIMAX_API_HOST"],
      serverName: "MiniMax 多模态",
    },
    featured: true,
    benchmarkAligned: true,
    domesticPriority: 5,
  },
];
