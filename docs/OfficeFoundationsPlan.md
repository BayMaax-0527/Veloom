# Veloom 通用办公基础能力补齐实施方案（六波次批量执行蓝图）

> **状态更新（2026-12-31）**：本方案 Waves 1–6 已全部落地并合入 `main`。其中，独立 `.eml` 文件预览（`EmlDocumentReader.ts`）与手选两份文件的 `DocumentComparePanel.tsx` 随后按 [TODO.md](TODO.md) 主动退役收口，邮件改由内置邮箱连接器处理，Office 待审修订对照整合至 `RightChangesTab.tsx`（`DocumentCompareEngine.ts` 保留用于 Office 草稿 Diff）。

> **版本**：v1.0 · **日期**：2026-12-30 · **执行目标**：面向 Antigravity 逐波次独立分支实现与全门禁验收  
> **关联文档**：[架构与安全总纲](architecture.md) · [开发待办清单](TODO.md) · [核心通用底座能力增强方案](CoreCapabilitiesPlan.md) · [前端工程约定](FrontendConventions.md) · [工程铁则](../AGENTS.md)

---

## 一、总体原则与前置防踩坑清单（执行前必读）

### 1.1 产品边界与防膨胀红线

本方案聚焦知识工作者**每天真实高频发生、现有底座仅差「最后一厘米」**的 6 项通用办公基础能力（含已立项的 `VEL-DEEP-05` 轻量看图缩放批注与发前隐私打码）。所有波次严格遵守：

1. **薄本体、零业务套路、零重型第三方依赖**：复用仓库已安装的 `mdast`、`exceljs`、`diff`、`jszip`、`zip-stream`、`pdf-lib` 与原生 Canvas / SVG / 系统工具，不引入臃肿画板库或 GPL/AGPL 传染依赖，严控 `npm run check:bundle` 体积预算。
2. **绝不抢系统全局工具职责**：图片批注弹层**不注册系统全局截屏快捷键、不触发或申请系统屏幕录制权限**，仅负责应用内看图指代追问与发前脱敏。
3. **主对话与 Loomi 全互通**：凡涉及输入框附件栏、图片预览弹层与回复复制的能力，主窗口常规对话、Loomi 主视图与 `⌥Space` 小窗通过共享组件一次性打通。

### 1.2 现有高行数文件预警与强制拆分策略（防触发 950 行铁则）

[CheckIronRules.ts](../scripts/CheckIronRules.ts) 强制要求所有代码文件（`.ts` / `.tsx` / `.css` 等）**单文件严格 ≤ 950 行**，文件名严格 **PascalCase 禁用 `-`**，且 `AUDITED_IRON_RULE_3_EXEMPT_FILES` 对 `iron-rule-3-allow` 注释实行白名单锁定。实施前已实测以下关联文件接近上限，**严禁直接往这些文件硬塞实现逻辑**，必须采用「外部新建内聚 PascalCase 子模块 + 原文件薄挂载（必要时顺手抽离原文件局部子组件降行）」策略：

| 关联现有文件 | 实测行数 | 强制拆分与接入约束 |
| --- | --- | --- |
| [SpaceViewEditorStage.tsx](../packages/ui/src/components/SpaceViewEditorStage.tsx) | ~944 行 | **距上限仅余 6 行**！新增 `.zip` / `.eml` / `.xls` 分支前，先将只读二进制占位区或子舞台分发抽离至独立 `SpaceExtraFormatStage.tsx`，把主文件压回 860 行以内 |
| [PdfPreview.tsx](../packages/ui/src/components/PdfPreview.tsx) | ~922 行 | 多页缩略图选择逻辑全部放入 [PdfPageThumbRail.tsx](../packages/ui/src/components/PdfPageThumbRail.tsx)（~635 行）与独立辅助模块，不在 `PdfPreview.tsx` 内堆叠状态 |
| [WordDocPreview.tsx](../packages/ui/src/components/WordDocPreview.tsx) | ~915 行 | 仅调整浮条 `onAskAi` 的结构化引用回调签名，不增加新渲染块 |
| [WorkspaceFileTree.tsx](../packages/ui/src/components/WorkspaceFileTree.tsx) | ~908 行 | 多选批量合件/打包逻辑与菜单项全部放入新建 `WorkspaceBatchPackMenu.tsx`，主文件仅做 5 行以内的薄挂载 |
| [MessageTimelineItems.tsx](../packages/ui/src/components/MessageTimelineItems.tsx) | ~871 行 | 富格式复制逻辑封装在独立 `RichClipboardCopy.ts`，不膨胀原组件 |
| [SpreadsheetPreview.tsx](../packages/ui/src/components/SpreadsheetPreview.tsx) | ~864 行 | 选区浮动条发送改动在 [SpreadsheetFooter.tsx](../packages/ui/src/components/SpreadsheetFooter.tsx)（~466 行）完成 |
| [ChatAttachments.tsx](../packages/ui/src/components/ChatAttachments.tsx) | ~845 行 | 将原 `AttachmentImageLightbox` 抽离并升级为独立模块群 `ImageAnnotateLightbox.tsx` + `ImageAnnotateStage.tsx` + `ImageAnnotateRaster.ts` |
| [RightChangesTab.tsx](../packages/ui/src/components/RightChangesTab.tsx) | ~806 行 | 双文档对比界面完整放入新建 `DocumentComparePanel.tsx`，`RightChangesTab.tsx` 仅在 `ViewFilterStrip` 增加并列 Tab 分支 |
| [IpcSchemas.ts](../apps/desktop/src/IpcSchemas.ts) / [Preload.ts](../apps/desktop/src/Preload.ts) | 高行数敏感 | 新增 Zod IPC Schema 统一放入新建 `apps/desktop/src/IpcOfficeFoundationsSchemas.ts` 再重导出；任何临时目录清理**一律调用 [SafeTrash.ts](../packages/shared/src/SafeTrash.ts) 的 `moveToSystemTrash`**，严禁使用 `fs.rm` / `unlink` 或擅自添加未受审的 `iron-rule-3-allow` 注释 |

---

## 二、六波次实施总览与推荐顺序

建议按 **Wave 1 → Wave 6** 逐波独立建分支（或分两批合入），每波均可独立构建、独立回归验收：

| 波次 | 任务代号 | 核心交付能力 | 关键新增模块（PascalCase） | 风险与体量 |
| --- | --- | --- | --- | --- |
| **Wave 1** | `VEL-OFFICE-CLIPBOARD` | AI 回复双通道富格式复制（直贴微信/飞书/Word/邮件不露星号竖线）+ 对话表格一键复制进 Excel / 导出 `.xlsx` | `RichClipboardCopy.ts`、`MarkdownTableActions.tsx`、`ChatTableExportXlsx.ts` | 极小 · P0 |
| **Wave 2** | `VEL-DEEP-05` | 应用内轻量看图缩放批注（隐式克隆 + 框选/箭头/`①②③`/文字 + 一键带批注追问）与输入框发前打码/裁剪 + 本地路径断联防漏 | `ImageAnnotateLightbox.tsx`、`ImageAnnotateCanvas.tsx`、`ImageAnnotateRaster.ts`、`ImageAnnotate.module.css` | 中 · P1 |
| **Wave 3** | `VEL-OFFICE-SCOPED-REF` | 全预览器局部区域引用芯片化大一统（修复右栏导图丢 `nodeIds`、左缘「发给 AI」感知选区、Excel/PDF/Word/PPT 选区芯片化 + 缩略图多页选区） | `ScopedAttachmentHelpers.ts`（扩展 [CoreTypes.ts](../packages/shared/src/CoreTypes.ts) `PromptAttachment`） | 小 · P1 |
| **Wave 4** | `VEL-OFFICE-FORMATS` | 四大真实办公收件盲区格式直通（真假 `.xls` 魔数双路解析 + `.ppt` 转读、手机 `.heic` 视觉转码、`.zip` 免解压目录透视、`.eml` 邮件与内嵌附件只读预览） | `LegacyXlsReader.ts`、`HeicImageIntake.ts`、`ArchivePreviewStage.tsx`、`EmlDocumentReader.ts`、`SpaceExtraFormatStage.tsx` | 中 · P1 |
| **Wave 5** | `VEL-OFFICE-COMPARE` | 非 Git 任意双文档确定性对比（`.docx` / `.pdf` / `.xlsx` / `.csv` / `.md` 零 Token 段落与单元格级 Diff + 一键交 AI 评估风险） | `DocumentCompareEngine.ts`、`DocumentComparePanel.tsx`、`DocumentCompare.module.css` | 中 · P1 |
| **Wave 6** | `VEL-OFFICE-BATCH-PACK` | 空间文件树多选零 Token 快捷合件与打包（发票图片+PDF 按序拼合单份 A4 PDF；多选文件流式打干净 `.zip` 过滤系统杂项） | `WorkspaceBatchPackOps.ts`、`WorkspaceBatchPackMenu.tsx` | 小 · P2 |

---

## 三、分波次详细技术规范与验收标准

### 3.1 Wave 1：`VEL-OFFICE-CLIPBOARD` · 富格式双通道复制与对话表格直贴 Excel

#### 1. 问题根因
- 输入侧已支持将外部富文本转为 Markdown 粘贴，但输出侧 [MessageTimeline.tsx](../packages/ui/src/components/MessageTimeline.tsx)、[LoomiCards.tsx](../packages/ui/src/components/LoomiCards.tsx) 与 [RightAgentWorkCards.tsx](../packages/ui/src/components/RightAgentWorkCards.tsx) 仅调用 `navigator.clipboard.writeText(rawMarkdown)`，导致粘贴至微信、飞书文档、钉钉、Word、Outlook 时裸露 `**`、`###` 与 `| --- |` 源码。
- [MarkdownView.tsx](../packages/ui/src/components/MarkdownView.tsx) 中的 `.md-table-wrap` 缺少表格级快捷复制与导出控件。

#### 2. 实现规格
- **新建 `packages/ui/src/components/markdown/RichClipboardCopy.ts`**：
  - 基于现有 `parseRichMarkdownAst`（`mdast`）将 Markdown 渲染为**内联样式纯净 HTML**（仅允许白名单标签 `p, h1-h6, strong, em, del, code, pre, blockquote, ul, ol, li, table, thead, tbody, tr, th, td, a, hr, br`，`table/th/td` 附实线细边框与内边距，严格转义一切原始 HTML 节点防止 XSS，链接仅保留 `https?:` / `mailto:`）+ **清洗版可读纯文本 `text/plain`**。
  - 提供 `copyRichMarkdownToClipboard(markdown: string, mode?: "rich" | "raw")`：`"rich"` 模式下优先调用 `navigator.clipboard.write([new ClipboardItem({ "text/html": htmlBlob, "text/plain": plainBlob })])`，API 不可用或抛错时优雅降级 `writeText(plain)`；`"raw"` 模式直接写入原始 Markdown 源码。
  - 在消息气泡与 Loomi 卡片复制按钮交互上：单击直接执行**富格式复制**（满足 95% 办公转贴场景），在气泡更多菜单或复制下拉提供「复制原始 Markdown」。
- **新建 `packages/ui/src/components/markdown/MarkdownTableActions.tsx` + 后端导出 `apps/desktop/src/ChatTableExportXlsx.ts`**：
  - 在 [MarkdownView.tsx](../packages/ui/src/components/MarkdownView.tsx) 非流式（已完成闭合）且 `!ctx.passive` 的 `table` 块右上角挂载轻量悬浮工具胶囊（对齐代码块复制按钮视觉语言，使用三层 `--vl-*` Token）：
    1. **「复制表格」**：同时向剪贴板写入标准 **TSV（`\t` 分隔列、单元格内换行安全转义）** 作为 `text/plain` 以及 `<table>` 作为 `text/html`，确保直贴 Excel、Numbers、飞书表格时行列 100% 精准入格；
    2. **「导出 .xlsx」**：经新增实名 IPC `veloom:files:exportMarkdownTableXlsx` 调用主进程 `exceljs` 生成带表头加粗、首行冻结与自适应列宽的 `.xlsx`，通过原生保存对话框或 [CoreExportFiles.ts](../apps/desktop/src/CoreExportFiles.ts) 独占落盘并登记 [CoreExportOrigins.ts](../apps/desktop/src/CoreExportOrigins.ts) 防回流。

#### 3. 验收标准
- 包含标题、加粗、嵌套列表、代码块与表格的回复复制后粘贴至 Word / 飞书 / 邮件编辑器，排版层级与表格边框完整且无裸露 Markdown 符号；「复制原始 Markdown」仍原样保留源码。
- 对话内表格点击「复制表格」可直接对齐贴入 Excel 单元格；点击「导出 .xlsx」生成的表格用 Excel / 右栏 `SpreadsheetPreview` 打开无乱码、同名不静默覆盖。

---

### 3.2 Wave 2：`VEL-DEEP-05` · 应用内轻量看图缩放批注与发前隐私打码弹层

#### 1. 定位与职责边界
- **严守非截屏软件边界**：不监听全局截屏热键、不调用桌面截屏 API、不申请系统录屏权限；0 KB 新增第三方 npm 依赖。
- 将 [ChatAttachments.tsx](../packages/ui/src/components/ChatAttachments.tsx) 内原有的极简 `AttachmentImageLightbox` 抽离升级为统一的 `ImageAnnotateLightbox.tsx`，同时覆盖：
  1. **对话内看图入口**（[SafeMediaPreview.tsx](../packages/ui/src/components/SafeMediaPreview.tsx) 中的 `ConversationImageCard`、`ToolImagesGrid` 及历史用户消息附图）；
  2. **输入框待发图片入口**（主对话 `Composer` 与 Loomi `LoomiComposer` 共用的 `ComposerAttachmentRail` 缩略图）。

#### 2. 双模式交互规格
- **共用缩放平移舞台（复用/对齐 [ImageZoomStage.tsx](../packages/ui/src/components/ImageZoomStage.tsx) 交互手感）**：
  - 支持触控板双指/滚轮无级缩放（`0.25x – 4x`）、空格或抓手拖拽平移、一键「适应窗口 / 100%」。
  - 矢量批注层（SVG Overlay）与底图严格共坐标系缩放，保证任何缩放倍率下框选与箭头落点零偏移。
- **模式 A：对话内看图（「指哪改哪」隐式派生追问模式）**：
  - 打开默认处于清爽查看态；底部悬浮紧凑胶囊工具条，严格收敛为 **4 个指代工具 + 4 色语义画笔（红/琥珀/蓝/白黑高对比） + 撤销（`⌘Z`）/ 清空**：
    1. **框选（`Rect`）**
    2. **箭头（`Arrow`）**
    3. **序号标点（`StepPin`：单击依次落点 `① ② ③ ...`，最适合配合输入框写“把 ① 移到右侧，② 换深色”）**
    4. **文字批注（`Text`，注意 IME 中文输入法 `isImeComposing` 守卫，回车不误关弹层）**
  - **落笔隐式克隆**：只要用户画下第一笔，仅在前端离屏内存中派生副本，**绝不修改历史消息原图或工作区原文件**；右下角立即激活主操作胶囊 **「带批注追问」**（辅以次级「复制图片」）。点击「带批注追问」后压平生成新 `PromptAttachment`（`kind: "image"`）推入当前活跃输入框附件栏、关闭弹层并自动聚焦输入框。
- **模式 B：输入框待发图片点击展开（「发前脱敏 + 降噪」编辑模式）**：
  - 在模式 A 的缩放与 4 项指代批注工具基础上，**额外解锁 2 项发前专属工具**：
    5. **隐私打码（`Redact`）**：支持拖拽矩形或涂抹条带，提供**大颗粒均值像素马赛克（块尺寸按原图短边自适应 ≥ 16px）**与**纯色黑/白遮盖块**两档（**严禁使用可被反卷积还原的浅高斯模糊**）；
    6. **极简裁剪（`Crop`）**：拖拽四边裁除全屏截图多余背景，节省多模态 Token 并聚焦主体。
  - **草稿期二次编辑与发送即焚**：当前消息尚未发送前，仅在组件内存 `WeakMap` / 会话态草稿内存中暂存原图与矢量操作栈以便用户再次点开微调；**一旦消息点击发送、移除该附件或切换/关闭会话，立即释放未打码原图内存引用**，确保落入 SQLite `messages` 表与发往模型侧的仅有压平后的脱敏字节。

#### 3. 像素烤死（Burn-in）与本地磁盘路径断联安全铁律（关键安全红线）
- **离屏物理分辨率压平与 EXIF 剥离（`ImageAnnotateRaster.ts`）**：
  - 点击完成/追问时，在离屏 `<canvas>` 按裁剪后原图真实物理像素将底图 → 打码层（直接在像素 ImageData 上覆写块均值/纯色）→ 矢量批注层一次性光栅化导出为扁平 `image/png`（若超 [ChatAttachments.ts](../apps/desktop/src/ChatAttachments.ts) 的 `MAX_CHAT_IMAGE_BYTES = 15 MB` 则自动按比例无损收紧尺寸或导出高质量 JPEG/WebP 并校验体积），天然剥离原图可能携带的全部 EXIF / GPS / 设备序列号元数据。
- **本地拖入图片修改后的路径与授权强制断联**：
  - 当图片附件原本由本地磁盘拖入或文件选择器选入时（带有 `att.path` 与 `att.relativePath`，且主进程 `inspectHostPathsForChat` 将该路径加入了会话 `authorizedLocalPaths`）：**一旦用户在输入框弹层内对该图执行了任何打码、裁剪或批注保存，前端更新 `dataBase64` 的同时必须强制将该 `PromptAttachment` 的 `path`、`relativePath`、`documentRef` 与 `fileIdentity` 置为 `undefined`（转为纯内存脱敏图像附件，且绝不回写覆盖用户磁盘上的原文件）**，并通知主进程撤销本次拖入为该单文件新增的临时外部路径授权（若无同路径其他未脱敏文件附件在使用），**彻底杜绝本地 ACP CLI 引擎（如 Codex、Gemini CLI 等）绕过脱敏 `dataBase64` 直接按原磁盘路径读取未打码原图**！

#### 4. 验收标准
- 对话内点击 AI 生成图或工具截图，落笔标出 `①`、框选与箭头后点「带批注追问」，原消息图片毫发无损，新批注图自动进入输入框；
- 本地拖入一张含敏感文字的测试图片到输入框，点开打码保存后，核对最终生成的 `PromptAttachment`：`path === undefined`、`relativePath === undefined`，且在离屏像素采样中打码区域原始像素已不可逆抹除、EXIF 已清空；
- 全部新增 UI 样式通过 `CheckVisualRules.ts`（亮/暗双主题 WCAG AA 对比度达标，仅画板画笔预设语义色使用受控常量，界面控件零裸 `#hex`）。

---

### 3.3 Wave 3：`VEL-OFFICE-SCOPED-REF` · 全预览器「局部区域引用」统一芯片化收口

#### 1. 问题根因
- 思维导图（多节点/子树 `selected: string[]`）、表格（矩形区域 `B4:F18`）、PDF（划词与 `BoxSelect` 框选）、Word（段落/表格划词）与 PPT（文本块/单页）虽已有画布选区浮条，但在右栏 [DocumentPreviewStage.tsx](../packages/ui/src/components/DocumentPreviewStage.tsx) 中导图回调丢弃了 `nodeIds`；左缘及独立脱窗 [RightWorkbenchSendToAiPill.tsx](../packages/ui/src/components/RightWorkbenchSendToAiPill.tsx) 点击时永远只发整份文件；且表格/PDF/Word/PPT 浮条直接把大段摘录文本拼进 `textarea`，污染用户输入并受限于硬截断。

#### 2. 实现规格
- **扩展结构化局部范围协议（[CoreTypes.ts](../packages/shared/src/CoreTypes.ts) & `ScopedAttachmentHelpers.ts`）**：
  - 在 `PromptAttachment` 新增可选字段：
    ```ts
    docScope?: {
      kind: "pdf" | "word" | "ppt" | "spreadsheet" | "text";
      startPage?: number;
      endPage?: number;
      sheet?: string;
      range?: string;
      startParagraph?: number;
      endParagraph?: number;
      startLine?: number;
      endLine?: number;
      regionRect?: import("./OfficeTypes.js").PdfRegionRect;
      label: string; // 如 "第 12–15 页" / "Q4明细!B4:F18" / "第 8 段"
    };
    ```
  - 后端 [ChatAttachments.ts](../apps/desktop/src/ChatAttachments.ts) `formatFileAttachmentPromptRef` 与 `DocumentPromptCompiler.ts` 读取 `att.docScope` 时，直接映射为 [DocumentReader.ts](../packages/shared/src/DocumentReader.ts) `readStructuredDocument` 原生已支持的 `startPage/endPage`、`sheet/range`、`startParagraph/endParagraph`、`startLine/endLine`（若是 PDF `regionRect` 视觉框选则同步裁剪对应页局部视觉图附上），并在附件卡片副标题（`attachmentMetaText`）清晰展示局部范围徽章（如 `PDF · 第 14 页`、`XLSX · Sheet1!B4:F18`）。
- **打通右栏、空间与独立脱窗的一致性交互**：
  - 修复 [DocumentPreviewStage.tsx](../packages/ui/src/components/DocumentPreviewStage.tsx) 中 `MindMapCanvas` 的 `onSendSelectionToAi` 绑定，完整保留 `nodeIds` 生成导图分支附件卡；
  - 将 [SpreadsheetFooter.tsx](../packages/ui/src/components/SpreadsheetFooter.tsx)、[PdfPreviewBars.tsx](../packages/ui/src/components/PdfPreviewBars.tsx)、[WordDocPreview.tsx](../packages/ui/src/components/WordDocPreview.tsx) 与 [PptPreviewStage.tsx](../packages/ui/src/components/PptPreviewStage.tsx) 浮条上的「问 AI / 在此提问」统一升级为附加带 `docScope` 的结构化局部文件芯片（不往 `textarea` 乱塞固定模板长文，保留用户已敲文字并聚焦输入框）；
  - 升级 [RightWorkbenchSendToAiPill.tsx](../packages/ui/src/components/RightWorkbenchSendToAiPill.tsx)：当当前活跃预览 Tab 存在有效局部选区（导图选中节点、表格框选区、PDF/Word/PPT 锚点）时，主按钮默认发送该**局部选区芯片**（Tooltip 动态提示“发送所选区域给 AI”），展开下拉菜单可显式选择「发送当前选区」或「发送整份文件」；
  - 在 [PdfPageThumbRail.tsx](../packages/ui/src/components/PdfPageThumbRail.tsx) 与 [PptSlideThumbRail.tsx](../packages/ui/src/components/PptSlideThumbRail.tsx) 增加 `Shift / ⌘` 多选缩略图高亮与顶部轻量条「引用所选 N 页追问」（连续区间直接填 `startPage..endPage`）。

#### 3. 验收标准
- 在右栏、空间和独立脱窗分别对导图框选多节点、表格框选 `B4:F18`、PDF 划选/框选及缩略图多选页点击发送，均在输入框生成干净的带范围徽章附件卡，`textarea` 原有草稿零污染，主进程编译出的 Prompt 精准命中 `DocumentReader.ts` 对应范围。

---

### 3.4 Wave 4：`VEL-OFFICE-FORMATS` · 四大真实收件盲区格式直通（`.xls` / `.heic` / `.zip` / `.eml`）

#### 1. 问题根因
- [AttachmentTypes.ts](../packages/shared/src/AttachmentTypes.ts) 与 [DocumentReader.ts](../packages/shared/src/DocumentReader.ts) 未将 `.xls` 纳入可读表格，掉入 `readText` 二进制乱码；[ChatAttachments.ts](../apps/desktop/src/ChatAttachments.ts) 未识别 iPhone `.heic` 视觉图；[SpaceViewEditorStage.tsx](../packages/ui/src/components/SpaceViewEditorStage.tsx) 打开 `.zip` 与 `.eml` 直接报不支持二进制预览。

#### 2. 实现规格（先从 `SpaceViewEditorStage.tsx` 抽离 `SpaceExtraFormatStage.tsx` 降行！）
- **真假 `.xls` 魔数双路解析 + 旧版 `.ppt` 转读（`packages/shared/src/LegacyXlsReader.ts`）**：
  - 读取文件头部字节嗅探真实格式：
    1. **伪装成 `.xls` 的文本导出表**（国内银行/税务/OA 极常见）：若头部匹配 HTML `<table` / `<!doctype html`、SpreadsheetML 2003 XML（`<Workbook` / `<?mso-application`）或分隔符文本，直接纯 TS 流式解析为行列网格（复用 [DocumentSpreadsheet.ts](../packages/shared/src/DocumentSpreadsheet.ts) 的 UTF-8 / `gb18030` 自动编码回退）；
    2. **真实 OLE2 Compound Binary `.xls`（魔数 `D0 CF 11 E0 A1 B1 1A E1`）与旧版 `.ppt`**：优先走纯 TS 轻量只读 BIFF8 工作表单元格提取（仅提取 Workbook 流中的 SST 共享字符串、数值、日期与 RK 记录，零外部风险包），遇到加密或罕见记录以及旧版 `.ppt` 时，自动复用 [DocumentOffice.ts](../packages/shared/src/DocumentOffice.ts) 既有的无头 LibreOffice `soffice --headless --convert-to xlsx/pptx` 隔离临时目录转读（临时目录通过 `moveToSystemTrash` 清理），前端只读复用 `SpreadsheetPreview` / `PptPreviewStage` 渲染。
- **手机 `.heic` / `.heif` 视觉无感入栈（`apps/desktop/src/HeicImageIntake.ts`）**：
  - 在 `ChatAttachments.ts` 与空间图片预览 `readImageDataUrl` 中支持 `.heic` / `.heif`（校验 ISO BMFF `ftypheic` / `ftypheix` / `ftypmif1` 魔数）：macOS 下调用系统原生 `/usr/bin/sips -s format jpeg -s formatOptions 88` 在独立临时文件转码为标准 JPEG 字节后读入内存（立即用 `moveToSystemTrash` 清理临时文件）；非 macOS 尝试 `nativeImage` / 便携 Python Pillow 回退，不可用时给出清晰人话提示。转码后完全打通视觉模型识图与 Wave 2 批注打码。
- **`.zip` 免解压安全目录透视（`packages/ui/src/components/ArchivePreviewStage.tsx`）**：
  - 复用 [SafeArchiveExtract.ts](../apps/desktop/src/SafeArchiveExtract.ts) 的 Zip Bomb 压缩比、总字节上限、条目数上限与路径穿越/软链接拦截，主进程提供只读 `inspectZipEntries`（返回树状路径、未压缩大小、修改时间，不落盘解压）与受控 `extractZipToSubfolder`（解压至工作区同级不重名新建子目录）。
  - 空间与右栏点击 `.zip` 直接展示清爽文件树列表与总大小，支持一键「安全解压到当前目录」或将 `.zip` 拖入对话时自动向 AI 注入包内文件结构清单。
- **`.eml` 转发邮件原件安全阅读器（`packages/shared/src/EmlDocumentReader.ts` + 前端只读视图）**：
  - 纯 TS 解析 RFC 5322 标准 `.eml`（复用 [MailClient.ts](../apps/desktop/src/MailClient.ts) 的 MIME boundary、`=?charset?B/Q?...=` 信头解码、Base64 / Quoted-Printable 及 `gb18030` 正文解码能力），提取 `From / To / Cc / Date / Subject`、纯文本/净化 HTML 正文与内嵌附件元数据。
  - **隐私铁律**：预览 HTML 邮件正文时走离线零外网沙箱，**100% 拦截一切远程图片与外链追踪像素（Tracking Pixels）**；支持将 `.eml` 内嵌的 Office/PDF 附件一键安全另存到当前项目文件夹，也支持直接将 `.eml` 拖入对话供 AI 阅读分析。

#### 3. 验收标准
- 分别使用伪装 HTML 的 `.xls`、真实 OLE2 `.xls`、macOS 实拍 `.heic`、多层嵌套 `.zip`（含构造的路径穿越反例 `../evil`）与带中文附件的 `.eml` 进行单元测试与桌面预览回归，100% 正常解析预览，恶意压缩包与邮件追踪外链 100% 被拦截。

---

### 3.5 Wave 5：`VEL-OFFICE-COMPARE` · 非 Git 任意双文档确定性对比（合同/报价单红线核对）

#### 1. 问题根因
- [RightChangesTab.tsx](../packages/ui/src/components/RightChangesTab.tsx) 目前仅支持 `git` 与 AI `drafts`，普通办公用户在非 Git 文件夹下点开「变更」面板只会看到“当前目录不是 Git 仓库”；而把两份几十页的 Word/PDF/Excel 直接丢给大模型找差异既贵又容易漏检关键数字改动。

#### 2. 实现规格
- **后端零 Token 确定性对比引擎（`apps/desktop/src/DocumentCompareEngine.ts`）**：
  - 输入已授权路径 `basePath`（基准版 v1）与 `targetPath`（修订版 v2），复用 [DocumentReader.ts](../packages/shared/src/DocumentReader.ts) 抽取归一化结构，并调用仓库已有的 `diff`（`^9.0.0`）：
    1. **文档/合同类（`.docx` / `.doc` / `.pdf` / `.md` / `.txt`）**：按段落/页码锚点对齐执行段落级 Diff + 修改段内部词句级（`diffWordsWithSpace`）精细高亮，输出每个差异块的页码/段落号定位与统计（新增 N 处、删除 M 处、修改 K 处）；
    2. **表格/报价单类（`.xlsx` / `.xls` / `.csv` / `.tsv`）**：按工作表名对比新增/删除 Sheet，同 Sheet 内支持「按首列主键对齐」或「按行列坐标对齐」两种模式，精准列出每一个发生数值、文本或公式变动的单元格（如 `报价明细!D14: "120,000" → "135,000"`）。
- **前端并列对比面板（新建 `packages/ui/src/components/DocumentComparePanel.tsx`）**：
  - 在 [RightChangesTab.tsx](../packages/ui/src/components/RightChangesTab.tsx) 顶部 `ViewFilterStrip` 新增第 3 个子标签 **「文档对比」**；**当项目目录不是 Git 仓库且无待审 AI 草稿时，默认自动切入「文档对比」子标签**（彻底告别无意义的“不是 Git 仓库”占位提示）。
  - 支持在空间文件树右键任一文件点击「设为对比基准 / 与另一文件对比...」，或直接在面板内选择/拖入左（旧版）右（新版）两个文件、一键交换左右顺序、切换「仅看差异 / 上下文并排」。
  - 面板顶栏及左缘 `RightWorkbenchSendToAiPill` 注册 **「让 AI 审阅变更风险」** 动作：仅将宿主确定性算出的真实差异摘要与 Hunks 结构化送入当前对话，让 AI 专注解读商务/法务/财务影响。

#### 3. 验收标准
- 非 Git 普通办公目录打开右栏「变更」默认呈现清爽的双文档对比入口；对比两份修改了 3 处金额与 2 条免责条款的 `.docx` / `.xlsx` / `.pdf`，耗时在百毫秒级、零模型调用、差异点 100% 检出无遗漏，且可一键把差异块发进对话审阅。

---

### 3.6 Wave 6：`VEL-OFFICE-BATCH-PACK` · 空间文件树多选零 Token 快捷合件与干净打包

#### 1. 实现规格
- 为避免触碰 [WorkspaceFileTree.tsx](../packages/ui/src/components/WorkspaceFileTree.tsx)（~908 行）行数红线，将多选上下文菜单与 IPC 调用独立封装在 `packages/ui/src/components/WorkspaceBatchPackMenu.tsx`，后端实现置于 `apps/desktop/src/WorkspaceBatchPackOps.ts`：
  1. **多选「合并为一份 PDF...」**（当选中 ≥ 2 个文件且全部属于 `.pdf` 或受支持图片 `.png/.jpg/.jpeg/.webp/.heic` 时显示）：
     - 支持在确认小弹窗中拖拽微调先后顺序，主进程使用既有 `pdf-lib` 无损拷贝原 PDF 页面，并将图片按原比例自适应居中嵌入标准 A4 页面（保留适当页边距，不拉伸变形），通过 [CoreExportFiles.ts](../apps/desktop/src/CoreExportFiles.ts) 独占写入新 PDF（绝不覆盖原文件）并自动在右栏打开预览——专治出差报销多张电子发票 PDF + 手机截图贴票合件。
  2. **多选「打包为干净 .zip...」**（选中任意 ≥ 1 个文件或文件夹时显示）：
     - 主进程通过 `lstat` / `realpath` 校验所有选中项严格位于当前工作区内（跳过并警告外部越界软链接），使用已安装的 `zip-stream` 流式生成标准 `.zip`，**自动剔除 `.DS_Store`、`Thumbs.db`、`desktop.ini`、`.git/` 与内部隐藏 `.assets/` 杂项**，输出干净可直接外发的交付压缩包。

#### 2. 验收标准
- 在空间多选 2 份 PDF + 2 张图片（含 1 张 `.heic`）一键合并生成的 PDF 页序正确、图片清晰无拉伸；多选含 `.DS_Store` 的目录打包出的 `.zip` 内部零系统垃圾文件，重名自动编号避让不覆盖已有文件。

---

## 四、跨波次工程门禁与交付给 Antigravity 的执行指令

### 4.1 每波合并前强制执行的统一校验清单

1. **双语与视觉**：所有新增 UI 文案必须同步写入 `packages/shared/src/i18n/zh/*.ts` 与 `packages/shared/src/i18n/en/*.ts`（编译期键值与占位符强对齐）；所有样式使用 `*.module.css` 与三层 `--vl-*` 语义 Token，严禁组件级 `[data-theme]` 补丁、裸色值或新增中文启发式正则。
2. **契约与安全**：所有新增 IPC 通道必须同步登记 `IpcOfficeFoundationsSchemas.ts`（转入 [IpcSchemas.ts](../apps/desktop/src/IpcSchemas.ts)）、[IpcContract.ts](../packages/shared/src/IpcContract.ts)、[SecureIpc.ts](../apps/desktop/src/SecureIpc.ts)、[Preload.ts](../apps/desktop/src/Preload.ts) 与 [VeloomClient.ts](../packages/ui/src/services/VeloomClient.ts)；严禁触碰任何被封禁的厂商生态；所有临时文件与旧产物回收统一调用 `moveToSystemTrash`。
3. **全量自动化门禁（每波必跑全绿）**：
   ```bash
   npm run check:rules
   npm run check:supply-chain
   npm run format:check
   npm run lint
   npm run typecheck
   npm run build
   npm run check:bundle
   npm run test:ui
   npm run test:audit
   ```
   *(涉及主窗/弹层/右栏真实布局交互的波次同步补齐无头 Electron `test:e2e` 与亮暗 `visual:baseline` 校验，完成后更新 [TODO.md](TODO.md) 对应勾选状态。)*

### 4.2 可直接复制给 Antigravity 的批量启动提示词

> 请完整阅读 `docs/OfficeFoundationsPlan.md` 与 `AGENTS.md`，基于当前最新本地分支状态，按 **Wave 1 → Wave 6** 顺序逐波实现通用办公基础能力补齐方案（含 `VEL-DEEP-05` 轻量看图缩放批注与发前隐私打码）。注意严格遵守 `docs/OfficeFoundationsPlan.md` §1.2 的高行数文件前置拆分表（单文件 ≤ 950 行、PascalCase 无连字符命名、临时文件与清理统一走 `SafeTrash` `moveToSystemTrash`、双语词典与 Zod IPC 契约同步）。每完成一波立即补充对应的单元与回归测试并跑通全套门禁校验，确认全绿后再推进下一波，全部收口后同步更新 `docs/TODO.md`。
