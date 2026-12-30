# 脉络连续历史回放

> **当前评测入口**：原 `HistoryReplay` 离线旧内核回放套件已随旧引擎一并退役。当前 `npm run test:loom-eval` 直接执行 [LiteReplay.test.ts](../scripts/loom-eval/LiteReplay.test.ts)、[LiteSignatureEvalHarness.test.ts](../scripts/loom-eval/LiteSignatureEvalHarness.test.ts) 与 [LiteSignatureParity.test.ts](../scripts/loom-eval/LiteSignatureParity.test.ts)，显式在线对照见 [LiteAcceptance.ts](../scripts/loom-eval/LiteAcceptance.ts)。下方保留历史回放规范供口径核对，完整架构见[脉络设计总纲](LoomDesign.md)。

[脉络设计总纲](LoomDesign.md) 的讨论 48、50 要求普通模型独立合格，并按连续真实历史复核。这里提供离线回归、只读副本回放和分组核验。**所有报告均为 `formalRelease: false`**。合成样例、录制响应和测试替身都不能证明真实模型的效果、实际节省的工时或已获得正式放行。

## 本地运行

在仓库根目录使用项目支持的 Node.js 版本和已安装的依赖。命令行只读指定副本或运行随仓库提供的合成样本，不查找桌面用户配置，不联网取原件或使用线上模型。

```sh
node_modules/.bin/tsx --test scripts/loom-eval/History*.test.ts scripts/loom-eval/RecordedCore.test.ts
node_modules/.bin/tsx scripts/loom-eval/HistoryReplay.ts
node_modules/.bin/tsx scripts/loom-eval/HistoryReplay.ts --group ordinary --details
node_modules/.bin/tsx scripts/loom-eval/HistoryReplay.ts --notifications disabled --details
```

上述命令用固定回答模拟各档模型，检验的是处理顺序、隔离、增量、行动与提醒。各组名称只表示预定分工。整体设计与正式放行条件见[脉络设计总纲](LoomDesign.md)。

不指定 `--group` 时逐组启动互相独立的新库。`ordinary` 全程普通模型，`mixed` 的 S1 使用同一普通模型、S2 至 S4 使用高智力模型，`high` 全程高智力模型。各组单独列出失败、未验和达标状态。旧内核缺少按来源签发的模型授权时，混合组报告 `unsupported / mixed-unavailable`，不得把普通模型的回答改报成高智力型号。

默认 `--notifications enabled`。回放只在隔离库中模拟用户开启提醒，实际执行内核的简报生成、认领和去重，不发桌面通知。最后一条命令是关闭提醒的对照，正常情况下各组 `outcome` 为 `complete`、`check` 为 `unverified`，进程退出码为 2。关闭提醒无法验证启用后的打扰程度。脚本显式传入空目录参数时会停止，避免意外改跑合成样例。

|退出码|含义|
|---|---|
|0|所选组完成且自动检查达标，或按要求停在 `paused`。暂停时 `review` 为 `not-opened`。|
|1|清单、目录、命令参数、断点或评审凭证等无法校验。|
|2|所选组至少一组失败或未验。查看该组 `outcome`、`check`、`failures` 和 `unverified`。|

### 逐日暂停与续跑

```sh
node_modules/.bin/tsx scripts/loom-eval/HistoryReplay.ts --group ordinary --stop-after 15
node_modules/.bin/tsx scripts/loom-eval/HistoryReplay.ts --group ordinary --resume "$PAUSED_ROOT"
```

将 `PAUSED_ROOT` 设为第一条输出中的 `runs[0].root`。暂停和续跑都要求明确指定一个组。使用文件副本时，两条命令都要带下节的三项目录参数。续跑只接受同一临时目录、实例、分组、模型、清单、通知开关和已封存的序列。通知认领和当天凭证在同一事务内写入。续跑前核对通知状态摘要，拒绝被改动的状态和早期没有通知凭证的断点。重建前序可见范围时只读旧材料，不重跑已封存日期。调用已发出但结果未知时拒绝自动重发。拿到可核验的迟到结果会记录消耗，丢弃内容，再次运行时只继续未封存日期。

每组独立使用系统临时目录下的 `veloom-history-XXXXXX/loom-core/state.sqlite`。数据库含原件、引用、文档和建议，应按材料权限保护。默认 macOS 在报告生成后将本次新建的测试库移入废纸篓。`--keep`、`--stop-after`、`--resume` 或非 macOS 会保留目录，便于核对。结束后仅将自己的测试目录移入系统废纸篓。禁止传入正式库或用户工作区。

## 准备三个互不包含的目录

```sh
node_modules/.bin/tsx scripts/loom-eval/HistoryReplay.ts \
  --archive "$ARCHIVE" --recordings "$RECORDINGS" --review "$REVIEW" --details
```

所有文件为 UTF-8 JSON。严格解析，拒绝未知字段、非普通文件、文件链接和超过 64 MiB 的单个文件。计划中的摘要按 [Contracts.hash](../packages/context-loom/src/core/Contracts.ts) 对单个解析值计算，递归排序对象键，保留数组顺序，计算 `SHA-256(JSON.stringify([value], canonical))`。文件缩进不影响结果。开始前由评测方固定授权副本、模型参数、预算、评审标注与阈值，区分校准和从未用于调试的留出时段。摘要用于核对一致性，材料的合法来源与真实性仍需独立确认。

|目录|文件|内容|
|---|---|---|
|原件 `ARCHIVE`|`Plan.json`|见 `HistoryInput.ts`（已退役）的 `planSchema`。固定格式 `veloom-history-1`、材料类型 `synthetic` 或 `authorized-copy`、用途 `calibration` 或 `holdout`、授权编号、时区、本人、来源、每日截止时点和摘要、两套型号与版本、推理强度、预算及 `reviewHash`。|
|原件 `ARCHIVE`|`Day0001.json` 至最后一天|每日 `{ until, sources }`。每个预定来源恰好一张 `{ source, state, events }` 凭证，零事件也要报。|
|录制 `RECORDINGS`|`<group>/Plan.json`|`{ archive: hash(plan), group, days }`，`days` 逐日存放该组录制数组的摘要。每组独立。|
|录制 `RECORDINGS`|`<group>/Day0001.json` 等|按请求发出顺序存放数组，没有调用时为 `[]`。每项有 `requestHash`、`stage`、`routeHash`、可选 `source` 和 `response`。请求摘要按 `hash(stage, system, input)` 生成，来源另核。响应保留服务实际回报型号、正文和确有凭证的用量，详见 `HistoryModels.ts`（已退役）。|
|评审 `REVIEW`|`Answers.json`|见 `HistoryReview.ts`（已退役）的 `sheet`。含 `items`、应无调用且无新打扰的 `quiet` 日期、`minimumRecall` 和 `minimumPrecision`。`hash(answers)` 必须等于 `plan.reviewHash`。|

`HistoryHost.test.ts`（已退役）曾提供完整的文件构造、录制、暂停与续跑示例。第一阶段结束时，后半个月的日文件和答案文件尚未创建。历史合成原件 `HistorySamples.ts` 与评审标注 `HistoryAnswers.ts`（均已退役）曾分开维护。真实原件、录制正文、答案、凭据和测试库均不应提交到仓库。

### 可见时点与缺口

- 时区固定为上海。时间统一写成带毫秒的 UTC 字符串，例如 `2026-11-02T09:00:00.000Z`，相邻截止时点相隔 24 小时。首日给出当时可见的原件。其后只报上次截止之后、本次截止及以前的变更。
- 来源支持 `workspace`、`mail`、`sent`、`capture`、`calendar`、`chat`、`cli` 和 `mcp`。`coveredFrom` 表示可靠副本的起点。内核按近 7 天深入、第 8 至 30 天概览处理。缺少首轮前史时如实记缺口。超过 30 天的定向查证和现网连接器另验。
- `listed` 表示当日清单可靠。`put` 事件中的 `at` 是当前版本首次可见时点，`item.when` 是原件时间，可早于 `at`。未来的日程可以写在当时已可见的正文中。覆盖文件须换版本，同一来源、对象和版本下改变内容会阻断。`remove` 按对象撤下。
- 无法还原当日视图时填 `gap`，已撤权填 `revoked`，两者都不能带正文。之后恢复时用 `restored` 重新提供当时有权读取的完整清单。所有来源都撤权的日期记 `suspended`，不调用模型。
- 每日封存后才推进时钟。实际运行耗时独立计量。重复变更不应产生新建议。无新增事件也可能有窗口过期、撤权或待续，例如样本第 22 天有旧证据退出窗口。样本另列 17 个无变化日，要求零模型调用。

## 核对输出

`--details` 增加每日的时间、输入与可见范围摘要、实读与复用数、覆盖、输出与证据摘要、风险文档数、建议增减、通知认领、调用与成本凭证。日记录和变化前文档保留在隔离数据库中。命令行不输出原文、完整提示词、标签内容或模型凭据。日期、摘要与计数仍须按评测约定保管。

- 每个标注绑定独立事项、来源对象与版本、有效日区间、必要文本、排除文本和必要来源。`act` 需要对应类型且可审核的新建议，每条建议只计一次。`wait` 需要具体待核信息且不能催办。`silent` 不能有相关动作，只有明确标注 `allowNoDocument` 且核实读到原件时才允许无文档。全部弃答仍计漏判。
- `timeline` 的 `firstAlert` 记录首次命中新建议的时点，`timingBasis` 为 `suggestion`。这项数据不能用来推算桌面通知送达时间。`leadMs` 为本人处置减去首次命中时点，晚报保留负值。缺参照时为 `null`。未完成评审窗口计入 `unscored`，只与这些窗口匹配的建议列入 `unscoredActions`，暂不参与精确率计算。没有样本的比例为 `null`。同一事项有行动建议时，即使只引用另一份材料，也不能把该事项判为等待或静默。
- 至少连续 30 天、来源完整、有可核验调用、三类标注均有样本、静默日及无变更日均有观测、开启提醒且实际认领过提醒，才有资格通过自动核对。覆盖率分母为计划天数，分子为已封存且完整覆盖的天数。全部撤权日虽应停止调用，仍无法证明当天完整覆盖。`ordinary` 独立判定。`independentChecks` 要求三组在同一类运行方式下逐组达标。即便是 `true`，也只覆盖所选材料及核验方式。`formalRelease` 始终为 `false`。
- 逐次用量未知时单列 `unknownUsageCalls`。中止时保留已发请求，未封存日不参与完整日期评分。`monetaryCost`、`humanSavings` 保持 `null`。真实用量、人工复核、修改与返工时间、误归责、语义质量和可用性需另有实测。`equalPrefix` 可对照两套仅后半段不同的材料，检查前半段的请求、证据、建议和输出是否相同。

### 提醒与打扰

每天在回放截止时刻调用 `briefProjection` 和 `claimNotice`（原 `Brief.ts`，已退役），用同一版本立即再认领一次，然后核对状态。每天的 `notice` 包含候选项摘要、授权、是否拟发、认领项数、重复认领结果及状态摘要。可选的 `ReplayOptions.brief` 只提供对照投影，省略时 `brief` 为 `null`，认领测试照常运行。对照投影与内核的拟发决定不一致时，该日记为异常。

|组内 `notifications` 字段|计算口径|
|---|---|
|`batches` / `claimed`|有成功认领的批数 / 合并涉及的事项总数。样例第 1 日合并 2 项，第 16 日 1 项，共 2 批。没有安装桌面通知服务，`desktopDeliveries` 为 0。|
|`repeatClaims` / `duplicateItems`|同一版本立即重复认领的项数 / 已认领信号再次出现并被认领的项数。任一非零均不达标。|
|`quiet`|分母为标注的静默日中已封存、授权有效、完整覆盖且开启提醒的天数，分子要求零调用、无新动作和无提醒。合成样例为 17/17。|
|`noChanges`|同一观测范围内，分母为输入无新增或变更的天数，分子要求无新动作和无提醒。第 22 日旧材料出窗会重算，计在此项内，合成样例为 18/18。|
|`violations`|投影、权限、认领数、重放、状态或无变化日提醒异常的日期。关闭对照若认领任何提醒，同样判失败。|

每日间隔 24 小时，不能据此判断同一天的冷却效果。原日内独立测试 `HistoryNotices.test.ts`（已退役）曾使用隔离库和可控时钟，检查 3 小时间隔、滚动 24 小时至多 2 批的边界及重启、关停、撤权和封存失败。日内探测不计入 30 天的分子或分母。

## 受权模型的宿主入口

仅在另有该历史副本和所选服务的评测授权时，可信宿主可调用 `approvedApi(plan, permit)`，再把所得对象交给 `replayGroup(archive, model, options)`。受权句柄、过期时间、批准的精确端点、账户凭据读取、预算检查、用量回执及传输由宿主通过 `HistoryPermit` 提供。每次调用核验档案、组别、配置、凭据和实际回报型号。接口使用单次无工具的 OpenAI 兼容请求，无其他模型回退。服务端版本与实际推理强度仍需外部凭证。CLI 无开启此接口的参数。

回放结束后用 `reviewHistory(plan, receipts, readAnswers)` 读取独立评审标注。只读副本和录制测试不能替代授权真实工作流、实际普通模型、混合配置、高智力配置、人工计时和留出时段的正式复核。缺少任一必要依据时相应项保留未验。
