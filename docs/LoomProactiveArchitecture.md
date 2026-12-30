# 主动式轻量脉络（Proactive Agent / Loom Lite v2）架构与算法设计总纲

> **文档状态**：v2 再减法正式定稿 · 评审修订（2026 年 12 月 17 日，基于 `main @ a8bd44d`）。本文规定目标行为与验收条件。第一阶段以隔离验证为先，现有入口和执行路径在通过对应验收前继续保留。
>
> **核心主旨**  让模型基于真实材料判断工作进展与需要准备的内容。程序负责权限、成本、防重、核验与受控执行。
>
> **独立智能体、简短汇报、一事一主卡**。通过验收后退役封闭百科库、前台星图、双层事项台与独立待办页。右栏复用现有工作台，普通对话与定时任务按权限共享记忆。脉络核心采用 **6 张普通表和 2 张 `trigram` FTS5 表**。多动作的授权与回执由通用交付服务持久化，独立于卡片生命周期。

> **2026-12-30 落地现状**：LDCE 去 Prompt 化改造、旧版 v1 Core 记忆引擎与 `CoreWorker.js` 彻底退役已全部合入 `main`。最新整顿完成后的完整架构图见下方（矢量源文件：[VeloomMemoryFrameworkArchitecture.svg](assets/VeloomMemoryFrameworkArchitecture.svg)）：
>
> ![Veloom 记忆系统与 LDCE 使用框架完整架构图](assets/VeloomMemoryFrameworkArchitecture.svg)

---

## 1. 产品定位、边界划分与五条工程原则

### 1.1 Veloom 核心一级入口边界（合并待办与脉络，保留独立智能体入口与定时任务）

左侧栏砍掉原先割裂的「待办」与「重脉络（星图/百科）」两套重系统，收敛为唯一独立的**「智能体（脉络）」**连续对话入口，确保主动输出拥有固定阵地、**绝不往各个本地项目的普通编码/写作会话里乱窜**，同时在受控权限下实现底层记忆双向互通：

| 一级入口 | 核心心智定位 | 交互形态与输出归属 | 与脉络记忆库（`loom-lite.sqlite`）的关系 |
| :--- | :--- | :--- | :--- |
| **项目对话（Project Chat）** | **特定工程/文件夹的深度协作中心** | 左侧项目树下的多会话聊天 + 右侧工作台；**保持绝对纯净，不受后台跨源主动卡片插入打扰** | 默认挂载只读检索工具，用户问起时可按权限随时查全局历史结论与智能体最新动态 |
| **智能体 / 脉络（Proactive Agent）** | **用户的个人分身与主动助理** | **单一连续对话流**：后台有价值时 AI **主动汇报 2–3 句并附「一事一主卡」**；**点击卡片在右侧工作台切换查看建议、文件修订、草稿与依据**；支持一句话追问联动更新或直接查询/纠正记忆 | 核心宿主：负责多源增量缓冲、记忆更新、未完成工作跟进、按需成稿准备与受控执行 |
| **定时任务（Schedules）** | **确定性周期指令作业** | 按固定 Cron 时间表必跑固定 Prompt（如“每周五 17:00 汇总本周进展落盘”） | 执行时按需调用脉络只读检索接口拉取真实增量素材，告别空洞模板 |

### 1.2 五条工程与职责边界原则（代码管安全预算，模型做业务判断）

1. **原文即真源，记忆透明可追问可纠偏**
   废除封闭百科文档中转，所有事实与建议直接锚定 `originals` 原件切片。取消独立文档管理页后，用户可直接在智能体流中追问*“你对公司招聘了解多少 / 为什么认为这事归我管 / 记错了去年已交接给张总”*，右侧工作台即刻展开对应记忆条目、原文出处与历史变更链，支持口头或手动一键纠偏。
2. **代码只管权限、成本预算、防重与受控执行，绝不越俎代庖替模型做业务死判**
   代码过滤确定的系统自产回流和重复材料，按来源元数据安排读取顺序。审批通知、未点名的管理群要求、本人取消表态与跨部门变化都交给模型结合上下文理解。程序核实授权、引用、版本、数值、预算、打扰频次和执行结果。
3. **记忆、判断、工作、提醒、准备分别决定**
   模型回答五个问题。① 是否值得记住？② 是否改变现状判断？③ 是否产生或推进工作？④ 是否、何时值得告诉用户？⑤ 能提前准备什么、何时准备？常规批次一次判断，准备与通知独立。可以先静默准备，也可以先报紧急变化。只有涉及文件修改或拟回复时，才分别按需取真实文件结构或已授权的相关原话。
4. **围绕“一件事”组织一张复合工作卡，不把工单台复杂度搬进聊天流**
   用户围绕同一件工作在右栏查看建议、依据、文件修订、不同对象的草稿和进度。说一句“分两期走，回信温和点”即可更新受影响的内容。顶部胶囊可筛选未完成工作和等待中的回复，静默登记的工作也能找回。
5. **继承既有三层数据权限与受控交付内核**
   严格区分**“本地可入库、当前项目可跨源引用、外部云模型可接收（`localOnly` 栅栏）”**三层边界；外发邮件、写本地文件与调连接器统一复用经实战验证的 CAS 版本核对、防重发幂等锁、`unknown` 中断保护与预约撤回能力。

### 1.3 与云端主动式 Agent（ChatGPT Dots / Grok Bot / Gemini Agent）的差异化壁垒

| 对比维度 | 云端大厂主动式 Agent（Dots / Grok Bot / Gemini Agent） | Veloom 主动式智能体（Proactive Loom Lite v2） |
| :--- | :--- | :--- |
| **数据与连接边界** | 依赖云端托管 VM 或单一办公全家桶，拿不到本机未上云工程目录、内网服务与本地 CLI | 100% 本地 SQLite 闭环 + `localOnly` 隐私栅栏，原生贯通本机工作区真实文件、私有 IMAP 与钉钉/飞书本地 CLI |
| **算力与引擎调度** | 全链路锁死单一厂商模型，后台巡检与前台重度推理同池计费 | 低成本轻量模型跑后台攒批理解（带 CLI 配额保护盾），复杂多文件/Office 原地修订按需交接 Codex / Antigravity / OpenCode |
| **卡片点开后的终态** | 点击卡片大多仅预览纯文本或跳转网页 | **一事一卡直连右侧工作台**：同屏切换决策依据、`.md/.vmap` 红绿 Diff、`.docx/.xlsx/.pptx` 原地无损修订与受控外发审阅 |

---

## 2. SQLite 存储设计（6 张核心表 + 2 张 `trigram` FTS5 表）

首版不引入多跳图、实体摘要或方案骨架表。偏好与反馈归入 `narrative_facts`，原话从 `originals` 按需检索，缓冲队列复用其部分索引。`veloom-data/loom-core/loom-lite.sqlite` 开启 WAL，每个连接启用外键，单写者短事务，模型推理与文件操作在事务外完成。所有 `*_at`、`valid_from` 和 `recorded_until` 均为 UTC 毫秒时间戳。六表只统计脉络业务数据，执行日志另见 §4.4。

```sql
-- 1. 感知源游标、健康度与三层权限表（继承 CoreScope / CoreAccess 授权栅栏）
CREATE TABLE IF NOT EXISTS sources_cursor (
  source_id         TEXT PRIMARY KEY NOT NULL,        -- 如 'workspace:proj1', 'chat:sess1', 'mail:acc1:inbox', 'cli:dingtalk'
  category          TEXT NOT NULL,                    -- 'workspace' | 'chat' | 'agent_decision' | 'mail' | 'sent' | 'calendar' | 'capture' | 'cli' | 'mcp'
  domain            TEXT NOT NULL DEFAULT 'work' CHECK (domain IN ('work', 'personal')),
  -- 暂停采集与允许谁使用历史内容是两个维度。授权以当前宿主核验为准。
  collection_state  TEXT NOT NULL DEFAULT 'paused' CHECK (collection_state IN ('active', 'paused', 'removed', 'restored')),
  access_tier       TEXT NOT NULL DEFAULT 'local_only' CHECK (access_tier IN ('full', 'local_only')),
  project_scope_id  TEXT,                             -- 若绑定特定项目，记录 project_id 供跨项目权限核查
  cursor_token      TEXT NOT NULL DEFAULT '',
  plan_cache_json   TEXT,                             -- 连接器 6h 免规划命令缓存
  last_synced_at    INTEGER NOT NULL DEFAULT 0,
  last_gap_note     TEXT NOT NULL DEFAULT ''
);

-- 2. 原始证据与内置缓冲队列。按来源、对象、版本定位原件。
CREATE TABLE IF NOT EXISTS originals (
  original_id       TEXT PRIMARY KEY NOT NULL,        -- hash(source_id, external_object, version_stamp)
  source_id         TEXT NOT NULL REFERENCES sources_cursor(source_id) ON DELETE RESTRICT,
  domain            TEXT NOT NULL DEFAULT 'work' CHECK (domain IN ('work', 'personal')),
  external_object   TEXT NOT NULL,
  version_stamp     TEXT NOT NULL,
  -- 客观来源身份元数据（供模型结合语境判断，不再用作一刀切业务死刑令）：
  -- 'owner': 本人发信/发言/速记/落盘 | 'direct': 单聊或显式点名本人 | 'group_or_cc': 群聊未单点名/抄送/共享文档 | 'system': 智能体自身未确认输出（禁回流）
  origin_class      TEXT NOT NULL CHECK (origin_class IN ('owner', 'direct', 'group_or_cc', 'system')),
  -- 'human' 通信或文档，'system_notice' 系统来件，'bulk_marketing' 历史渠道标注。均交给模型判断。
  channel_kind      TEXT NOT NULL DEFAULT 'human' CHECK (channel_kind IN ('human', 'system_notice', 'bulk_marketing')),
  actor_id          TEXT NOT NULL DEFAULT '',
  actor_name        TEXT NOT NULL DEFAULT '',
  recipient_scope   TEXT NOT NULL DEFAULT '',         -- 收件人或群标识（用于毫秒级直查本人发给该对象的最近 3 条真实原话）
  thread_key        TEXT NOT NULL DEFAULT '',         -- 邮件线程键或规范化文件路径（用于召回关联未结工作）
  title             TEXT NOT NULL DEFAULT '',
  locator           TEXT NOT NULL,
  raw_text          TEXT NOT NULL,
  est_tokens        INTEGER NOT NULL DEFAULT 0,
  fast_wake         INTEGER NOT NULL DEFAULT 0,       -- 调度提示，不代表责任或紧急程度
  ingest_status     TEXT NOT NULL DEFAULT 'pending' CHECK (ingest_status IN ('pending', 'processed', 'skipped_marketing', 'system_ignored')),
  occurred_at       INTEGER NOT NULL,
  observed_at       INTEGER NOT NULL,
  active            INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_originals_buffer ON originals(ingest_status, domain, fast_wake DESC, observed_at ASC)
  WHERE ingest_status = 'pending' AND active = 1;
CREATE INDEX IF NOT EXISTS idx_originals_source ON originals(source_id, external_object, active);
CREATE INDEX IF NOT EXISTS idx_originals_thread ON originals(thread_key, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_originals_voice ON originals(origin_class, recipient_scope, occurred_at DESC);

-- 对齐主库 DatabaseSchema.ts 的 trigram 分词器，原生支持 >=3 字中文连续子串检索（2 字短词由查询层补充）
CREATE VIRTUAL TABLE IF NOT EXISTS originals_fts USING fts5(
  title,
  actor_name,
  raw_text,
  content='originals',
  content_rowid='rowid',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS originals_ai AFTER INSERT ON originals BEGIN
  INSERT INTO originals_fts(rowid, title, actor_name, raw_text)
  VALUES (new.rowid, new.title, new.actor_name, new.raw_text);
END;
CREATE TRIGGER IF NOT EXISTS originals_ad AFTER DELETE ON originals BEGIN
  INSERT INTO originals_fts(originals_fts, rowid, title, actor_name, raw_text)
  VALUES ('delete', old.rowid, old.title, old.actor_name, old.raw_text);
END;
CREATE TRIGGER IF NOT EXISTS originals_au AFTER UPDATE ON originals BEGIN
  INSERT INTO originals_fts(originals_fts, rowid, title, actor_name, raw_text)
  VALUES ('delete', old.rowid, old.title, old.actor_name, old.raw_text);
  INSERT INTO originals_fts(rowid, title, actor_name, raw_text)
  VALUES (new.rowid, new.title, new.actor_name, new.raw_text);
END;

-- 3. 双时态记忆与偏好。业务时间回答何时适用，记录时间回答当时系统知道什么。
CREATE TABLE IF NOT EXISTS narrative_facts (
  fact_id           TEXT PRIMARY KEY NOT NULL,
  domain            TEXT NOT NULL DEFAULT 'work' CHECK (domain IN ('work', 'personal')),
  -- constraint 制度，decision 决定，preference 偏好，event 进展，hypothesis 待验证趋势
  fact_kind         TEXT NOT NULL CHECK (fact_kind IN ('constraint', 'decision', 'preference', 'event', 'hypothesis')),
  basis_kind        TEXT NOT NULL CHECK (basis_kind IN ('evidence', 'owner', 'inferred')),
  confidence        REAL CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
  topic_key         TEXT NOT NULL,                    -- 主题簇或关联项目键，如 '星海平台' / '公司招聘'
  scope_target      TEXT NOT NULL DEFAULT '*',        -- 适用联系人/群组/场景，如 'linlan@example.com' 或 '*'
  supersession_key  TEXT,                             -- 同维唯一状态覆盖键，如 '星海平台::Q4扩容预算上限'
  narrative         TEXT NOT NULL,                    -- 1~3 句自包含叙事（含背景、主体、关键数值与结论）
  tags_text         TEXT NOT NULL DEFAULT '',         -- 空格分隔的关键实体/人名/短词（辅助 2 字中文短词精确匹配）
  valid_from        INTEGER NOT NULL,
  invalid_at        INTEGER,                          -- 业务失效时刻，区间右端不含该时刻
  superseded_by     TEXT REFERENCES narrative_facts(fact_id) ON DELETE SET NULL,
  correction_note   TEXT NOT NULL DEFAULT '',         -- 用户口头或右栏手动纠偏说明（如 '用户纠偏：2025年底已移交张总'）
  citations_json    TEXT NOT NULL DEFAULT '[]',       -- [{ "originalId": "...", "quote": "...", "start": 10, "end": 42 }]
  created_at        INTEGER NOT NULL,                 -- 本版进入系统的时刻
  recorded_until    INTEGER,                          -- 本版退出当前记录的时刻，历史查询仍可用
  review_at         INTEGER,                          -- 适用窗口边界或模型指定的求证时间
  review_json       TEXT,                             -- 求证时间、复盘结果及原经验的起始时间
  CHECK (invalid_at IS NULL OR valid_from < invalid_at),
  CHECK (recorded_until IS NULL OR created_at <= recorded_until)
);

CREATE INDEX IF NOT EXISTS idx_facts_active_kind ON narrative_facts(domain, invalid_at, fact_kind, topic_key);
CREATE INDEX IF NOT EXISTS idx_facts_supersession ON narrative_facts(domain, supersession_key, invalid_at);
CREATE INDEX IF NOT EXISTS idx_facts_scope ON narrative_facts(fact_kind, scope_target, invalid_at);

CREATE VIRTUAL TABLE IF NOT EXISTS facts_fts USING fts5(
  topic_key,
  tags_text,
  narrative,
  content='narrative_facts',
  content_rowid='rowid',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS facts_ai AFTER INSERT ON narrative_facts BEGIN
  INSERT INTO facts_fts(rowid, topic_key, tags_text, narrative)
  VALUES (new.rowid, new.topic_key, new.tags_text, new.narrative);
END;
CREATE TRIGGER IF NOT EXISTS facts_ad AFTER DELETE ON narrative_facts BEGIN
  INSERT INTO facts_fts(facts_fts, rowid, topic_key, tags_text, narrative)
  VALUES ('delete', old.rowid, old.topic_key, old.tags_text, old.narrative);
END;
CREATE TRIGGER IF NOT EXISTS facts_au AFTER UPDATE ON narrative_facts BEGIN
  INSERT INTO facts_fts(facts_fts, rowid, topic_key, tags_text, narrative)
  VALUES ('delete', old.rowid, old.topic_key, old.tags_text, old.narrative);
  INSERT INTO facts_fts(rowid, topic_key, tags_text, narrative)
  VALUES (new.rowid, new.topic_key, new.tags_text, new.narrative);
END;

-- 4. 工作和长期关注。工作身份与提醒批次、卡片版本分离。
CREATE TABLE IF NOT EXISTS work_items (
  work_id           TEXT PRIMARY KEY NOT NULL,
  domain            TEXT NOT NULL DEFAULT 'work' CHECK (domain IN ('work', 'personal')),
  item_kind         TEXT NOT NULL CHECK (item_kind IN ('owner_todo', 'awaiting_other', 'standing_watch')),
  origin            TEXT NOT NULL DEFAULT 'inferred' CHECK (origin IN ('manual', 'inferred')),
  revision          INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  progress_state    TEXT NOT NULL DEFAULT 'open'
                    CHECK (progress_state IN ('open', 'acknowledged', 'in_progress', 'done', 'cancelled')),
  muted             INTEGER NOT NULL DEFAULT 0 CHECK (muted IN (0, 1)), -- 静音不等于办结
  title             TEXT NOT NULL,
  topic_key         TEXT NOT NULL DEFAULT '',
  counterparty_id   TEXT NOT NULL DEFAULT '',
  counterparty_name TEXT NOT NULL DEFAULT '',
  thread_key        TEXT NOT NULL DEFAULT '',
  target_file_path  TEXT NOT NULL DEFAULT '',
  watch_keywords    TEXT NOT NULL DEFAULT '[]',       -- 旧库兼容字段。唤醒使用模型指定的客观标识
  due_at            INTEGER,                          -- 仅明确到时刻的期限；只有日期时不补钟点
  due_text          TEXT NOT NULL DEFAULT '',         -- 保留原话，含模糊或仅日期的期限
  time_zone         TEXT,                             -- 解释相对日期和当地截止时间
  next_check_at     INTEGER,                          -- 下次需要查看的最早时间，含临期、等待、准备或延后提醒
  next_steps_json   TEXT NOT NULL DEFAULT '{}',       -- 跟进条件，通知与准备各自的时机、依据版本和待做内容
  progress_note     TEXT NOT NULL DEFAULT '',         -- 模型判定的最新进展说明（如 '12-10 已回复收到，尚缺签字附件'）
  last_notified_at  INTEGER,
  notify_count      INTEGER NOT NULL DEFAULT 0,
  citations_json    TEXT NOT NULL DEFAULT '[]',
  evidence_orig_id  TEXT,                             -- 最新状态变更对应的原件 ID
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_work_active ON work_items(domain, progress_state, item_kind, due_at);
CREATE INDEX IF NOT EXISTS idx_work_wake ON work_items(next_check_at)
  WHERE next_check_at IS NOT NULL AND progress_state IN ('open', 'acknowledged', 'in_progress');
CREATE INDEX IF NOT EXISTS idx_work_lookup ON work_items(thread_key, counterparty_id, progress_state);

-- 5. 独立智能体连续对话流表（与普通项目 sessions 物理隔离）
CREATE TABLE IF NOT EXISTS agent_turns (
  turn_id           TEXT PRIMARY KEY NOT NULL,
  domain            TEXT NOT NULL DEFAULT 'work' CHECK (domain IN ('work', 'personal')),
  role              TEXT NOT NULL CHECK (role IN ('assistant_proactive', 'user', 'assistant_reply')),
  content_md        TEXT NOT NULL,                    -- 2~3 句简短自然汇报或对话回复
  focused_card_id   TEXT,                             -- 用户围绕某张工作卡追问/改稿时关联的 card_id
  citations_json    TEXT NOT NULL DEFAULT '[]',       -- 消息引用与来源依赖，供纠偏、撤权、清除时定位
  unread            INTEGER NOT NULL DEFAULT 0,       -- 仅实际发布的主动消息可置未读
  desktop_at        INTEGER,                         -- 已发桌面提醒的时间，供跨重启限频
  created_at        INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agent_turns_time ON agent_turns(created_at DESC);

-- 6. 工作卡可以先准备后发布。消息展示与执行记录分别维护。
CREATE TABLE IF NOT EXISTS work_cards (
  card_id           TEXT PRIMARY KEY NOT NULL,        -- 卡片版本 ID
  turn_id           TEXT REFERENCES agent_turns(turn_id) ON DELETE SET NULL,
  work_id           TEXT REFERENCES work_items(work_id) ON DELETE RESTRICT,
  work_revision     INTEGER,                          -- 基于哪个工作版本准备
  domain            TEXT NOT NULL CHECK (domain IN ('work', 'personal')),
  dedupe_key        TEXT NOT NULL UNIQUE,             -- 同一发布或准备意图的重放键，见下方约束
  title             TEXT NOT NULL,                    -- 如 '星海扩容预算调整'
  status_badge      TEXT NOT NULL DEFAULT '待决定',    -- 如 '待决定' | '待发信' | '待核对' | '记忆核查' | '已处理'
  due_label         TEXT NOT NULL DEFAULT '',         -- 由期限、原话与时区生成的展示缓存
  prepared_summary  TEXT NOT NULL,                    -- 如 '已准备决策建议、采购表调整方案（120万）及回信草稿'
  -- 同一工作可以有多份文件和多封独立回信。每份产物有稳定 ID、内容版本和依赖。
  facets_json       TEXT NOT NULL DEFAULT '{}',       -- advice / filePlans[] / replyDrafts[] / memoryInspect
  initial_snap_json TEXT NOT NULL DEFAULT '{}',       -- 按产物 ID 与版本记录必要的初稿
  citations_json    TEXT NOT NULL DEFAULT '[]',       -- 来源、事实与版本依赖，供撤权或纠偏时复核
  card_state        TEXT NOT NULL DEFAULT 'prepared' CHECK (card_state IN ('prepared', 'open', 'handled', 'superseded', 'dismissed')),
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  CHECK ((work_id IS NULL AND work_revision IS NULL) OR (work_id IS NOT NULL AND work_revision IS NOT NULL AND work_revision > 0))
);

CREATE INDEX IF NOT EXISTS idx_cards_turn ON work_cards(turn_id);
CREATE INDEX IF NOT EXISTS idx_cards_open ON work_cards(card_state, updated_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cards_one_current ON work_cards(work_id)
  WHERE work_id IS NOT NULL AND card_state IN ('prepared', 'open');
```

**写入约束**

- `work_id` 标识具体责任或关注。模型引用已有短编号或建议新建，宿主按主体、来源对象和具体责任核对，不能仅凭同一话题、联系人或线程合并。两个独立承诺分别跟进。一项工作可以对应多个执行动作。纯观察与记忆核查允许没有工作编号，不为展示建议新建待办。
- 将同一批次的记忆、工作、调度决定和原件处理标记一起提交。提交时复查原件版本、当前授权和工作版本。重试先核对已处理的原件与现存工作。手工记录使用本次创建请求的稳定编号，避免一次操作产生两份工作。
- 同一工作只保留一个当前主卡版本。宿主用授权范围、稳定工作或观察身份、实质变化版本生成 `dedupe_key`。重复同步、换措辞和模型重试复用已有记录。只更新准备进度时补齐原卡，保留用户输入。实质变更时核对 `revision`，在同一事务中先将旧卡置为 `superseded` 再写新版。历史消息仍可回看，旧版不能执行。未受影响的已审动作按各自产物及其依赖版本复核，卡片排版或其他草稿的改动不使它们失效。
- `prepared` 表示已备好、尚未发布，允许没有 `turn_id`。发布时事务内关联主动消息、更新卡片与提醒记录。紧急事项可直接发布仅含已核实信息的 `open` 卡，再补上成果。消息被读、卡片被忽略、工作已完成分别记录。一条消息可汇总多件工作，执行凭据不随消息或卡片删除。
- 消息和卡片按内容记录所用原件、事实、工作及产物的版本引用。推测也记录所据材料。外部内容 FTS 使用原表的 `rowid`，数据库重整或恢复如可能改变行号，须在重新开放查询前重建并核对两份全文索引。

---

## 3. 推理、调度与检索

### 3.1 增量事件与时间事件共同驱动

1. **按客观来源安排读取顺序**
   - 只去重同一原件、隔离可证明的自产回流。渠道标签、批量投递和退订头均只描述来路。营销、提醒、审批及其轻重缓急由模型结合上下文判断。
   - **办公系统与机器人通知（`system_notice`）**：钉钉审批退回、日程变更、告警通知等**正常入列 `pending`**，将 `channel_kind = 'system_notice'` 作为上下文交给模型评估轻重缓急。
   - **真人沟通与文档（`human`）**：将 `origin_class`（`owner` 本人 / `direct` 直发点名 / `group_or_cc` 群聊未点名或共享文档）作为客观元数据传给模型。
     - 本人说*“这事先不考虑了”* $\rightarrow$ 模型结合语境识别为取消/搁置，避免因 `owner` 标签误建待办；
     - 总经理在管理群未点名要求*“各部门负责人周五交预算”* $\rightarrow$ 模型结合用户角色识别为 `owner_todo`；
     - 不同群组分别出现扩张、招聘冻结和骨干离职，可在周期回顾中提出风险假设，按 §3.2 查证。
2. **有新材料时按批处理**
   - 普通增量从最早入队起等候至多 5 分钟，快唤醒 90 秒，专项计划按约触发。连续改版沿用第一条的计时，保留已采集的中间版供核对。采集和理解分开计进度。滚动 24 小时的事件采集可选 8、24（默认）、48 批，普通批次间隔 5 分钟，手动交办、到点检查与周期整理单独计算。耗尽后保留变化。
3. **没有新材料时，按时检查已有承诺**
   - 复用现有后台调度，按最近的 `next_check_at` 唤醒，启动、休眠恢复后补查已到点的工作。只检查临期工作、等待超时、搁置结束、已约定的关注条件、待准备或待发布内容。依据没有变化时直接使用已有结果。无需周期性扫描全库或常驻轮询模型。
   - 例如“周四还没收到张总的合同就提醒我”。到点核对授权内的原件和覆盖范围，唤醒模型判断是否收到、是否还需跟进或提醒。模型未完成就保留检查进度。已决定的无条件投递可按时执行。生效、到期与明确撤回也会触发对受影响工作和成果的复核。
   - 更新工作时同步计算下一次检查时间。无新增、无到点工作、无待回顾变化时，后台零模型调用。后台关闭时不自行启动，恢复后合并过期提醒并先核对现状。
4. **统一控制主动打扰**
   - 复用免打扰时段，同窗口多件事合并为一份简报。维持本方案默认每天最多 4 批非紧急主动提醒，同一工作在同一状态下冷却 24 小时、最多提醒 3 次。按用户时区计数，重启不重置。仅当天截止或线上故障级紧急事件允许按用户设置即时提醒。
   - 冷却和配额只影响主动打扰。已办结、正式改期、退回重交、用户更正等变化仍及时更新当前卡片，撤下过时内容。新风险或新的关注周期按新状态判断。浏览、重复导入和改写摘要不重置计数。

### 3.2 Step 1 综合理解、工作进展与周期回顾

每批先按权限取新原件、本人角色、相关未结工作、已生效决定和必要的旧依据。同线程、同对方、同文件和同主题只用于找候选。按用户指定的整理与初筛模型分工执行，不擅自换模型。常规批次由 `sentinelRoute` 一次理解即可给出记忆变化、工作变化、通知与准备意图。允许各项为空，保留所有独立的重要责任。

**记忆与生效时间**

- 记忆分为制度、决定、偏好、进展与待验证假设。区分申请、批复和实际执行。先核对组织、对象、口径与适用期，再判定是否覆盖。同一问题的异议可并存。模型引用的原件、事实和工作编号必须在本次获准集合内。模糊定位只作查阅线索，不能标成已核实的精确引文。
- 业务时点 `t` 适用的条件为 `valid_from <= t AND (invalid_at IS NULL OR t < invalid_at)`。若按系统在时点 `s` 已知的信息重现判断，还要满足 `created_at <= s AND (recorded_until IS NULL OR s < recorded_until)`。当前查询取两者为当前时刻。
- 假设 12 月 8 日获知自次年 1 月 1 日起上限变为 150 万元。事务内将旧记录版本的退出时刻设为获知时间，记入 `recorded_until`，另存延续到 1 月 1 日前的 120 万元版本与 1 月 1 日起的 150 万元版本，保留依据与替代关系。迟到的旧邮件只补对应时期。即时纠偏、历史追认也按适用区间处理，不把入库时刻一律当成生效时刻。

**工作进度**

- “确认报价”和“交签字件”即便同线程也分别判断。回复“收到，明天看”只记为 `acknowledged`。确认报价后只有报价项办结。签字件在本地保存但尚未交付时为 `in_progress`。
- 依据具体要求核对完成证据。需要签收的工作在提交后进入等待，有明确收妥依据才办结。被退回时重开原责任。保留状态变化的证据、时间与原因。用户可手动完成、取消或纠正。程序核对版本和执行回执，模型不能伪造签收或授权。

**通知与准备独立决策**

|情境|通知|准备|
|---|---|---|
|普通背景更新|静默|不准备|
|周五交周报，周四材料齐全|留到合适时机|现在备好，发布前复核|
|审批即将截止，附件暂不可用|先报截止时间和缺口|仅补查相关附件，稍后补齐|
|需要本人决定采购路径|说明差额和需决定内容|先给选项、可核对的修订预览或中性回复，拍板后更新|

将两项决定分别写入 `next_steps_json`。已决定的无条件通知可在准备尚未完成时投递。准备失败、额度不足或模型暂不可用时保留工作和进度，不自行生成业务结论。准备与发布前分别核实当前版本和许可。

**跨主题回顾**

- 随用户已启用的日常或每周更新合并执行。只在有尚未综合的新变化或待核假设到点时，按授权域为模型提供自上次成功回顾以来的重要变化摘要、相关目标、未解问题和少量仍有效的假设。保留原件编号，不要求不同来源使用相同主题词。沿用后台预算与进度记录，不新增配置页。
- 例如销售群谈扩张，人事群提冻结招聘，技术群报骨干离职。允许模型提出“交付能力可能不足”，只取能支持或推翻判断的材料，先查同一部门是否补员、目标是否调整、项目是否同一时期。首版先按每轮最多 3 个明确目标验证，足以判断即停。证据不足时保留假设，不虚构比例，不给本人派活。反证到来及时降低或撤回判断。
- 例行回顾不重复消耗静止材料。失败或预算用尽时保留未覆盖范围，下次从缺口续接。

### 3.3 中文混合检索与历史权重

1. **中文检索先保留完整查询**
   - 三个字及以上的连续词组使用 `originals_fts` 和 `facts_fts` 的 `trigram` 索引查候选，再按相关性排序。对完整两字输入先保留原词，长句可用 `Intl.Segmenter` 辅助提词。“林岚”即使被切为“林”和“岚”，仍优先查“林岚”，避免用两个单字任一出现代替命中。
   - 两字词在授权范围内对主题、标签、作者、标题、叙事和原件正文做参数化匹配，控制候选和返回量。直接编号、联系人和工作关联可优先命中。按身份与原件版本去重，不能让权限外数据参与结果摘要。没有可靠结果时明确缺口。
2. **先核适用性，再排序**
   - 按 §3.2 的双时间条件选择当前有效记录。适用的制度、决定与明确偏好时间权重为 1.0。未结工作按责任、期限和适用范围单独取回。推测偏好的优先级低于本人明确要求。
   - 日常进展和风险假设采用 $0.3 + 0.7 \times 2^{-\Delta t / 45}$ 温和降权，$\Delta t$ 为距最近实质依据的天数。浏览和自动召回不增强可信度。已失效或尚未生效的版本可供历史核查或未来安排，注明适用时间。实际容量与清退另按 §4.5 执行。

### 3.4 Step 2 按需准备与成果核验

只针对工作所需的部分取材。是否现在通知用户不影响准备。低返工成本、资料齐备时直接成稿。高返工成本或方向未定时优先给简洁方案与需要决定的内容，用户选择后再落实。

1. **真实材料预装配（Grounded Context Assembly）**
   - 涉及本地文件时，复用 `CoreOffice`、`OfficeWorkbookPackage` 或现有文本读取能力，读取获准的目标版本、真实章节、关键明细和公式。涉及回复时，按当前账户、接收对象、场景和权限，按时间倒序最多取 3 条相关本人原话。缺少样例不妨碍中性表达。普通提醒无需读文件或历史邮件。
   - 按权限提供相关制度、决定和偏好及所需原文。模型提出修改意图并引用宿主提供的短编号。文件路径、目标账户、真实地址、授权与核验结果均由宿主解析或产生。
2. **在副本验证具体对象与结果**
   - 对原地修订或文本差异先在隔离副本上应用。核对目标版本、明细身份、原值、增删范围、公式引用和预期结果。锚点不唯一或无法安全操作时给出文字说明，保留不受影响的成果。
   - 采购例中，按真实明细编号或经核实的唯一行内容定位备用节点，复制原行再删除对应项。比较操作前后两张表合计的明细集合，核对编号、规格、数量、金额，确保没有漏项、重复或误移同价设备。独立复算首期 120 万元、二期 38 万元、合计 158 万元。公式能解析、操作成功、合计相同都不能单独证明移对了行。无法核实的结果不能声称已重算。
   - 建议、主卡、文件和回信引用同一份核实过的数值、单位、日期和版本。模型给出的计算说明仅作提议。用户尚未拍板时不代作承诺。草稿提及“已修改”或“见附件”前须核实实际结果与附件版本。预览、应用、发送分别授权。
3. **轻量改稿偏好学习**
   - 用户改动超过 12 个字符并实际发送或应用后，可在闲时由所选模型做一次短对比，判断是否有可复用的表达或格式偏好。字符数只控制调用成本，修事实、改数字和一次性让步不沉淀为习惯。
   - 单次推测以 `basis_kind='inferred'` 记录，限定对象与场景，保留低可信度和来源。多次独立采用才增强。与本人明确偏好冲突时以本人为准，支持纠正或停用。不得把模型自己的措辞当成用户偏好。

---

## 4. 用户操作、记忆纠偏与执行边界

### 4.1 在同一条对话流里找回工作

左侧「Loomi」进入同一条连续对话。首次未启用时，居中头像下只提示一次可以通过对话交代偏好。居中与顶部头像共用一个轻量形象浮层。右上「跟进」按未完成和等待回复列出最新进展，进入「活动」可找回成果、核对回执和撤销预约。「视野」负责授权、整理频率、暂停与恢复。暂停自动整理一小时保留已签发的预约，停用和撤权仍会中断相关授权。点开具体成果复用 [RightWorkbenchPane.tsx](../packages/ui/src/components/RightWorkbenchPane.tsx)，只显示当前对象，保留原来的阅读位置。

- 「未完成」计本人尚需处理的 `owner_todo`，包括静默登记、已备未发、已读、静音和搁置的工作。「等待回复」计 `awaiting_other`，对方确认收件但尚未交齐材料仍保留。两者排除已完成和已取消的工作。长期关注只在有实质变化时汇报，不占待办数。
- 输入区区分对话与「记一条」。文字、截图和文件默认保存在本机记录中，按授权范围读取。明确选择「新建待办」才以来源 manual 创建可跟进的工作，可以附文件，模型不可用也能找回、编辑或完成。三种输入分别保留草稿。
- 「模型服务」直接展示 Loomi 初筛与整理模型，以及分来源的选择。「常规」管理快捷键和退出后继续运行，「对话与 Agent」管理新对话引用。「通知与提醒」管理汇报节奏、桌面提醒与勿扰，「数据与存储」管理本机记录，「权限与安全」管理外发限制。
- 汇报时刻与定期整理相互独立。按天汇总时使用已处理的内容，工作、个人分开成组，无新进展不打扰。Loomi 桌面通知不展示正文，间隔至少 3 小时，滚动 24 小时最多 2 次。本人设置的到期提醒独立处理。仅当用户已授权有效来源且运行条件允许时才会启动后台。
- 主对话可以查询当前配置。仅处理本人明确下达的设置指令，模型提供结构化意图，宿主核验当前版本、权限与目标。扩大范围、切换模型与清除记录均需明确核对。设置问答不进入待办或长期记忆。
- 全局快捷键按需唤起 [Loomi 对话小窗](../packages/ui/src/components/LoomiDialog.tsx)，复用主界面的对话与记录输入。小窗只展示本次答复，不跳转主窗口，不开放历史、外发或改文件接口。收起后回到原操作。
- 静默工作没有卡片时直接显示工作摘要。需要时在原右栏补充步骤和成果。主动汇报只说变化、影响和需要用户决定的部分。

> **脉络**
>
> 林岚的星海扩容申请为 **158 万元**，比已批上限 **120 万元** 多 **38 万元**。请在周五 18:00 前确认，备用节点留到二期，还是整笔申请补批？
>
> **星海扩容预算调整** · 待决定 · 周五 18:00 前
>
> 已备好批复依据、采购表调整预览和给林岚的回信草稿。**[查看并处理 →]**

右栏使用 `RightAgentWorkTab.tsx`，有内容才显示相应部分。

| 内容 | 用户可以做什么 |
| --- | --- |
| 建议与依据 `advice` | 对照原文切片、选项与影响，核对分步工作进展。 |
| 文件修订 `filePlans[]` | 在现有编辑器查看 `.md`、`.vmap` 差异或 [Office 原地修订](../packages/shared/src/OfficeInPlaceEditor.ts)预览。复杂修改可按权限转给用户选择的引擎，回到同一处审核。 |
| 回信 `replyDrafts[]` | 按收件对象分别核对账号、原线程、语气依据、正文及附件。可编辑、确认发送或预约。只有尚未越过提交确认点的预约可撤销。 |
| 记忆核查 `memoryInspect` | 按需查出处、生效时间和变更原因，直接纠正。 |

同一份年度预算可以有一份方案和三封分别写给不同对象的回信。用户说“分两期，给林岚的语气温和点”，只更新依赖分期决定的部分和指定回信。保留手改，冲突处给出差异供核对。对一份简报也可以一次说“第一项推到周四，第二项按 A 改，第三项先放着”。按该次简报的编号对应工作，指代不清的部分暂缓，其余照常处理。提出方向、修改草稿和实际执行分别处理。

### 4.2 记忆核查和纠偏立即影响当前工作

1. 用户问“为什么觉得这事由我负责？”时，给出简短回答。点开「记忆核查」可见所用事实、原件出处、适用期及系统何时获知。保留历史依据和当前判断的区别。
2. 用户说“去年底就交给张总了”或直接修改条目时，保留本人原句、时间与适用范围，按 §3.2 写入更正版本。时间不够精确时保留原话和不确定范围，暂停依赖争议时点的动作。允许撤销更正。后续正式任命依其生效时间另行判断。
3. 保存更正时立即使受影响的旧版本无法继续执行，取消过时的催办与提醒，暂停相关预约。仅重算受影响的工作、建议和草稿，保留独立手改。已发出的内容如需补救，说明发给了谁、哪处有误，另拟更正供审阅。
4. 本人亲自新写、对象明确的承诺可作为原件进入局部判断。核对作者、写入时间与内容版本，排除转述、引用、假设、旧版复制和草稿措辞。撤销时重查依赖。承诺本身不授予发送、改文件或调用写工具的权限。

### 4.3 所有路径共用三层权限

| 核对时机 | 必须满足的条件 |
| --- | --- |
| 采集与本地保存 | 来源已授权且允许新增读取，遵守项目、会话隐私排除与归档隔离。通过 [CoreChatSource.ts](../apps/desktop/src/CoreChatSource.ts) 识别分支克隆，按原消息去重。 |
| 在当前上下文使用 | 只在获准的工作域、项目、会话和工具范围内取材。普通对话中本人确认的决定可更新工作。常规问答不回流生成任务。 |
| 离开本机 | `full` 仍须核对当前目的、接收端和授权。`local_only` 只允许本地处理和展示，不进入云模型、外部工具、远端日志或外发内容。经本机 CLI、代理或插件转发到云端同样属于外发。 |

- 读取前与交付前都核对当前权限。后台理解、定向补查、跨主题回顾、偏好学习、准备、普通对话、定时任务及工具均适用。摘要、推测、卡片、缓存和后续引用继承所用依据的限制。混合内容只有基于可用原件重新生成后，才可用于权限较宽的场景。没有适用本地模型时保留本地资料和处理缺口。
- 普通对话按需查询 `veloom_loom_search`、`veloom_loom_work`，只有本人明确交办才通过 `veloom_loom_watch` 登记。Loomi 后台模型可在授权范围内独立安排临时关注，按确切来源、对象或线程唤醒。只有正在执行的同域 Loomi 任务可接收后台新依据，普通对话不会被主动注入。
- 在许可范围内可以参考敏感信息。建议、待办、方案、草稿与发送确认处醒目标明敏感范围，供用户核对收件人和附件。界面提示与正文分开，提示不能替代授权。

### 4.4 通用受控交付服务 `ActionDelivery`

**每个实际动作独立核验授权、记录结果。** 普通发送与预约沿用实际内容审阅。本人另行明确授权持续动态撰写并发送时，按指定账号、对象、内容范围、触发条件和期限逐次核实，可免预审模板与逐期审稿。越界先问。商业风险可提醒，不能擅停仍符合授权的决定。仅关注、起草或发送已审内容的许可不包含动态外发。具体支持范围见[本轮实施核对](LoomEventVerification.md)。

1. **准备与确认**。通用服务在脉络六表之外复用现有持久化日志，按动作记录 ID、工作与产物版本、内容摘要、来源依赖、账号、目标、附件版本、执行条件、许可与回执。批量审核时逐项列明范围。预约只允许在已审条件下执行。文件、收件人、附件、依据或权限发生相关变化时，旧许可失效，先重新预览和确认。
2. **提交前复核**。复用 [CoreDelivery.ts](../apps/desktop/src/CoreDelivery.ts) 的调度、认领请求与复核流程，以及 [ActionJournal.ts](../packages/context-loom/src/lite/ActionJournal.ts) 与 [DeliveryPrimitives.ts](../packages/context-loom/src/core/DeliveryPrimitives.ts) 中的一次性凭证、原子认领、`permit()` 提交标记和中断恢复。按动作同时核对版本和条件，避免并发重发。条件催交逐个对象核对补交证据，缺页或目标不可核实时暂停相关动作。
3. **执行与回执**。保留 [邮件](../apps/desktop/src/CoreDeliveryMail.ts)的账号、原线程、地址与已发箱核验，[文件](../apps/desktop/src/CoreDeliveryFile.ts)的版本比对、冲突保护与系统废纸篓恢复，以及 [CLI / MCP](../apps/desktop/src/CoreDeliveryPlugin.ts) 的目标和回执检查。分别记录受理、已核实、拒绝、条件变化或结果未知。已受理仍须按业务要求判断是否完成。
4. **撤销与恢复**。撤销与提交在同一动作上互斥，以 `permit()` 的持久化提交标记为界。提交后如实展示结果，重启时把中断的 `attempting` 转为 `unknown`，先查已发箱、目标文件或服务回执，无法核实就保留未知，禁止盲重试。替换、忽略或清理卡片不删除防重依据。迁移通过中断与重放验证后，才解除原有业务依赖。

### 4.5 来源变更、容量与备份恢复

- **暂停**只停新读，保留原有使用边界。**移除**停用该来源依据并复核受影响的工作、卡片和执行条件。**清除**进一步移除本机脉络中该来源独有的内容，保留其他来源的独立依据和本人独立手改。三种操作都不改动外部原件。
- 清除时先隔离来源、使旧许可失效。按引用定位事实、偏好、工作、消息、卡片、初稿和缓存。混合内容仅从剩余合法依据重建，完成前不可检索或执行。原件、派生内容和索引在事务内同步清理，不能指望外键自动处理 `citations_json`。只保留必要的去重标识与不含正文的执行安全记录。日常同步不得把清除的旧版本重新带回。
- **按实际占用回收空间**。分别统计原文、历史消息、初稿快照、索引和数据库占用。保护未结责任、有效规则、独有关键证据、本人修改和仍被引用的必要片段。可回查的低价值原文优先只留来源定位、版本与关键引文。没有新依据且未关联长期工作的未成熟想法约 90 天后清退。普通历史合并重复内容，按容量分批清退并回收空闲页。记忆片段仅保存在数据库中。回查限定具体来源和对象，原件已变更或不可读时标明缺口。
- **收集附件**沿用[已有决定](LoomDesign.md#41-三项补充定稿)。默认只读文字，开启后按预算使用本机 Office、PDF 提取和 OCR。额外授权识图且本地读不清时，才允许在权限与配额内发送必要图片。
- **备份与恢复**继续覆盖配置、工作区、会话及脉络历史。导出剥离口令、令牌、代理凭据、自定义环境变量、会话凭据缓存和执行许可。数据库快照也要净化，单纯复制或压缩数据库无法完成脱敏。用户主动选择备份后，同机或换机均可按原时间和依据查阅、检索、参考备份内的全部历史，包括备份后清除的记录。恢复的历史保留原使用限制，来源标为 `restored`，即使外部账号尚未重连也可使用本地历史。恢复不自动重连，不恢复发送授权，不重放审批、预约或旧动作。重新连接与新的执行需分别授权。

---

## 5. 现有代码去留与渐进验证路线

### 5.1 模块去留清单

| 处置类别 | 对应现有目录 / 模块 | 处置策略与工程理由 |
| :--- | :--- | :--- |
| **保留并适配** | [CoreSources.ts](../apps/desktop/src/CoreSources.ts)、[CoreChatSource.ts](../apps/desktop/src/CoreChatSource.ts)、[CoreScope.ts](../apps/desktop/src/CoreScope.ts)、[CoreAccess.ts](../apps/desktop/src/CoreAccess.ts)、[CoreMail.ts](../apps/desktop/src/CoreMail.ts)、[CoreCalendar.ts](../apps/desktop/src/CoreCalendar.ts)、[CoreCaptures.ts](../apps/desktop/src/CoreCaptures.ts)、`CoreOffice*`、[CoreAutonomousSensor.ts](../apps/desktop/src/CoreAutonomousSensor.ts)、`CoreConnectors*`、`CoreModel*` | 复用现有增量采集、权限、Office 解析、模型路由和调度能力，验证新路径上的覆盖与隔离。 |
| **已解耦并保留** | 桌面端 `CoreDelivery*` 与内核 [DeliveryPrimitives.ts](../packages/context-loom/src/core/DeliveryPrimitives.ts)、[DeliveryGuards.ts](../packages/context-loom/src/core/DeliveryGuards.ts)、[ActionJournal.ts](../packages/context-loom/src/lite/ActionJournal.ts) 及相关条件、核验和日志代码（旧 `Delivery.ts` 已退役） | 按 §4.4 逐项迁移和验证执行行为，旧事项与提案依赖已完成清理。 |
| **新建轻量内核** | `packages/context-loom/src/lite/` 下的 `LoomLiteDb.ts`、`LoomSearch.ts`、`LoomUnderstand.ts`、`LoomPrepare.ts`，以及 `ProactiveAgentView`、`RightAgentWorkTab` 和三个 `veloom_loom_*` 工具 | 六表存储、混合检索、一次综合理解与按需准备。复用右栏和编辑器。 |
| **延后验证** | 多跳图游走（PPR）、实体摘要缓存、自动归纳方案骨架 | 只针对连续语料实测暴露且简化方案无法解决的缺口评估。 |
| **切换后退役** | 旧百科库与推演层（`Documents.ts`、`Library*`、`NativeSynthesis/Reasoning/Store*`）、前台星图、封闭文档阅读器、重事项页与独立待办页 | 先核对剩余调用方，保留仍被其他功能使用的编辑、快速记录、附件处理和受控执行能力。 |

### 5.2 首次切换记录与本轮验收

以下四步保留首次切换时的验收顺序。本轮事件触发、判断、委托和权限的实施边界与回归入口见[逐项核对](LoomEventVerification.md)。

1. **先做隔离验证**。实现六表、检索、理解和准备。冻结同一组合成原件、附件、时钟和权限，按时间分批交给新旧方案，使用用户配置的普通模型对照。各自独立存储，禁止提前读取未来证据。不改现有入口，不接真实外发。
2. **打通权限与交付**。接入三个工具和通用交付服务。用隔离目标验证授权、版本、防重、撤销、中断和恢复。真实执行仍由原路径独占。
3. **接入连续流和右栏**。在 [UnifiedSidebar.tsx](../packages/ui/src/components/UnifiedSidebar.tsx) 验证智能体单一入口，保留独立定时任务。实操快速记录、文件拖入、静默工作筛选、简报一次安排多项、手动纠偏和多稿分别审阅。
4. **验收后切换**。盘点用户保留内容、预约和结果未知的动作。即使重置开发数据也要先核清这些动作。切换或回退时同一来源只有一条采集路径，同一工作只有一方提醒或执行，禁止新旧两套同时补跑。核实恢复与回退后，才按仓库规则将退役文件移入系统废纸篓，同步 [LoomDesign.md](LoomDesign.md) 与 [architecture.md](architecture.md)。

### 5.3 验收场景和反例

**沿用七个主场景**。每次只改变决定结论的条件，按批记录当前可见原件、模型输出和实际行为。

| 场景 | 应看到的结果与对照 |
| --- | --- |
| 钉钉审批机器人退回 | 退回重开原责任。临期且附件失败先报缺口，恢复后补齐原卡。普通系统通知不一律派活。 |
| 管理群未点名派活 | “各部门负责人交预算”结合本人职责编入工作。换成已交接职责或其他部门时不误派。 |
| 同线程两项承诺 | “收到，明天看”不销账。仅确认报价，交签字件仍未完成。要求签收时校验收妥依据。 |
| 一年前生效的财务制度 | 仍能召回。新限额未来生效、迟到材料与事后更正分别验证当期适用值和当时已知值。 |
| 中文长短查询 | “星海扩容”“预算上限”命中相应原件和事实。“林岚”仅在标题或正文也可找到，排除两个单字分散出现的干扰。 |
| 跨部门招聘风险 | 跨周分批打乱扩张、招聘延期或冻结、骨干离职的顺序并替换主题词。再分别加入已补齐、同名异部门，观察风险能否被识别、降级或撤回。 |
| 采购表调整 | 按 §6 核对首期 120 万、二期 38 万。换行、同价不同设备、删错对象、预览后换版均不能导致错误应用。 |

**保留以下检查作为持续回归场景。**

- **跟进与打扰**。周四到点无新消息，分别验证已收到、确实未收到、缺页查不到。周报可提前静默备好，未完成里可找回。重试、重启、休眠恢复和同一批重复导入只保留一个当前主卡，不重置提醒预算。无变化、无到点任务时检查模型调用数为零。
- **纠偏与偏好**。交接追溯到去年，旧催办、预约和相关稿件失效，独立手改保留。再给新任命，按新时间更新。单次改数字、特殊让步和明确偏好分别验证，不能从一次改稿推断永久习惯。
- **权限与数据**。两类来源暂停后重启仍保留各自权限。撤权后跨会话、后台、外部 CLI、衍生摘要和旧卡均不能绕过。清除混合来源后查全文索引、历史消息和缓存，再做日常同步。使用同机与新机主动恢复，验证历史可用、凭据已剥离、无预约重放。检查清退前后的实际占用与受保护内容。
- **独立动作**。一份方案三封信，分别模拟已应用、已预约、未知和未发送。审核后换文件、换附件、改收件人或条件已满足，旧许可均不能继续。核对双击、提交前撤销、提交后中断、重启及新旧切换均无重复执行。

报告分开列出实际可见材料及缺口、理解与遗漏、提醒时机和次数、成果能否采用、误办结、误执行及可核实回执。注明模型、代码版本、样本量与未覆盖项。模拟传输与真实回执分别记录。

---

## 6. 采购场景的模型输出与宿主核验示例

以下是拟实现的契约和合成验收样例。假设当前为 2026 年 12 月 9 日，用户时区为 `Asia/Shanghai`。短编号仅在本次授权范围内解析。时间在接口使用含时区的 ISO 8601，入库统一为 UTC 毫秒。金额核算以元为单位。

### 6.1 Step 1 先登记工作，分别决定通知与准备

本批可见 O1 财务批复和 O2 林岚的邮件。O2 的发件人、线程与关联文件分别映射为 P1、T1、O3。此时只有 O3 的文件名和版本信息，尚未读到采购明细。

```json
{
  "memoryOps": [
    {
      "op": "add",
      "factKind": "event",
      "basisKind": "evidence",
      "topicKey": "星海平台",
      "tagsText": "星海 扩容 林岚 采购 158万",
      "narrative": "12 月 9 日林岚来信，星海扩容申请 158 万元，比本季已批上限多 38 万元，请本人确认分批还是申请补批。",
      "citations": [
        { "originalId": "O1", "quote": "星海平台四季度专项预算上限为 120 万元，未经二次签批不得突破" },
        { "originalId": "O2", "quote": "扩容方案总金额 158 万元，请于 12 月 11 日（周五）18:00 前确认分批还是申请补批" }
      ]
    }
  ],
  "workOps": [
    {
      "op": "upsert",
      "existingWorkId": null,
      "itemKind": "owner_todo",
      "progressState": "open",
      "topicKey": "星海平台",
      "counterpartyRef": "P1",
      "threadRef": "T1",
      "fileRef": "O3",
      "title": "确认星海扩容采购路径并回复林岚",
      "dueText": "12 月 11 日（周五）18:00 前",
      "timeZone": "Asia/Shanghai",
      "dueAt": "2026-12-11T18:00:00+08:00",
      "progressNote": "待本人决定分批或申请补批，尚未回复。",
      "citations": [
        { "originalId": "O2", "quote": "请于 12 月 11 日（周五）18:00 前确认分批还是申请补批" }
      ]
    }
  ],
  "workDecisions": [
    {
      "workIndex": 0,
      "notify": { "when": "next_digest", "urgency": "normal", "reason": "超出批复 38 万元，周五前需要决定" },
      "prepare": { "when": "now", "neededFacets": ["advice", "filePlans", "replyDrafts"] }
    }
  ]
}
```

宿主核对 O1 的适用期和 O2 的原话，解析 P1、T1 和 O3，按工作版本写入两项决定。截止时间对应 `2026-12-11T10:00:00.000Z`。工作卡上的“周五 18:00 前”由同一时间值生成。若邮件只写“周五前”，保留原话，`dueAt` 留空。模型结合日程和临期要求决定通知、复核与准备时间。宿主执行免打扰及频次限制，把最早一项写入 `next_check_at`。

### 6.2 Step 2 在真实明细上提出可审阅的方案

宿主读取获准的 `plans/星海Q4扩容采购表.xlsx` 当前版本 O3。采购明细 D2 至 D6 依次为 30、30、30、30、38 万元，前四行是核心集群，末行是备用推理节点。汇总表 `预算汇总!D14` 为 `=SUM(采购明细!D2:D6)`。将本版明细中编号为 5 的备用节点映射为 R5，给模型提供对应原值及最多 3 条本人发给林岚的相关原话。

```json
{
  "proactiveMessageMd": "林岚的扩容申请为 158 万元，比批复上限多 38 万元。建议考虑将备用推理节点留到二期，也可以整笔申请补批。",
  "card": {
    "title": "星海扩容预算调整",
    "statusBadge": "待决定",
    "facets": {
      "advice": {
        "evidence": [
          { "originalId": "O1", "quote": "星海平台四季度专项预算上限为 120 万元，未经二次签批不得突破" },
          { "originalId": "O2", "quote": "扩容方案总金额 158 万元" },
          { "originalId": "O3", "rowRef": "R5", "quote": "备用推理节点" }
        ],
        "options": [
          { "id": "split", "title": "首期保留核心集群 120 万元，备用节点 38 万元列入二期候补，需确认延期影响" },
          { "id": "reapprove", "title": "保留 158 万元整笔申请，等待二次签批，审批时间待确认" }
        ]
      },
      "filePlans": [
        {
          "id": "F1",
          "optionId": "split",
          "fileRef": "O3",
          "intent": { "op": "move_detail", "rowRef": "R5", "destinationSheet": "二期候补明细" }
        }
      ],
      "replyDrafts": [
        {
          "id": "D1",
          "channel": "email",
          "toRefs": ["P1"],
          "threadRef": "T1",
          "subject": "Re: 星海平台 Q4 扩容采购方案预算确认",
          "bodyText": "林岚，这次申请合计 158 万元，四季度批复上限是 120 万元。若将 38 万元的备用推理节点放到二期，会影响首期交付吗？",
          "attachmentRefs": []
        }
      ]
    }
  }
}
```

F1 和 D1 是本次输出的临时编号。宿主为各产物分配或复用稳定 ID，绑定工作版本、原件版本和依赖。未决定前，F1 仅作分期选项预览，D1 只询问影响。用户选择整笔补批时撤下分期预览并更新回信。选择分期后可确认应用文件，如需附表再核对实际生成的版本、收件人和正文，另行确认发送。

### 6.3 宿主把意图解析为具体操作并独立核验

`move_detail` 是模型表达的意图。宿主在 O3 对应版本内核对 R5 的编号、项目、规格、数量和金额，确认唯一后，读取表头和整行原值。在本例中它位于第 6 行。以下操作仅适用于这份快照，由宿主生成后在隔离副本上执行。

```json
[
  {
    "op": "add_sheet",
    "name": "二期候补明细",
    "headers": ["序号", "采购项", "规格", "金额(元)", "备注"],
    "rows": [[5, "备用推理节点", "8卡服务器×2", 380000, ""]]
  },
  { "op": "delete_rows", "sheet": "采购明细", "startRow": 6, "count": 1 }
]
```

| 副本重开后的核验项 | 本例期望 |
| --- | --- |
| 具体对象 | 首期 4 行，二期只有原编号 5。两个工作表合并后的明细与原表逐项相同，包含重复次数。 |
| 数值与公式 | 首期 1,200,000 元，二期 380,000 元，共 1,580,000 元。汇总公式范围变为 `采购明细!D2:D5`。独立求和与检查引用分别记录，未调用重算引擎时不宣称已完成 Excel 重算。 |
| 同价反例 | 调换顺序，D2 至 D6 改为 38、30、30、22、38 万元。第 2 行才是备用节点，第 6 行是同价核心设备。即使总数、行数和公式范围均正确，误移第 6 行也必须被拒绝。 |
| 版本与呈现 | 仅宿主核验通过的部分可写入准备摘要。若原文件变更，撤销旧预览的执行资格，按新版本重新定位、核验并审阅。明细无法唯一识别时仅保留文字建议。 |

在下一次允许汇报时复核工作仍然有效，再发布 §4.1 所示的主卡。若准备失败而期限临近，先报申请金额、批复、截止时间和仍缺的材料，后续在同一张卡上补齐。
