# 脉络（Context Loom）设计、定型与治理总纲

## 当前实现

自 2026 年 12 月 17 日起，脉络采用[主动式轻量脉络 v2](LoomProactiveArchitecture.md)。独立的 **Loomi** 主动助理入口承载连续对话、动态汇报、未完成工作与等待回复（同时支持自定义 Loomi 形象与全局对话小窗）。原件直接支撑事实、工作及产物。通过对话核查记忆，在右栏更正或撤销。普通项目和定时任务仅按各自权限调用工具。

- [理解与准备](../packages/context-loom/src/lite/LoomUnderstand.ts)按授权域分批处理，支持按来源指定 `S1` 初筛模型、上下文预算自适应压缩与单条毒丸隔离。模型判断业务含义，宿主复核原件、时间、版本、引用和交付条件。
- [桌面宿主](../apps/desktop/src/LiteAssistant.ts)在 `loom-core/loom-lite.sqlite` 保存六张业务表和两张全文索引，并通过进程内 [LiteStateHost.ts](../apps/desktop/src/LiteStateHost.ts) 维护范围授权、事件心跳、导出防重与遗忘水印。回执与防重记录独立保存在 `actions.sqlite`。
- `state.sqlite` 现为精简单表 `meta` 状态库，仅保存当前唯一的范围配置、调度脉冲、交付防重护栏与遗忘水印（历史引擎、旧多表与 `CoreWorker` 已彻底退役；检测到旧结构库文件时自动移入系统废纸篓并重建干净库）。主动恢复备份后历史仅供本机查阅，重新授权才可恢复采集，恢复不重新签发动作。
- 本地验证见 [智能体](../scripts/LiteAgentRegression.test.ts)、[内核硬化](../scripts/LiteCoreHardeningRegression.test.ts)、[状态宿主](../scripts/LiteStateHostRegression.test.ts)、[存储](../scripts/LiteStorageRegression.test.ts)、[来源](../scripts/LiteSourcesRegression.test.ts)、[交付](../scripts/LiteDeliveryRegression.test.ts)及[显式在线对照](../scripts/loom-eval/LiteAcceptance.ts)。

## 历史方案（截至 2026 年 12 月 16 日）

以下保留前版设计与 50 项原始决定，供历史数据、迁移与回归核对。涉及记忆文档、星图、待办页面和运行顺序的描述已由上述 v2 方案取代。

> 本文完整整合了脉络核心重构的 **50 项讨论定型（01–50）**、**三项补充定稿**、**架构安全与受控交付不变式**、**多引擎与连接器真实可用架构**以及 **2026-12-16 LLM-Native 轻量化重构**（退役 26 个脆弱的中文启发式正则/逐句重算中间层模块，由 `NativeSynthesis` + `NativeReasoning` + `NativeStore` + `NativeAnchor` 两阶段管线承接语义归纳与跨篇推演，外围所有只读采集、版本历史、人工编辑保护与受控交付防线保持 100% 确定性执行）。

---

## 1. 产品定位与核心原则

脉络的目标是**持续、只读地梳理散落在多来源中的真实工作动态，将其沉淀为可见、可编辑的证据化记忆文档，并据此提前完成可靠的整理、关联、判断与预制，减少用户反复交代、查证与返工的时间**。

### 1.1 五条不可违背的设计铁律

1. **记忆必须落文档（Document-First Memory）**
   - 所有进入记忆的有效信息都必须有可见、可编辑的文档与段落落点（存储在独立数据库 `loom-core/state.sqlite` 中，不向用户项目目录自动写入隐藏 Markdown）。
   - 一份原件可支撑多段，多份原件可共同更新同一段落；按主题与适用范围组织正文，有位置就续写，双向关联落实在内容与段落版本更新上。
   - 单纯查阅可止于文档，不强迫建立待办；长期进展按需串联，一次性责任也可由已保存段落直接形成待办。
2. **证据优先，严禁幻觉背书**
   - 模型仅接收本阶段获准引用的材料与短编号，不能自造原件、身份、授权、目标或回执。
   - 语义归纳与理解交由 LLM 承担（不靠脆弱的中文业务词正则门控替代语义判断），而**出处核验、权限边界、版本基线、只读安全、幂等防重发与预算上限**由确定性代码强制把守。
   - 事实、本人意见、正式决定、未生效草案与猜测严格分层；复制、引用、假设与改稿不产生责任。
3. **修改沿段落精确联动**
   - 用户可在 Veloom 内直接编辑记忆正文、查看历史差异与回滚；编辑失败保留输入，同段冲突不静默覆盖。
   - 修改记忆段落后，仅按段落依赖局部复核直接受影响的判断与工作（800ms 防抖合并，单次编辑最多自动复核 6 个直接依赖项，其余随正常更新处理）；仅改标题、无实质变动或重放不触发复核。
   - 明确纠正进展且对象与依据唯一时，在对应段落旁补入「本人更正」，撤销仅移除该次未被再编辑的写入。
4. **先登记真实待办，再按返工成本预制**
   - 脉络自主准备的每一份草稿或方案都必须归入对应的真实待办，不允许游离草稿。
   - 易核对、低返工成本的工作可直接准备成稿；高返工成本或需决策的工作先给方案（同一版本同步呈现正文与导图），拍板后再进入制作或成稿。用户主动制作与对话委托可独立存在。
5. **只读采集，受控签发，绝不越权执行**
   - 所有来源采集器均为严格只读；任何对外部世界产生影响的写/发/改操作，必须经过显式审阅、原生确认弹窗与一次性 `permit()` 签发门禁。
   - 预览无执行权；条件签发缺证不执行；结果未知（`unknown`）绝不自动重试或重发。

---

## 2. 进程边界、存储格式与组件架构

### 2.1 主进程与独立存储工作线程隔离

- **桌面主进程（`apps/desktop/src/`）**：负责身份与范围核验（`CoreAccess.ts`）、网络传输与模型路由（`CoreProvider.ts`、`CoreRoutes.ts`、`CoreModel.ts`、`CoreAcpModel.ts`）、只读连接器与自主采集（`CoreConnectors.ts`、`CoreConnectorCli.ts`、`CoreConnectorMcp.ts`、`CoreAutonomousSensor.ts`、`CoreSources.ts`、`CoreMail.ts`、`CoreCalendar.ts`、`CoreCaptures.ts`）、受控交付执行（`CoreDelivery.ts`、`CoreDeliveryFile.ts`、`CoreDeliveryMail.ts`、`CoreDeliveryPlugin.ts`）、原生确认窗（`CoreConfirm.ts`）与后台连续性调度（`CoreContinuity.ts`）。凭据、真实文件路径与网络句柄严禁越出主进程。
- **独立存储与管线 Worker（`CoreWorker.ts` + `packages/context-loom/src/core/`）**：运行在主线程外的 `node:worker_threads`（无环境变量密钥注入），独占打开 `loom-core/state.sqlite`（`FORMAT = veloom.matter-store.1`，`user_version = 3`，`locking_mode = EXCLUSIVE`，`busy_timeout = 3000ms`）。所有写操作在短事务内完成，网络、磁盘扫描与模型推理均在事务之外。
- **原子校验与代次隔离**：每次命令校验 `scopeRevision`、阶段、代次（`generation`）、请求号、基线与全部引用；取消、撤权、超时或过期结果不能复活。损坏、半初始化或未来版本数据库绝不静默覆盖；历史 v1/v2 新内核库在结构与完整性校验后事务升级至 v3，退役的旧版内核数据永不自动迁入生产库。

### 2.2 LLM-Native 两阶段推理管线（`S0` 采集 → `S1` 归纳成文 → `S2` 关联推演与待办）

为消除旧版 5 阶段逐句正则审核导致的调用膨胀、机械改写死锁与高思考模式超时，管线收敛为**「外围确定性安全围栏 + 内部两阶段 LLM 原生理解」**（对外进度仍兼容 `S0`–`S4` 状态机推进）：

| 阶段 | 职责与核心模块 | 关键契约与容错边界 |
| :--- | :--- | :--- |
| **`S0` 授权采集与能力核验** | `CoreAccess.ts`、`CoreSources.ts`、`CoreMail.ts`、`CoreCalendar.ts`、`CoreCaptures.ts`、`CoreConnectors.ts`、`CoreAutonomousSensor.ts` | 按来源并行拉取（`runLanes`），近 7 天深读、第 8–30 天概览，每来源单轮最多 15 页；签收原件位置、账号、时间、对象、版本、指纹与缺口；S0 宿主侧模型调用（自主规划/识图）统一通过 `page.calls` 计入总调用上限与费用账本。 |
| **`S1` 单源整篇归纳成文与出处锚定** | `Pipeline.ts`、`NativeSynthesis.ts`、`NativeAnchor.ts`、`NativeStore.ts`、`CoreRoutes.ts` | 支持全局初筛与按来源覆盖（`selection.readers`），按 `(provider, credential)` 并行批处理（常规每批 ≤ 18,000 字 / 16 份原件，高思考强度自动收紧至 8,000 字 / 12 份原件；遇截断/上下文超限/单次超时自适应二分）；`.vmap` 脑图自动渲染为可读大纲；模型直接输出自然中文文档段落、短编号来源 `O1..On` 与事项线索；`NativeAnchor` 保证任意改写/日期格式转换均锚定到真实原件字节切片，绝不误判拒绝；`NativeStore` 严格校验授权来源白名单并原样保留全部 `human: true` 人工编辑段落，同时清理已删除原件的陈旧模型段落。 |
| **`S2` 全景跨篇关联推演、事项投影与待办/预览登记** | `NativeReasoning.ts`、`NativeStore.ts`、`LibraryCatalog.ts`、`Duties.ts`、`MatterRecheck.ts` | 将可见记忆文档（`D1:P1` 短编号）、已发送核验状态与既有拍板决定一次性送入主推理模型，直接完成跨源关联（`support/detail/conflict/revision/correction/dependency/sequence`）、未解事项、风险/进展洞察与行动建议（`todo/decision/draft/patch/plan/document`）；上下文超限或截断时自动按当前负载递减压缩重试；工作区未勾选清单与明确待跟进项直接进入可追踪事项与可执行待办；任何写/发/改预览强制绑定规范 `p.id`/`targetRef`/`documentRefs` 并在受控交付层执行 `CoreConfirm` + `permit()`；外发与内容补丁仍由 `DeliveryMaterial.ts` 实施确定性权限与数值出处核验。 |

---

## 3. 多引擎平等、并发与采集协议

### 3.1 全引擎平等支持与并发分工

- **支持的后台引擎**：所有已启用的直连 API（**OpenAI 兼容**、**Gemini `:generateContent`**）与已就绪的原生 **ACP CLI 引擎**（Antigravity、Codex、OpenCode 等；已全链路封禁 Claude CLI 与 Anthropic/Claude 模型）在 S0–S4 享有完全平等的调度地位。
- **按来源分工与并发**：用户可在「设置 → 模型与引擎」配置整理模型与全局初筛模型，也可在「脉络 → 范围 → 来源管理」为不同来源单独指派初筛引擎（例如工作区 → Antigravity、钉钉 → Codex、邮箱 → 直连 API）。不同凭据/引擎在 S1 阶段自动分配至独立并发通道并行执行，全部封存后再由整理模型统一执行 S2–S4。
- **不擅自降级与静默换型**：主模型或全局初筛不可用时中止整轮并明确提示原因；单来源指定模型不可用时仅标记该来源缺口，绝不把材料改派给未获授权的其他模型。
- **协议兼容与型号核验（`CoreModel.ts` / `CoreAcpModel.ts` / `Contracts.ts`）**：
  - OpenAI 推理模型（`o1`/`o3`/`o4`/`gpt-5*`）自动切换 `max_completion_tokens`，第三方兼容网关遇 HTTP 400 自动回退不兼容的 `reasoning_effort`/`max_tokens` 参数；Gemini 自动纳入思考预算并累加 `thoughtsTokenCount`。
  - ACP CLI 通过 `CoreAcpModel.ts` 进程池（45s 空闲回收，在 `DesktopLoom.close()` 与 `settingsChanged()` 中主动清理）运行于隔离空沙箱（`.mcp.json` 置空 + 禁工具 `AGENTS.md` + `VELOOM_LOOM_ISOLATED=1`），所有权限请求 fail-closed 取消。
  - `matchesReportedModel()` 允许 ACP `"default"`/`"auto"`、多段日期/预览后缀及跨厂商前缀，同时严格拦截任何降级替换（如 `mini`/`flash`/`lite`）。
  - ACP 探针列表具备 15s TTL 缓存（`CoreAccess.ts`，设置变更时立即失效），且每次推理发包前仍通过 `beforeSend: () => this.revalidate(signal)` 复核权限与美元预算上限；累计费用报告（`cumulative: true`）绝不误计入单次预算。

### 3.2 全来源只读采集边界

| 来源类型 | 采集机制与真实世界适配 | 隔离与安全底线 |
| :--- | :--- | :--- |
| **工作区（Workspace）** | 读取 `.md/.mdx/.txt/.csv/.tsv/.rst`（≤250KB）及可选 Office/PDF（`.docx/.xlsx/.pptx/.pdf` 在独立 `CoreOfficeWorker` 中解析，支持页眉/页脚/批注/PPTX 表格/无错误阻断 CJK PDF）。 | 排除隐藏目录、备份、导出副本与软链接；非目标单个不支持文件的缺口不连坐锁死同源已核实文档的交付。 |
| **邮箱（Mail & Sent）** | 严格只读 IMAP `EXAMINE` + `BODY.PEEK`，支持密码与 `XOAUTH2`；512 KiB–10 MiB 带大附件的收件箱邮件自动拉取前 512 KiB 正文（跳过 >10 MiB 异常原件）。 | 收件箱与 `\Sent` 独立核验；已发箱缺口时阻断重复催复。 |
| **日历（Calendar）** | 支持 `.ics` 文件、HTTPS 订阅（经 `electronFetch` + 最多 2 跳 HTTPS 重定向）及 macOS EventKit；可切换「仅本机比对忙闲」或「整理详情」。 | `observed` 优先取 `LAST-MODIFIED`/`CREATED`，避免服务端动态 `DTSTAMP` 时钟偏移误删全部日程。 |
| **对话与速记（Chat & Capture）** | 对话仅读取用户开启并勾选的会话中的本人输入文本；速记原件留在独立收集箱，工作与个人分域，积压超过 30 天分批补入。 | 支持仅文字 / 本机 OCR 与 Office 提取 / 必要时模型识图（JPEG/PNG/WebP）；多页扫描 PDF 识图首页与第 2+ 页本机 OCR 合并保留。 |
| **CLI 连接器与 Skill 自主只读采集** | 兼容声明式 `senseSources` 与 **Skill 驱动自主只读采集**（`CoreAutonomousSensor.ts`）；本机已安装 `dws` + 钉钉技能时自动发现并接入，同时自动探测当前用户身份与职务（`discoverOwnerIdentity`）。 | 分节智能提取 `SKILL.md` 只读命令（跳过契约废话与流式监听）；`isSafeReadOnlyCliArgv` 确定性拦截所有写/删/发/认证/流式、`--flag=val` 与 `api` 绕过；二轮输出包裹 `<untrusted_cli_observation>` 防注入；单命令 15s 超时隔离不毁整场会话；JSON 数组拆分为带真实时间/作者的独立原件并按去时间窗签名跨轮去重；0 命令返回记缺口绝不退库旧记忆。 |
| **MCP 连接器** | 支持 stdio（含 `npx`/`uvx`/`python -m` 及 nvm/fnm/volta/mise PATH 与 Windows `.cmd` runner）与远程 HTTP（Streamable HTTP 自动回退 SSE）及 PKCE OAuth 自动续期。 | 严格校验只读注解与参数安全，对未显式声明 `io.veloom/read` 的通用只读工具补全安全默认参数；OAuth 令牌中途轮换时安全失效旧连接并保留授权，防止过期头重放。 |

---

## 4. 三项补充定稿与受控交付闭环

### 4.1 三项补充定稿

1. **本人手写的明确承诺（v3）**：用户在记忆文档正文中新写、对象明确的第一人称承诺，按本人、段落版本、句子与写入时间核实后进入局部重算，生成本地待办、方案或草稿；复制旧版、引用、假设、历史回顾与附件均不取得该身份；撤销或删除立即失效。
2. **轻量处理收集箱图片与附件**：默认仅文字；开启本机提取后复用 Office/PDF 解析与系统 OCR；另行开启识图后，仅在读不清时将受限张数图片发给指定模型（每轮本地最多 12 张、远端识图受配额限制），无可靠结果保留原件并标注缺口。
3. **显式备份与主动恢复**：脱敏备份涵盖全部配置（含 `plugins.state.json`、`config/plugins/`、`config/skills/`）、主库工作区/会话/组织表及脉络快照，自动剥离密码、Token、代理 URL 凭据与 `runtimeEnv.customVars`。用户主动恢复备份时（同机或新机）可完整查阅、检索并参考备份内的全部历史记忆（含备份后已清除来源的记录），保留原时间与依据，但不重放审批、不恢复外部凭据、不自动重连外部源。

### 4.2 多通道受控交付闭环（`CoreDelivery`）

- **统一安全门禁**：`deliveryReview`（5 分钟短效摘要）→ `deliveryIssue` / `deliveryBatch`（原生主进程确认框 `CoreConfirm`）→ 执行前复核来源与目标版本 → SQLite 一次性 `claim` + `permit()` 原子落盘 → 实际执行 → 持久化回执（`accepted / verified / rejected / changed / unknown`）。
- **已接线的四类交付执行器**：
  1. **工作区文件局部补丁（`CoreDeliveryFile.ts`）**：支持 `.md/.mdx/.txt/.rst/.csv/.tsv`（兼容 `+x` 文本文件），并发修改检测失败时通过原子还原保护活文件不丢失，旧版本移入系统废纸篓。
  2. **原线程邮件回复与独立发信（`CoreDeliveryMail.ts`）**：支持 RFC 5322 混合大小写与带引号显示名地址解析、密码与 `XOAUTH2` 认证、SMTP `AUTH=PLAIN/LOGIN`、独立抄送发信，并对非回环且不自动存已发箱的外部邮局提供尽力去重 `IMAP APPEND`（回环地址严格保持只读传输不变式）。
  3. **声明式 CLI 外发（`CoreDeliveryPlugin.ts`）**：校验启用状态、参数类型/正则/长度、单遍占位符渲染与可选 `--profile` 旗标成对裁剪、无 Shell 拼接执行，并严格校验 `receiptPath` 回执字段。
  4. **受控 MCP 写工具外发（`CoreDeliveryPlugin.ts`）**：禁止危险 Shell/Eval 类工具，采用源站钉扎 + 禁止重定向 + 2MB 响应上限的受限 fetch，经 `permit()` 后调用并留存回执摘要。
- **条件签发与单点缺口分级**：
  - 条件催交（`DeliveryCondition.ts`）按具体收件人邮箱精确隔离已提交证据，同事补交不会误杀其他未交人员的条件催交。
  - `SourceVerification.ts` 对工作区/收件箱中**与当前引用对象无关的孤立单点缺口**（如无关大附件或未支持二进制）放行同源已核实项的交付，而对目标本身缺口、未闭环分页或已发箱核验继续严格 fail-closed。

---

## 5. 长期记忆治理、低打扰提醒与连续性

- **容量与版本保留**：活跃正文上限 300 篇 / 合计 100 万字；单篇达 3.5 万字触发重复段合并检查，5 万字分续篇；每篇保留最近 24 版、最近 80 个非模型版本及最早有依据版本，且正在被引用的段落受独立保护。
- **自然衰减与冷存**：无新依据且无长期关联的想法约 90 天淡出；普通与高价值非保护内容分别约 180 天、365 天转入冷历史（历史正文另按 300 篇 / 100 万字 / 转冷 1 年管理）；人工修改、有效规则、未结责任与有效引用永久免疫自动清退。自动片段上限 192 条、本人片段 384 条（合计 1 MiB）；高价值旧线索索引最多 256 条（5 年内）。
- **暂停 / 移除 / 清除分离**：暂停保留已读资料并停止新读；移除停用来源依据；清除仅删除本机脉络中该来源独有数据，保留混合文档中其他来源的独立段落与人工编辑，日常更新永不自行复活已清除内容。
- **后台连续性与低打扰**：默认手动更新；可选每日/每周定时、每 5 分钟事件合并触发（工作区保存、Loomi 记录、对话、支持元数据的连接器）及退出后独立后台服务（`--veloom-loom-service`）。桌面简报提醒遵守免打扰时段、3 小时最小间隔与滚动 24 小时至多 2 批上限；重复输入零提醒；所有待办（含脉络生成的带截止日待办）均纳入到期提醒。
- **启停时序契约**：应用启动时先加载网络代理配置再启动脉络；退出切换独立后台服务时给足 6.5s 等待 `CoreWorker` 与 ACP 池安全关闭，避免 `state.sqlite` 独占锁冲突。

---

## 6. 讨论 01–50 定型总表

下表收敛记录脉络核心重构全部 50 项讨论的最终定型规则与当前架构落位，供后续开发与评测严格对齐：

| 编号 | 主题 | 最终定型规则（已融合后续纠偏） | 落位与守卫 |
| :---: | :--- | :--- | :--- |
| **01** | 按需定向补查 | 在授权范围内主动感知，按问题、对象、时窗与预算定向补查，找到即停。 | `Lookback.ts`、`CoreLookback.ts` |
| **02** | 分层时间窗 | 先识别本人（支持连接器自动发现）；近 7 天深读，第 8–30 天概览，长期事项按线索回查。 | `CoreAutonomousSensor.ts`、`Evidence.ts` |
| **03** | 组织动态洞察 | 对本人可见的组织动态可主动识别风险、机会与阻碍，但多人团队动态中的他人任务不误派给本人。 | `NativeReasoning.ts` |
| **04** | 反证优先跟进 | 按证据变化唤醒关注，先查解决、撤回、替代等反证，再有条件跟进。 | `NativeReasoning.ts`、`NativeStore.ts` |
| **05** | 低打扰桌面提醒 | 桌面提醒共享 3 小时冷却、24 小时 2 批上限、合并与免打扰；重复输入零提醒。 | `Brief.ts`、`CoreContinuity.ts` |
| **06** | 文档先于推演 | 多源先归纳为可见文档段落，再跨篇推演事项与行动建议；个人工作区开放清单自动进入待办与追踪。 | `NativeSynthesis.ts`、`NativeStore.ts` |
| **07** | 模型语义程序守边界 | 模型负责语义归纳、分组、关联与待办推演，程序严格把守出处白名单、权限、人工编辑保护与受控交付边界。 | `Pipeline.ts`、`NativeStore.ts`、`DeliveryMaterial.ts` |
| **08** | 多引擎平等与分工 | 单模型可走通；API（OpenAI 兼容/Gemini）与就绪 ACP CLI 平等支持并发分工（已全链路禁用 Anthropic/Claude），失败绝不擅自改派。 | `CoreProvider.ts`、`CoreRoutes.ts`、`CoreAcpModel.ts` |
| **09** | 记忆召回不增信 | 历史按相关性、时效与可信度取舍，单纯召回或重放不提升可信度。 | `MemoryRecall.ts`、`MemoryRetention.ts` |
| **10** | 总量控制与整理 | 主动增改同主题原篇、保留人工编辑段落并清理已删原件的陈旧模型段落；后台记忆仅入 SQLite。 | `LibraryRetention.ts`、`NativeStore.ts` |
| **11** | 价值分层存留 | 按长期价值、有效期与原件可恢复性存留；保护规律、分母、反证、人工修改、规则与未结责任。 | `LibraryRetention.ts`、`LibraryStorage.ts` |
| **12** | 旧记忆定向复查 | 旧记忆影响当前判断时，按唯一位置、权限与版本回查；核回引文标注原期次，不沿用旧批准。 | `Lookback.ts`、`CoreLookback.ts` |
| **13** | 偏好与方法复用 | 学习稳定的结构偏好与复核方法，区分长期原则、临时妥协与反例；跨期复用先核场景。 | `MemoryRecall.ts`、`NativeReasoning.ts` |
| **14** | 零压力求证 | 可选求证不建待办、不催促、不加角标，用户忽略完全不阻塞后续流程。 | `Brief.ts`、`NativeReasoning.ts` |
| **15** | 敏感信息提示 | 敏感来源可进入分析，醒目标注位置与间接识别/披露风险，风险提示绝不混入正文。 | `DeliveryMaterial.ts`、`CoreOverview.ts` |
| **16** | 对话按需介入 | 普通对话默认不接入脉络；按段落/事项显式授权引用并钉扎模型实例，简单工作不启额外模型。 | `MatterAttachment.ts`、`MainTurnExecution.ts` |
| **17** | 想法自然淡出 | 无新依据且无长期关联的未成熟想法约 90 天淡出，改写或重放不续期。 | `MemoryRetention.ts` |
| **18** | 休眠与状态严谨 | 事项可休眠并随新证据唤醒；区分暂停、恢复、完成、终止与归档，久无回复不推定完成。 | `LibraryTimeline.ts`、`FactStatus.ts` |
| **19** | 外部待办去重聚合 | 按执行人、未结状态、期限与优先级整合外部待办；同一责任在待办和简报各出现一次，关联同组方案与多份草稿。 | `Duties.ts`、`Tasks.ts` |
| **20** | 真实待办先于预制 | 主动预制必须先登记真实待办；低成本直接成稿，高成本先出方案；用户自建与对话委托独立。 | `NativeReasoning.ts`、`Duties.ts` |
| **21** | 同版本方案与导图 | 方案聚焦决策、路径与风险，正文与思维导图共用同一数据版本，不盲目试制。 | `NativeReasoning.ts`、`LoomPlanWork.ts` |
| **22** | 变更溯源与差异 | 清晰标明用户改动与 AI 建议，完整保留版本历史与差异对照。 | `Documents.ts`、`LibraryEdits.ts` |
| **23** | 局部变更精准停步 | 已授权范围内自主调整，关键目标或局部材料变化时仅暂停关联步骤，不波及无关项。 | `CorePlanHost.ts`、`MatterRecheck.ts` |
| **24** | 本地成品核验 | 获批本地成果（如 XLSX 与图表报告）核对数值、文件与渲染，独立复核严守预算。 | `CorePlanHost.ts`、`LoomPlanWork.ts` |
| **25** | 批量审阅逐项签发 | 同一事项多项可执行项支持一起审阅、按项独立绑定签发与核验，互不继承失败。 | `CoreDelivery.ts`、`Delivery.ts` |
| **26** | 业务闭环与防重发 | 区分已发、已收、退回、重交与办结；预览无执行权；条件签发限期可撤回，未知结果绝不自动重发。 | `CoreDelivery*.ts`、`DeliveryCondition.ts` |
| **27** | 统一插件接入契约 | CLI（含 Skill 自主采集）与 MCP 走统一只读与事件契约，新插件无需逐家硬编码宿主。 | `CoreConnectors.ts`、`CoreAutonomousSensor.ts` |
| **28** | 事件与周期共管 | 事件脉冲与定时周期共享资源与预算，初筛信号绝不当作最终结论。 | `CoreContinuity.ts`、`Pulse.ts` |
| **29** | 独立后台可彻底关停 | 退出后独立运行由显式开关控制，关闭后无残留进程与采集。 | `Main.ts`、`CoreContinuity.ts` |
| **30** | 多入口状态同源 | 待办、新对话、桌面通知与弹卡共享同一份简报投影与状态。 | `Brief.ts`、`DesktopLoom.ts` |
| **31** | 一句话批量处置简报 | 支持用一段指令整体安排简报，严格绑定原顺序与对象版本，歧义项保留不动，不直接签发外发。 | `Brief.ts`、`CoreWorker.ts` |
| **32** | 收集与对话分入口 | Loomi 输入区显式切换对话与「记一条」，各自保留草稿，记录素材与主动交代任务互不串用。 | `QuickInbox.ts`、`CoreCaptures.ts` |
| **33** | 速记附件与可选识图 | 速记与积压记录进入归纳；图片/PDF 按授权轻量提取或必要时识图（多页合并），正文内指令不授权。 | `CoreCaptureAttachments.ts`、`CoreCaptureVision.ts` |
| **34** | 统一证据核验口径 | 速记与各类系统来源走统一出处锚定与授权白名单流程，不搞双重标准。 | `NativeAnchor.ts`、`NativeStore.ts` |
| **35** | 暂停/移除/清除解耦 | 三者语义严格分离；部分清除按段落保留独立内容与人工修改，日常更新不擅自找回。 | `Forget.ts`、`CoreScope.ts` |
| **36** | 跨身份时间精力权衡 | 跨工作与个人场景统一核对连续空档、精力投入与可委派性，严格防止私事外泄。 | `DutyTiming.ts`、`CoreCalendar.ts` |
| **37** | 目标偏离先查进展 | 发现目标偏离时，先核对替代进展、临时让步与新决定再提示。 | `NativeReasoning.ts` |
| **38** | 备份与主动恢复 | 退役旧内核数据；主动恢复备份还原全部已保存记忆且无需重连原来源，不恢复凭据与审批。 | `Snapshot.ts`、`BackupArchive.ts` |
| **39** | 内置编辑、差异与导出 | 记忆文档在 Veloom 内直接编辑、版本对照与显式导出；星图与依据可精准定位原段。 | `LoomWorkbenchV2View.tsx`、`CoreExport.ts` |
| **40** | 纠正限定对象与可撤销 | 单句纠正仅作用于唯一对应对象，撤销不影响后续独立变化。 | `LibraryCorrections.ts` |
| **41** | 事实与意愿分离 | 客观事实与个人意愿分开记录，绝不以冲突次数自动授权 AI 覆写用户手改。 | `LibraryEdits.ts`、`MemoryRecall.ts` |
| **42** | 动态优先级无硬上限 | 按真实截止日与重要性排序，高优超过 5 条不截断，普通动态允许零行动。 | `DutyTiming.ts`、`NativeReasoning.ts` |
| **43** | 证据变则建议撤 | 已答复或已补交后自动撤下重复建议，手工待办不受影响；退回重交重新立项。 | `NativeReasoning.ts`、`Tasks.ts` |
| **44** | 纠错与事后变化分离 | 区分"原值即错（纠错）"与"事后新变（修订）"，前者按更正值复算，后者保留原时点并按实发版本追查影响。 | `NativeReasoning.ts`、`DeliveryImpact.ts` |
| **45** | 受控偏好不盲学 | 同场景应用经采用验证的稳定偏好，反例、换岗或停用即时阻断；仅改职级不抹除姓名未变的既有记忆。 | `Memory.ts`、`NativeReasoning.ts` |
| **46** | 协作人画像克制 | 协作对象仅维护关键职责与适用范围，不建群成员流水账。 | `NativeSynthesis.ts`、`LibraryCatalog.ts` |
| **47** | 闭环结果实证复盘 | 分别核实建议采纳、实际外发与业务完成，不把"已回复/已接受"等同于"已办结"。 | `NativeReasoning.ts`、`Delivery.ts` |
| **48** | 普通模型独立达标 | 普通模型组必须独立核对模型、反例与可审成品，高智力组或混合组不能抵消普通组失败。 | `scripts/loom-eval/` |
| **49** | 不替用户做模型决定 | 仅提示引擎基础就绪状态，不拦保存、不测评用户、不擅自更换用户所选引擎或模型。 | `CoreProvider.ts`、`CoreSettingsModels.tsx` |
| **50** | 固定时钟与真实历史放行 | 评测固定时钟并严格隔离未来信息；正式放行另需连续真实历史回放与实地复核。 | [LoomReplay.md](LoomReplay.md) |

---

## 7. 验证体系与正式放行边界（F 阶段）

### 7.1 每次合入必过的五项工程门禁

```bash
npm run check:rules     # 工程铁则守卫（单文件 ≤ 950 行 + PascalCase 无 "-" + 禁止永久删除）
npm run typecheck       # 全仓 TypeScript 类型检查
npm run build           # 后端与 Worker/MCP 产物（已移除旧 CoreWorker.js）与前端 Vite 构建
npm run test:loom-eval  # 脉络 Lite 离线回放、声明式签名评测与奇偶校验（14 项）
npm run test:audit      # 全量安全、连接器、多引擎、LLM-Native 管线、受控交付与桌面回归测试
```

连续 30 天多组历史回放命令行与目录规范见 [LoomReplay.md](LoomReplay.md)。

### 7.2 诚实的正式放行边界（`formalRelease: false`）

当前架构已完整落地 A–E 各层工程能力并通过全部 1,636 项自动化回归与本机 16 项钉钉只读技能实测，但**距离最终正式放行（F 阶段）仍保留以下实地验证条件**：
1. **连续真实历史留出回放**：原 `HistoryReplay.ts` 已随旧内核退役；需基于当前 Lite 回放/验收管线（`scripts/loom-eval/LiteReplay.test.ts` + `scripts/loom-eval/LiteAcceptance.ts`，配合 `VELOOM_EVAL_PROFILE=ordinary|mixed|high`）或新建 Lite 原生 30 天留出回放器，使用获准的真实 30 天跨源工作历史，在普通组、混合组与高智力组上分别独立封存回放，检验漏报、误报、重复打扰与人工返工耗时（普通组须独立达标）。
2. **线上真实多厂商并发与外部投递实证**：需在真实企业环境中实测 Antigravity + Codex + 直连 API 三方并发采集，以及真实收件人、钉钉/飞书/MCP 外发、系统桌面通知与签名安装包独立后台驻留。
