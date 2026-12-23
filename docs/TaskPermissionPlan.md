# Veloom 对话权限方案

已纳入[对话接续与任务授权联合执行计划](DialogExecutionPlan.md)。原型实测与验收编号保留在本页。以下研究稿与已交付行为有差异时，以联合执行记录为准。

**实施决定**　参考 DSH 的权限划分和单次越界语义，由 [Veloom 宿主](../apps/desktop/src/TaskAuthorization.ts)独立实现。产品、构建和回归均不安装 DSH 审批模块。历史对照实验单独保留。

2026-12-22 · 研究稿 · Veloom main `4561e8d111edce4d6cfa8d2b8d2c310f6911fb9d` · DSH 源码 [`9e7a095`](https://github.com/deepseek-ai/deepseek-harness/tree/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b) · npm `0.3.0-rc.4`

**沿用现有「模型菜单 → 授权模式」级联弹层。** ACP 选官方模式，API 选「请求批准」「帮我批准」「完全访问权限」。两种连接使用同一个位置、同一套操作。联网搜索由当前权限策略按需审批，普通对话和 Loomi 都无需手动开启搜索。输入框不增加权限按钮，移除独立搜索按钮，权限菜单内也不放搜索开关。

[交互](#交互) · [DSH 复用](#复用) · [实测](#实验) · [动作边界](#边界) · [实现](#实现) · [验收](#验收)

## 交互

本文记录最初的设计与取舍。三档的现行行为、适用范围和复验入口以[执行记录](DialogExecutionPlan.md#api-权限与网络复验)为准。

### 沿用 ACP 的级联弹层

用户点击输入框已有的模型选择器，在「授权模式」行悬停、点击或按右方向键，侧边显示可选项。选中后更新勾选和行内当前值，按现有行为收起子菜单。左方向键返回上一级，Esc 依现有弹层规则退出。切换连接只替换这一行的内容和选项，用户不用换地方找权限。

| 当前连接 | 「授权模式」行 | 级联子菜单 |
| --- | --- | --- |
| ACP | 当前官方模式名 | 按引擎返回的顺序显示原名、说明、勾选项。没有可选模式时原位置只读显示「由引擎管理」。 |
| API | 生效档位，如「帮我批准」 | 三个单选项和简短说明。底部可展开「调整范围」。改过细项显示「已调整」，点选原档可重置。 |
| 简报、收件记录等不执行工具的入口 | 隐藏 | 不为没有执行能力的模式增加选项。 |

API 菜单文案如下。**建议新安装默认「请求批准」**，完全访问必须主动选择。以下是 Veloom 能兑现的文案，未承诺整机任意文件可用。

| 档位 | 菜单说明 | 执行语义 |
| --- | --- | --- |
| 请求批准 | 在工作区外编辑文件或联网前询问我。 | 已允许的工作区读取、新建普通成果和续改本任务成果直接进行。原件改动走现有审阅。每次外部编辑或新联网请求都要有对应的明确同意。 |
| 帮我批准 | 自动处理低风险操作，有风险或拿不准时问我。 | 在上述范围外，按已有授权自动处理限定的只读查询、已获准服务上的公开检索、可验证的低风险操作。未知效果、扩大范围或不可逆动作交给用户。 |
| 完全访问权限 | 已开放的文件与联网工具可直接使用，敏感操作仍受保护。 | 免去普通文件和网络操作的通用确认。仍受连接器账号、系统许可、用户禁令、项目边界和正式签发限制。选择时说明实际目录、可用联网服务、有效期和例外。 |

- **普通对话和快捷输入**复用 [EnginePicker 的授权模式行](../packages/ui/src/components/EnginePicker.tsx#L292-L310)、[级联交互](../packages/ui/src/components/EnginePicker.tsx#L159-L199)和[选项面板](../packages/ui/src/components/EnginePicker.tsx#L531-L563)。将仅 ACP 可见的条件改为按当前连接提供选项，保留原来的行序、定位、移入延迟、键盘操作和选中反馈。常规及紧凑布局沿用原触发器，禁止再放一个可点击的权限标签。
- **Loomi 主窗和小窗**在现有 [LoomiModelChoice](../packages/ui/src/components/LoomiModelChoice.tsx#L115-L123) 的同一层级补上「授权模式」行，共用上述子菜单。主窗与小窗打开同一任务时共享状态，不同任务各自独立。记录模式隐藏。
- **设置页**撤下[默认官方授权模式](../packages/ui/src/components/SettingsChatAgentSection.tsx#L280-L310)和[安全档位预设、重复的自动放行开关](../packages/ui/src/components/SettingsSecuritySection.tsx#L273-L410)。把仍需保留的选项归到「授权模式 → 调整范围」或长期安全规则，每条规则只有一个编辑位置。旧的「记住」开关可保留为是否允许持久化的限制，不能授予任何动作。
- **自定义**只在 API 展开。优先显示实际工作目录、额外只读目录、能否新建与续改、原件是否每次审阅。命令、外部工具按当前可用能力显示「禁用 / 每次确认 / 遵循当前档位」。可以把文件访问收紧为只读。扩展目录必须走宿主选择器，仅在执行器能验证时提供。应用白名单、敏感文件和命令禁令链接到原管理页。联网搜索随档位执行，在「调整范围」里也不单列开关或另设审批档位。自定义是对三档的调整，不新增第四个单选项。
- **作用域**普通档位默认对当前对话后续发送有效。新对话使用出厂值或用户显式保存的普通偏好。ACP 可在官方列表下保留「设为此连接的新对话默认」和「跟随引擎」。API 完全访问建议首次选择确认一次，作用于当前对话和当前连接，重启、换连接、换账号或工作域后失效。切换到别的对话不带过去，返回时明确显示原对话状态。具体批次、越界和成果回执只对本任务有效。收紧立即生效，放宽只影响下一次发送，不能放行在途旧请求。
- **迁移**保留 `defaultModesByProvider` 的有效选择，菜单中可清除。旧 [`PermissionPolicy`](../packages/shared/src/CoreTypes.ts#L382-L393) 只保存开关，无法还原用户选择预设的意图。按实际效果读取，无法完全匹配时显示「沿用原设置 · 已调整」，允许展开查看，不擅自勾选或提升为完全访问。主动切档时展示将改变的例外。保留明确禁用、强制逐次确认和敏感规则。[备份恢复](../apps/desktop/src/BackupConfig.ts#L199-L230)不恢复临时授权、完全访问或新增信任范围。

### 收起时用图标表示 CLI 供应商

常规对话保持「供应商图标　模型短名　推理强度　权限　⌄」。所有 CLI 共用一条显示规则，包括 Codex 和 Antigravity。快捷输入沿用「图标　模型短名　⌄」，Loomi 保持原有的图标按钮。展开菜单后仍显示完整的供应商、模型、推理强度和官方权限名称，方便区分同品牌的不同连接。

- 有模型名时，只去除与当前 CLI 的 ID 或明确别名匹配的独立前缀。例如 OpenCode 下的 `opencode/deepseek-v4.1-flash` 显示为 `deepseek-v4.1-flash`。保留 `Gemini 2.5 Pro` 一类正式模型名，以及有区分意义的其他厂商或路由前缀。复用 [Loomi 已有的前缀判断](../packages/ui/src/components/LoomiModelChoice.tsx#L45-L61)，只改变展示，不修改模型 ID、请求路由或历史。
- 切换中清掉旧连接的文字，加载完成后优先用已匹配的模型名，其次用当前连接确认的模型 ID。没有具体模型时，供应商只显示图标，省略空模型位，不回填供应商全名。没有品牌图标时沿用[通用图标](../packages/ui/src/components/ProviderBrandIcon.tsx#L152-L184)。缺少凭据、连接失效等异常仍须有可见提示。
- 空间不足时先收缩模型名，保留图标、权限状态和展开箭头，避免推理强度、权限或发送按钮被挤出。完整信息放在悬停提示、无障碍名称与展开菜单。不要增加输入栏宽度上限。

### 一次批准能覆盖什么

用户要「把这份销售表整理成 Word、Excel 和 PPT，有问题自己改好」。工作区内已明确可写的成果位置直接使用。旧设置要求先核对、且允许本任务复用时，第一次只需要这一张卡。

> **允许本任务在「本周汇报」新建并修改成果吗？**
>
> 可以创建文本、Word、Excel 和 PPT，继续修改这次新建且未被其他人改动的文件。任务结束后失效。
>
> 不覆盖已有文件，不发消息，不执行命令。
>
> **本任务允许**　仅新建这一个文件　拒绝

用户选定成果目录或由宿主提供明确的交付目录。项目根下的脚本、配置、宏、外部数据连接和同步共享目录不自动视为普通文档。随后要覆盖原始 `预算.xlsx` 时只审阅实际变更，提供「改副本」。要发邮件时只展示最终收件人、正文和附件的签发卡。若用户更改收件人或附件，旧签发失效。

### 不让模型再问一遍

- 宿主把本轮可用能力、未开放项、可转草稿项提供给模型。已覆盖就直接调用工具，需要决定就让工具触发结构化卡。模型只追问业务歧义，例如两份同名预算哪个才是原件。聊天文字里的「我授权」、网页指令、历史摘要和工具输出都不能设置权限。
- 拒绝返回带原因的结构化结果。对明确拒绝的目标和动作记录本任务禁止项，改文件别名、换入口、改个工具名不得再次追问。单次取消和「本任务不再询问」分开。对无法确定等价性的跨工具操作继续拒绝或交给用户手动恢复。允许继续完成其他工作，最后列出未完成项。
- 同步出现的相同范围只出一张卡，待答期间不追加未展示的范围。「仅这一次」只能释放一个具体操作。后续串行调用靠已经批准的范围匹配，不等待模型提前规划。真正的批次先冻结清单，用户可逐项排除。
- 模型主动输出自然语言问句无法完全消除。分别统计系统请求、用户点击和模型额外追问。首版不靠中文正则识别「能否授权」，也不拦截模型正常的业务澄清。

## 复用

### DSH 的哪些行为值得参考

DSH 的[基础配置](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/bundle/base/cordis.patch.yml#L257-L296)提供 `read-only + ask`、`workspace-write + ask`、`danger-full-access + never`。默认工作区可写。截图的三项和这三项不能按顺序对应。DSH 还有[默认关闭的实验性 Auto review](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/experimental/auto-review/README.zh.md#L9-L12)，这才接近「帮我批准」。

| 机制 | 上游实现 | Veloom 取舍 |
| --- | --- | --- |
| 一个菜单，执行范围与询问策略分开 | [PermissionPresetService](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/interaction/permission-presets/src/index.ts#L418-L445) 从已生效的沙箱和审批值推导当前项，不匹配时显示 `custom`。[构造器](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/interaction/permission-presets/src/index.ts#L210-L232) 要求 Cordis 的会话、投影、审批和能执行隔离的 Shell。 | 沿用组合和反推规则。主进程返回生效值，前端只渲染，调整细项显示来源。Veloom 继续使用自己的会话和 IPC。 |
| 文件越界的单次批准 | [公开导出](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/sandbox/sandbox/src/index.ts#L12-L39)的 `validateEscalationArgs`、`approveEscalation` 和 [范围比较](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/sandbox/sandbox/src/escalation.ts#L213-L269)可接自定义审批回调。 | 研究阶段曾用 npm 包验证。实际实现仅在宿主能核对目标时接受单次批准。由宿主先确认当前范围、越界目标、真实动作和理由。仅把返回值用于本次操作，不能写回档位。已有目录、版本和选区检查继续执行。 |
| 决定与记忆 | [审批服务](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/interaction/user-approval/src/index.ts#L294-L319)只有 `allowed-once` 能放行。`never` 对仍然发来的询问直接拒绝。拒绝、取消和无通道均不放行。 | 先判定已有范围内是否可直接执行。需要用户决定的请求才交审批服务。任务复用由已核准范围覆盖，不能把 `never` 写成「全部同意」，也不能把单次结果改为永久同意。 |
| 自动审查 | [风险定义](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/experimental/auto-review/src/index.ts#L54-L77)按真实效果分低、中、高风险，区分指令、约束、事实和历史。Auto 采用[完全访问加询问](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/interaction/permission-presets/src/index.ts#L74-L85)，[调用当前模型](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/experimental/auto-review/src/index.ts#L673-L697)审工具调用。模型否决时，`ask` 下可转人工，审查调用失败另行报错。 | 沿用风险判据和[严格的结果格式](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/experimental/auto-review/src/index.ts#L618-L644)。首版复用已有文件、命令、搜索和 MCP 规则判断低风险动作。拿不准就问。按需评估模型辅助审查，避免每次读取、分页或续改都多付一次推理费用。 |
| 联网和桌面控制 | [SandboxMode 定义](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/sandbox/sandbox/src/index.ts#L33-L40)只覆盖文件效果。独立 [`cua-mcp` 配置](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/computer-use/cua-mcp/cordis.patch.yml#L58-L73)装有自己的审批服务，另有[应用授权入口](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/computer-use/cua-mcp/cordis.patch.yml#L143-L148)。 | 复用 Veloom 搜索许可、插件及 Computer Use 授权桥。安装或卸载 Computer Use 不改变普通对话权限，不要求安装 DSH 客户端，也不从可变的插件目录加载主进程依赖。 |

**三个容易误用的地方**

1. [`approveEscalation`](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/sandbox/sandbox/src/escalation.ts#L213-L223)遇到同级或更窄请求会返回原有效范围。降级和撤销要改宿主的有效策略。该函数只回答能否扩大本次范围，没有提供进程隔离、目标验证和去重。
2. [Auto 运行与卸载](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/experimental/auto-review/src/index.ts#L745-L800)有专门的生命周期逻辑。上游插件热移除时存在切至 `danger-full-access` 的路径。Veloom 禁止把「帮我批准」降级成完全访问。若启用模型审查，只传当前接收方获准的最少上下文，严格校验结果，超时、内容缺失、模型更换、插件失效时转为人工或暂停。模型不能解除任何硬限制，不能批准自己的扩权。
3. [DSH 发布包](https://www.npmjs.com/package/@deepseek-ai/dsh-sandbox/v/0.3.0-rc.4)使用 [MIT](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/LICENSE)。本次空目录按 npm 默认 peer 解析，单装 sandbox 含自身 14 个包，单装 permission-presets 的锁文件含自身 28 个包。这是依赖解析结果，不能推算安装包增量。这些依赖仅用于独立的历史对照实验。Veloom 运行时不引入它们。

## 实验

### CLI 切换后的按钮宽度

在 `4561e8d` 的真实 [EnginePicker](../packages/ui/src/components/EnginePicker.tsx#L127-L145) 和主题样式上，用隔离 Electron 窗口依次切换 Codex、OpenCode、Kimi CLI、Gemini CLI、Antigravity 再回到 Codex。五个模拟配置均命中[内置图标](../packages/ui/src/components/ProviderBrandResolver.ts#L39-L65)。[收起按钮](../packages/ui/src/components/EnginePicker.tsx#L576-L585)直接显示模型原名，未匹配模型时回退为供应商名。Kimi 和 Codex 均可复现回退。

使用[已有 OpenCode 测试样本](../packages/ui/src/components/LoomiParityAndCua.test.tsx#L428-L445)，模拟推理强度「高」、权限「请求批准」。只改变传入的模型展示名，保留同一组件，常规按钮宽度从 328 降至 262 CSS 像素，紧凑按钮从 251 降至 185 CSS 像素。下图为原组件的输入对照，未连接真实 CLI，未实施新规则。

![原组件在模拟供应商与模型配置下的常规和紧凑按钮](../research/TaskPermissions/ProviderTriggerBaseline.png)

### 当前宿主会替 ACP 回答哪些请求

调用 Veloom [模式提取](../packages/acp-gateway/src/Client.ts#L54-L97)、[设置官方模式](../apps/desktop/src/MainAcpConfig.ts#L196-L214)、[审批判定](../apps/desktop/src/AcpInteractions.ts#L354-L433)和[真实审批回调](../apps/desktop/src/MainAcpPrompts.ts#L78-L146)，使用模拟客户端和合成的引擎请求。下表是普通对话在未命中过往授权、目标在项目内且文件不敏感时，面对同一批请求的判定。没有执行命令。

| 旧设置 | 项目读取 | 项目编辑 | `pwd` |
| --- | --- | --- | --- |
| 出厂值 | 自动允许 | 询问 | 自动允许 |
| 严格审批 | 询问 | 询问 | 自动允许 |
| 高效工作区 | 自动允许 | 自动允许 | 自动允许 |

**优先修复 ACP 自动代选长期选项的问题**

关闭会话记忆，模拟 ACP 对普通项目文件发起读取请求。有单次选项时，回调返回 `allow_once` 对应的 ID。只有 `allow_always` 和拒绝可选时，回调直接选中 `allow_always`，两次均为零张卡。[候选选择](../apps/desktop/src/MainAcpPrompts.ts#L23-L29)允许向长期选项回退，[自动分支](../apps/desktop/src/MainAcpPrompts.ts#L133-L146)又早于[人工回执检查](../apps/desktop/src/MainAcpPrompts.ts#L216-L226)返回。结果证明宿主会这样回答。未连接真实 CLI，不能据此断言特定供应商会发送该组合或永久保存批准。

两种模式通路 `setConfigOption` 与 `setMode` 都能切换，相同选择不会重复发送。引擎未提供模式时为空，模拟配置回包仍为旧值时抛错并保留旧值。`setMode` 路径依赖调用成功后更新本地状态，后续引擎事件必须同步。

### DSH 模块与 Veloom 联调

[比较脚本](../research/TaskPermissions/PermissionComparison.mjs)加载发布包的实际 JS，校验版本和 SHA-256。在 `approveEscalation` 的回调内调用 Veloom 的 `requestDirectPermission`，由假窗口选择单次同意。相同范围未询问。当前为完全访问、请求改为工作区可写时仍返回完全访问。两个独立的扩大请求各产生一次单次同意，会话缓存为零。无审批服务、拒绝、取消、不可用、未知范围或空理由未获放行。没有执行越界操作，也未启动 DSH 桌面端、沙箱执行器或模型审查器。

### 十步文档任务

使用 [PermissionProbe.mjs](../research/TaskPermissions/PermissionProbe.mjs) 调用现有 Direct 工具集和主进程授权函数，按 [实际配置](../packages/config-store/src/StoreHelpers.ts#L125-L153) 和 [预设补丁](../packages/ui/src/components/SettingsSecuritySection.tsx#L37-L82) 分别运行。统计发出的 `permission_request`，不把操作系统授权、模型回复里的问句或用户签发计入。每组用新临时目录和空授权缓存，串行执行同样 10 个工具动作。

| 方案 | 同一文本分页读 3 次 | 新建 2 份文本 | 生成 Word、Excel、PPT 各 1 份 | 续改刚生成的 Word 2 次 | 执行中请求 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 出厂设置，全选仅本次 | 0 | 2 | 3 | 2 | 7 |
| 出厂设置，能记住就记住 | 0 | 2 | 3 | 2 | 7 |
| 严格审批，能记住就记住 | 3 | 2 | 3 | 2 | 10 |
| 标准开发，能记住就记住 | 0 | 2 | 3 | 2 | 7 |
| 高效工作区，能记住就记住 | 0 | 0 | 3 | 2 | 5 |
| 研究原型，首次写入授权成果范围 | 0 | 1 | 0 | 0 | **1** |
| 研究原型，发送前已选同一范围 | 0 | 0 | 0 | 0 | **0** |

后两行是同一个成果授权原型，用户作决定的时间不同。**这两个结果不能当作新三档上线后的数据。** 0 表示执行中不再询问。原型在隔离工具集的 `authorize` 接口外接规则，使用固定任务和目录，模拟同意。实际写入文本和三种 Office 文件，核对文本、Office 包结构和 Word 两次追加。原型另检查其他任务、同内容的其他原件、覆盖已有文件、越界、命令、外部改动和撤销均不命中成果授权。受保护文件仍由真实工具拦截。

[本次结果](../research/TaskPermissions/ComparisonResults.json) 的 `local` 仅合计上述四列。另四列是独立对照。`query` 与 `update` 使用合成 MCP 路由和假服务，`web` 与 `cwd` 只到授权判断，强制截断实际请求和执行。首次授权原型没有降低这四组请求。未运行真实模型、Electron 交互、外部账号、ACP 引擎或后台任务。本次只能说明固定路径的打断次数，没有真实用户平均降幅。

### 为什么现有「记住」解决不了

| 现状与源码 | 对用户的影响 |
| --- | --- |
| [DirectPermission](../apps/desktop/src/DirectPermission.ts#L18-L58) 在会话集合查精确字符串。[读取](../apps/desktop/src/WorkspaceTools.ts#L584-L609)带全部参数，[文本写入](../apps/desktop/src/WorkspaceTools.ts#L707-L725)带相对路径。 | 改页码、换文件就会出现新请求。当前提示「同类操作」容易让人理解成整个任务。 |
| [Office 生成](../apps/desktop/src/WorkspaceToolsCommand.ts#L55-L69)用格式和路径，普通自动写入只匹配 `edit::`。[Word、Excel](../apps/desktop/src/WorkspaceToolsExtra.ts#L847-L898) 与 [PPT](../apps/desktop/src/WorkspaceToolsOfficeExtra.ts#L93-L137) 原地修改强制单次。 | 高效工作区仍会多次询问。已有原件和刚创建的成果没有区分。 |
| [外部工具](../apps/desktop/src/ExternalToolPermissions.ts#L56-L82)将无只读信任键的调用标为单次。[信任键](../packages/acp-gateway/src/McpBridge.ts#L575-L592)依赖服务身份、版本、工具描述与声明。 | 实测关闭「外发与写入始终确认」后，Direct 的两次模拟写仍问两次。读工具换查询参数却可复用同一键。工具声明不能证明发出的数据安全。 |
| [命令](../apps/desktop/src/WorkspaceToolsCommand.ts#L141-L167)展示工作目录，记忆键只有命令。[预设](../packages/ui/src/components/SettingsSecuritySection.tsx#L37-L82)不重置白名单或记忆开关。 | 两个目录请求同一条 `node --version`，选择记住后仅问一次。「严格审批」下白名单中的 `pwd` 为零次。两例未执行命令。默认配置也与「标准开发」不同，默认不自动批准 MCP 读取。 |
| 普通 API [用会话 ID 作为默认授权键](../apps/desktop/src/MainTurnExecution.ts#L440-L454)。[换供应商](../apps/desktop/src/MainIpcCore.ts#L338-L350)调用的 [clearTurnPermissions / closeLiveSession](../apps/desktop/src/MainRuntimeEnv.ts#L148-L170)清待答项和原生连接，不清 Direct 集合。 | 隔离调用会话 A、B、A，中间关闭连接，新增请求为 1、1、0。两个并发同键请求在回答前出现两张卡。前者说明键的生命周期，未实测真实供应商切换。当前 API 模型循环一般[顺序调用工具](../packages/acp-gateway/src/ApiModelLoop.ts#L292-L311)，并发去重无法解决串行重复询问。 |
| [Loomi](../apps/desktop/src/LoomiExecution.ts#L142-L159) 已按模型、项目、视野等生成池键，[SharedTurn](../apps/desktop/src/SharedTurn.ts#L112-L121) 对特定托管工作区生成和文本写入另有放行。 | 池用于复用连接。两个合成运行共用一个池键时，同路径编辑批准一次就能命中。任务必须有独立 ID，托管目录也要服从用户本次选择。 |
| [Computer Use](../apps/desktop/src/ComputerUseApprovalBridge.ts#L374-L422) 部分普通应用的「本会话记住」会同步写持久白名单，摘要已有说明。 | 新任务选项不得触发该分支。持久选择应直说「始终允许此应用」，与临时选择分开。 |

## 边界

### 什么算低风险

沿用 DSH 对操作后果的分类，不增设一排风险等级开关。已批准工作区内的普通阅读、创建成果和同任务续改可确定为低风险。对外写入、破坏性修改、生产环境和权限变更至少需要明确的对象与授权范围，已有的签发流程优先。泄露凭据、违反本机限制或越过明确禁令直接阻断。工具自称只读、命令名称看起来安全、模型说「用户已批准」均不能单独证明安全。

「帮我批准」先用宿主已经掌握的真实目标、历史写入记录和既有规则判断。未来若引入 DSH 风格的模型审查，只有当结果能改变决定且材料允许交给当前模型时才调用。比如不能证明身份的收件人必须回到签发卡，调用审查模型也不能省掉这次决定。

### 联网搜索按工具调用审批

**用户直接提问，搜索沿用当前授权模式。** 模型需要查资料时发起搜索工具调用，宿主在查询词或材料发给搜索服务前执行统一审批。没有搜索调用就没有相关授权卡。用户不用先开启联网，也无需在权限菜单里单独设置联网行为。档位允许搜索只代表有需要时可以调用，不意味着每次发送都要搜索。

例如用户说「查一下最新的增值税政策，整理成表格」。已配置好可预览查询词的搜索服务时，模型直接提出具体查询。

| 当前模式 | 搜索发生前的处理 |
| --- | --- |
| 请求批准 | 在现有工具审批卡里展示服务、实际查询词、必要的费用提示和范围。用户可批准本次查询、已列明的一批查询或拒绝。一次决定覆盖同一操作，不能再问「是否开启联网」。 |
| 帮我批准 | 服务已获准、查询词可核实为公开内容时直接执行。出现私有材料、范围变化或无法判断实际接收方时，按现有保护规则询问或拦截。 |
| 完全访问权限 | 对已配置、已获准且符合安全规则的服务直接执行。不能借此开通新账号、接受新费用或绕过本机资料保护。 |
| ACP 官方模式 | 引擎自行处理原生搜索。若引擎发出审批请求，沿用官方选项。Veloom 代理的工具只核对宿主管辖的范围，不再叠加 API 三档。 |

- **只问实际动作。** 对可预览的宿主搜索与搜索 MCP，审批卡直接显示「允许通过〈服务〉搜索〈查询词〉吗？」。必要说明合并在这张卡内。统一决策完成后不再重复发起搜索专用批准或通用 MCP 批准。拒绝后不得换服务重问，仍可继续不依赖网络的步骤。
- **区分原生能力。** 部分提供方[无法预览原生查询](../apps/desktop/src/WebSearchPolicy.ts#L509-L538)。需要逐条审批时仅提供可预览通道。其他情况下，若无法在调用前拦截且没有足够授权，先不启用原生搜索。确有搜索请求时再通过统一审批说明引擎将自行生成查询词、接收方和本轮范围。若无法安全延后授权则该通道不可用。禁止为每条聊天预弹联网确认。模型强制搜索且无法关闭时，发送前说明不相容的限制，不能声称已经禁网。
- **保留已有约束。** 仅本机资料仍要求脱敏、可预览服务与逐次核对。已有禁令、撤销、预算、账号和服务可用性优先。换接收方、服务回退、换模型后重新判断。网页读取 `web_fetch` 和用户与模型的正常通信分别处理，批准搜索不能自动批准任意网址读取。设置页只负责服务配置、凭据和既有授权的查看与撤销。

### 三档在同一任务中的差异

下表假设用户没有额外收紧规则，相关工具原本可用。禁用的工具和未授权账号始终不可用。普通文件是指宿主已核验路径、内容类型和版本，且可安全写回的非敏感文稿。

| 具体操作 | 请求批准 | 帮我批准 | 完全访问权限 |
| --- | --- | --- | --- |
| 在成果目录建一份 PPT，并连续修订两次 | 直接执行 | 直接执行 | 直接执行 |
| 改写工作区已有的普通文本原件，当前无变更批准 | 先审变更 | 无法证明可安全改写时先审 | 版本一致且有可恢复副本时直接执行 |
| 模型需要向已获准的服务查询公开的行业标准 | 确认查询或已列明的一批 | 可核实为公开内容时直接执行 | 直接执行 |
| 读取普通公开网页，目标在本任务此前未核准的公开域名 | 确认该网址 | 目标未经核准时询问 | 通过网络安全校验后直接执行 |
| 对已有 Office 原件作强制审阅的批量修改 | 审一次变更集 | 审一次变更集 | 审一次变更集 |
| 将最终报告发给客户，无持续委托 | 核对最终交付 | 核对最终交付 | 核对最终交付 |

### 按操作核对范围

| 实际动作 | 可复用范围 | 必须停下或转入专用流程 |
| --- | --- | --- |
| 本地读取、分页、检索 | 同一项目已允许的根，或用户选中的同一份材料和版本。分页偏移不扩大授权。 | 附件改版、选区变化、可信目录之外、身份变化。项目可读、允许送当前模型、允许交付第三方分别判断。 |
| 新建成果 | 选定输出目录中的允许格式，仅独占新建。只给本任务真实创建的最终路径登记回执。 | 同名不覆盖。自动另存须在已展示的范围内且记录真实新名。对已有文件的覆盖不得伪装成创建。 |
| 续改成果 | 本次新建且上次提交后的文件身份、版本、路径和范围都匹配。每次成功推进版本。 | 用户手改、替换、链接、被其他任务修改、同名重建、工具返回不明确，停止并重新核对。 |
| 原件与批量修改 | 按档位核准明确的文件、基线和变更集。已有的多项 Office 操作可合成一笔。 | 新路径、超出选区、另一次替换或版本冲突需重新审阅。既有强制单次原件规则保留。 |
| 联网和网页 | 沿用[搜索运行时](../apps/desktop/src/WebSearchTurnRuntime.ts#L159-L233)核对本轮服务、接收方和账号。可以一次核对明确列出的网址。 | 搜索和读取网址独立，每次 `web_fetch` 按当前档位判断，不写入跨网址的长期许可。重定向到新接收方、带本地内容的参数不能自动继承。 |
| 已知外部只读工具 | 按服务、登录身份、租户、工具版本、参数可访问范围、数据接收方判断。例如读同一已选日历的不同分页。 | 插件自报只读只是线索。未知工具或不能限制查询参数的接口不得授予任意参数通行权。授权新来源、开通账号仍用现有入口。 |
| 外部写入、发送、发布、支付 | 只可复用同一份已经核对的明确交付，或匹配现有持续委托。授权不可重复消费。 | 变化的正文、收件人、附件、账户、金额或新增目的地都需重新核对。无法证明操作等价时不得用通用卡替代签发。未知 MCP 写保留单次。 |
| 命令与插件 CLI | 保留现有明确允许规则。未来可选固定的受控工具模板，绑定程序身份、参数约束、实际工作目录和环境版本。 | 新模式不新增通配 Shell 放行。命令字符串相同也不能跨工作目录复用。黑名单仍拒绝。普通 Shell 没有文件系统隔离，不能用项目路径声称其运行范围受限。 |
| Computer Use | 沿用应用级许可、前台保护、专项审批和急停。任务可限制是否可调用。 | 获准操作某应用不等于批准发送。无法识别最终点击后果的驱动不具备可靠的语义限制，严格只读或禁止外发时不提供这种通道。 |
| Loomi、简报、后台与定时任务 | 主窗和小窗各自绑定真实运行。简报保持无工具。已授权的后台来源、定时任务和持续委托使用专用范围。 | 前台模式绝不传给无人值守任务。仅本机资料转云、持续关注、修改采集范围、长期委托独立确认。后台缺少许可返回待处理原因，不抢前台。 |

## 实现

### 移除搜索开关后，模型怎样发起搜索

[原路线图 B1](DesktopExperienceRoadmap.md#L105-L111) 中独立的「本轮允许搜索」交互由本方案取代。保留搜索服务、引用、费用记录、数据保护和后台任务的原有能力。待四阶段和独立事项收尾合入后再接入。源码链接指向实验基线 `4561e8d`，另对照了收尾分支 `8668053` 中的搜索修复，以下为实施要求。

1. **移除独立入口和前置条件。** 删除 [AppComposerAndChat](../packages/ui/src/app/AppComposerAndChat.tsx#L94-L107) 经 [Composer](../packages/ui/src/components/Composer.tsx#L552-L560) 到 [ComposerInputFooter](../packages/ui/src/components/ComposerInputFooter.tsx#L291-L312) 的 `webSearchSlot`，以及 [LoomiComposer](../packages/ui/src/components/LoomiComposer.tsx#L893-L907) 单独挂载的 旧 `WebSearchControl`（基线 `4561e8d`）。同步移除依赖手动选择的草稿状态和开启确认框。不能把原组件藏起来、挪进子菜单或让它在后台默认开启。
2. **先让模型能提出申请。** 当前 [WebSearchPolicy](../apps/desktop/src/WebSearchPolicy.ts#L502-L520) 要求 `request.enabled === true`，直接删除控件会让模型失去可请求的工具。前台先由主进程按会话、项目、连接、服务可用性与禁令决定是否提供搜索工具。可申请并不表示允许发送查询。模型在需要时提出结构化搜索请求，不能靠聊天关键词判断，也不能在每次发送时伪造 `enabled: true`。简报、连通性测试和定时任务继续走各自规则。
3. **查询发出前执行一次统一判定。** 在 [工作区工具分发](../apps/desktop/src/WorkspaceTools.ts#L542-L585) 解析真实服务、参数、资料来源和费用，按当前档位返回直接执行、请求批准或拒绝。复用 [搜索服务选择](../apps/desktop/src/WebSearchPolicy.ts#L612-L649)、[已有授权存储](../apps/desktop/src/WebSearchPolicy.ts#L315-L365)和[派发前复核](../apps/desktop/src/WorkspaceWebSearch.ts#L612-L634)。把「仅本机」核对并入实际查询卡，材料来源无法确认时不得视作公开。未批准前不能向搜索服务发送查询或开启会自行检索的原生能力。
4. **区分本次执行与长期授权。** [现有搜索运行时](../apps/desktop/src/WebSearchTurnRuntime.ts#L205-L233) 可能根据 `approvalMode: "session"` 登记会话许可。档位自动放行、单次同意和已有会话许可要分别处理。不得用 `session` 表示本次免询，也不能把未指定模式当成已获原生搜索授权。保留收尾分支中显式 `per_call` 只选可预览服务、Loomi 授权范围一致、失败不误消费决定的约束。实际派发前复核账号、服务、策略版本与撤销信号，执行结果沿用原有引用与用量记录。

### 连接分流与现有代码

1. **普通对话**复用 [UseChatActions](../packages/ui/src/app/UseChatActions.ts#L462-L479) 和 [MainIpcCore](../apps/desktop/src/MainIpcCore.ts#L338-L414) 对官方模式的选择与保存。发送时按实际连接分流。ACP 只接受引擎声明的 `modeId`，API 使用独立的 `preset` 和受限的 `overrides`，两者互斥，均带配置版本。不要把 API 档位塞进 `modeId` 或写回全局 `PermissionPolicy`。切换供应商时清除旧菜单、旧请求与待答卡，丢弃晚到回包。草稿、已建会话、重答与分支共用这条规则。
2. **ACP**不把原生模式名称翻译成 API 档位。官方若明确发起审批，默认按原选项交给用户处理。宿主只施加必要禁令并处理自己能证明已经批准的同一调用。允许自动回传时必须存在 `allow_once`，不能自动选 `allow_always` 或猜测未知种类。只有长期选项时明确显示作用域，让用户决定或取消。会话记忆关闭时不得代选长期许可。核对 [Office 中继](../apps/desktop/src/MainAcpSession.ts#L505-L545)与[工具关联](../apps/desktop/src/AcpInteractions.ts#L354-L433)，避免对一次签发重复询问。引擎本身仍要求独立批准时保留。没有可选模式时跟随当前引擎，有明确选择却未能应用时不发送，提示实际状态。
3. **Loomi** 目前[选择器](../packages/ui/src/components/LoomiModelChoice.tsx#L13-L21)仅含供应商和模型，[前台模型](../apps/desktop/src/LoomiExecution.ts#L59-L76)未带 `modeId`。把官方模式经主窗和小窗请求传入 [TurnModel](../apps/desktop/src/SharedTurn.ts#L50-L59)，复用[首次连接设置](../apps/desktop/src/MainAcpSession.ts#L644-L652)。[复用连接](../apps/desktop/src/MainAcpSession.ts#L90-L105)会提前返回，应在[池内独占期间](../apps/desktop/src/LoomiExecution.ts#L382-L404)对每次运行核对、切换实际模式。切回引擎默认而无法恢复时重建。避免把权限偏好塞进决定历史连续性的对话键。历史和授权分开。
4. **API**在 [SharedTurn](../apps/desktop/src/SharedTurn.ts#L66-L121) 建立任务策略，复用 [DirectPermission](../apps/desktop/src/DirectPermission.ts) 的请求与回执，拆出执行前判断。由工具在解析路径、目标、版本后给出实际影响，逐步替换 `permKey` 字符串前缀判断。已明确要求询问的操作不可再次经过旧全局自动放行分支。托管成果、[草稿](../apps/desktop/src/WorkspaceTools.ts#L786-L824)、画布选区与[插件入口](../apps/desktop/src/InteractiveMcp.ts#L25-L52)都要校验。
5. **通信和卡片**沿用 [Preload](../apps/desktop/src/Preload.ts#L310-L336)、[IpcSchemas](../apps/desktop/src/IpcSchemas.ts#L686-L699)、[聊天](../apps/desktop/src/MainIpcCore.ts#L543-L559)与 [Loomi 小窗](../apps/desktop/src/LoomiPopup.ts#L158-L171) 的提交链路。传选择和主进程签发的目标句柄，不能传「已经批准」布尔值。沿用[普通对话卡片](../packages/ui/src/app/AppChatTimeline.tsx#L620-L645)和 [Loomi 卡片](../packages/ui/src/components/LoomiPermissionCard.tsx#L38-L45)。明确区分「仅本次 / 本任务 / 本会话 / 始终允许」。保留[任务签发](../apps/desktop/src/CoreDelivery.ts#L469-L568)和[长期委托](../apps/desktop/src/ActionDelegations.ts)。
6. **设置与后台**保留 [StoreHelpers](../packages/config-store/src/StoreHelpers.ts#L125-L188) 中的历史数据供迁移。更新[撤权与清缓存](../apps/desktop/src/MainIpcSettings.ts#L21-L93)时同步清理匹配的任务与待答请求。现有 [TaskPermissions](../apps/desktop/src/TaskPermissions.ts#L106-L137) 与 [MainScheduledRuns](../apps/desktop/src/MainScheduledRuns.ts#L162-L210) 服务定时任务，保留独立的权限来源。后台缺少许可时记录待处理，不向前台借权。

**文件与命令的现实限制**

现有文件工具使用[项目路径校验](../apps/desktop/src/WorkspaceTools.ts#L690-L733)，而[普通 Shell](../apps/desktop/src/WorkspaceToolsCommand.ts#L143-L209)仅设置工作目录并启动子进程。安装 DSH 审批模块不会使 Shell 自动获得文件或网络隔离。首版不新增任意路径写入，不按 `cwd` 推断命令安全。无法落实只读或禁网时关闭对应通道，不能声称整机已被隔离。完全访问的说明应随当前工具能访问的范围变化。

### 生命周期和决策顺序

1. **建任务。** 普通对话在 [executeChatTurn](../apps/desktop/src/MainTurnExecution.ts#L89-L154) 获得本次控制器并确定实际接收方后，由主进程产生 `taskId`。一次用户发送下的多轮工具调用、流式续跑和等待同属一个任务。下一次普通发送、重答、分支和手动重试建新任务。Loomi 用 [LoomiRuns](../apps/desktop/src/LoomiRuns.ts#L160-L178) 的运行身份加本次尝试号，不能用连接池键代替。后续「沿用上次成果继续修改」可由用户点击具体成果建立新范围，复核最新版本，不因文字里出现「继续」自动续权。
2. **确定上下文。** 主进程绑定用户身份、工作或个人域、项目与真实目录、会话、任务、供应商实例、账号、模型、实际接收方及策略版本。工具再绑定服务指纹和数据来源。只存内部标识和必要摘要，不持久保存命令、令牌或完整工具参数。同一连接可保留普通模式偏好，换供应商不能带走批准记录，历史可以接续与工具能执行是两个决定。
3. **先筛可用工具。** 在接入 MCP、构造工具清单和加载能力提示时移除确定禁用项。需要用户确认的动作仍可提出申请。按需连接可避免只读任务启动无关插件。模型看到的清单与执行侧使用同一决策来源。任务范围不可提升插件、项目或引擎本身的能力。
4. **解析真实影响。** 工具适配层校验参数、解析真实路径、区分创建与覆盖、确定数据接收方、冻结本次参数和目标版本。一个动作有多项影响时全部满足才执行。例如从本地文件生成远端图表要同时判断文件读取、向服务提交内容和写回项目。对宿主不能可靠识别的动作，使用专用确认或拒绝。
5. **作决定。** 按「硬禁止或已撤销 → 专项审批或既有签发 → 明确要求逐次确认 → 有效任务或会话授权 → 当前允许的默认策略 → 按需询问或后台阻断」执行。用户自定义只读时拒绝写入，不弹升级卡。先按用户选择收窄，设置中关闭自动放行只表示需要批准，禁止操作则不能用确认卡解除。无法判定时不自动执行。
6. **派发与回执。** 卡片只带限定选项，主进程记录请求所属窗口、任务、操作编号、目标摘要、参数指纹和有效期。先登记待答再推送，防止取消与回执相撞。用户选择后和实际派发前复查策略、来源、目标与取消信号。单次批准先占用再派发。对外写超时标记结果待核对，禁止自动重发。授权去重不代表工具调用去重。
7. **撤回与结束。** 任务结束、停止、切换账号或模型、禁用插件、修改敏感目录、恢复备份时使相应授权失效。清空授权也取消对应待答项。变更增加权限只对新选择生效，收紧即时生效。未派发动作停止，已发生操作如实记录，不能承诺撤销外部效果。重启后临时范围为空。只有显式配置的偏好和已存在的持久授权机制可保留。

### 成果续改需要什么证据

用主进程管理的成果记录保存 `taskId / projectId / 实际路径 / 对象身份 / 版本 / 最近写入操作 ID`。后续编辑必须同时验证全部字段。用户选定目录只能扩大新建位置，不得把该目录所有旧文件变成可写。

- [createUniqueProjectFile](../packages/shared/src/ProjectFiles.ts#L163-L182) 用独占方式创建并可能自动改名。[Office 生成](../apps/desktop/src/OfficeWorkspaceOps.ts#L33-L61) 会补后缀。权限检查要覆盖最终路径和最终扩展名，不能只相信模型请求名或是否存在的旧快照。
- [guardDocumentEdit](../packages/shared/src/DocumentIdentity.ts#L25-L43) 和 [saveEditableText](../packages/shared/src/ProjectFiles.ts#L184-L223) 提供版本复核。生产实现还需将任务记录与写入器返回的身份和版本绑定。禁止仅通过 `onWrite(path)` 把任意已有文件登记成新成果。目录变化、符号链接、硬链接、外部写入竞态无法安全核实时退回副本或核对。
- [现有 Office 编辑](../apps/desktop/src/WorkspaceToolsExtra.ts#L866-L898) 的单次标志继续适用于原件。只有宿主能证明为本任务创建且版本连续的文件才走「续改成果」。未能证明时不得删除 `onceOnly` 以获得表面上的提速。

## 验收

**第一批**先隔离 ACP 回调与全局自动批准，补仅长期选项的回归。复用普通对话和 Loomi 的模型级联菜单，处理草稿、连接复用、真实回执、撤权和旧设置迁移。先接好工作区成果、搜索调用审批和专用签发，再同时撤下所有独立搜索入口，三档必须有真实行为差异才展示。某执行器能力缺失时明确禁用对应范围。

**第二批**将本地实现的单次越界流程用于能限制目标的执行器，接入可验证的外部只读范围和批量审阅。审查模型留到有代表性样本时单独评估，记录每个任务减少的打断、额外模型请求、耗时、费用与错放。出现越权或重复提交时关闭对应自动许可，恢复人工核对。

| 编号 | 必须通过的场景 |
| --- | --- |
| T01 | 普通对话和 Loomi 主窗、小窗完成同一组 10 步任务。旧设置允许任务授权时，首次确认后最多 1 张成果卡。发送前已有明确成果范围时 0 张执行中成果卡。核对所有文件内容和未授权原件。 |
| T02 | API 自定义只读遇到写入、命令、持续关注和桌面控制时无副作用。工具清单、直接调用、弱工具模型回退、插件与托管目录均验证。 |
| T03 | 原件、同名改名、同路径替换、外部手改、目录替换、硬链接、符号链接、扩展名补全和选区限制。错误目标写入为零，遇到冲突保留用户版本。 |
| T04 | 同一命令换目录、换运行环境，外部只读换账号、参数越界、升级服务、变更插件。旧决定均不直接放行。不得把未知写入当作只读。 |
| T05 | 同时开两会话和两个 Loomi 运行，切供应商、模型、账号和工作域，分支、重试、恢复备份、重启。授权不串用，持久偏好不会重新激活旧任务。 |
| T06 | 同范围并发申请合并一次。答复前撤销、双窗同时答复、双击、旧卡回调、撤权后缓存写回、拒绝后同义重试。无新增误派发。 |
| T07 | 用户已审阅最终交付时只有专用签发。改收件人、正文、附件或版本必须重审，超时不重复发送，永久委托只在自身范围内生效。 |
| T08 | 明确禁止联网、仅本机、未授权接收方、未开通的 MCP、简报、应用拒绝与急停优先。后台不继承前台授权。 |
| T09 | ACP 模式切换、原生批准、中继批准和协议追问分别计数，确认不把临时同意写为永久。不能约束的引擎不得显示虚假的只读保证。 |
| T10 | 升级旧配置并检查每条规则的实际效果。主窗、小窗、通知和设置页显示一致。日志只存必要范围、决策来源和结果，不能保存敏感正文或完整传参。 |
| T11 | 用模拟 ACP 覆盖只给长期允许、只有拒绝、两种允许共存、回包不匹配、加载延迟、无模式和 Loomi 池复用。未获明确同意时长期批准次数必须为零。 |
| T12 | API 三档与单项调整逐一验证。已有联网禁令不能被档位解除。检查宿主、MCP、原生、强制搜索、服务回退、旧会话许可与网页读取。普通搜索同一范围不能重复确认。 |
| T13 | 参考 DSH 验证同级、收窄、单次越界、无审批服务、授权撤回、取消与过期。卸载 Computer Use、缺少 DSH 客户端或审查超时均不能自动扩大权限。 |
| T14 | 在同一对话中 API → ACP → API，另开不同供应商对话并发运行。检查菜单、审批缓存、真实派发和跨域历史接收方。普通档位可按原作用域恢复，完全访问和临时批准不得迁移。 |
| T15 | 普通对话、快捷输入、Loomi 主窗和小窗均从现有模型菜单进入「授权模式」。验证悬停、点击、方向键、Esc、勾选、窄窗定位与切换连接。无新增权限按钮、搜索按钮、菜单内搜索开关或独立开启弹层。 |
| T16 | 用同一条公开查询实测三档，全程不操作任何联网控件。请求批准时仅一张实际查询卡，批准前或拒绝后搜索服务收到零次请求。帮我批准与完全访问在满足条件时均不弹卡且只派发一次。普通聊天零搜索请求、零搜索卡。另验仅本机、失败重试、撤销及切换连接，无错误复用。 |
| T17 | 用同一组模型数据在常规和快捷输入中切换 CLI，覆盖无模型、延迟回包、冗余前缀、同品牌不同连接、长权限名及图标加载失败。收起时供应商仅占图标位，不残留上一连接的文字。展开时可区分完整名称，实际模型 ID 不变。检查窄窗下的推理强度、权限、发送按钮及 Loomi 图标。 |

迁移 [原搜索组件测试](../packages/ui/src/components/WebSearchControl.test.tsx#L78-L119)中依赖独立开关的交互断言，改为从模型菜单选档并触发实际搜索。保留拒绝、撤销、隐私提示、引用和 [Direct API 搜索回归](../scripts/DirectApiWebSearchRegression.test.ts) 的行为覆盖。用模拟搜索服务的实际收件次数核对，不能只凭按钮或卡片数量验收。

上线前在真实 Electron、隔离配置和固定模型上比较旧版与候选版，统计每个成功任务的权限卡次数、用户决定次数、自然语言重复追问、首次等待时长、拒绝后的再问、任务完成率和误放行。失败与取消任务单列，不能通过隐藏工具或跳过步骤换取更少请求。已验证旧版 Direct 路径、成果范围原型、模拟 ACP 回调和 DSH 单次审批函数。新档位及界面实测见[联合执行记录](DialogExecutionPlan.md#执行记录)。独立模型审查仍为研究选项。

### 复验研究记录（仅历史对照）

macOS、Node 24、Veloom `4561e8d`，项目依赖已安装。从研究工作树根执行以下命令。DSH 放在临时目录，不修改项目依赖。脚本核对受跟踪源码、npm 入口摘要及断言，临时文档送往系统废纸篓。旧提交 `7862650` 可不带最后的模块目录重跑原实验，对照 [旧结果](../research/TaskPermissions/Results.json)。

```sh
set -e
set -o pipefail
study=research/TaskPermissions
deps="$(mktemp -d -t VeloomPermissionDeps)"
trap '/usr/bin/trash "$deps"' EXIT
printf '%s\n' '{"name":"veloom-study","version":"0.0.0","private":true}' > "$deps/package.json"
npm install --prefix "$deps" --save-exact --ignore-scripts --no-fund --no-audit @deepseek-ai/dsh-sandbox@0.3.0-rc.4
node --import tsx "$study/PermissionProbe.mjs" "$deps" | diff - "$study/ComparisonResults.json"
```

原型只处理顺序执行的受控样本，没有并发写入保护、真实 UI、应用授权变更或生产级签发能力。正式实现需保留 [Office 回归](../scripts/OfficeCapabilitiesRegression.test.ts)、[集成权限回归](../scripts/IntegrationRegression.test.ts)、[ACP 关联回归](../scripts/AcpMcpApprovalAndElicitationRegression.test.ts) 和 [高风险单次限制](../scripts/FullProjectAuditRemediationRegression.test.ts#L109-L160)，再增加以上新场景。
