# Veloom 核心通用底座能力增强方案

> **版本**：v1.0 · **日期**：2026-12-25 · **状态**：Wave A–E 全部 5 项底座能力已完成验收并合入本地 `main`  
> **关联文档**：[架构与安全总纲](architecture.md) · [开发待办清单](TODO.md) · [前端工程约定](FrontendConventions.md) · [工程铁则](../AGENTS.md)

---

## 一、顶层定性与防跑偏铁律

### 1.1 产品定位：「薄本体 + 强插件 + 不限制 AI」

Veloom 的核心竞争力不是替用户堆砌一套封闭的重型软件功能（吸取 `evercalc` 过早沉淀私有计算/清洗规则工作台、最终反被大模型现场写代码超越的教训），而是提供一套**极薄、极稳、面向通用标准文件的桌面宿主底座**，让大模型本身与插件生态自由长出无限能力。

所有新增本体能力必须同时通过以下 **3 道防跑偏自检**：

1. **模型进化增益检验**：当底层大模型变强 2 代时，这项能力是自动变更强（薄原子接口、通用画布、隔离运行时），还是变成历史包袱（写死的业务表单、规则引擎、私有 DSL）？后者坚决不做。
2. **插件优先边界**：凡是第三方平台接入（IM/网盘/知识库/搜索/设计/代码托管）或垂直行业批处理流程，一律交由插件 / MCP / Skill 按需安装，本体绝不膨胀。
3. **开放标准交付物**：产物优先落地为脱离 Veloom 也能直接打开分享的标准文件（`.md` / `.html` / `.docx` / `.xlsx` / `.pptx` / `.pdf` / `.png` / 通用音频），统一透明存放在用户项目文件夹内。

### 1.2 本体与外围职责边界矩阵

| 层级 | 负责什么 | 典型能力 | 原则 |
|---|---|---|---|
| **本体薄底座（本方案范围）** | 插件做不好、强耦合主 UI 视觉、桌面安全边界、登录态或本地媒体的底层基建 | HTML 沙箱修复与通用导出、PDF 原子读写与定位审阅、文档内边录边写与离线 ASR 升级、按需 `uv` 便携脚本运行时、右栏浏览器原生 CDP 桥接 | 极薄、通用、不设业务套路、零安装包显著增重 |
| **便携脚本自由发挥层** | 依赖代码灵活性与算力的重计算、清洗、批量转换 | 万行 Excel 多表清洗/对账/统计、复杂 PDF 跨页抽表、图片批量压缩/脱敏打码/拼图、杂乱文件夹按内容重命名 | 绝不造专用配置 UI，AI 写一次性脚本跑完交标准文件卡 |
| **插件 / MCP / Skill 生态** | 垂直 SaaS 平台、外部数据源、行业专用流程与工具包 | 钉钉、飞书、企微、GitHub、Exa、Notion、Figma、专业行业 Skill、开发者无头 Playwright E2E | 用户按需安装，未装零占用、零菜单污染 |

---

## 二、总体实施波次与优先级

按「**先修线上真 Bug、再补高频刚需、低耦合渐进交付**」原则划分为 5 个独立可合并波次（每波基于最新 `main` 建独立特性分支，单波验收合入）：

| 波次 | 代号 | 能力主题 | 核心产出 | 预估体量与风险 |
|---|---|---|---|---|
| **Wave A** | `VEL-BASE-HTML-INTERACTIVE` | 右栏 HTML 生产态交互修复 + 标准 HTML 反向接入对话内交互 + 通用导出 PDF / 长图 | `veloom-app://sandbox/` `raw` 模式修复 3 处 HTML 死图 Bug；标准完整 `html` 代码块统一接入对话内固定比例交互卡（支持一键展开到右栏）；HTML/Markdown/Surface 一键导出 PDF / PNG | 小（复用现有沙箱与入口，感知极强） |
| **Wave B** | `VEL-BASE-PDF-WORKBENCH` | PDF 纯本地读写原子工具 + 右栏定位高亮审阅 | `pdf-lib` 原生读写/拆合/填表/标准批注工具；[PdfPreview.tsx](../packages/ui/src/components/PdfPreview.tsx) 页码+摘录锚点直跳高亮 | 中（拆分超 900 行文件，零 Python 依赖） |
| **Wave C** | `VEL-BASE-DOC-VOICE-ASR` | 方案 A 离线语音换高精度模型 + Markdown 文档「边录边写」 | `sherpa-onnx` 可选高精度中文/双语模型包 + VAD 调优；Markdown 文档内实时录写、同目录存音频、顶部播放条与时间戳回听 | 中（复用既有 `SpeechInstaller` 按需下载框架） |
| **Wave D** | `VEL-BASE-PORTABLE-RUNTIME` | 按需启用的 `uv` 便携隔离脚本运行时 | 设置页一键启用的独立 `uv` + Python 3.12 隔离 venv（国内双源镜像 + 瑞士军刀核心包）；薄透传给 AI 与后台任务队列 | 中（跨平台打包与镜像校验需严谨） |
| **Wave E** | `VEL-BASE-BROWSER-BRIDGE` | 右栏浏览器原生 CDP 受控 DOM 桥接 | `guest.debugger` 无障碍树编号快照 + 原子操控、人机暂停/接管、登录/验证码交接、下载直通项目目录并回传 AI | 中高（安全审批边界与多标签生命周期） |

---

## 三、分模块详细架构与工程方案

### 3.1 Wave A：HTML 生产态交互修复、标准 HTML 反向接入对话内交互与通用导出 PDF / 长图

#### 1. 现状与实锤根因
- 生产构建（`npm start`，无 Vite `devUrl`）下，[HtmlPreviewCsp.ts](../packages/shared/src/HtmlPreviewCsp.ts) 向主窗口下发 HTTP 响应头 `script-src 'self' 'wasm-unsafe-eval'`（刻意禁止 `'unsafe-inline'` 以防主窗 XSS）。
- 右栏 3 处 HTML 预览——[CodeFileEditor.tsx](../packages/ui/src/components/CodeFileEditor.tsx)、[RightWorkbenchArtifacts.tsx](../packages/ui/src/components/RightWorkbenchArtifacts.tsx) 与 [RightAgentRichInspector.tsx](../packages/ui/src/components/RightAgentRichInspector.tsx)——均使用 `<iframe sandbox="allow-scripts" srcDoc={injectSrcDocCsp(...)}>`。
- 按 Chromium CSP Level 3 规范，`about:srcdoc` **强继承父窗口 HTTP CSP**，内部 `<meta>` 只能收紧不能放宽；两者交集为空集，导致生产态下**所有内联 `<script>` 与事件处理被 100% 拦截**，页面完全无法交互；同时 `sandbox` 缺失 `allow-forms`。
- 此外，对话流目前仅对私有围栏 `veloom-app` 挂载 [AppBlock.tsx](../packages/ui/src/components/surface/AppBlock.tsx) 交互卡片，导致 DeepSeek / 各类 CLI / 通用模型自然输出的标准完整 `html` 应用（如像素画板、交互计算器、可视化页）在对话里只能刷出大段源码，无法原地直接操作。

#### 2. 架构设计（统一离线沙箱底座，对话内固定舞台 + 右栏全幅展开）
- **为什么不交由右栏 `<webview>` 默认打开**：[RightBrowserTab.tsx](../packages/ui/src/components/RightBrowserTab.tsx) 使用 `partition="persist:veloom-browser"`，具备持久化登录态和完整外网访问能力，直接加载不受信任的本地/AI 生成 HTML 存在数据外泄风险，且会丧失「预览 ↔ 源码」秒切、CodeMirror 编辑保存、AI 悬浮修订确认卡与对话内嵌能力。
- **扩展 [SurfaceSandbox.ts](../apps/desktop/src/SurfaceSandbox.ts)**：
  - 将 `prepareSurfaceApp(senderId, html)` 扩展支持可选配置 `{ mode?: "app" | "raw" }`（默认 `"app"` 保持完全向后兼容）；
  - `"raw"` 模式：**不拼接 `AppBlock` 的 `bootstrap`（不注入默认 `body{margin:12px}` 与额外覆盖样式）**，仅剥离作者原有 `<meta http-equiv="Content-Security-Policy">`，由 `veloom-app://sandbox/<uuid>` 独立 HTTP 响应头下发：
    - `Content-Security-Policy`: `SRC_DOC_PREVIEW_CSP + " sandbox allow-scripts allow-forms; frame-src 'none'; worker-src 'none'; object-src 'none';"`
  - 对 `"raw"` 模式适度放宽单页体积上限至 **4 MiB**（支持带内嵌 SVG/数据的大型单页交互报告），`pending` 队列容量支持多标签切换预览；保持既有的 `onBeforeRequest` 零外网拦截、`will-frame-navigate` 阻断、`Permissions-Policy` 全面禁用与一次性 token 过期清理。
  - 同步在 `"app"` 模式响应头补齐 `allow-forms`（`form-action 'none'` 仍拦截表单导航，仅允许页面内 JS 正常接收 `submit` 事件）。
- **IPC 与前端统一组件**：
  - 扩展 `veloom:surface:app`（或新增 `veloom:surface:previewHtml`）并补齐 [IpcSchemas.ts](../apps/desktop/src/IpcSchemas.ts) 与 [IpcContract.ts](../packages/shared/src/IpcContract.ts) 契约；
  - 新建轻量可复用组件 `packages/ui/src/components/SandboxHtmlFrame.tsx`：Electron 环境下请求 `veloom-app://sandbox/<uuid>` 作为 `<iframe src>`，Vitest/非 Electron 测试环境优雅回退 `srcDoc={injectSrcDocCsp(html)}`；
  - 将 [CodeFileEditor.tsx](../packages/ui/src/components/CodeFileEditor.tsx)、[RightWorkbenchArtifacts.tsx](../packages/ui/src/components/RightWorkbenchArtifacts.tsx) 与 [RightAgentRichInspector.tsx](../packages/ui/src/components/RightAgentRichInspector.tsx) 三处 `<iframe srcDoc>` 统一替换为 `SandboxHtmlFrame`。
- **标准 HTML 反向接入对话内 Surface / AppBlock 交互舞台**：
  - **触发与激活规则（只判文档结构，绝不按长度替用户决定打开位置）**：
    - 当对话流中出现完整 HTML 文档（`veloom-app` 围栏，或含 `<!doctype html>` / `<html` 的标准 `html` 围栏）时，不再刷屏源码，而是**全部默认先呈现为轻态封面卡片，均由用户手动点击「运行」后再加载沙箱 iframe**（零意外脚本自启、零多轮内存堆积）；普通短 HTML 片段保留代码块并在顶栏提供「原地运行」按钮，不误伤教学问答；
    - **落盘 `.html` 成品卡联动**：AI 落盘到工作区的 `.html` 文件成品卡保持紧凑文件卡外观（默认点击在右栏打开），同时附带「**原地展开**」快捷按钮，点击后直接在对话内展开同款固定舞台交互运行；
    - **禁止根据代码长度自动切去右栏**：所有对话内交互均提供一致的操作舞台；
  - **统一响应式固定舞台 + 有界自适应微缩算法（兼顾「装得多、看得清、点得到」）**：
    - **外框尺寸**：宽度撑满对话内容卡片列；高度采用随应用窗口高度动态适配的克制比例（如 `clamp(320px, 48vh, 540px)`），既给像素画板/交互应用稳定舞台，又在对话流中保留上下文视野；
    - **任意 HTML / `veloom-app` 的极简有界缩放算法**：
      1. 测量沙箱内容在自然 1:1 布局下的需求尺寸 `(contentW, contentH)` 与当前舞台可用尺寸 `(stageW, stageH)`；
      2. **防长文被强压扁判定**：若横向溢出（`contentW > stageW`）取 $s_x = \text{stageW} / \text{contentW}$；纵向仅在「略高、微缩即可一屏装下」区间（`1.0 < contentH / stageH ≤ 1.45`）计算 $s_y = \text{stageH} / \text{contentH}$，对明显属于多屏滚动的长页不强行压缩（保持 $s_y = 1.0$ 正常纵向滚动）；
      3. **清晰度与可点性死底线 + 溢出双向滚动兜底**：取 $s_{\text{raw}} = \min(1.0, s_x, s_y)$，严格钳位在 **`[0.75, 1.0]`** 并按 `0.05` 步长取整（保障 14px 正文 ≥ 10.5px 高清可读、28–36px 按钮热区 ≥ 21px 鼠标精准好点，且绝不放大、不亚像素发虚、不反复抖动）；**缩至 `0.75` 下限后若内容仍超出舞台宽或高，必须保留流畅的横向与纵向双向滚动（`overflow: auto`），严禁 `overflow: hidden` 裁掉可交互区域**；
      4. **Canvas 坐标与人工兜底**：在 Electron 44 真机验证缩放后 Canvas 鼠标落点零偏移，同时卡片顶栏展示极简比例切换按钮（如 `85%`，单击在「自动适配 ↔ 100% 原始」间切换），随时可点回 100% 或点「在右栏展开」看全幅；
    - **声明式 Surface（`veloom-ui`）**：不对原生 React 组件做粗暴整卡等比缩放（避免文字发虚、破坏对话字阶），而是为对话内嵌态提供**紧凑密度档（Compact Density + 随窗口高度适配的 `max-height`）**，在保持 100% 清晰锐利与 V3 规范的前提下多容纳约 25–30% 内容，展开到右栏自动恢复标准舒展态；
  - **无缝复用既有右栏入口与安全边界**：
    - 卡片顶栏保留「在右栏展开」（用户需要全幅操作时手动一键切入右栏，共用同一 `SandboxHtmlFrame` 底座）、「查看源码」、「下载/存为 `.html`」与「导出 PDF / 长图」；
    - 历史多轮消息延续按需运行/销毁防内存堆积策略，且绝不赋予任意 HTML 静默发送消息或调用工具的权限。
- **次级入口与通用导出**：
  - 在 `.html` 预览顶栏「更多」菜单补充显式次级动作「在浏览器中打开」（供明确依赖外网 CDN 资源或前端调试的 HTML 按需转入右栏浏览器）；
  - 复用 [IsolatedPdfPrint.ts](../apps/desktop/src/IsolatedPdfPrint.ts)（增加支持单页长图 PNG 截取的 `captureHtmlToPngBuffer` 与纸张/白底打印选项），为 **HTML 预览、Markdown 文档及 Surface 面板** 补齐一键「导出 PDF / 导出长图」能力。

#### 3. 验收标准
- 生产构建 `npm start` 下，打开含按钮、Tab 切换、滑块、表单、像素画 Canvas 的本地 `.html`、聊天标准 `html` 交互应用与 Loomi HTML 卡片，所有内联 JS 交互 100% 响应正常；
- 对话中完整 `html` 交互卡保持稳定的宽度与随窗口高度自适应的舞台高度（不按长度擅自切去右栏），点「在右栏展开」可无缝切入全幅视图；
- 尝试在预览 HTML 内发起 `fetch("https://example.com")`、`window.open` 或读取 `document.cookie`，全部被严格阻断且主窗口 0 CSP 违规；
- Markdown 与 HTML 一键导出的 PDF / PNG 中文排版清晰、无断字截断、无外部网络请求。

---

### 3.2 Wave B：PDF 纯本地读写原子工具与右栏审阅定位高亮

#### 1. 现状与能力边界
- 现状：已有 [PdfPreview.tsx](../packages/ui/src/components/PdfPreview.tsx)（`pdfjs-dist` 渲染、页码跳转与 `computeMatchRects` 文本坐标算框）和 [ScannedPdfFallback.ts](../apps/desktop/src/ScannedPdfFallback.ts)（扫描件三级回退 OCR/转图）；但缺少原生编辑能力与聊天审阅直跳联动。
- **边界分工**：纯 Node 原子工具负责 90% 零依赖日常读写与审阅；复杂跨页财报表格抽取与批量百份发票汇总交由 Wave D 的便携脚本运行时处理。

#### 2. 后端原生原子工具（纯 Node + `pdf-lib`，零 Python 依赖）
新增 `apps/desktop/src/PdfDocumentTools.ts`（对齐 [OfficeDocumentTools.ts](../apps/desktop/src/OfficeDocumentTools.ts) 注册与权限模型）：
- `veloom_read_pdf`：按页码区间（`startPage`/`endPage`）结构化提取每页正文、大纲目录、元信息及 `AcroForm` 表单字段名/类型/当前值；若页内几乎无可选文本，自动无缝调用既有 [ScannedPdfFallback.ts](../apps/desktop/src/ScannedPdfFallback.ts) 走视觉/OCR 提取，每段保留精确页码。
- `veloom_edit_pdf`（动作枚举化，单工具低上下文开销）：
  - `merge`：按顺序合并多份 PDF；
  - `split` / `extract_pages`：按页码区间拆分或抽取子集页；
  - `reorder_rotate_delete`：页面重排、90/180/270° 旋转、删除指定页；
  - `watermark_header_footer`：批量添加可配透明度的文字水印、页眉、页码（内置中文字体子集支持，避免中文水印乱码）；
  - `fill_form`：按字段名批量填入 `AcroForm` 文本/复选框/下拉项（可选 flatten 固化）；
  - `annotate`：基于页码与文本位置写入标准 PDF Highlight（高亮）与 Text Note（便签批注）Annotation，生成审阅副本，原生兼容 macOS 预览与 Adobe Reader。
- **安全与防误损**：默认输出到新文件路径（同目录或「待整理文件」）；若目标路径指向已有文件，强制走现有写文件审批弹窗并在覆盖前通过 `SafeTrash` 移旧版入废纸篓；严格校验所有输入/输出路径在已授权工作区内并拒绝软链接逃逸。

#### 3. 前端右栏定位高亮与模块拆分
- **先拆后加（严守 950 行铁则）**：[PdfPreview.tsx](../packages/ui/src/components/PdfPreview.tsx) 当前 905 行，实施时先将其内联文本索引与矩形算框抽离至 `packages/ui/src/components/PdfTextOverlay.ts`（或 `PdfPreviewHelpers.ts`），将主组件降回 ~650 行以内；
- **审阅引用直跳高亮**：
  - 扩展 `SearchLocation` / 文件链接协议支持 `page` + `quote` 定位锚点（如 `合同.pdf#p12` 链接锚点或结构化引用）；
  - 点击聊天中 AI 给出的审阅条款链接时，右栏自动打开目标 PDF、切至目标页、复用 `computeMatchRects` 计算目标句子的精确坐标框并在画布叠层渲染柔和语义高亮（对齐 V3 `--vl-accent-soft` / `--vl-warning-soft`），平滑滚动至视口中央并附轻量浮动定位条（支持上下条审阅锚点切换）。

#### 4. 验收标准
- 断网且无 Python 环境下，`veloom_read_pdf` + `veloom_edit_pdf` 稳定完成中英文 PDF 合并、拆页、中文水印、填表与标准批注回写，生成文件经 `pdfjs-dist` 与 macOS 预览无报错打开；
- 点击聊天中的带页码审阅引用，右栏 1 秒内跳页并精准高亮对应句子；`PdfPreview.tsx` 行数保持在 750 行以内。

---

### 3.3 Wave C：方案 A 离线语音识别升级与 Markdown 文档「边录边写」

#### 1. 现状诊断与方案 A 底座升级
- **根因**：当前 [SpeechManifest.ts](../apps/desktop/src/SpeechManifest.ts) 仅提供单一 `SenseVoiceSmall` INT8 五语种小模型（~230 MB）且自动探测传 `language: ""`，叠加 [SpeechWorkerProcess.ts](../apps/desktop/src/SpeechWorkerProcess.ts) 较激进的 Silero VAD 切分（`threshold: 0.48`、`minSilenceDuration: 0.45s`），在 Mac 高质量麦克风下也容易出现短气口断句失语境、同音字错词与语种误漂移。
- **方案 A 升级（零重写下载基建，直接升级 `sherpa-onnx` 模型档位 + 音频前端调优）**：
  1. **多档位按需离线模型清单**（扩展 [SpeechManifest.ts](../apps/desktop/src/SpeechManifest.ts) 与 [SpeechInstaller.ts](../apps/desktop/src/SpeechInstaller.ts)，沿用现有 `npmmirror` + `HF-Mirror` + 官方源回退与 SHA-256 校验）：
     - **高精中文 / 中英双语档（新默认推荐）**：采用 `sherpa-onnx` 原生支持的 **FunASR Paraformer 双语模型** 或 **FireRedASR-AED-L**（落地前用同一组 10 段 macOS 真实中文/中英混说样本在 M 系列 Mac 上实测字错率 CER、延迟与包体积后二选一定型；并配轻量中文标点恢复模型 `ct-transformer` 如果所选模型不自带标点）；
     - **轻量多语种极速档（保留可选）**：保留 `SenseVoiceSmall`（供低磁盘/日韩粤语用户切换），但默认语言选项由空串自动探测改为优先跟随用户设定（中英混说场景明确中文主语境减少漂移）。
  2. **Silero VAD 与录音管线调优**（[SpeechWorkerProcess.ts](../apps/desktop/src/SpeechWorkerProcess.ts) & [UseSpeechRecorder.ts](../packages/ui/src/components/UseSpeechRecorder.ts)）：
     - 下调 `threshold` 至 `0.35`，上调 `minSilenceDuration` 至 `0.75~0.85s`；增加句首/句尾 **200 ms 环形前瞻缓冲（pre/post-roll padding）** 杜绝吞首字与截尾字；
     - 在 WebAudio 采集侧检查并优化浏览器激进 AGC / 降噪对 Mac 优质近场麦的过度失真，并在单段结束时支持更长上下文完整重解码以修正草稿流式局部误差。
  3. **同步补齐音频文件离线转写能力**：新增原子工具 `veloom_transcribe_audio(filePath)`，允许 AI 直接对项目内已有 `.wav`/`.m4a`/`.mp3` 文件离线转出带时间戳逐字稿（本地 ffmpeg / WebAudio 解码为 16kHz mono PCM 后送入 `SpeechWorkerProcess` 批处理）。

#### 2. Markdown 文档内「边录边写」产品形态（零新侧栏模块）
不单独新建“会议/听记”产品线，而是直接增强现有的 Markdown 文档体验：
- **入口**：在 [MarkdownEditorToolbar.tsx](../packages/ui/src/components/markdown/MarkdownEditorToolbar.tsx) / [RichMarkdownTopToolbar.tsx](../packages/ui/src/components/markdown/RichMarkdownTopToolbar.tsx) 增加克制的「录音听写」胶囊触发器（复用统一图标与 V3 态色，录音中显示轻量红色脉动点 + 实时计时 + 暂停/结束控件）。
- **完全本地的双产物落盘（已定案：隐藏附件目录）**：
  - 开始录音时，将本地录音文件实时增量写入当前文档同级的**隐藏附件目录**（如 `.assets/会议记录_20261225_1015.wav` / `.m4a`，异常崩溃不丢已录段），**默认不进入空间常规文件列表以免喧宾夺主**；
  - 在文档顶部（正文区上方、非侵入式紧凑吸顶条）挂载该文档关联的**原生轻量音频播放条**（播放/暂停、进度条、倍速 `1x/1.5x/2x`、当前时长，以及「在访达中显示/导出音频」快捷入口）；文档末尾或 Frontmatter 记录标准相对音频路径，离开 Veloom 仍是纯标准 `.md`；
- **边录边写不打架**：
  - 录音过程中，本地离线模型实时把已定稿语句按 `[00:02:15]` 时间戳段落流式追加至文档指定的「实时转写区」（与用户在文档上方自由敲写的「手记要点」互不抢光标焦点！）；
  - 点击文档内任意 `[00:02:15]` 时间戳，顶部音频播放条立刻精准跳至该秒回听原声验证。
- **无缝对接在线大模型精校与纪要**：
  - 录完后一键「发给 AI 整理/纠错」：自动将当前 `.md` 转写初稿（及可选附带原始音频文件给支持音频模态的模型）送入当前对话，由用户自由要求**去口癖纠错、提炼会议纪要、按主题重组或提取待办存入 Loomi**。

#### 3. 验收标准
- Mac 真机实测 10 分钟连续中英混说口述，高精中文/双语模型字错率相比原 `SenseVoiceSmall` INT8 显著下降，无半句吞字；
- 边录边手动编辑文档上半部要点，光标零跳动、音频完整落盘、时间戳点击跳听误差 < 0.5 秒；
- 录完后离线生成的 `.md` 与音频均为透明标准本地文件，且可一键交由在线大模型二次精校。

---

### 3.4 Wave D：按需启用的 `uv` 便携隔离脚本运行时

#### 1. 架构定位（彻底取代 `evercalc` 重型数据引擎）
- 绝不在前端建造任何“数据清洗规则工作台 / 计算表公式配置 / 指标库 / BI 拖拽编辑器”。
- 仅在「设置 → 数据与环境 → 运行环境」（[SettingsNetworkEnvSection.tsx](../packages/ui/src/components/SettingsNetworkEnvSection.tsx)）中，复刻「离线语音包」的成熟按需安装体验，提供一键启用 / 修复 / 卸载的**便携数据分析与通用脚本运行时**。

#### 2. 安装与隔离设计（新建 `apps/desktop/src/PortableRuntimeInstaller.ts` & `PortableRuntimeManifest.ts`）
- **零安装包增重**：应用分发包内不打入任何 Python/包依赖；全部安装至 `veloom-data/runtime/portable-py/`，卸载走 `SafeTrash` 一键进废纸篓。
- **单文件 `uv` 引导**：
  - 按当前 OS/架构（`darwin-arm64` / `darwin-x64` / `win32-x64` / `win32-arm64` / `linux-x64`）从双源（国内镜像 + GitHub Releases 官方回退 + SHA-256 强校验）下载单文件 `uv`（~15 MB）；
  - 使用 `uv python install 3.12` 拉取独立 `python-build-standalone`（不触碰系统 `/usr/bin/python3`、绝不弹 Xcode CLT 提示、不改用户全局 PATH）；
  - 使用 `uv venv` + `uv pip install`（默认配清华/阿里 PyPI 国内源 + 官方 PyPI 回退）在隔离环境内预装“瑞士军刀”精简基础包（合计约 150 MB，覆盖 95% 非编程高频任务）：
    - **数据与大表**：`duckdb`、`pandas`、`openpyxl`、`xlrd`、`numpy`、`scipy`
    - **文档与复杂抽表**：`pdfplumber`、`pypdf`、`python-docx`、`python-pptx`
    - **图像批处理与制图**：`pillow`、`matplotlib`
- **增量扩包**：允许 AI 遇到特殊格式需求时申请 `uv pip install <pkg>`，仅安装在隔离 venv 内，执行前须经原生用户审批弹窗确认。

#### 3. 接给 AI 的薄执行面与安全护栏
- **自动环境注入与薄工具**：
  - 就绪后在模型系统上下文简洁告知“本机便携 Python 隔离环境已就绪及预装库列表”，并在受控脚本执行通道（新增 `veloom_run_python` 或在安全终端透传 `VIRTUAL_ENV` + `PYTHONNOUSERSITE=1`）默认定位该隔离解释器；
  - 复用 `JobRegistry` + `OutputRing`：超过 2 秒的重型批处理/万行清洗自动转入后台作业，右上角会话活动浮层实时看状态与输出流，随时可两步确认中止；
- **安全边界（强制）**：
  - 严格锁定默认工作目录为当前项目目录，继承 Veloom 既有敏感文件规则与目录越权审批；
  - 提示词与工具契约约定：数据清洗/对账/批处理优先输出到新文件或「待整理文件」，产物通过 `veloom_present_files` 成品卡交付，右栏点击即预览；
  - 未启用便携环境时零报错干扰，仅在 AI 检测到需重度表格/PDF/图片批处理且宿主缺库时，给出温和的“前往设置一键启用便携分析环境”提示卡片。

#### 4. 验收标准
- 在一台未装 Homebrew / Conda / 系统 Python 的干净 Mac 与 Windows 环境上，点击「一键启用」可在国内网络下 1 分钟内完成下载、校验与自检；
- AI 通过该环境现场编写一次性脚本完成：10 万行多表 Excel 清洗对账导出新 `.xlsx`、多页扫描外 PDF 表格抽取转 Excel、文件夹 20 张截图批量隐私打码与压缩——全过程原文件零损坏、宿主环境零污染、卸载后目录彻底归零。

---

### 3.5 Wave E：右栏浏览器原生 CDP 受控桥接与人机协同闭环

#### 1. 为什么直走 Electron 原生 `guest.debugger`，绝不暴露 Playwright 端口
- 强行对外开启 `--remote-debugging-port` 给 Playwright `connectOverCDP` 会导致本机任意进程可接管 Veloom 主窗口与全部权限，属于高危安全反模式；引入 Playwright 包也会带来沉重依赖。
- 主进程在 [MainWindow.ts](../apps/desktop/src/MainWindow.ts) `did-attach-webview` 中已天然持有右栏 `<webview>` 的真实 `guest: WebContents`。直接附着 `guest.debugger.attach("1.3")` 使用原生 CDP：
  - **零端口暴露、零额外包体积**；
  - **天然复用 `persist:veloom-browser` 的已登录会话**，全过程在右栏肉眼可见。

#### 2. 后端原子桥接模块（新建 `apps/desktop/src/BrowserBridge.ts` & `BrowserBridgeTools.ts`）
在 `MainWindow.ts` 维护当前活跃右栏浏览器 `<webview>` 的 `webContentsId` 注册表（严格校验仅限 `partition === "persist:veloom-browser"` 的浏览器实例，绝不允许附着主窗或 `veloom-app://` 沙箱），向 AI 暴露极简 7 个原子工具：
1. `veloom_browser_open_tab` / `navigate`：在右栏新建或切换浏览器标签页并访问目标 URL（走现有协议白名单，仅允许 `http:` / `https:`，禁止 `file:` / `chrome:` / `javascript:`）；
2. `veloom_browser_snapshot`：通过 CDP `Accessibility.getFullAXTree` + 可见区域过滤生成精简**带编号交互元素树**（如 `[e12] button "导出对账单"`、`[e15] textbox "开始日期"`），附带当前 URL/标题与视口位置，极省 token；
3. `veloom_browser_click(ref)` / `veloom_browser_fill(ref, value)` / `veloom_browser_select(ref, value)`：按快照编号解析真实 `backendDOMNodeId` 并通过 CDP `DOM.scrollIntoViewIfNeeded` + `Input.dispatchMouseEvent` / `Input.insertText` 精准操作（天然兼容 React/Vue 受控输入框）；
4. `veloom_browser_scroll` / `veloom_browser_wait`：滚动或等待指定文本/选择器出现；
5. `veloom_browser_extract`：提取当前页正文、结构化 HTML 表格（直接转 Markdown/CSV 片段）或控制台/网络报错；
6. `veloom_browser_screenshot`：通过 `guest.capturePage()` 截当前可见视口供多模态模型核对视觉状态；
7. `veloom_browser_request_human(reason)`：遇到登录页、扫码、2FA、人机验证码或支付确认时，**主动挂起本步并呼出人工接管提示**，用户在右栏亲手操作完成后点「继续」，AI 无缝续跑（严禁任何尝试绕过 CAPTCHA/反爬校验的行为）。

#### 3. 四个关键人机协同与安全闭环
1. **顶栏接管胶囊**：AI 操控右栏浏览器期间，在 [RightBrowserTab.tsx](../packages/ui/src/components/RightBrowserTab.tsx) 顶栏展示轻量运行态胶囊 + 一键「暂停 / 我来接管」按钮；用户一旦在 `<webview>` 内主动点击或按下接管键，立即暂停 AI 的下一步 CDP 指令。
2. **下载直通项目并回传路径给 AI**：拦截 `persist:veloom-browser` 会话中由 AI 触发标签页产生的 `will-download` 事件，经安全文件名清洗后直接保存至当前项目目录的「待整理文件」文件夹，并将最终相对路径回传给 AI 工具结果——无缝串起**「登录后台 → 点击导出账单 → 自动入项目 → AI 立刻调用脚本清洗汇总」**闭环。
3. **敏感动作分级审批（已定案：流畅优先 + 高危必审）**：
   - 在当前会话已授权操控右栏浏览器后，**只读与常规交互动作**（`snapshot`、`extract`、`scroll`、`screenshot`、常规点击/筛选/翻页/点击导出报表按钮）免逐次弹窗打扰，配合右栏实时可视 + 顶栏一键「暂停 / 我来接管」保持流畅与可控；
   - **高危动作强制拦截审批**：凡涉及**支付/下单、删除/清空、对外发送/发布、登录/凭据提交、文件上传**等高危操作，一律强制弹出 Veloom 原生审批确认卡，列明目标域名、动作意图、元素文本与填入摘要，经用户明确确认后方可落手（登录/扫码/验证码同步走 `veloom_browser_request_human` 交由用户亲手完成）。
4. **不覆盖用户当前页**：AI 发起新浏览任务时默认在右栏打开新浏览器标签页（或在已有 AI 任务标签内续跑），不静默覆盖用户正在阅读的页面。

#### 4. 验收标准
- 右栏打开已登录的 Web 后台页面，AI 能通过 `snapshot` 准确识别交互元素、翻页提取多页表格、点击导出报表并将下载文件自动落入项目「待整理文件」后立即读取分析；
- 遇登录/验证码自动暂停提示用户接管，用户手点完成后可一键继续；
- 全过程 0 调试端口监听、`file://` 导航 100% 拦截、敏感提交 100% 触发原生审批确认。

---

## 四、跨模块工程约束与统一验收门禁

1. **严守三大铁则（[AGENTS.md](../AGENTS.md)）**：
   - 所有新增/修改代码文件严格 ≤ 950 行（动刀前先对接近上限的 [PdfPreview.tsx](../packages/ui/src/components/PdfPreview.tsx) 905 行、[RightAgentRichInspector.tsx](../packages/ui/src/components/RightAgentRichInspector.tsx) 901 行与 [CodeFileEditor.tsx](../packages/ui/src/components/CodeFileEditor.tsx) 867 行进行合理领域拆分）；
   - 文件名严格 PascalCase 禁用 `-`；
   - 所有卸载、清理、覆盖旧文件统一走系统废纸篓（`SafeTrash` / `shell.trashItem` / `/usr/bin/trash`）。
2. **视觉与双语一致（[FrontendConventions.md](FrontendConventions.md)）**：
   - 所有新增 UI 控件（文档录音条、PDF 审阅定位浮条、便携运行时设置卡片、浏览器接管胶囊）100% 使用三层 `--vl-*` Token、严禁裸色值与 `[data-theme]` 补丁、通过亮暗 WCAG AA（≥ 4.5:1）对比度检查；
   - 所有可见文案同步补齐 [ZhCn.ts](../packages/shared/src/i18n/ZhCn.ts) 与 [EnUs.ts](../packages/shared/src/i18n/EnUs.ts)（通过 `CheckIpc` / `CheckI18nCoverage` 强一致校验）。
3. **IPC 与安全基线**：
   - 所有新增 IPC 必须同时登记至 [IpcSchemas.ts](../apps/desktop/src/IpcSchemas.ts)（Zod 实名校验）、[IpcContract.ts](../packages/shared/src/IpcContract.ts) 与 [SecureIpc.ts](../apps/desktop/src/SecureIpc.ts)；
   - 严禁引入 Claude / Anthropic（遵守 [BlockedProviders.ts](../packages/shared/src/BlockedProviders.ts)）及任何第三方重型框架侵入。
4. **每波合并前必过全量门禁**：
   ```bash
   npm run check:rules && npm run check:supply-chain && npm run format:check && npm run lint && npm run typecheck && npm run build && npm run check:bundle && npm run test:ui && npm run test:e2e && npm run visual:baseline && npm run test:audit
   ```
   每波除自动化回归测试外，须在 `npm start` 真机或无头 Electron 实图核验亮/暗模式交互与边界异常，确认无回归后再合并本地 `main`。
