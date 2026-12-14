# Veloom 全项目深度安全与架构审计报告（非脉络子系统及跨模块衔接专项）

> **审计基线**：`main` @ `58ca1ad`（2026-12-14）
> **审计范围**：覆盖 `apps/desktop`（Electron 主进程、IPC、窗口/Webview、定时调度、Office 编辑、语音与 CLI 安装器、备份与数据库）、`packages/acp-gateway`（ACP 协议网关、直连 API 流式客户端、外部 MCP 桥接）、`packages/workspace-mcp`（内置工作区 MCP 服务）、`packages/config-store`（配置与凭据存储）、`packages/ui`（渲染层编辑器、预览沙箱与工作台），以及**各子系统与「脉络（Context Loom）」之间的跨界衔接契约**。
> **关联报告**：针对「脉络」内核本身的 20 项 P0 与 12 项 P1 复核及增量审计见 [`DeepAuditRound2.md`](file:///Users/baymax/HES/Veloom/docs/DeepAuditRound2.md)。

---

## 一、总体评估结论

Veloom 在本地路径防逃逸（`resolveProjectPath` + `O_NOFOLLOW`）、对话引用脉络的模型实例钉扎（`ChatMatterReferences`）以及权限确认单渲染帧校验（`ownsLoomFrame`）上做了扎实的工程设计；但在**无人值守定时任务、Electron 多窗口/多 Session 边界、子进程树生命周期、第三方安装包校验**以及**各主模块与「脉络」的状态同步契约**上，共检出 **6 项致命级 P0 漏洞/缺陷**、**6 项高危级 P1 缺陷**，以及 **7 项跨模块衔接断链（含 1 项 P0、5 项 P1、1 项 P2）**。

核心高危风险集中于四条主线：
1. **定时任务权限裸奔与预算失明**：直连 API 与 ACP 两条定时任务执行链均未接入用户在「设置 → 权限与安全」配置的 `PermissionPolicy`（`protectedFilePatterns` 与 `shellDenyPatterns` 100% 失效），且直连 API 定时任务漏记费用导致美元预算熔断器完全失效。
2. **Electron 渲染与 Webview 特权边界缺口**：`exportHtmlToPdf` 在 `file://` 源下加载未净化 HTML 可读取本机任意敏感文件写入 PDF；`<webview>` 独立分区 `persist:veloom-browser` 未注册权限拦截器，导致任意外部网页默认自动获批麦克风、摄像头、定位等系统权限。
3. **ACP 子进程树泄漏与供应链校验盲区**：`AcpGatewaySession` 关闭时仅终止顶层包装进程、未杀进程组，导致 CLI 代理、stdio MCP 服务和工具子进程长期沦为孤儿进程；离线语音安装器在镜像省略 `integrity` 时可无校验加载原生 `.node` 动态库，且解压逻辑未防御压缩包内符号链接逃逸（Tar/Zip Symlink Escape）。
4. **跨模块与「脉络」状态割裂**：设置变更、插件增删、MCP 授权变更大面积漏调 `loomCore` 同步接口；桌面到期提醒硬编码过滤 `origin === "user"` 把脉络生成的待办 100% 排除在外；备份恢复丢弃 `veloom.sqlite` 中 7/9 张表导致脉络关联对话全部悬空。

---

## 二、非脉络子系统致命级缺陷（P0）

| 编号 | 模块 | 缺陷摘要 | 精确证据（`file:line`） | 攻击/故障链路与真实后果 |
| --- | --- | --- | --- | --- |
| **VP0-1** | 定时任务 & 工具安全 | **后台定时任务（API 与 ACP 双通道）完全遗漏 `PermissionPolicy`，敏感文件保护与 Shell 黑名单 100% 失效** | [MainScheduledRuns.ts:127-141](file:///Users/baymax/HES/Veloom/apps/desktop/src/MainScheduledRuns.ts#L127-L141)、[WorkspaceTools.ts:352,391,422,512](file:///Users/baymax/HES/Veloom/apps/desktop/src/WorkspaceTools.ts#L352)、[TaskPermissions.ts:95-108](file:///Users/baymax/HES/Veloom/apps/desktop/src/TaskPermissions.ts#L95-L108) | ① **直连 API 定时任务**：`MainScheduledRuns.ts:127` 调用 `buildApiWorkspaceToolset` 时**未传入 `permissionPolicy` 与 `runtimeEnv`**，且 `authorize` 为空（`permit` 在 `WorkspaceTools.ts:352` 恒返回 `Promise.resolve(Boolean(task))` 即 `true`）。结果：`read_project_file`/`write_project_file`/`edit_project_file` 中 `isProtectedSensitiveFile(..., undefined)` 恒返回 `{ protected: false }`（项目内 `.env`、私钥均可无感读写）；`veloom_run_command` 中 `if (input.permissionPolicy)`（L512）直接跳过 `evaluateShellCommandPolicy`，**用户配置的 `shellDenyPatterns`（如 `rm -rf *`、`sudo *`）被 100% 绕过**！<br>② **ACP 定时任务**：`TaskPermissions.ts:95` `scheduledAcpPermission` 同样未读取 `PermissionPolicy`，`call.kind === "execute"` 时仅凭 `task.permissions.commands` 直接自动批复 `allow_once`，`read`/`edit` 亦不检查 `protectedFilePatterns`。 |
| **VP0-2** | 定时任务 & 预算熔断 | **直连 API 定时任务漏记 `costAmount` 与 `costCurrency`，导致美元预算上限熔断对后台定时任务完全失明** | [MainScheduledRuns.ts:74-120](file:///Users/baymax/HES/Veloom/apps/desktop/src/MainScheduledRuns.ts#L74-L120) vs [MainTurnExecution.ts:251-254,362-363](file:///Users/baymax/HES/Veloom/apps/desktop/src/MainTurnExecution.ts#L251-L254)、[SettingsSystemIpc.ts:106-123](file:///Users/baymax/HES/Veloom/apps/desktop/src/SettingsSystemIpc.ts#L106-L123) | `MainScheduledRuns.ts:74` 的 `captureUsage` 只累加了 Token 数，完全丢弃了流式网关返回的 `u.cost?.amount` 与 `u.cost?.currency`；`recordScheduleApiUsage`（L96）写入 `usage_events` 时未传 `costAmount`/`costCurrency`（恒为 `NULL`）。这导致高频无人值守的 API 定时任务即使在 OpenRouter 等计费网关上产生高额账单，`computeBudgetStatus` 统计出的定时任务美元花费恒为 `0`，`isBackgroundPausedByBudget` 永远不会触发熔断。 |
| **VP0-3** | 工作区 PDF 导出（Electron 安全） | **`veloom:files:exportHtmlToPdf` 在特权 `file://` 源下加载未净化 HTML，存在本机任意敏感文件读取（Local File Disclosure）与外联探测漏洞** | [MainIpcWorkspace.ts:361-400](file:///Users/baymax/HES/Veloom/apps/desktop/src/MainIpcWorkspace.ts#L361-L400)（对比安全写法 [CorePlanHost.ts:11-18](file:///Users/baymax/HES/Veloom/apps/desktop/src/CorePlanHost.ts#L11-L18)） | `exportHtmlToPdf` 将传入的 `params.html` 写入 `/tmp/veloom-pdf-export-*/document.html` 后调用 `win.loadFile(tempHtmlPath)` 并执行 `printToPDF`。尽管设置了 `javascript: false`，但在 Chromium 的 `file://` 同源规则下，HTML 中的 `<iframe src="file:///Users/.../.ssh/id_rsa">`、`<object data="file:///etc/passwd">`、`<img src="file:///...">` 及外部追踪像素 `<img src="https://attacker/...">` 均会被直接加载并渲染进导出的 PDF 文件中，且该隐藏窗口未绑定任何 `will-navigate` 或 `webRequest.onBeforeRequest` 拦截器。当用户将外部或 AI 生成的文档导出为 PDF 时即可造成本机凭据泄露。 |
| **VP0-4** | ACP 协议网关（进程管理） | **`AcpGatewaySession` 未启用进程组隔离，关闭/取消/超时后所有孙进程（CLI 核心进程、外部 stdio MCP、在途工具命令）永久残留为孤儿进程** | [packages/acp-gateway/src/Client.ts:375-379,520-559](file:///Users/baymax/HES/Veloom/packages/acp-gateway/src/Client.ts#L375-L379)（对比 [CoreConnectorProcess.ts:95-106](file:///Users/baymax/HES/Veloom/apps/desktop/src/CoreConnectorProcess.ts#L95-L106)） | `Client.ts:375` 使用默认 `detached: false` 启动 `this.command`（通常是 `npx`、`node` 包装脚本、`codex-acp`、`agy` 等父包装器），`close()`（L539–554）仅向单个 `child.pid` 发送 `SIGTERM`/`SIGKILL`。父包装器被杀后，其拉起的 CLI 主程序、挂载的全部 stdio MCP 服务（Playwright/浏览器/数据库连接）及正在跑的测试脚本全部脱离管控变为 `ppid=1` 的孤儿进程，持续占用内存、文件锁与端口。在对话停止生成、5 分钟定时任务超时及脉络 S1–S4 频繁短连接场景下尤为严重。 |
| **VP0-5** | 内置浏览器与媒体门户（Electron 安全） | **`<webview>` 持久分区 `persist:veloom-browser` 未设置权限拒绝处理器且漏拦 `will-redirect`，任意外部网站默认自动获批摄像头/麦克风/定位/通知等硬件与系统权限** | [MainWindow.ts:14,291-331](file:///Users/baymax/HES/Veloom/apps/desktop/src/MainWindow.ts#L291-L331)、[SpeechIpc.ts:77](file:///Users/baymax/HES/Veloom/apps/desktop/src/SpeechIpc.ts#L77)、[MediaSession.ts:35-42](file:///Users/baymax/HES/Veloom/apps/desktop/src/MediaSession.ts#L35-L42) | 全仓仅对 `session.defaultSession`（`SpeechIpc.ts:77`）和临时登录分区 `veloom-plugin-auth-*`（`PluginAuthWindow.ts:130`）调用了 `setPermissionRequestHandler`。Electron 中命名分区 `session.fromPartition("persist:veloom-browser")` 拥有独立权限管理器，未设置处理器时 **Chromium 默认自动批准所有权限请求（麦克风、摄像头、地理位置、剪贴板、通知、全屏、MIDI）**！此外 `MainWindow.ts:319` 仅监听了 `will-navigate` 而漏掉了 `will-redirect`，且所有项目共用同一个持久化 Cookie 分区，无跨项目会话隔离。 |
| **VP0-6** | 离线语音与 CLI 安装器（供应链安全） | **`SpeechInstaller` 在镜像元数据缺失 `integrity` 时跳过哈希校验直接加载原生 `.node` 模块；且两套安装器均存在压缩包符号链接越界写入（Tar/Zip Symlink Escape）漏洞** | [SpeechInstaller.ts:79-100,235-261,312-316,390-398,500](file:///Users/baymax/HES/Veloom/apps/desktop/src/SpeechInstaller.ts#L79-L100)、[CliAgentInstaller.ts:436,461-479](file:///Users/baymax/HES/Veloom/apps/desktop/src/CliAgentInstaller.ts#L436) | ① **无完整性兜底**：`SpeechInstaller.ts:241` 从镜像拉取 JSON 元数据时未校验 `tarballUrl` 必须为 `https://`，且当响应中 `dist.integrity` 缺失或格式未识别时，`parseIntegrityHash` 返回 `null`，`streamDownloadFile`（L312–316, L390）**静默跳过哈希校验**，随后解压原生 C++ 扩展 `sherpa-onnx.node` 并在主进程/Worker 中直接 `require` 执行！`CliAgentInstaller.ts:436` 的 `option.binarySha256` 同样为可选。<br>② **Symlink Escape**：`safeExtractNpmTarball`（`SpeechInstaller.ts:80`）与 `assertSafeArchiveEntries`（`CliAgentInstaller.ts:461`）仅用 `tar -tzf` / `unzip -Z1` 检查条目名不含 `..` 或前导 `/`，但 `tar -tzf` 与 `unzip -Z1` **不输出符号链接指向的目标路径**——恶意包只需先包含一条指向外部目录的软链接条目 `pkg/out -> /Users/victim/.ssh`，再包含 `pkg/out/authorized_keys`，即可在 `tar -xzf` / `unzip -o` 时穿过软链接任意覆写宿主机文件！ |

---

## 三、非脉络子系统高危级缺陷（P1）

| 编号 | 模块 | 缺陷摘要 | 精确证据（`file:line`） | 风险分析与复现影响 |
| --- | --- | --- | --- | --- |
| **VP1-1** | `web_fetch` 工具 | **DNS Rebinding（TOCTOU）SSRF 绕过内网封锁，且在企业代理网络下因本机强解 DNS 导致工具 100% 不可用** | [WorkspaceToolsExtra.ts:207-236,294-308](file:///Users/baymax/HES/Veloom/apps/desktop/src/WorkspaceToolsExtra.ts#L207-L236) | `fetchPublicWebPage` 先用 Node `dns.lookup` 校验域名解析结果非内网 IP，随后将原始域名 URL 交给 `electronFetch`（Chromium 网络栈）重新独立解析 DNS 并建连，未绑定首次校验通过的 IP：攻击者通过 `TTL=0` 的重绑定域名可在第二次解析时指向 `127.0.0.1` 或云主机元数据 `169.254.169.254` 读取内网响应。反之，在仅允许通过 HTTP 代理上网、本机无公网 DNS 的企业环境中，`dns.lookup` 直接报解析失败，导致 `web_fetch` 彻底无法工作。 |
| **VP1-2** | Shell 策略守卫 & 执行环境 | **`evaluateShellCommandPolicy` 存在 zsh `=(cmd)` 进程替换、引号拆分与双层括号替换三类绕过，且 `/bin/zsh -lc` 暴露主进程环境变量** | [SecurityRules.ts:54-198](file:///Users/baymax/HES/Veloom/apps/desktop/src/SecurityRules.ts#L54-L198)、[WorkspaceTools.ts:535-552](file:///Users/baymax/HES/Veloom/apps/desktop/src/WorkspaceTools.ts#L535-L552) | ① `WorkspaceTools.ts:535` 优先调用 `/bin/zsh -lc`，而 zsh 特有的 `=(cmd)` 临时文件进程替换在 `splitShellSegments`（L96 仅检查 `<(` 与 `>(`）中未被标记为 `hasSubshellOrRedirect`，可借 `echo =(curl ...)` 命中白名单免确认自动执行；② 引号穿插（如 `r"m" -rf`、`\rm`、`/bin/rm`）可绕过 `rm *` 等 `shellDenyPatterns`；③ 第 144 行 `/\$\(([^()]+)\)/g` 无法匹配含内层括号的 `$( (curl ...) )`，导致前缀型黑名单漏检；④ `-lc` 每次调用都加载用户完整登录态 Profile，且将 Electron 主进程完整 `process.env` 传给子 Shell。 |
| **VP1-3** | Office 生成与草稿工具 | **`veloom_generate_docx/xlsx/pptx` 与 `veloom_propose_*` 漏检 `protectedFilePatterns`，且 `allow_always` 记住授权粒度过大** | [WorkspaceTools.ts:459-510,557-579](file:///Users/baymax/HES/Veloom/apps/desktop/src/WorkspaceTools.ts#L459-L510)、[Server.ts:58-137,144-250](file:///Users/baymax/HES/Veloom/packages/workspace-mcp/src/Server.ts#L144-L250) | ① 直连 API 与 `veloom-workspace` MCP 中的 Office 生成工具均未校验 `isProtectedSensitiveFile`（若用户配置了受保护子目录如 `finance/*` 或 `*.xlsx` 规则会被直接绕过）；② `WorkspaceTools.ts:468` 的 `permKey` 为 `["office_generate", projectRoot, format]`，用户在单个无害文件上点一次"本会话同类操作始终允许"，模型即可免确认在项目任意子目录批量生成 Office 文件；③ `veloom_propose_edit` 通过 `makeCanvasDraft` 读取目标文件内容校验 `originalText`，同样未做 `isProtectedSensitiveFile` 拦截。 |
| **VP1-4** | 主进程 Office 原地编辑与表格预览 | **Electron 主线程直接运行 `JSZip` / `ExcelJS` 全量解压与 DOM 构建，无单文件与解压后字节上限，易触发主界面卡死或 Zip Bomb OOM** | [OfficeInPlaceEditor.ts:79,378-380](file:///Users/baymax/HES/Veloom/apps/desktop/src/OfficeInPlaceEditor.ts#L378-L380)、[OfficeWorkbookPackage.ts](file:///Users/baymax/HES/Veloom/apps/desktop/src/OfficeWorkbookPackage.ts)、[Spreadsheet.ts](file:///Users/baymax/HES/Veloom/apps/desktop/src/Spreadsheet.ts) | 与脉络在独立 Worker 中限定 3MB XML 解析不同，主进程的 `editDocxInPlace`、`editXlsxInPlace` 和 `readSpreadsheetPreview` 直接在主事件循环中将整份 ZIP 载入内存并全量解压 `word/document.xml` / 工作表 XML。高压缩比或几十兆的财务明细 `.xlsx` 会阻塞整个 Electron 主进程数秒至数十秒，恶意构造的嵌套压缩包（Zip Bomb）可直接打爆主进程内存。 |
| **VP1-5** | 定时任务调度器 | **`TaskScheduler.tick` 无并发度上限（休眠唤醒后多任务同秒雪崩），且后台外部授权弹窗强行拉起隐藏主窗口抢夺焦点** | [Scheduler.ts:55-64](file:///Users/baymax/HES/Veloom/apps/desktop/src/Scheduler.ts#L55-L64)、[MainScheduledRuns.ts:41-59](file:///Users/baymax/HES/Veloom/apps/desktop/src/MainScheduledRuns.ts#L41-L59) | ① `tick()` 遍历全部已启用任务并无限制并发调用 `runTask()`：当笔记本合盖休眠后唤醒、或多个项目均配了整点任务时，所有错过的任务在同一毫秒同时拉起多套 CLI 子进程与外部 MCP 连接，造成瞬时 CPU/内存/SQLite 锁争用与 API 429 风暴；② `confirmScheduledExternal` 在主窗口最小化或关闭至托盘隐藏时（`!parent.isVisible()`），会突然强制 `parent.show()` 弹出窗口并叠加模态 `dialog.showMessageBox`，严重干扰用户当前工作流。 |
| **VP1-6** | 凭据安全 & 工程铁则 #3 | **`preferences.json` 明文落盘并跨 IPC 暴露代理账号密码与自定义环境变量；两处 `iron-rule-3-allow` 豁免注释被误用于非临时路径永久删除** | [SettingsSystemIpc.ts:181-184](file:///Users/baymax/HES/Veloom/apps/desktop/src/SettingsSystemIpc.ts#L181-L184)、[MainIpcCore.ts:598](file:///Users/baymax/HES/Veloom/apps/desktop/src/MainIpcCore.ts#L598)、[SpeechInstaller.ts:96](file:///Users/baymax/HES/Veloom/apps/desktop/src/SpeechInstaller.ts#L96)、[CliAgentInstaller.ts:559](file:///Users/baymax/HES/Veloom/apps/desktop/src/CliAgentInstaller.ts#L559) | ① `networkProxy.url`（常含 `http://user:password@proxy:port`）与 `runtimeEnv.customVars` 未走钥匙串 `SecretCodec` 加密，且在 `getRuntimeEnvCheck`（`proxySummary`）与 `getPreferences` 中原样明文返回渲染进程；② `SpeechInstaller.ts:96` 对正式安装目录 `destDir`（`node_modules/sherpa-onnx-*`）直接 `rm(..., { recursive: true })` 并标注了 `atomic-temp` 豁免，一旦解压中途失败即破坏既有可用安装且不可从废纸篓找回；`CliAgentInstaller.ts:559` 同样直接 `unlink` 了用户 `~/.local/bin/` 下的既有符号链接。 |

---

## 四、全项目与「脉络（Context Loom）」跨模块衔接专项审计

除上述各模块自身问题外，主应用各子系统（设置、插件市场、对话、待办通知、备份恢复、全局搜索、生命周期）与「脉络」交界处存在 **7 处契约失配或通知断链**：

### 衔接 B-1（P0）：设置、CLI 环境与插件/MCP 变更 → 脉络失效同步大面积断链
- **精确位置**：
  - [MainIpcCore.ts:606-629](file:///Users/baymax/HES/Veloom/apps/desktop/src/MainIpcCore.ts#L606-L629)（`veloom:settings:setPreferences`）
  - [MainIpcPlugins.ts:118-168,520-712](file:///Users/baymax/HES/Veloom/apps/desktop/src/MainIpcPlugins.ts#L118-L168)（插件导入/删除/市场安装/外部插件开关/MCP OAuth Token 保存与清除）
  - [MainIpcCliAgents.ts:1-90](file:///Users/baymax/HES/Veloom/apps/desktop/src/MainIpcCliAgents.ts#L1-L90)（CLI 代理安装/适配器安装/登录）
  - [MainIpcCore.ts:238,288](file:///Users/baymax/HES/Veloom/apps/desktop/src/MainIpcCore.ts#L238)（会话取消归档与开启 `loomReferenceEnabled`）
- **断链详情**：
  1. 修改偏好设置时，`MainIpcCore.ts:609` 调用 `coreProvider(previous, profiles)` **漏传第 3 参数 `acpProviders`**，且第 619 行修改 `cliOverrides`、`runtimeEnv`、`cliInstallDir` 时只重置了对话会话缓存，**完全未调用 `rt.loomCore.settingsChanged()`**。
  2. 在插件工作台安装模板连接器、导入本地技能包、删除用户插件、完成远程 MCP OAuth 登录或清除 Token 时，`MainIpcPlugins.ts` 仅在 `togglePlugin` 和 `setPluginSetting` 中通知了脉络，其余入口全部漏调 `rt.loomCore.sourceChanged("plugin")` / `settingsChanged()`，导致脉络持有的 `Authorization` 快照与真实插件状态长期脱节。
  3. 对话归档（`archived = true`）或关闭 `loomReferenceEnabled === false` 时通知了脉络，但**取消归档（`archived = false`）或新开启 `loomReferenceEnabled === true`** 时未触发 `notifyLoom2Updated`，已打开的脉络范围面板无法实时看到新开放的对话来源。

### 衔接 B-2（P1）：系统维护提醒循环 → 脉络产出的全部待办 100% 无到期桌面通知
- **精确位置**：[SettingsSystemIpc.ts:276-299](file:///Users/baymax/HES/Veloom/apps/desktop/src/SettingsSystemIpc.ts#L276-L299)
- **断链详情**：`startSettingsMaintenanceLoop` 每 15 分钟检查未来 2 小时内即将到期的待办，但第 278 行写死了：
  `const actions = (await rt.loomCore.actions()).filter(a => a.origin === "user");`
  脉络从邮件、钉钉、会议纪要及用户手写记忆承诺中归纳生成的待办 `origin` 均非 `"user"`（仅用户在待办列表手工新建的条目才是 `"user"`）。这一过滤直接导致脉络核心产出的所有带明确截止日（`dueAt`）的待办 **100% 不会发出桌面到期提醒**；同时模块顶层的 `notifiedDueKeys` 集合按 `${actionId}:${dayStamp}` 无限累加，长驻后台时不释放旧日期键。

### 衔接 B-3（P1）：应用启动与退出重启链路 → 网络代理抢跑 + 独立后台服务 `SQLITE_BUSY` 锁冲突
- **精确位置**：[Main.ts:103-112,146,256,311,334](file:///Users/baymax/HES/Veloom/apps/desktop/src/Main.ts#L103-L112) vs [packages/context-loom/src/core/Database.ts:138](file:///Users/baymax/HES/Veloom/packages/context-loom/src/core/Database.ts#L138)
- **断链详情**：
  1. **启动抢跑**：非服务模式（`service === false`）启动时，`Main.ts:111` 先执行 `await rt.loomCore.start(false)`，随后第 141 行进入 `openInteractive()` 才在第 146 行执行 `applyPreferencesSideEffects(rt.cachedPreferences)` 设置 Electron 全局代理 `session.defaultSession.setProxy`。在此时间窗内脉络若触发启动期恢复或远端探测，请求将直连绕过用户代理（甚至泄露真实出口 IP 或因无代理超时失败）。
  2. **退出交接锁冲突**：当用户开启"脉络独立后台运行"并退出主程序时，`Main.ts:311` 用 `withQuitTimeout(4000ms)` 包裹 `rt.loomCore.close()`（内部 `CoreWorkerClient.close()` 超时为 5000ms），一旦超时被 `.catch` 吞掉，第 334 行立刻 `app.relaunch({ args: [..., "--veloom-loom-service"] })`。由于脉络 SQLite 采用 `locking_mode = EXCLUSIVE` 且 `busy_timeout` 仅 **250ms**，旧 Worker 尚未退清时新后台进程立即打开同一 `loom-core/state.sqlite` 就会直接触发 `SQLITE_BUSY` 导致独立后台启动失败并自动退出。

### 衔接 B-4（P1）：多源技能与连接器目录 → 对话、插件市场、定时任务与脉络四套口径不一致
- **精确位置**：[ProviderMentionHelpers.ts:125-230](file:///Users/baymax/HES/Veloom/apps/desktop/src/ProviderMentionHelpers.ts#L125-L230) vs [StorePlugins.ts:75-100,347-370](file:///Users/baymax/HES/Veloom/packages/config-store/src/StorePlugins.ts#L347-L370) vs [CoreAutonomousSensor.ts:120-128](file:///Users/baymax/HES/Veloom/apps/desktop/src/CoreAutonomousSensor.ts#L120-L128)
- **断链详情**：
  - **对话 `@mention` 与插件市场**：能扫描 Codex（`~/.codex`）、Claude（`~/.claude`）、Antigravity（`~/.gemini/antigravity*`）宿主已装插件与规则；
  - **直连 API 对话与定时任务（`listSkillsOp`）**：只扫 `~/.agents/skills`、`<configDir>/skills`、`<project>/.agents/skills` 与已启用 Veloom 插件，且 `entry.isDirectory()` 静默丢弃软链接目录；
  - **脉络自主采集（`loadSkillGuidesForCli`）**：调用 `listSkills()` 时连 `projectPath` 都未传，导致同一套技能在对话输入框里能 `@` 出来，到了脉络和 API 定时任务里却完全找不到。

### 衔接 B-5（P1）：对话引用脉络文档（`loom_note`）→ 消息重试直接报错阻断 & 会话分支丢失引用契约
- **精确位置**：[MainTurnExecution.ts:75-77](file:///Users/baymax/HES/Veloom/apps/desktop/src/MainTurnExecution.ts#L75-L77)、[Database.ts:435-465](file:///Users/baymax/HES/Veloom/apps/desktop/src/Database.ts#L435-L465)
- **断链详情**：
  1. 用户在对话中附带脉络记忆文档（`kind === "loom_note" && a.library`）提问后，若因网络波动或对回答不满意点击**"重新生成 / 编辑重发"**，`MainTurnExecution.ts:75` 直接硬编码抛出 `"历史消息没有保留原文档的接收授权，请在输入框中重新选择脉络资料"`，前端无法原地重发；
  2. `forkSessionFromMessage`（`Database.ts:435`）从历史消息创建分支对话时，原样拷贝了 `attachments_json` 与 `loom_reference_enabled = 1`：一方面新分支对话未经用户在脉络范围设置中勾选却沿用了开启标记（虽然脉络 `selection.chatIds` 未包含新 `forked.id` 不会误读，但 UI 开关显示已开启造成误导），另一方面分支内的历史脉络附件同样无法重发。

### 衔接 B-6（P1）：全量脱敏备份与恢复 → 丢弃会话库表导致脉络已授权 `chatIds` 集体悬空断链
- **精确位置**：[BackupDatabase.ts:7](file:///Users/baymax/HES/Veloom/apps/desktop/src/BackupDatabase.ts#L7)、[CoreAccess.ts:154-160](file:///Users/baymax/HES/Veloom/apps/desktop/src/CoreAccess.ts#L154-L160)
- **断链详情**：`BackupDatabase.ts:7` 硬编码 `const workspaceTables = ["projects", "scheduled_tasks"];`，完全不备份 `veloom.sqlite` 中的 `sessions`、`messages`、`conversation_groups`、`project_org_prefs`、`usage_events`、`scheduled_task_runs`、`scheduled_task_read_grants`。当用户在新机或重装后导入备份时，`state/matters.json` 恢复了脉络库及其 `selection.chatIds`，但主库 `sessions` 表为空——`CoreAccess.ts:157` 立即判定所有已选对话"离线/移除"，触发 `scopeIssue` 警告并阻断对应来源！

### 衔接 B-7（P2）：全局搜索（`veloom:search:global`）未遵守 `protectedFilePatterns`，且工作区工具写回未联动脉络事件脉冲
- **精确位置**：[MainIpcCore.ts:660-800](file:///Users/baymax/HES/Veloom/apps/desktop/src/MainIpcCore.ts#L660-L800)、[MainTurnExecution.ts:199-203](file:///Users/baymax/HES/Veloom/apps/desktop/src/MainTurnExecution.ts#L199-L203)
- **断链详情**：
  1. `WorkspaceToolsExtra.ts:440` 在 AI 搜索文件时严格过滤了 `isProtectedSensitiveFile`，但 `MainIpcCore.ts:696-768` 的全局搜索直接返回命中片段而未过滤受保护文件规则；
  2. 对话或定时任务通过工具写入工作区文件时调用 `markAppWritten(rt, writtenPath)`，但未像 `captureSaved` / `conversationSaved` 那样向已开启"事件变化更新"的 `rt.loomCore` 发送工作区文件变更信号，需等待下一轮轮询周期才能感知 AI 刚生成的项目文档。

---

## 五、全项目分级修复路线建议

| 阶段 | 核心目标 | 具体修复动作 |
| --- | --- | --- |
| **第一阶段：堵住 P0 安全与资金漏洞（1–2 天）** | 修复定时任务裸奔、PDF 本地文件泄露、Webview 默认授权、安装包校验与孤儿进程 | 1. **定时任务接入安全策略与计费（`VP0-1`、`VP0-2`）**：在 `MainScheduledRuns.ts` 中加载 `rt.configStore.getPermissionPolicy()` 与 `rt.cachedPreferences.runtimeEnv` 传入 `buildApiWorkspaceToolset` 和 `scheduledAcpPermission`；在 `captureUsage` / `recordScheduleApiUsage` 中补齐 `costAmount` 与 `costCurrency` 落库。<br>2. **隔离 PDF 导出源（`VP0-3`）**：将 `MainIpcWorkspace.ts:390` 的 `win.loadFile(tempHtmlPath)` 改为与 `CorePlanHost.ts` 一致的 `data:text/html;base64,...` + CSP `default-src 'none'; img-src data:; style-src 'unsafe-inline'`，并拦截所有 `will-navigate` 与 `webRequest` 外联。<br>3. **收紧 `<webview>` 分区权限（`VP0-5`）**：初始化 `session.fromPartition("persist:veloom-browser")` 时显式注册 `setPermissionRequestHandler` / `setPermissionCheckHandler`（默认拒绝硬件与定位权限），并在 `MainWindow.ts:319` 补齐 `will-redirect` 校验。<br>4. **ACP 进程组级清理（`VP0-4`）**：在非 Windows 平台为 `AcpGatewaySession` 启用 `detached: true` 并在 `close()` 中对 `-child.pid` 发送 `SIGTERM` → `SIGKILL`（Windows 使用 `taskkill /PID /T /F`）。<br>5. **强制安装包完整性与防软链接逃逸（`VP0-6`）**：`SpeechInstaller` 与 `CliAgentInstaller` 强制要求 HTTPS 与非空 SHA-256/SHA-512 校验；解压前用 `tar -tvzf` / `unzip -Z -l` 拒绝一切 `l`/`h`（符号链接/硬链接）条目，并使用临时暂存目录原子替换 + `moveToSystemTrash` 替代原地 `rm`（修复 `VP1-6` 铁则违规）。 |
| **第二阶段：打通全项目与脉络衔接契约（2–3 天）** | 消除状态失步、提醒漏发、启动抢跑与备份断链 | 1. **统一配置变更广播（`衔接 B-1`）**：在 `MainIpcCore`（补传 `acpProviders` 并监听 `cliOverrides`/`runtimeEnv`）、`MainIpcPlugins`（所有插件与 MCP Token 增删改入口）、`MainIpcCliAgents` 中统一联动 `rt.loomCore.sourceChanged/settingsChanged`。<br>2. **修复脉络待办提醒（`衔接 B-2`）**：移除 `SettingsSystemIpc.ts:278` 对 `a.origin === "user"` 的过滤（改为排除已归档/暂停/个人静默项），并按当前 `dayStamp` 定期清理 `notifiedDueKeys`。<br>3. **修正启动/退出时序（`衔接 B-3`）**：在 `Main.ts` 中将网络代理初始化（`applyServicePreferences`）提前至 `rt.loomCore.start()` 之前；退出切换独立后台服务时确保 `loomCore.close()` 完成后再 `relaunch`，并将脉络 SQLite `busy_timeout` 从 `250ms` 提升至 `3000ms`。<br>4. **补全备份表与技能目录统一（`衔接 B-4`、`衔接 B-6`）**：在 `BackupDatabase.ts` 中纳入脱敏后的 `sessions`/`messages`/`conversation_groups`/`project_org_prefs` 及 `plugins.state.json`；在 `StorePlugins.scanSkillsDir` 中兼容指向有效目录的符号链接（经 `stat()` 二次确认）并统一宿主技能发现范围。 |
| **第三阶段：纵深防御与性能加固（2–3 天）** | 消除 SSRF 重绑定、Shell 绕过、主线程阻塞与调度风暴 | 1. **`web_fetch` 与 Shell 守卫加固（`VP1-1`、`VP1-2`）**：直连模式下钉扎首次解析通过的公网 IP 建连，代理模式下交由代理侧策略并禁止直连内网字面量；`splitShellSegments` 拦截 zsh `=(`、引号拆分命令名及任意深度括号替换，子 Shell 改用非登录态 `-c` 并按最小白名单裁剪环境变量。<br>2. **细化 Office 权限与 Worker 化（`VP1-3`、`VP1-4`）**：为所有 Office 生成与草稿工具补齐 `isProtectedSensitiveFile` 校验并将 `permKey` 收窄至具体相对路径；将 `OfficeInPlaceEditor` 与 `Spreadsheet` 移入受内存/解压字节限制的 Worker 线程。<br>3. **调度器限流与非侵入通知（`VP1-5`、`衔接 B-5/B-7`）**：为 `TaskScheduler` 增加全局最大并发数（如 `2`），后台任务需外部确认时改用系统通知引导而非强行弹窗抢焦点；支持对话中脉络文档引用的原地重新生成。 |
