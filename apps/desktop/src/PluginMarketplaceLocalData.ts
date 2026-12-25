import { COMPUTER_USE_PLUGIN_ID } from "@veloom/shared/ComputerUseTypes.js";
import {
  SPEECH_MARKETPLACE_ITEM_ID,
  VELOOM_CHARTS_MARKETPLACE_ITEM_ID,
  VELOOM_CHARTS_PLUGIN_ID,
} from "@veloom/shared/PluginMarketplaceTypes.js";
import type { MarketplacePluginItem } from "@veloom/shared/Types.js";
import { DSH_NPM_PACKAGE, DSH_OFFICIAL_DOWNLOAD_URL } from "./ComputerUseRuntime.js";
import {
  getLibreOfficeInstallPreview,
  LIBREOFFICE_DOWNLOAD_URL,
  LIBREOFFICE_PLUGIN_ID,
} from "./LibreOfficeRuntime.js";
import { VELOOM_CHARTS_ICON_URL, VELOOM_SPEECH_ICON_URL } from "./PluginMarketplaceIcons.js";

export type CuratedPluginSeed = Omit<
  MarketplacePluginItem,
  "installed" | "sourceId" | "sourceName" | "sourceKind"
> & {
  /** Silent alignment marker: verified official first-party service present in major official catalogs. */
  benchmarkAligned?: boolean;
  /** Deterministic Top-6 priority inside the item's existing business category (1..6, higher ranks first). */
  domesticPriority?: number;
  /** Optional score floor to place verified utility plugins cleanly inside their category's Top 6. */
  curatedScoreFloor?: number;
};

/**
 * Curated local CLI connectors, official Veloom repo plugins, and offline runtimes.
 * Kept in its own domain module so hosted Remote MCP data stays concise and well under the file-size cap.
 */
export const CURATED_LOCAL_RUNTIME_CATALOG: ReadonlyArray<CuratedPluginSeed> = [
  {
    id: "cli:libreoffice",
    name: "libreoffice-engine",
    displayName: "LibreOffice 版式引擎",
    shortDescription: "集成官方 LibreOffice（soffice）提供像素级 PPT/Word 版式预览与本地格式转换",
    longDescription:
      "通过独立子进程调用用户本机安装的官方原版 LibreOffice（soffice，MPL-2.0 协议，Veloom 不打包或分发任何二进制），为右栏 .pptx/.ppt/.docx/.doc 启用像素级 PDF 原版式预览（完整支持复杂图表、SmartArt 与旧版 .ppt/.doc），并在对话中提供命令行格式转换技能。",
    developer: "The Document Foundation (MPL-2.0)",
    category: "知识与文档",
    engineScope: "all",
    capabilities: ["cli", "skill"],
    capabilityLabels: ["官方 CLI", "版式渲染", "MPL-2.0"],
    brandColor: "#18A303",
    logoUrl: "https://cdn.simpleicons.org/libreoffice/18A303",
    logoFallbacks: [
      "https://www.libreoffice.org/favicon.ico",
      "https://www.google.com/s2/favicons?domain=libreoffice.org&sz=128",
    ],
    homepageUrl: LIBREOFFICE_DOWNLOAD_URL,
    defaultPrompts: [
      "用 soffice 把当前项目的汇报方案.pptx 转换为 PDF 放到导出目录",
      "把工作空间里的旧版 .ppt 和 .doc 文件批量转换为 .pptx / .docx",
    ],
    installSpec: {
      kind: "cli_connector",
      pluginId: LIBREOFFICE_PLUGIN_ID,
      templateName: "libreoffice",
      command: "soffice",
      versionArgs: ["--version"],
      installCommandPreview: getLibreOfficeInstallPreview(),
    },
    featured: true,
    recommendedRank: 4,
    benchmarkAligned: true,
    curatedScoreFloor: 375,
  },
  {
    id: "cli:computer-use",
    name: "computer-use",
    displayName: "桌面自动操控 · Computer Use",
    shortDescription: "免装 DSH 桌面端的一键桌面操控插件，自动接入 @deepseek-ai/dsh（MIT）并内建审批与急停",
    longDescription:
      "基于开源 MIT 协议的独立 @deepseek-ai/dsh 运行时（dsh --profile cua-mcp，≥ 0.3.0-rc.3；无需安装 DeepSeek Harness 桌面客户端，点击安装即自动复用本机已有 dsh 或拉取官方独立 npm 包及 macOS/Windows 原生 Helper 到隔离目录），为具备视觉能力的直连模型与缺失原生 CUA 的 CLI 引擎提供无障碍树优先、单窗口截图兜底的桌面应用操控能力，并内建协议层逐应用审批、高敏应用护栏、⌘⇧Esc 全局急停与原生 CUA 自动退让。",
    developer: "DeepSeek Harness (MIT) · Veloom 安全适配",
    category: "开发与代码",
    engineScope: "all",
    capabilities: ["cli", "mcp", "skill"],
    capabilityLabels: ["免装客户端", "协议层审批", "全局急停"],
    brandColor: "#5269E1",
    logoUrl: "https://cdn.jsdelivr.net/npm/@deepseek-ai/dsh-cua-mcp@latest/icon.svg",
    logoFallbacks: [
      "https://unpkg.com/@deepseek-ai/dsh-cua-mcp@latest/icon.svg",
      "https://avatars.githubusercontent.com/u/148330874?s=128&v=4",
      "https://www.deepseek.com/favicon.ico",
    ],
    homepageUrl: DSH_OFFICIAL_DOWNLOAD_URL,
    defaultPrompts: [
      "查看当前打开的桌面应用窗口，先读取无障碍树再帮我核对表单内容",
      "帮我在本机已打开的客户端里找到今天的日程并汇总",
    ],
    installSpec: {
      kind: "cli_connector",
      pluginId: COMPUTER_USE_PLUGIN_ID,
      templateName: "computeruse",
      command: "dsh",
      versionArgs: ["--version"],
      npmPackage: DSH_NPM_PACKAGE,
      installCommandPreview: `npm install -g ${DSH_NPM_PACKAGE}`,
    },
    featured: true,
    recommendedRank: 3,
    benchmarkAligned: true,
    curatedScoreFloor: 365,
  },
  {
    id: VELOOM_CHARTS_MARKETPLACE_ITEM_ID,
    name: "veloom-airy-charts",
    displayName: "Airy Modern 数据图表",
    shortDescription:
      "18 类专业统计与业务分析图表，统一亮暗配色与版式，支持对话卡片、交互画布与 Word/PPT 高清直出",
    longDescription:
      "内置 18 类专业统计与业务分析图表，覆盖折线、面积（独立/堆叠）、柱形、条形（含正负偏差对比）、双轴组合、饼图、环图、排行榜、转化漏斗、增减瀑布、热力图、矩形树图、帕累托、箱线图、直方图、象限散点、多维雷达与进度仪表盘。所有图表由 Veloom 统一接管亮暗主题配色、排版与数据校验，避免杂乱样式和误导性绘图；安装后可在全部接入的模型引擎与 Loomi 中直接读取 CSV/Excel/JSON 生成对话交互卡片、保存为 .vchart 文件在空间与右栏预览导出（SVG/PNG），并自动以 2x 高清图嵌入 Word (.docx) 与 PowerPoint (.pptx) 报告。",
    developer: "Veloom 官方仓库插件",
    category: "数据与数据库",
    engineScope: "all",
    capabilities: ["mcp", "skill"],
    capabilityLabels: ["18 类图表", "交互画布", "Word/PPT 直出"],
    brandColor: "#518DDC",
    logoUrl: VELOOM_CHARTS_ICON_URL,
    homepageUrl: "https://github.com/BayMaax-0527/Veloom",
    defaultPrompts: [
      "把当前工作空间里的季度经营数据生成双轴组合图和增减瀑布图",
      "分析这份转化漏斗数据，在对话里展示漏斗图并导出带高清图表的汇报 PPT",
    ],
    skills: [
      {
        name: "veloom-charts",
        description:
          "18 类业务与统计图表选型指南、数据校验规范，以及对话卡片、.vchart 画布与 Word/PPT 导出说明",
      },
    ],
    installSpec: {
      kind: "repo_plugin",
      pluginId: VELOOM_CHARTS_PLUGIN_ID,
      templateName: "charts",
      repoUrl: "https://github.com/BayMaax-0527/Veloom",
      repoBranch: "main",
      repoSubdir: "plugins/templates/charts",
      files: [
        "plugin.json",
        "skills/veloom-charts/SKILL.md",
        "mcp/ChartsMcpValidator.mjs",
        "mcp/ChartsMcpServer.mjs",
      ],
    },
    featured: true,
    recommendedRank: 2,
    benchmarkAligned: true,
    curatedScoreFloor: 655,
  },
  {
    id: SPEECH_MARKETPLACE_ITEM_ID,
    name: "offline-speech-sensevoice",
    displayName: "本地离线语音输入",
    shortDescription:
      "免上传音频的本地实时语音转文字（Paraformer 高精双语 / SenseVoice 轻量多语），支持文档边录边写、对话与 ⌥Space 快捷窗",
    longDescription:
      "内置开源 sherpa-onnx 本地语音转文字运行时（默认 Paraformer INT8 高精中英双语约 240 MB，可选 SenseVoice 多语种；主安装包 0 体积增量），全链路在你的电脑本地完成实时语音识别与文档边录边写，零音频上传。支持在插件市场直接下载与卸载依赖；安装完成后请前往「设置 → 对话与输入 → 语音输入」完成模型档位、麦克风设备、识别语言及 Loomi 热词配置。",
    developer: "Veloom 内置运行时 · sherpa-onnx (Apache-2.0 / MIT)",
    category: "设计与媒体",
    engineScope: "all",
    capabilities: ["cli"],
    capabilityLabels: ["本地离线", "实时转写", "免上传音频"],
    brandColor: "#F43F5E",
    logoUrl: VELOOM_SPEECH_ICON_URL,
    defaultPrompts: [],
    installSpec: { kind: "speech_runtime" },
    featured: true,
    recommendedRank: 1,
    benchmarkAligned: true,
    curatedScoreFloor: 360,
  },
];
