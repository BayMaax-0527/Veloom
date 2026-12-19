# Loomi 事件触发与判断增强验收

对应本轮 50 题定稿和第 18 题补答。产品规则见 [主动架构](LoomProactiveArchitecture.md) 和 [Loomi 对话](LoomiAgentArchitecture.md)。这里记录实现位置和可复验的范围。程序负责授权、观测、时钟、队列、版本和执行约束，语义判断由模型完成。模拟模型能检验模型看到了什么、决定如何生效，无法证明真实模型每次判断都正确。

## 核对清单

模块位于 `packages/context-loom/src/lite`、`packages/context-loom/src/core` 和 `apps/desktop/src`。下表测试名均对应 `scripts/<名称>Regression.test.ts`。

| 题号 | 实现和限制 | 验证入口 |
| --- | --- | --- |
| 1–3 | LoomReview、LoomDecisions、LoomLiteDb 按模型计划保存关注原因、对象、期限和复查时间。临时关注不占本人工作列表。单对象、线程、来源可提速，实际采集取决于连接器。 | LoomReassessment、LoomConnectorProbe |
| 4–5 | 到点把条件、采集覆盖、缺口和当前依据交还模型。异常沉默、补救窗口和实际影响由模型判断。 | LoomReassessment 检查到点上下文和静默，节假日及干预时机需业务样本 |
| 6–8 | 旧依据失效时撤回对应未读内容，保留同批无关项。LoomSchedule 控制再次提醒和桌面频次，突破应用免打扰需要用户和模型双重同意，仍服从系统与通知偏好。 | LoomReassessment、LoomEventQuota、LoomDigest |
| 9–10 | 本人纠正的事实须带新证据与变更说明才可推翻。区分假设、现行事实和历史版本，保留手改。生效、失效时复核关联工作。 | LoomReassessment 检查跨年切换、撤回、独立依据和本人更正 |
| 11–15、17 | LoomDecisions 和 LoomRetention 记录经验起点、复查时间、复盘结果。模型区分干预有效、判断错误、事后变化和证据不足，隐式学习不得扩大授权。 | LoomReassessment 可验复查和存储。长期经验迁移、漏判回溯、校准和用户坚持后的解释质量仍需多轮实测 |
| 16 | 模型可请求独立审视。第二个上下文接收问题和原件，原模型复核后作答，紧急初判有失败兜底。 | LoomReassessment |
| 18、32 | 本人在 Loomi 主窗口单独明确委托后，可按时间、事件或组合条件执行。ActionDelegations、ActionMandates 绑定授权、对象、期限、每期记录和回执。允许逐期动态撰写并自动发信。逐次复核实际正文和条件，风险异议不暂停有效决定。授权范围、账号、模型或规则变动会使委托失效。只变更采集额度、汇总时刻或通知偏好时保留有效委托。 | ActionDelegation 用隔离账号、回环 SMTP/IMAP 和临时项目验证。邮件限固定账号、单收件人、纯正文，无附件和抄送。同一委托不同授权时段可发送相同周报，同期防重。文件限已授权的单个 md、txt、rst、docx 或 pptx 内唯一文本替换 |
| 19–20、30 | LoomUnderstand 处理新变化，LoomReview 处理复查。模型失败保留待判进度，不能因渠道标签跳过业务判断。无条件已定闹钟可直接投递。 | LoomReassessment、LiteAgent，涵盖旧库迁移和失败恢复 |
| 21、33、43–45 | CoreConnectorProbe、CoreConnectorWatch、CoreMail 支持授权内的只读探测、绑定资源订阅及定向复查。分别处理访问痕迹与改变已读。故障和恢复交给模型判断。计划可在重启后重研。 | LoomConnectorProbe、LoomEventQuota 使用本地 MCP 服务、回环 IMAP 和模拟工具。未部署公网回调，未逐家接入真实第三方推送 |
| 22、26–27、35 | 目录只提供线索，按需请求原文、版本和后续片段。补查按页执行，逐页核对本轮范围，临时笔记仅供本次分段读取。用已有原件跨批回顾。身份推断、转述去重及传播影响留给模型，不据此决定发送对象。 | LoomReassessment 检查跨批、权限、目录和分段。身份消歧与防误连仍需业务样本 |
| 23–25 | LoomResearch、LiteResearch 要求独立授权、具体事件、原件引文和独立隐私核验。按原问题搜索并读同站 HTTPS 原文，记录出处。无结果时限期定向复查。 | LiteResearch 使用模拟搜索和网页，未实测公网搜索服务可用性 |
| 28–29、31、49–50 | LiteTemporaryScope、LiteTemporaryRemote、LoomTemporary 按目标、期限、目的限制读取。支持具名单文件、本机单对话、单发件人或线程、已绑定插件详情。补充权限申请限具名单文件。自然到期停止读取，已采集内容按原目的收尾。撤权、清除和不留记忆单独处理。汇报依据原话、结果和实际缺口。 | LiteTemporaryScope、LiteTemporaryRemote |
| 34、46 | LoomLiteDb、LoomReview 区分撤回、不可见和清除。保留合并前已捕获的中间版，按顺序给出可定位差异。只有当前有效原件可支持执行。 | LoomReassessment 验证 A → B → A、长文尾部、历史查询与失效依据 |
| 36–38 | LoomCoordination、LoomiExecution 仅向同域同授权的 Loomi 任务传递重大变化。每份重要变化在工具轮次传递一次。结果定稿或暂存后有新证据时，复核答复和将展示的成果，不重放工具。模型明确指出依据过时的草稿和修订保留内容并等待更新。已写入文件只说明影响。普通对话不接收后台注入。LoomNotification 复用 AI 输出完成提醒。 | LoomiExecution、LoomReassessment、LoomEventQuota。未验证真实系统专注模式与全部 CLI 提供方 |
| 39 | 用户开启跨域协同后，独立模型可核对两域已授权材料，主判断只接收关联类型与材料类别，不增加外发权限。 | LoomReassessment |
| 40–42、47–48 | Pulse、CoreContinuity、ConnectorCapture 按滚动 24 小时计合并批次。节省 8、均衡 24、积极 48。普通事件采集间隔 5 分钟。已入队最早一条另计 5 分钟，快速 90 秒。无累计 token 条件。勿扰期间可整理，手动暂停照常生效。 | LoomEventQuota、LoomContinuityPulse、LoomReassessment 验证额度、恢复、十版合一与首条计时 |

## 持续委托的取证

起草和独立复核均可在委托已授权、同一范围内按目录翻页，再按位置补读已采集的有效原文。目录只供定位。起草笔记不传给独立复核，补读、提交时再核对授权和版本。ActionDelegation 用 50 封合成邮件验证模型能找回最早一封的长文末段，并验证撤权、过期、失效和未提供的目录编号均会中断补读。

### 到期前后的核对

- 发信前在已授权发件账号的收件箱中，按精确发件人和本期时段查询。依赖“是否已经回复”时，按本人明确允许的收件对象定向核查已发送，旧委托不扩大读取范围。默认检查固定收件人的来信，模型可按本人原话指定其他确切邮箱。只在纯定时且无需来信的情况下允许显式空列表。读取不完整时留下缺口，不把未读当作没有变化。两轮判断都能看到定向材料、时段和覆盖信息。提交前若来信变化，旧稿失效，交回模型再判断。
- 时间与事件组合时，每期需要新触发依据。本人明确授权沿用同一批准时，登记时记录原话，独立复核使用范围。错过时段不补执行。用对话查询持续委托可查看各期最小结果。委托到期后仅保留最近到期的结果，30 天后清理。撤销委托清掉其检查记录，动作防重与回执另行保存。
- 对指定邮件线程，按同一账户和授权核对收件箱与已发送。暂停的文件夹、缺页和无法识别的线程明确标出缺口。定向读取不会更新整箱进度或撤回其他邮件。临时关注只向登记时的主整理模型交付样本，模型改变或旧记录无法核对时结束本次临时关注。

## 审计补充验收

- 只有明确声明只读的 MCP 工具和宿主核验过的 CLI 只读模板可供后台自主调用。旧版未绑定模板清单的自主技能须重新核对。监听与子进程一同回收。收件箱和已发送分别核对到达时间、UID 与清除边界。
- 同一失败批次重试只扣一次采集额度，服务调用仍计费。用户取消结清该批，后来的变化另排。暂时中断保留进度。主动提醒和本人闹钟分别申请横幅，均遵守通知偏好。
- 旧库和旧备份里原因不明的下线原件只供复核。重获授权后可采集新版本，不能把旧证据直接恢复成现行事实。事实内容可再次生效，每次生效单独记载。口吻样本不作为发布的业务依据。
- 补读按实际取得的新区间推进。单份无进展的材料单独退避。模型要求独立审视后，缺失的复核不能当作同意。公开求证结果只回到原问题和关联依据，不再附加私有目录及补读权限。
- 选择不留记忆时，待判正文和临时判断进度只保存在进程内，旧缓存启动时清理。重启缺失的时段标为缺口。到期不再读取，反复失败的收尾最长一小时，明确撤权立即停止。按文件身份授权时，替换后的同名文件须重新核对。
- 视野可查看和停止活跃的临时关注与持续委托。证据不足的委托保留本期进度，条件明确不成立才可结束本期。文件提交并核实后记录新版本。结果未知时不得盲目重发。本人明确全面禁发可通过独立核对的设置指令开启，解除须由本人在设置中操作。

## 中断和重复执行的验收

| 情形 | 期望 | 回归入口 |
| --- | --- | --- |
| 原件改回旧内容、邮件暂时消失后恢复 | 区分内容版本和发生次序，原始到达事件只触发一次。撤回、清除不恢复 | LoomEventQuota、LiteSources、ActionDelegation |
| 引文不符、旧证据、同文不同范围 | 先单独核对问题引文，保留本人纠正和其他独立工作。已过期材料只供回溯。复查时间和范围独立生效 | LiteAgent、LoomReassessment |
| 长文尾段、公开求证中断、暂停来源积压 | 保存已读区间，模型可明确结束。保留同轮其他求证和复查时间。外部请求状态不明时防止重发。可见性过滤先于分页 | LoomReassessment、LiteResearch |
| 手改、过期假设、再次预警 | 保留本人草稿与敏感提示，旧执行资格失效。只清理关联消息片段。新干预阶段可再报，重复表达合并 | LiteAgent、LoomAlarm |
| 故障恢复与本人闹钟 | 模型确认后再结算所见信号，续判不重复扣采集额度。本人无条件提醒单独计时，遵守主动暂停、勿扰和通知偏好 | LoomEventHandoff、LoomContinuityPulse、LoomDigest、LoomAlarm |

## 复验

```sh
node --import tsx --import ./scripts/NodeCssStub.ts --test --test-concurrency=2 scripts/{LoomPulseRecovery,LoomMemory,LiteStorage,LoomMailboxLifecycle,LoomEvidenceReading,ActionMandateRecovery,LoomReassessment,LoomAlarm,LoomEventHandoff,LiteSources,LoomEventQuota,LoomContinuityPulse,LoomConnectorProbe,ActionDelegation,LiteResearch,LiteTemporaryScope,LiteTemporaryRemote,LoomDigest,LiteAgent,LoomiExecution,LoomiSettings}Regression.test.ts
npm run test:ui
npm run test:loom-eval
```

真实模型抽验用隔离的合成材料，分别检查付款账户短时变化后恢复、已签收办结、带营销标签的限时审批。独立检查模型报告、原件处理、工作状态和实际发布内容。测试不对真实客户发信，不读取真实业务原件。
