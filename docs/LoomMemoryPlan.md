# Loomi 记忆可靠性、轻量检索与工作衔接升级方案（精简定稿）

**已落地（2026-12-26）** · 基于 Loom Lite v2（`packages/context-loom/src/lite/*`）。本文是在原 2026-12-24 调研方案基础上的**精简定稿版**，遵循 Veloom「**薄本体、防膨胀、只补模型升级无法替代的宿主硬能力**」原则，聚焦以约 30% 工程复杂度换取 80%+ 核心体感提升。全部三阶段（M01–M19 自动化验收、UI 与性能门禁）已实现并通过全仓回归与安全审计；真实多引擎与 30 天留出实机验证随 [LocalVerificationHandoff.md](LocalVerificationHandoff.md) 统一收口。

设计边界沿用[主动式轻量脉络](LoomProactiveArchitecture.md)、[Loomi 共享执行](LoomiAgentArchitecture.md)与[对话接续与任务授权](DialogExecutionPlan.md)；与通用对话/工作区文件已落地的基础设施（工具按需加载、工作区 FTS5 目录、产物血缘、零信任污点防护、直连 API 前缀缓存等）保持职责分离，不重复建设。

---

## 1. 精简取舍与阶段总览

| 阶段 | 优先级 | 用户能感受到的变化 | 核心改动 | 验收 |
|---|---|---|---|---|
| **第一阶段 · 记忆可靠性** | **P0 必做** | 少重复交代，知道查到了哪一步与盲区在哪，改稿偏好稳定生效 | 适用规则前置选材、展示范围严格核对、覆盖与盲区说明、偏好学习去重与语义归并 | M01–M07 |
| **第二阶段 · 轻量检索修复** | **P0 必做** | 同义换词也能找到，精准短原件不再被近期长文挤掉，问进展直给带依据结论 | 恢复 FTS5 词法 `rank`、受控多词与时间窗查询、一层有界关联、同轮查询去重、按需项目综述 | M08–M12 |
| **第三阶段 · 轻量衔接与显式技能保存** | **P1 按需轻做** | 等前置审批期间不再被反复催办；满意的流程一句话存成个人技能 | 单层前置等待（`waitingOnWorkId`）抑制普通催办与复核、显式指令触发的 `SKILL.md` 审阅保存 | M13–M16 |
| **跨阶段守卫** | 随批次执行 | 旧库平滑升级、隐私与授权零退步、低配电脑轻快可用 | 幂等迁移与清除联动、离线与权限边界核验、配对性能基准与双语 UI 验收 | M17–M19 |

### 1.1 明确不做（防膨胀红线）

- **不加额外本地模型与常驻基础设施**：沿用现有 SQLite、FTS5 与用户已配置模型，不引入本地 Embedding 模型、向量库、独立查询改写模型调用、常驻进程或新设置页；不新增中文启发式正则。
- **不做重型多级 DAG 工作编排引擎**：第三阶段只支持单层前置等待关系，不做复杂依赖图、简报跨项下标重映射，也**不升级破坏性快照主版本**（`veloom.loom-lite.1` 保持向后兼容）。
- **不做后台自动挖掘与弹窗推销技能**：砍掉 `work_cards.learning_json` 埋点、「3 次独立成功 + 2 个实质步骤」启发式聚类与自动弹窗提议状态机；改为用户做完满意流程后**一句话显式指令**保存为个人技能，由模型去敏草拟、本人审阅确认。
- **不做持久化项目综述知识库与复杂缓存失效层**：项目进展采用按需实时投影，只有在后续实测证明存在性能热点时才评估有界缓存。
- **继续坚持旧脉络退出边界**：所有新增能力仅接 Lite v2，不为旧 `core/` 回放内核增加产品逻辑。

---

## 2. 现网已验证的基线缺陷与改动位置

### 2.1 四项现网实锤基线反例（实施时固化为回归用例）

| 现网代码位置 | 已确认的缺陷现象 | 对应修复 |
|---|---|---|
| [LoomUnderstand.ts](../packages/context-loom/src/lite/LoomUnderstand.ts) `makeContext` | 有效本人约束超过 12 条（`ownerRules.slice(0, 12)`）且与提问无字面重合时，早期约束被静默截断，模型根本不可见 | M01 |
| [LoomDecisions.ts](../packages/context-loom/src/lite/LoomDecisions.ts) `collectRefs` 与 [LoomiContext.ts](../apps/desktop/src/LoomiContext.ts) | `collectRefs` 按候选池校验而非按实际展示给模型的片段校验（未展示的 `F2` 也可通过）；且模型未获知来源暂停/积压状态，易下错误全称否定 | M02、M03、M05 |
| [LoomConversation.ts](../packages/context-loom/src/lite/LoomConversation.ts) `learnPreference` | 用精确字面 `AND narrative=?` 查历史推断偏好，导致「简短、礼貌」与「礼貌且简短」永不合并（卡在 0.25）；相反同版改稿重放回调因无去重键误升至 0.55；且 `slice(0, 8000)` 会切掉长文尾部改动 | M06、M07 |
| [LoomSearch.ts](../packages/context-loom/src/lite/LoomSearch.ts) `searchLoom` | SQL 已按 FTS5 `ORDER BY rank` 取回，但 JS `.sort()` 将 `rank` 完全丢弃，仅按命中词数与时间衰减排序，导致含三次关键词的短原件输给仅含一次的近期长原件 | M08 |

### 2.2 涉及核心模块与行数守卫

当前基线（2026-12-26）：[DesktopLoom.ts](../apps/desktop/src/DesktopLoom.ts) 840 行、[LoomConversation.ts](../packages/context-loom/src/lite/LoomConversation.ts) 896 行、[LoomLiteDb.ts](../packages/context-loom/src/lite/LoomLiteDb.ts) 911 行、[LoomUnderstand.ts](../packages/context-loom/src/lite/LoomUnderstand.ts) 710 行、[LoomSearch.ts](../packages/context-loom/src/lite/LoomSearch.ts) 436 行。严格遵守 [AGENTS.md](../AGENTS.md) 单文件 ≤ 950 行铁则，新逻辑按职责拆入独立内聚模块：

| 责任域 | 改动 / 新增落点 |
|---|---|
| 选材与引用范围 | 新增 `packages/context-loom/src/lite/LoomContextSelection.ts`、`LoomEvidenceScope.ts`；对接 [LoomUnderstand.ts](../packages/context-loom/src/lite/LoomUnderstand.ts)、[LoomDecisions.ts](../packages/context-loom/src/lite/LoomDecisions.ts)、[LoomiContext.ts](../apps/desktop/src/LoomiContext.ts) |
| 偏好去重与归并 | 新增 `packages/context-loom/src/lite/LoomPreference.ts`，[LoomConversation.ts](../packages/context-loom/src/lite/LoomConversation.ts) 保留入口委托；记忆核查卡片接入 [LoomiRichCards.tsx](../packages/ui/src/components/LoomiRichCards.tsx) |
| 轻量检索与综述 | 升级 [LoomSearch.ts](../packages/context-loom/src/lite/LoomSearch.ts)、[LoomTools.ts](../packages/shared/src/LoomTools.ts)、[LiteTools.ts](../apps/desktop/src/LiteTools.ts)、[WorkspaceTools.ts](../apps/desktop/src/WorkspaceTools.ts)、[Server.ts](../packages/workspace-mcp/src/Server.ts) |
| 单层前置等待 | 新增 `packages/context-loom/src/lite/LoomWorkWaiting.ts`；接入 [LoomReview.ts](../packages/context-loom/src/lite/LoomReview.ts)、[LoomSchedule.ts](../packages/context-loom/src/lite/LoomSchedule.ts)、[ActionMaterial.ts](../packages/context-loom/src/lite/ActionMaterial.ts)、[ActionDelegationReview.ts](../packages/context-loom/src/lite/ActionDelegationReview.ts) |
| 显式个人技能保存 | 复用 [SkillContext.ts](../apps/desktop/src/SkillContext.ts)、[MainIpcPlugins.ts](../apps/desktop/src/MainIpcPlugins.ts)、[StorePlugins.ts](../packages/config-store/src/StorePlugins.ts)、[StorePluginFs.ts](../packages/config-store/src/StorePluginFs.ts) 与 [PluginsSkillsDirectory.tsx](../packages/ui/src/components/PluginsSkillsDirectory.tsx) |

---

## 3. 共用安全与数据契约

### 3.1 读取范围与权限铁律

每次读取均由宿主注入用途、域（`work | personal`）、项目、实际接收方（本机 / 云端通道）、授权来源集合与时点。**模型传入的参数只能缩小查询范围，绝不能扩大**。先过滤可见记录，再排序、关联、计数或摘要；原件、事实、工作及派生内容逐层核验所有独立依据。

| 使用场景 | 允许读取范围 | 关键限制 |
|---|---|---|
| 本机找回、记忆核查、离线分支 | 当前用户可在本机查看的记录（可含 `local_only`） | 严禁将仅本机命中、片段或派生词送入外部模型请求 |
| Loomi 主窗与小窗 | 当前域内对所选模型通道可用的材料 | 暂停来源的历史记录必须附带时间边界；小窗保持既有操作限制 |
| 普通项目对话 | 已开启脉络引用的会话、已授权工作区及对应 `project_scope_id` | 不直接套用 Loomi 域级日历与旧成果查询 |
| 定时任务 | 沿用 [MainScheduledRuns.ts](../apps/desktop/src/MainScheduledRuns.ts) 与 [TaskPermissions.ts](../apps/desktop/src/TaskPermissions.ts) 的显式许可表 | 显式传递任务用途，不得把缺 `sessionId` 当成 Loomi 前台；只读查询不得登记关注或保存技能 |
| 后台自动整理与专用阅读器 | 仅当前活跃（非暂停）、对所选模型可用且在期限内的依据 | 暂停来源不进入后台判断；账户/权限/来源变更或任务取消时立即废弃旧结果 |

### 3.2 极简数据演进（零冗余表）

沿用 [LoomLiteSchema.ts](../packages/context-loom/src/lite/LoomLiteSchema.ts) 现有六张核心业务表与受控交付库，仅做最小增量：

| 数据 | 落点 | 迁移与兼容 |
|---|---|---|
| 当轮展示映射（短编号、版本、正文区间） | 内存态请求内对象（按尝试与接收方隔离） | 轮次结束即释放，不落库 |
| 偏好适用性与独立采纳去重键/依据 | `narrative_facts.preference_json`（新增可空列，带结构版本） | [LoomLiteDb.ts](../packages/context-loom/src/lite/LoomLiteDb.ts) 初始化事务幂等加列；缺值等价于无附加元数据，不批量改写老记录，不进入 `review_json` |
| 单层前置等待关系 | 复用 `work_items.next_steps_json`（新增可选 `waitingOnWorkId`、`waitingCondition`、`waitingRef`） | **无表结构变更**；所有重建 `Steps` 的写入点统一走保留未知可选字段的合并函数 |
| 显式保存的个人技能 | 由配置层原子写入 Veloom 管理的个人技能目录，并在插件状态中登记宿主管理标识与内容摘要 | 仅管理本功能创建的技能文件，不碰第三方或项目内同名技能；替换与移除走系统废纸篓 |

---

## 4. 第一阶段 · 记忆可靠性（P0 必做，M01–M07）

### 4.1 适用要求前置选材（`LoomContextSelection.ts`）

由前台对话、后台拟稿与综合判断共用，在通用候选截断之前按用途分配预算：

1. **本人规则与适用偏好优先**：单独查询当前域内有效的本人约束、纠正以及明确适用于全局或当前对象的偏好（不再被 `ownerRules.slice(0, 12)` 静默截断）。按「特定对象 > 当前项目 > 明确全局」确定优先级；当前轮次的一次性要求只影响本轮，不改写长期偏好；存在冲突的硬约束保留原话并在涉及交付时请求澄清。
2. **老数据谨慎对待**：[LoomMemory.ts](../packages/context-loom/src/lite/LoomMemory.ts) 历史缺省也会写入 `scope_target='*'`，老记录不得仅凭 `*` 推定为强全局偏好，也不得以 `confidence` 为空丢弃本人明确要求。
3. **焦点对象确定性绑定**：面对「帮我回一下第二家」等指代，按用户当前看到的比价表或简报版本与顺序绑定对象；发生重排、手改、重名或缺少焦点时先核实，不以全库第 2 条命中替代。
4. **分桶预算与缺口提示**：为「适用规则 / 焦点成果与工作 / 近期进展 / 检索命中」分桶分配字符预算，先选记录再按版本去重截取。若硬约束过多导致预算仍覆盖不全，显式标出缺口并暂停依赖未读约束的交付动作。

### 4.2 严格展示范围与引用核对（`LoomEvidenceScope.ts`）

扩展 [LoomReading.ts](../packages/context-loom/src/lite/LoomReading.ts) 的 `EvidenceReader` 片段登记能力，保留 `O / F / W` 短编号与 `O1` 为本人原话的约定：

- **查到 ≠ 展示**：仅在最终实际送入提示词或工具返回内容时登记短编号、实体版本、用途与已展示正文区间。只给标题的条目允许请求补读，不能支撑逐字引文。
- **增量隔离与防陈旧**：[LoomCoordination.ts](../packages/context-loom/src/lite/LoomCoordination.ts) 的 `loomiChanges`、旧成果、日历及原文分页增量登记且编号不复用；重试、压缩裁剪、切换会话或中途撤权时，仅继承当前通道仍有效且有权使用的集合。
- **提交强校核**：`collectRefs`、`previousFactId`、`existingWorkId`、`workOps.factRefs`、回复目标与文件引用均对照**已展示集合**逐一校验。若本轮只展示了 `F1`、`F3`，提交 `F2` 必须拒绝并返回可修正原因，直至工具实际补读 `F2` 后才接受；严禁静默附错来源。
- **引文与依赖分离**：[ConversationProducts.ts](../packages/context-loom/src/lite/ConversationProducts.ts) 的 `present` / `savePresentation` 区分「模型显式引用（用于回答核查）」与「成果实际依赖（涵盖宿主补入的原件与手改版本，用于失效检测）」。

### 4.3 回答覆盖范围与盲区诚实声明

从 [LiteSourcesScope.ts](../apps/desktop/src/LiteSourcesScope.ts) 绑定状态、游标、待处理原件、同步缺口与本轮查询截断中提取最小覆盖摘要（前台预注入简短范围，工具返回补充本次查询覆盖）：

- **区分六态**：明确区分「已完整核对 / 仅查历史 / 同步暂停 / 仍有积压 / 检查失败 / 结果截断」；最后同步时间不等于覆盖至此刻，未知保持未知，不为生成范围说明额外联网。
- **隐私脱敏**：对外发送的覆盖摘要只披露允许的来源类别、时段与状态，过滤隐私来源名、原始 `last_gap_note`、地址、本地路径及无权来源的存在；本机 UI 视野可展示更细核查信息。
- **防虚假全称否定**：仅当所问范围完整时才允许下「目前没有新回复」等全称否定结论；否则如实表述（如「截至 10:30，已核对邮件中无新回复，群聊同步暂停」）。涉及自动执行条件时，宿主阻止把覆盖缺口视为条件满足。
- **时效边界**：仅明确给出截止时间时写 `invalidAt`；「临时冻结，另行通知」等不确定结束时间保留条件并用 `verifyAt` 约定复查，不臆测解冻日期。

### 4.4 偏好学习去重与语义归并（`LoomPreference.ts`）

保留原调用入口和「实际应用 + 用户确实修改 + 产品版本一致 + 有效改动 > 12 字符」条件，精准修复现网缺陷：

1. **交付事件去重**：宿主按 `(cardId, productId, appliedEventKey)` 构造不可逆去重键，同一交付的接受/核验、回调重试或重启恢复最多记一次；状态不明或交付失败不学习。
2. **差异窗口 + S2 语义归并**：长文本不再粗暴 `slice(0, 8000)`，改为围绕实际差异区前后取上下文窗口；将同对象下少量有效 inferred 候选短编号与真实改稿差异送入已有 `S2`，一次返回 `new | support | counterexample | ignore`、可选目标短编号与简短表述。模型不可用或对象不明确时直接跳过，不做兜底重试。
3. **短事务提交与兼容口径**：模型调用在事务外，返回后在短事务内复核授权、卡片版本、旧事实版本与去重键后提交。沿用 `0.25 / 0.55` 兼容口径：单次采纳仅作候选（`0.25`），**两次独立同向采纳且无未决反例**升至 `0.55` 并在同对象场景拟稿优先提供；推断永远不能升级为硬约束、全局规则或执行授权。
4. **可查可停**：在记忆核查卡片（[LoomiRichCards.tsx](../packages/ui/src/components/LoomiRichCards.tsx)）清楚标示「你明确说过」或「根据两次已采纳改稿推测」及依据，补充「停止采用」操作，停用或纠正立即生效。
5. **回归对齐**：更新 [LiteCoreHardeningRegression.test.ts](../scripts/LiteCoreHardeningRegression.test.ts) 中 P1-5 用例：两次独立交付升 `0.55` 作为正例，同一版本重复回调保持 `0.25` 作为反例。

---

## 5. 第二阶段 · 轻量检索修复与按需综述（P0 必做，M08–M12）

### 5.1 恢复 FTS5 词法 `rank` 与分层排序

修复 [LoomSearch.ts](../packages/context-loom/src/lite/LoomSearch.ts) 丢弃 BM25 排序的问题：

- **保留索引内词法顺位**：trigram FTS5 分支保留各自的 `rank` 名次（数值小靠前），bigram 索引继续原文核验，短词回退扫描保持上界；不同表与不同分词路径的原始 BM25 分值不直接跨路相加，改用稳定的分层/名次合并。
- **排序原则**：原词精确命中与本人适用规则优先，其次综合词法顺位与时效权重（保留既有稳定事实常权与普通事件衰减对照）；扩展词不能靠重复累加挤掉原词直接命中；达到扫描或时间上限明确标记 `truncated`，不把「越权记录占满前排」报告成「不存在」。

### 5.2 兼容 500 字符的受控结构化查询

保留 [LoomTools.ts](../packages/shared/src/LoomTools.ts)、[WorkspaceTools.ts](../apps/desktop/src/WorkspaceTools.ts) 与 [Server.ts](../packages/workspace-mcp/src/Server.ts) 的 `query: string` 500 字符契约与普通文本兼容，新增严格版本化 JSON 形式（仅在新格式下返回结构化 `coverage` 与 `truncated`）：

```json
{
  "v": 1,
  "text": "供应商报价",
  "terms": ["超预算", "采购成本", "报价偏高"],
  "time": { "mode": "events", "from": "2026-07-01T00:00:00+08:00", "until": "2026-10-01T00:00:00+08:00" },
  "detail": "overview"
}
```

- **零额外改写模型调用**：正在对话的模型在一次 `veloom_loom_search` 中顺手提供最多 5 个互异扩展词（每词 ≤ 32 字符），工具分别查询后合并；不引入本地 Embedding，也不发起第二路查询改写请求。离线模式直接按原词与显式时间条件查询。
- **严格双时态时间窗**：`time` 互斥支持 `events (from/until)`、`effective (at)`、`asKnown (at/knownAt)`，缺时区、逆序或未知字段直接拒收并返回可修正原因，绝不剥离无效条件后静默扩大查询范围。
- **普通项目检索补齐**：普通项目 `veloom_loom_work` 将匹配范围从标题/进度扩展到 `topic_key` 与 `counterparty_name`，同时保持不跨域暴露 Loomi 日历与旧成果。

### 5.3 一层有界关联、渐进读取与同轮去重

1. **一层有界关联**：仅从可见的直接命中出发，按来源内对象身份、非空线程、工作引用扩展一层相邻证据，每条关联结果再次执行完整可见性核验（隐藏记录不能贡献连接或提示）；多家同名候选未消歧时列出摘要由模型或用户确认，不替用户猜选。
2. **同轮查询复用**：针对 `chat`、`makeContext`、`conversationContext` 可能对同一问题重复执行检索的浪费，在单轮内按「归一化查询 + 时点 + 用途 + 接收方 + 授权版本 + 项目 + 来源 + 数据版本」复用查询结果，严禁从含 `local_only` 的本机结果截取给云端通道，任意写入或范围变更即失效，轮次结束释放。
3. **渐进读取与前缀稳定**：沿用 `EvidenceReader` 与 [LoomDraftReading.ts](../packages/context-loom/src/lite/LoomDraftReading.ts) 实现「一句话目录 → 概览 → 原件分段」按需下钻；检查 [LoomiExecution.ts](../apps/desktop/src/LoomiExecution.ts) 的提示词组装顺序，将稳定规则与工具定义前置、动态时间与本轮依据后置，与对话侧 [SharedTurn.ts](../apps/desktop/src/SharedTurn.ts) 的前缀缓存策略对齐。
4. **按需项目综述（不造缓存表）**：用户询问某项目进展时，直接从已授权的当前工作、关键决定、阻塞原因、最新交付回执与未核对来源**实时投影**结构化概览，每项保留可回溯依据与版本，区分「草稿 / 已提交 / 已接受 / 已核验」以及用户手改版。

---

## 6. 第三阶段 · 轻量工作衔接与显式技能保存（P1 按需轻做，M13–M16）

### 6.1 单层前置等待（`LoomWorkWaiting.ts`）

针对「等张总签回合同后，再发归档邮件」这类高频场景，以最小复杂度解决无效催办与误放行：

- **数据结构**：在 `work_items.next_steps_json` 中增加可选单层关系 `waitingOnWorkId`、`waitingCondition`（可核验条件简述）与 `waitingRef`（关系依据）。工作状态保持原有五态，阻塞状态按上游实时派生。
- **写入校验**：仅允许绑定本轮已展示的同域、授权相容工作 ID，禁止自引用与直接环；清除等待必须有明确依据，不允许模型靠改标题或省略字段静默解除。上游无权或缺失时仅提示「前置条件待核对」，绝不泄露隐藏工作标题。
- **调度与通知联动**：
  - 上游处于等待/办理中时，[LoomSchedule.ts](../packages/context-loom/src/lite/LoomSchedule.ts) 与 [LoomReview.ts](../packages/context-loom/src/lite/LoomReview.ts) 抑制下游的普通重复催办并消费无效过期时间戳（防空转唤醒），**始终保留**本人主动设定的闹钟（`nextAlarm/publishAlarms`）与临近截止风险提醒（如「仍在等回签，归档明天到期」）。
  - 上游发生完成、满足签回条件、驳回、取消、重开或关键证据更正时，在同一事务内为下游安排一次定向复核（重复事件不产生新卡或重复通知）；完成且满足条件后恢复下游准备并保留用户手改，绝不自动外发。
- **交付门禁复核**：[ActionMaterial.ts](../packages/context-loom/src/lite/ActionMaterial.ts) 与 [ActionDelegationReview.ts](../packages/context-loom/src/lite/ActionDelegationReview.ts) 在审阅、签发与最终 `permit()` 校验时核对 `waitingOnWorkId` 对应上游状态与版本；审批后上游变更则使旧许可失效。

### 6.2 显式一句话保存个人技能

以 AI 原生交互彻底替代重型自动挖掘状态机：

1. **触发方式**：用户完成满意流程后直接提出（如「把刚才这套比价步骤整理成个人技能保存下来」），或通过显式操作触发，零后台静默打扰。
2. **去敏草拟与统一审阅**：模型按声明式 `SKILL.md` 规范剥离具体供应商名称、金额、邮箱、私密原件、文件路径与历史审批结果，仅保留可复用的适用条件、步骤、输出模板与每次需确认的动作边界，交由前端统一审阅弹窗供用户改名、删改步骤、查看跨项目可见范围或放弃。
3. **原子发布与安全回读**：在 [MainIpcPlugins.ts](../apps/desktop/src/MainIpcPlugins.ts) 新增专用保存通道，交由 [Store.ts](../packages/config-store/src/Store.ts) 串行独占创建与原子发布单份 `SKILL.md`（禁止接受模型传入的任意路径、脚本附件或自动执行配置，同名冲突不静默覆盖），写入后经 [StorePluginFs.ts](../packages/config-store/src/StorePluginFs.ts) 回读校验。
4. **生命周期与备份隔离**：在 [PluginsSkillsDirectory.tsx](../packages/ui/src/components/PluginsSkillsDirectory.tsx) 支持对本功能创建的个人技能进行编辑、停用与移入系统废纸篓移除（按宿主管理标识与内容摘要区分，绝不改写同名项目或第三方技能；停用后立即刷新列表、斜杠选择与按名读取）；[BackupArchive.ts](../apps/desktop/src/BackupArchive.ts) 恢复时对管理的技能先隔离校验摘要与停用态，经本人确认后重新启用。

---

## 7. 升级、回退与低配电脑预算

- **零破坏升级**：仅 `narrative_facts.preference_json` 为可空增量列，[LoomLiteDb.ts](../packages/context-loom/src/lite/LoomLiteDb.ts) 初始化事务内幂等添加；`next_steps_json` 可选字段天然兼容现有库与 [LoomRetention.ts](../packages/context-loom/src/lite/LoomRetention.ts) / [SnapshotSchema.ts](../packages/context-loom/src/core/SnapshotSchema.ts) 快照校验，扩展撤回/清除（`clearOriginals`、`pruneLite`）同步清理关联偏好依据与等待引用，确保已清除内容无法经派生元数据找回。
- **内部开关与回退**：词法重排、结构化扩词、偏好语义归并保留内部开关（不新增设置页）；严格引用校验与权限边界始终常开。任何文件清理严格遵守[系统废纸篓铁则](../AGENTS.md)。
- **低配电脑红线**：继续守住 [BenchScalePerf.ts](../scripts/BenchScalePerf.ts)（10,000 消息 + 2,000 脉络记录、P95 ≤ 80 ms、堆增量 ≤ 256 MiB），另增 `searchLoom` 完整授权检索配对基准（2,000 / 20,000 条混合记录、二字词、高频词、同轮重复查询），严禁启动时强制预热 `ensureShortFts` 整库；要求零新增常驻进程、零模型权重、空闲期零新增模型调用，同负载热态 P95 回退不超过 10%。

---

## 8. 精简验收矩阵（M01–M19）

| 编号 | 阶段 | 验证场景与反例 | 通过标准 |
|---|---|---|---|
| **M01** | 一 | 40 条短本人约束中最早一条适用，混入大量无关事实与长文 | 适用约束进入当轮输入；超预算时显式标出缺口并拦住依赖它的交付 |
| **M02** | 一 | 全局敬语偏好 + 甲方例外 + 一次性口径，对当前比价表说「回第二家」及重排后复测 | 准确绑定对象与当前版本，首轮带上适用偏好；顺序不明先核实，一次性口径不覆盖长期偏好 |
| **M03** | 一 | 仅展示 `F1`/`F3` 时尝试提交 `F2`，再经工具补读 `F2`（含 `O`/`W`/未读片段反例） | 补读前拒绝未展示引用，补读后按对应版本接受 |
| **M04** | 一 | 并发窗口、晚到 `loomiChanges`、压缩重试、切换账户或中途撤权 | 展示集合、短编号与版本严格隔离，未送达或已撤权材料不可成为依据 |
| **M05** | 一 | 问「还没人回复吗」，分别模拟来源暂停、积压、分页中断、无权、完整无回复 | 范围与盲区说明准确，缺口不触发全称否定或执行放行，不泄露隐藏来源名与原始错误 |
| **M06** | 一 | 同一改稿重复回调/重启重放 vs 两次独立交付表达同义偏好（含长文尾部修改） | 同版重放仍为 0.25；两次独立同义改稿归并升至 0.55 并影响同对象拟稿，不覆盖手改 |
| **M07** | 一 | 换对象、改数字/事实、临时让步、反例、记忆核查「停止采用」、来源撤回 | 无跨对象污染与自动扩权，停用/撤回立即生效且可查看依据 |
| **M08** | 二 | 「白桦林」短高密命中 vs 近期长低密命中、二字人名、相近项目名与有效旧决定 | 词法顺位生效且解释合理，精确命中、有效旧规则与权限过滤无退步 |
| **M09** | 二 | 「报价太贵」配扩词检索「采购成本超预算」；多家供应商同名歧义；离线模式 | 单次工具调用找回相关证据、零独立改写模型调用、歧义不误选、离线退回原词 |
| **M10** | 二 | `events` / `effective` / `asKnown` 双时态时间窗 + 非法 JSON / 缺时区 / 逆序反例 | 三种时间语义准确，非法结构直接拒收不扩权，不以新版本冒充历史认知 |
| **M11** | 二 | 同轮 `chat`/`makeContext`/`conversationContext` 重复检索 + 跨权限/含 `local_only` 边界 | 同范围查询命中复用、零跨权限泄漏；长原件支持渐进下钻并在预算内 |
| **M12** | 二 | 询问项目进展（含草稿/已提交/已核验/手改版/暂停来源），随后改决定或撤权 | 实时按需投影输出带依据概览，变更或撤权后立即反映，不循环生成新事实 |
| **M13** | 三 | 设置单层 `waitingOnWorkId`（含自环/直接环/跨域/无权上游反例） | 合法等待生效，非法引用被拒，无权上游不泄露标题 |
| **M14** | 三 | 等待期间并存普通催办、本人闹钟、临近截止风险；随后模拟上游完成/驳回/重开/撤回 | 抑制无效催办与空转唤醒，保留本人闹钟与截止风险；仅满足条件才定向复核，审批后上游变更阻断旧许可 |
| **M15** | 三 | 一句话保存个人技能：去敏检查、编辑改名、取消、同名冲突、重复点击、失败恢复 | 未确认零落盘，敏感原文剥离，冲突不覆盖，原子发布后回读一致 |
| **M16** | 三 | 使用、编辑、停用、废纸篓移除已保存技能，及备份恢复与跨项目/换引擎调用 | 停用立即生效、移除走废纸篓不误伤第三方技能，备份恢复先隔离确认，执行权限逐次重核 |
| **M17** | 跨 | 旧库幂等升级两次、快照导出恢复、`clearOriginals` / `pruneLite` 清除联动 | 无孤立派生数据、无已清除内容复活、旧快照兼容通过 |
| **M18** | 跨 | 离线/断网/取消/额度耗尽/`local_only` 混合来源出站载荷核查 | 基础本机检索与人工操作可用，出站载荷与日志零未授权原文泄漏 |
| **M19** | 跨 | 配对性能基准 + 中英文、亮暗、窄窗、键盘与读屏全流程桌面核验 | 满足第 7 节性能预算与 [FrontendConventions.md](FrontendConventions.md) 规范，全量工程门禁通过 |

### 8.1 建议回归落点

- **内核与检索**：[LiteCoreHardeningRegression.test.ts](../scripts/LiteCoreHardeningRegression.test.ts)、[LiteStorageRegression.test.ts](../scripts/LiteStorageRegression.test.ts)、[LoomiExecutionRegression.test.ts](../scripts/LoomiExecutionRegression.test.ts)、[LiteSourcesRegression.test.ts](../scripts/LiteSourcesRegression.test.ts)
- **调度与交付**：[LoomReassessmentRegression.test.ts](../scripts/LoomReassessmentRegression.test.ts)、[LoomEventHandoffRegression.test.ts](../scripts/LoomEventHandoffRegression.test.ts)、[LiteDeliveryRegression.test.ts](../scripts/LiteDeliveryRegression.test.ts)
- **前端与技能**：[LoomiCards.test.tsx](../packages/ui/src/components/LoomiCards.test.tsx)、[LoomiJourney.test.tsx](../packages/ui/src/components/LoomiJourney.test.tsx) 及新增显式技能保存/停用/移除回归；整合提交前统一运行 [AGENTS.md](../AGENTS.md) 全量门禁。
