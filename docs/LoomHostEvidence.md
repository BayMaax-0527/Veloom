# 脉络后台模型的选择与验证

2026-12-12，macOS Apple Silicon。适用范围为脉络 S1 至 S4 的后台推理。对话中的 ACP 能力、用户主动选择的对话引用和来源插件的授权读取各有独立入口。本文的限制只约束后台模型调用。

## 如何选择

在「设置 → 模型与引擎」选择后台脉络整理引擎和型号。可保存自填型号，也可保留当前受限的选择。脉络不会帮用户改选引擎、账户或模型。运行前会说明受限原因，用户可自行决定是否修改设置。

- 只选一个模型且未单独指定来源时，每一步都使用它。选择跟随默认引擎时使用全局选择的型号，未指定时取该 API 实例的默认型号。旧 API 实例缺少默认型号时，沿用该实例型号列表的第一项。
- 单独选择初筛模型后，它只处理 S1 的分块提取。S2 的事项合并、S3 的判断、S4 的文字准备仍交给主模型。**初筛模型也会收到它处理的原件片段。** 在「脉络 → 范围 → 来源管理」还可按来源另选初筛模型。按来源的选择优先，其次是全局初筛，最后是整理模型。只在本机比对忙闲的日历不交给模型。请分别核对各服务的可见范围。
- 每条路径分别选择思考强度。未另选强度且实例与型号都和默认选择一致时，继承全局强度。OpenAI 兼容通道沿用现有约定，空值和 `off`、`none`、`disabled` 不传 `reasoning_effort`，实际默认行为由服务决定。其他档位按配置发送，失败后不自动更换。
- 主模型或全局初筛受限，先停止整轮推理。单独指定的来源遇到受限模型时，标明该来源的缺口，其他可用来源可以继续。两种情况下都不会将材料改派给另一方。更换凭据、实例、地址、型号或有效强度后，旧授权不能继续使用。修正配置后重新发起更新。

## 当前核验结果

|入口|实测证据|后台处理|
|---|---|---|
|已启用的 OpenAI 兼容 API|单次 `/chat/completions`，仅发系统和用户文本，禁止重定向。只接受指定型号、单一完整答复，拒绝工具、截断、缺失型号和替换型号。|可用。只接受 HTTPS 或本机 HTTP。响应未报用量时保留未知。|
|Codex CLI 0.172.0 原生 app-server|临时线程能确认请求型号和强度，向本机替身发出的请求仍声明了 `request_user_input`。本地替身回报不同型号时，客户端收到的完成通知与正常对照一致。|受限。无法核实所有工具已关闭及每次实际响应型号。|
|`@agentclientprotocol/codex-acp` 2.12.1|适配器配置提供型号、思考强度、速度、代理模式和协作模式。实现另含独立的标题生成调用。标准 ACP v1 完成响应只规定 `stopReason` 和可选 `_meta`。|受限。不复用对话的工具循环。|
|Antigravity CLI（Agy）1.5.27|`--settings` 未提供可核验的全局工具禁用状态，ACP `initialize` 未声明此能力。空配置下 `session/new` 要求认证。|受限。未使用真实账号，未核验登录后的行为。|

这次 CLI 验证没有提交用户数据或调用线上模型。对三路 API 的测试使用独立的本机 HTTP 服务，检查提取并发、凭据归属、同账户串行和汇总顺序。真实普通模型的合成样例见[后续开发版记录](LoomNextVerification.md)。本次结果不能证明其他版本、其他平台或真实多引擎并发已经通过。当前产品对两个 CLI 的后台调用都在发送正文和启动推理进程前停止，升级 CLI 本身不会自动放行。

## 离线复核

### 1. 路由、凭据和取消

在仓库根目录运行以下命令。使用合成材料及本机回环服务，无需配置真实账号。

```sh
node_modules/.bin/tsx --test scripts/LoomEngineProvidersRegression.test.ts scripts/LoomReadRoutingHttpRegression.test.ts scripts/LoomReaderIsolationRegression.test.ts scripts/LoomCoreProviderRegression.test.ts scripts/LoomCoreCredentialsRegression.test.ts scripts/LoomCoreWorkerRegression.test.ts
npm run typecheck
```

[模型选择](../apps/desktop/src/CoreProvider.ts)按实例、型号、有效强度和地址标识单模型。[按来源分配](../apps/desktop/src/CoreRoutes.ts)将主模型、全局初筛和各来源覆盖项组合为本轮标识，分阶段保存实际使用的模型标识。同一服务的相同认证信息共享执行队列。密钥和自定义请求头只在主进程比较，不进入持久化的引擎标识。运行前和发送前共用[接口配置检查](../apps/desktop/src/CoreEngineEndpoint.ts)，[模型调用](../apps/desktop/src/CoreModel.ts)负责读取响应、核对型号和记录服务实际返回的用量。重复实例、凭据不可读、请求头错误和不安全的地址都要在任一路发送前阻断。

### 2. 原生 Codex 对照

1. 使用全新的空工作目录、空 `HOME` 和 `CODEX_HOME`，只保留测试所需的环境变量。沙箱禁止读取用户目录和钥匙串、创建子进程、写入隔离区以外的文件及访问外网。模型端只允许连接临时本机替身的回环端口。不挂载项目、不复制登录态。使用 `codex app-server generate-ts --experimental --out <临时目录>` 核对当前协议。
2. 设置专用 `offline` 本机 Responses 替身，禁止认证和重试。启动 `codex app-server --stdio`。关闭网页搜索、shell、统一执行、插件、应用、浏览器、电脑控制、图像、钩子、子代理、目标及默认提问等功能。经 `initialize`、`initialized` 后调用 `thread/start`。指定 `ephemeral=true`、`allowProviderModelFallback=false`、`approvalPolicy=never`、`sandbox=read-only`，把 `runtimeWorkspaceRoots`、`environments`、`dynamicTools`、`selectedCapabilityRoots` 都置空。
3. 核对返回的 `model`、`reasoningEffort`、`thread.ephemeral`、`instructionSources` 和沙箱。通过 `turn/start` 向替身发送合成短句，指定同一型号、强度、空环境与工作区、只读沙箱和禁用网络的工具策略。记录出站型号、强度、工具声明和回包事件字段，避免记录原文、登录材料或完整请求头。
4. 两个独立空会话均请求 `gpt-5.4` 和 `medium`。替身分别在 `response.created` 和 `response.completed` 回报 `gpt-5.4` 或 `fixture-substitute`，其余内容一致。两个请求都带有 `tool_choice=auto` 和 `request_user_input`。两个会话均收到 `thread/tokenUsage/updated` 和 `turn/completed`，状态均为 `completed`。客户端未收到替换型号或改派通知。`thread/start` 的配置回显只能证明发起时的选择。`thread/sample` 要求已有的源轮次，返回文本和用量也缺少响应型号。
5. 结束进程、关闭回环服务，将临时目录移入系统废纸篓。实测看到临时线程仍会在隔离的 `CODEX_HOME` 下初始化日志、队列和状态数据库，不能凭 `ephemeral` 推断没有本地写入。

### 3. Agy 配置和 ACP 协商

在独立空目录、空 `HOME` 和无外网的隔离环境运行。只允许自身绑定本机回环地址，不提供登录态或真实材料。比较 `agy --settings` 对 `tools`、`allowedTools`、`disabledTools`、`toolChoice` 和 `disableTools` 的反馈，本机版本全部报未知设置。`permissions.deny=["*"]` 和虚构的 `permissions.unsupported=["*"]` 都能越过配置解析，随后均因未登录停止。不能用解析成功证明工具已全部禁用。

启动 `agy acp --stdio --include-default-customizations=false --disable-telemetry --sandbox`。不给客户端文件、终端或 MCP 权限。`initialize` 报告 ACP v1，包含附件、会话、MCP 和追加系统提示等能力，未给出无工具保证。`session/new` 在认证处停止。未发 `session/prompt`，没有对登录后的响应型号或留存行为作推断。

本次复核的本地验收目录为 `脉络后续验收/providers/`。`EngineHostProof.py` 和 `EngineHostProofVerified.log` 是最终隔离对照脚本及输出，`EngineNativeSchema.log` 保存本机协议节选，`EngineGuardsAfter.log` 和 `EngineTypedGuards.log` 记录路由复验及类型检查。开发机绝对路径和测试安装路径不写入产品。

## 后续版本接入条件

1. 通过厂商正式的单次推理能力，在提交材料前确认禁用全部工具、默认插件、历史、项目注入、自动标题等额外调用。仅凭只读、空 MCP、提示词或代理模式不足以放行。按具体版本和协议验证，能力缺失时保留选择并说明受限原因。
2. 使用独立工作目录和最小环境，只传该服务获准使用的认证信息，禁止命令拼接。核验用户指定的可执行文件、服务实例、型号和思考强度。启动后、发送前再次核验当前授权、预算、凭据和取消状态。
3. 用正式的每轮响应字段核对实测型号和结束原因。用对照替身覆盖正常、错型号、缺型号、工具请求、截断、取消、断线和迟到结果。不能拿请求型号填补响应，也不能把上下文占用量当作本次消耗。
4. 超时或撤权时停止整个子进程组并确认退出，清理隔离目录。复核日志、文件、账户和网络范围。按授权完成真实模型与多路并发复测后，再解除对应入口的限制。
