import {
  LOOM_DOC_SOFT_COMPACT_CHARS,
  LOOM_MAX_DOC_CHARS,
  LOOM_MAX_DOCS,
  LOOM_MAX_TOTAL_CHARS,
  LOOM_RULE_GENERALIZE_MIN_SAMPLES,
  type LoomConsolidateReport,
  type LoomSenseDeltaItem,
} from "../../shared/src/LoomTypes.js";
import type { LoomAvailableDispatchChannel } from "./DispatchRegistry.js";
import type { LoomKernel } from "./Kernel.js";
import { formatRhythmSummary, type DueCyclicDoc } from "./KernelCadence.js";
import { DOC_LINK_KIND_LABEL } from "./KernelDocLinks.js";
import type { GraphConsolidationDiagnostics } from "./KernelGraph.js";

export const DISTILL_EXCERPT_BUDGET_CHARS = 18_000;

export function formatOwnerBlock(kernel: LoomKernel): string {
  const self = kernel.getSelfAnchor();
  if (!self) {
    return "[Owner Block]\n尚未配置空间自我锚点（ownerPrincipal=owner），严禁为主人创建第三方 entity 文档。";
  }
  return [
    "[Owner Block · 权威主人身份与空间自我锚点]",
    `- 主人标识：${self.ownerPrincipal}（称呼：${self.ownerName}${self.ownerAliases.length ? `，别名：${self.ownerAliases.join(" / ")}` : ""}）`,
    `- 角色定位：${self.role || "未填写"}`,
    `- 北极星目标：${self.goal || "未填写"}`,
    `- 取舍倾向：${self.bias || "未填写"}`,
    "- 铁律：严禁为主人本人创建第三方 entity 人物文档；仅归属本人的待办/拍板才可提交至「待办」。",
  ].join("\n");
}

function clipStructuredExcerpt(raw: string, budget = DISTILL_EXCERPT_BUDGET_CHARS): string {
  if (raw.length <= budget) return raw;
  const head = Math.floor(budget * 0.65);
  const tail = budget - head - 32;
  return `${raw.slice(0, head)}\n\n…（中间过长已省略 ${raw.length - budget} 字）…\n\n${raw.slice(-tail)}`;
}

/**
 * Stage 1 (Single-Source Learning) working memory & cognitive taste prompt.
 * Combines delta-aware candidate docs + 4-signal link candidates + high-signal editorial standards
 * (including explicit No-Op / skip authority) without micromanaging strong LLMs.
 */
export function assembleDistillWorkingMemory(params: {
  kernel: LoomKernel;
  evidenceVersionId: string;
  delta: LoomSenseDeltaItem;
}): { systemPrompt: string; workingMemoryPrompt: string } {
  const { kernel, evidenceVersionId, delta } = params;
  const clusters = kernel.listClusters();
  const totalChars = kernel.countTotalDocChars();

  // Delta-aware candidate shortlist (solves the 300-doc blind spot!)
  const relevantHits = kernel.findRelevantDocsForText(delta.excerpt.slice(0, 6_000), {
    includeCold: true,
    excludeSuperseded: true,
    minScore: 1.8,
    limit: 12,
  });
  const relevantIds = relevantHits.map((h) => h.doc.docId);
  const relevantSet = new Set(relevantIds);

  // Pull existing 1-hop clue links touching candidate docs so AI sees current local graph topology
  const localLinks = relevantIds.length > 0 ? kernel.listDocLinks({ docIds: relevantIds.slice(0, 8) }).slice(0, 14) : [];
  const docTitleCache = new Map<string, string>(relevantHits.map((h) => [h.doc.docId, h.doc.title]));
  const linkCandidates = kernel.discoverDeltaLinkCandidates(delta.excerpt.slice(0, 8_000), relevantIds, 8);

  // Compact active catalog snapshot for broader awareness (excluding already-listed relevant candidates)
  const hotCatalog = kernel
    .searchDocs({ includeCold: false, limit: 24 })
    .filter((d) => !relevantSet.has(d.docId))
    .slice(0, 16);
  for (const d of hotCatalog) docTitleCache.set(d.docId, d.title);

  const resolveTitle = (docId: string) =>
    docTitleCache.get(docId) ?? kernel.readDoc(docId, "semantic")?.index.title ?? docId;

  const systemPrompt = [
    "你是 Veloom 的 L3 CoALA 脉络梳理器（Stage 1 · Single-Source Learning）。",
    "核心目标：从本轮**单一来源切片**中，只提炼真正值得长期记住的认知资产，沉淀进脉络文档、高价值线索关联与推演节点。",
    "",
    "【一、宁缺毋滥 · 弃权准入原则（最重要）】",
    "- 动手写之前先自问：这条切片是否**改变了**「对关键人的判断 / 核心事项的状态与取舍 / 可复用的打法口径 / 周期业务规律 / 踩坑教训 / 主人偏好红线」？",
    "- 若仅是寒暄、确认收到、一次性事务问答、纯工具操作过程、或无新增认知的重复同步 → **直接 0 次写入结束就是满分**，绝不为凑数写废话文档。",
    "- **脉络与产出严格分离**：单期周报（如 W48/W49 周报）、月报正文、汇报 PPT 原文、完整逐字稿属于「产出/原件」，严禁直接整篇建为脉络文档；只从中提炼可复用口径打法（playbook）、复盘教训（case）、人物关注点（entity）或长期推进事项（matter）。",
    "",
    "【二、5 类正交文档的高密度写作品味（表达灵活，不死板套模板）】",
    "- `entity`（人物与组织）：不写简历流水账，聚焦**“如何与 TA 高效共事”**——决策偏好、真正在意的指标/底线、沟通雷区、当前立场与权责关系；真名/花名/英文名统一收入 `entityKeys`。",
    "- `matter`（事项与项目）：不堆按日期流水账，聚焦**“当下唯一局面快照”**——现状目标、关键卡点/风险、已拍板取舍、核心干系人。",
    "- `playbook`（方法与套路）：**“下次直接能用的打法”**——适用触发情境、核心口径与步骤、常见避坑点、周期节律。",
    "- `case`（案例与复盘）：**“可迁移的判断锚点”**——触发情境、当时真实权衡、实际后果、下次遇到同类局面怎么改（严禁普通例会凑数）。",
    "- `domain`（领域与知识）：**“稳定背景底座”**——组织架构、制度红线、业务口径与核心定义。",
    `- 写法与冲突演进铁律：正文纯净 Markdown（## 分段，零 YAML frontmatter，单篇 ≤ ${LOOM_MAX_DOC_CHARS.toLocaleString()} 字，全库 ≤ ${LOOM_MAX_DOCS} 篇 / ${LOOM_MAX_TOTAL_CHARS.toLocaleString()} 字）。**更新已有文档前务必先调用 \`loom_read_doc(docId, "full")\` 读取最新正文并传入 \`baseBodyHash\`**，吸收新事实、保留仍有效的旧章节，严禁凭摘要盲写覆盖。当新事实与旧结论/排期/口径冲突时，直接将正文更新为最新权威状态，并在文末 \`## 结论演进\` 追加 1 行简记（如「日期：新结论，替代原结论及来源」），绝不让两套矛盾说法并列混淆；若跨文档存在未决冲突，用 \`contradicts\` 建边标出。`,
    "",
    "【三、高含金量线索关联（脉络之魂）】",
    "- 建边判据：只问一个问题——**“未来再次推进或触发 A 时，如果没把 B 拉进来，推演或草稿会不会翻车或缺失关键视角？”** 是就调用 `loom_link_docs`，泛泛相关（同天聊过/同部门）绝不乱连。",
    "- 4 类关系力学：权责人际（`owned_by`/`involves`）、因果制约（`depends_on`/`constrains`/`contradicts`）、经验沿袭（`informs`/`derived_from`/`continues`）、主题归属（`part_of`，用于星图隐性圈层）。",
    "- **`label` 必须写 8–24 字的具体推演触发短语**（如「去年A档超标，校准前须先对齐红线」），禁用「相关」「参考」等空洞词；每篇克制维持 2–6 条核心强边。若新事实证明某条旧边已失效，主动调用 `loom_unlink_docs` 剪除。",
    "",
    "【四、生命节律、高敏保护与身份保底】",
    "- `cadence`：`evergreen`（常青滚动）、`one_off`（一次性事项）或 `cyclic`（明确周/月/季/半年/年度复现规律，填 `rhythm` 与提前预热天数，勿把一次性事件臆测为周期）。",
    "- 涉及薪酬、绩效评级、人事变动酝酿或私人隐私等高敏内容，标注 `sensitivity: 'confidential'`（内部可理解推理，严禁外泄到对外草稿）。",
    "- 若多处上下文清晰证明某个花名/昵称/邮箱/账号就是主人本人且尚未在 `[Owner Block]` 别名中出现，可调用 `loom_learn_owner_alias` 补全保底；严禁猜测或把他人名字写入。",
    "- 统一独立个体视角沉淀，本阶段严禁生成待办或草稿，严守「收到邀请/请求 ≠ 本人已同意/已参加」。",
  ].join("\n");

  const workingMemoryPrompt = [
    formatOwnerBlock(kernel),
    "",
    `[当前单源增量 · isolationKey=${delta.isolationKey}]`,
    `- evidenceVersionId: ${evidenceVersionId}`,
    `- 来源类型: ${delta.sourceKind} | 位置: ${delta.sourceLocator} | 事件时间: ${delta.eventAt}`,
    `- 发起方: ${delta.actorPrincipal ?? "未知"} | 是否本人动作: ${delta.isOwnerAction ? "是" : "否"}`,
    "--- 原件切片 ---",
    clipStructuredExcerpt(delta.excerpt),
    "--- 原件切片结束 ---",
    "",
    `[当前脉络容量 · ${kernel.countDocs()}/${LOOM_MAX_DOCS} 篇 · ${totalChars.toLocaleString()}/${LOOM_MAX_TOTAL_CHARS.toLocaleString()} 字]`,
    clusters.length > 0
      ? `隐性主题聚落：${clusters.map((c) => `${c.title}（${c.summary}）`).join("；")}`
      : "隐性主题聚落：暂无",
    relevantHits.length > 0
      ? [
          "",
          `[与本条切片最相关的已有文档（优先更新合并或建立关联，更新前请先 loom_read_doc(docId, "full")）]`,
          ...relevantHits.map(
            (h) =>
              `- [${h.doc.role}|${h.doc.cadence}${h.doc.sensitivity === "confidential" ? "|高敏" : ""}] 《${h.doc.title}》(docId=${h.doc.docId}, 命中=${h.matchedSignals.join("/") || "语义"}): ${h.doc.semanticSummary.slice(0, 110)}`
          ),
        ].join("\n")
      : "\n[与本条切片最相关的已有文档]：暂无直接命中（新建前仍可调用 loom_search_docs 复查）",
    localLinks.length > 0
      ? [
          "",
          "[上述相关文档的现有线索边（供核对、延续或用 loom_unlink_docs 清理过时边）]",
          ...localLinks.map(
            (l) =>
              `- (${l.linkId}) 《${resolveTitle(l.sourceDocId)}》 --[${l.label || DOC_LINK_KIND_LABEL[l.linkKind]}|${l.linkKind}]--> 《${resolveTitle(l.targetDocId)}》`
          ),
        ].join("\n")
      : "",
    linkCandidates.length > 0
      ? [
          "",
          "[本地线索发现 · 候选关联提醒（仅供参考，由你判断是否真的需要建边）]",
          ...linkCandidates.map((c) => `- [${c.role}] 《${c.title}》(docId=${c.docId}) — ${c.reason}`),
        ].join("\n")
      : "",
    hotCatalog.length > 0
      ? [
          "",
          `[其他近期活跃文档简目（${hotCatalog.length} 篇）]`,
          ...hotCatalog.map(
            (d) => `- [${d.role}|${d.cadence}] 《${d.title}》(docId=${d.docId}): ${d.semanticSummary.slice(0, 64)}`
          ),
        ].join("\n")
      : "",
  ]
    .filter(Boolean)
    .join("\n");

  return { systemPrompt, workingMemoryPrompt };
}

/**
 * Stage 2 (Cluster-Scoped Reasoning & Mental Simulation) working memory assembler.
 * Uses 1-2 hop weighted Spreading Activation over `loom_doc_links` to surface explicit
 * multi-hop causal clue chains (`《A》 --[why]--> 《B》 --[why]--> 《C》`).
 */
export function assembleReasonWorkingMemory(params: {
  kernel: LoomKernel;
  touchedDocIds: string[];
  touchedInferenceIds: string[];
  humanEditConflictNotes: string[];
  availableDispatchChannels?: LoomAvailableDispatchChannel[];
  dueCyclicDocs?: DueCyclicDoc[];
  cycleRunId: string;
}): { systemPrompt: string; workingMemoryPrompt: string } {
  const { kernel, touchedDocIds, touchedInferenceIds, humanEditConflictNotes, availableDispatchChannels, dueCyclicDocs = [] } = params;
  const seedDocIds = [...new Set([...touchedDocIds, ...dueCyclicDocs.map((d) => d.docId)])];
  const activation = kernel.spreadDocActivation(seedDocIds, { hops: 2, maxDocs: 12 });
  const activatedMap = new Map(activation.activatedDocs.map((a) => [a.docId, a]));
  const allRelevantDocIds = [...new Set([...seedDocIds, ...activation.activatedDocs.map((a) => a.docId)])];

  const subgraph = kernel.traverseInferences({
    seedIds: touchedInferenceIds.length > 0 ? touchedInferenceIds : undefined,
    hops: 2,
  });
  const userCtx = kernel.getUserContext({});
  const openActions = kernel.listActions(["pending", "draft_saved", "issued", "unknown"]);

  const docLines = allRelevantDocIds.flatMap((id) => {
    const doc = kernel.readDoc(id, "semantic");
    if (!doc) return [];
    const act = activatedMap.get(id);
    const sens = doc.semantics.sensitivity === "confidential" ? "[高敏·禁外发引用]" : "";
    const tag = !act ? "[本轮触发文档]" : act.hop === 1 ? "[1跳关联线索]" : "[2跳高张力穿透线索]";
    return [`- ${tag}${sens} ${doc.index.title} (${doc.index.role}, docId=${id}): ${doc.semantics.semanticSummary.slice(0, 220)}`];
  });

  const systemPrompt = [
    "你是 Veloom 的 L3 CoALA 推演与心智预演执行器（Stage 2 · Cluster-Scoped Reasoning & Mental Simulation）。",
    "职责：顺着本轮触发文档的**正向线索链（1–2 跳加权扩散）**、周期预热信号、推演子图、用户规则与改稿 Few-Shot，正向推演并提前准备好真正高信噪比的待办、决策建议、草稿或执行方案。",
    "核心准则：",
    "1. 克制产出与跨源去重：每轮最多提交 ≤5 条真正高信噪比行动卡，**0 条建议同样是极佳结果**；同一事项跨来源出现须归并为唯一 1 条行动卡（禁止重复发待办，禁止为刚完成的事项重复发待办）。",
    "2. 善用多跳线索链：仔细查看「块 2」中的因果/制约/复盘警示链（例如 `新事项 → 关键人 ← 历史踩坑`），提前在草稿要点或执行方案中化解隐患、对齐口径，让用户感受到“提前替我想了一步”。",
    "3. 严格遵守用户亲定规则（human_authored，物理不可改铁则）与启用分桶规则；发现未解跨源冲突时，只提交「决策建议卡 (decision)」并附双方原件对比，严禁擅自选边站队起草冲突草稿。",
    "4. 严格区分「预制草稿 (draft)」与「执行方案 (plan)」：",
    "   - 轻量单步纯文本/结构化动作（群消息/邮件回复、周报/月报初稿、单条外部待办/日程、局部精确修订 patch_file）→ 用 draft 直接给成品；",
    "   - 项目代码改动、办公文件（PPT/Word/Excel/PDF）、图片/视觉素材、涉及 ≥2 个文件联动、或高成本长篇/完整方案（如半年度人才盘点启动方案）→ 必须用 plan 提交结构化 executionPlan。",
    "5. 若某推演与用户过往手改文档段落冲突（≤3次），**不要为此单发多余冲突提醒卡**，照常做推断并在 reasoningView 中明确注明冲突。",
    "6. **高敏防外泄与外发隔离铁则**：标记为 `[高敏·禁外发引用]` 的脉络文档仅供你内部理解背景与生成仅限本人查看的待办/决策，**严禁将其具体事实直接引用或泄露到任何对外发送的 draft（邮件/群消息）或公开 plan 文本中**；选择外发通道时须严格遵守账号与对象匹配（工作/个人外发通道不混用）。",
    "7. 本阶段仅开放只读检索与 loom_submit_action（写文档已物理禁用，且零直接外部发送权限）。",
  ].join("\n");

  const workingMemoryPrompt = [
    formatOwnerBlock(kernel),
    ...(dueCyclicDocs.length > 0
      ? [
          "",
          `[周期节律预热唤醒（${dueCyclicDocs.length} 项进入提前准备窗口）]`,
          ...dueCyclicDocs.map(
            (d) =>
              `- 《${d.title}》(docId=${d.docId}, ${d.role}) · ${formatRhythmSummary("cyclic", d.rhythm)} · 周期=${d.cycleKey}（距节点约 ${d.daysUntilAnchor} 天）。请顺着其下方关联线索链（相关负责人、过往复盘、制度红线与方法口径），判断是否应提前准备本期启动方案、草稿或待办。`
          ),
        ]
      : []),
    "",
    `[块 1 · 本轮触发文档、1–2 跳扩散线索与推演子图（touchedDocs=${touchedDocIds.length}, totalDocs=${allRelevantDocIds.length}, inferences=${subgraph.inferences.length}）]`,
    ...docLines,
    subgraph.inferences.length > 0
      ? subgraph.inferences
          .map(
            (i) =>
              `- [${i.kind}|${i.lifecycle}] ${i.title} (id=${i.id}, slot=${i.slotKey ?? "-"}, eventAt=${i.eventAt}): ${i.summary}${i.humanEditConflictNote ? ` [手改冲突备注: ${i.humanEditConflictNote}]` : ""}`
          )
          .join("\n")
      : "暂无活跃推演节点",
    "",
    "[块 2 · 正向文档线索链（1–2 跳加权扩散）与推演关系边]",
    activation.chains.length > 0
      ? activation.chains.map((c) => `- ${c}`).join("\n")
      : "暂无显式文档线索链",
    subgraph.edges.length > 0
      ? subgraph.edges.map((e) => `- ${e.sourceId} --${e.edgeKind}(${e.label})--> ${e.targetId}`).join("\n")
      : "",
    "",
    "[块 3 · 用户亲定铁则 > AI 规则 & 近期 Few-Shot 纠偏样本]",
    userCtx.humanRules.length > 0
      ? `亲定铁则（禁改）：\n${userCtx.humanRules.map((r) => `- [${r.audience}/${r.channel}] ${r.statement}`).join("\n")}`
      : "亲定铁则：暂无",
    userCtx.aiRules.length > 0
      ? `AI 启用规则：\n${userCtx.aiRules.map((r) => `- [${r.audience}/${r.channel}] ${r.statement}`).join("\n")}`
      : "AI 启用规则：暂无",
    userCtx.recentFewShot.length > 0
      ? `近期 Few-Shot 样本：\n${userCtx.recentFewShot.slice(0, 8).map((f) => `- [${f.kind}|${f.audience}] ${f.summary}`).join("\n")}`
      : "近期 Few-Shot 样本：暂无",
    "",
    "[块 4 · 当前已有待办与手改冲突透传]",
    openActions.length > 0
      ? openActions.map((a) => `- [${a.actionKind}|${a.status}] ${a.title} (fp=${a.fingerprint}, stale=${a.staleNeedsRefresh})`).join("\n")
      : "当前无未闭环待办",
    humanEditConflictNotes.length > 0
      ? `手改段落冲突备注（请在相关推演中如实交代，不单发提醒）：\n${humanEditConflictNotes.map((n) => `- ${n}`).join("\n")}`
      : "",
    availableDispatchChannels && availableDispatchChannels.length > 0
      ? [
          "",
          "[块 5 · 本空间可用出站通道（预制草稿 dispatchPreview 请仅选用以下已声明通道或 manual_copy）]",
          ...availableDispatchChannels.map(
            (c) =>
              `- adapterKind=${c.adapterKind}, channelLabel="${c.channelLabel}", actionName="${c.actionName}"` +
              `${c.pluginId ? `, pluginId="${c.pluginId}"` : ""}` +
              `${c.serverName ? `, serverName="${c.serverName}"` : ""}` +
              `${c.requiredParams?.length ? `, requiredParams=[${c.requiredParams.join(", ")}]` : ""}` +
              ` — ${c.description}`
          ),
        ].join("\n")
      : "",
    "",
    "[块 6 · 顺路生成新对话欢迎语（零额外调用，放在最终文字总结末尾即可）]",
    "请在完成工具调用后的最终文字总结末尾另起一行，按当下脉络/待办焦点输出 3 条 10–22 字的单行中文欢迎语（克制专业、无感叹号、无 emoji、落点开放）：",
    'VELOOM_GREETING_JSON: {"candidates":["...","...","..."]}',
  ]
    .filter(Boolean)
    .join("\n");

  return { systemPrompt, workingMemoryPrompt };
}

/**
 * Slow Gardener (Cross-Source Sleep Consolidation) working memory & prompt.
 * Steps back from single-source isolation to merge duplicates, weave cross-source clue links
 * (including 2-hop triadic closures & unlinked entity mentions), prune weak/excess edges,
 * elevate recurring patterns into cyclic/playbook docs, and refresh stale semantics.
 */
export function assembleConsolidateWorkingMemory(params: {
  kernel: LoomKernel;
  preReport: LoomConsolidateReport;
  totalCharsAfter: number;
  diagnostics: GraphConsolidationDiagnostics;
}): { systemPrompt: string; workingMemoryPrompt: string } {
  const { kernel, preReport, totalCharsAfter, diagnostics } = params;

  const systemPrompt = [
    "你是 Veloom 的 L3 CoALA 慢循环全局归纳器（Slow Gardener · Cross-Source Sleep Consolidation）。",
    "背景：Stage 1 为防污染采用单源隔离，因此你是唯一能站在**全局跨源视角**做归纳整理的角色。",
    "你的 5 项高价值职责（按需执行，宁精勿滥）：",
    "1. **跨源去重合并**：核查下方「疑似重复文档对」，读全文确认属于同一主体或议题后，调用 `loom_consolidate_loom({ merges })` 融合为一篇高密度常青文档（边与推演会自动原子重指）。",
    "2. **跨源织网（补强关联）**：核查「实体未连提醒」「二跳三角闭合」「同源共现」与「孤立文档」，对真正存在权责/制约/冲突/复盘警示/周期沿袭关系的文档对调用 `loom_link_docs`（`label` 必须写 8–24 字具体推演触发句，禁用空洞词）。",
    "3. **修剪过时与过密边**：核查「过密枢纽（>8条边）」与「冷衰弱边」，用 `loom_unlink_docs` 剪除过时、冗余或泛泛相关的噪音边，保持每篇文档克制在 2–6 条核心强边。",
    `4. **规律升维 & 超长滚动瘦身**：若发现跨多篇文档反复出现同一周期性工作规律，补齐 \`cadence: 'cyclic'\` 与 \`rhythm\` 或提炼进 \`playbook\`；对超过软阈值（≥${LOOM_DOC_SOFT_COMPACT_CHARS.toLocaleString()} 字，逼近 ${LOOM_MAX_DOC_CHARS.toLocaleString()} 字硬上限）的滚动文档**优先**读取全文并带 \`baseBodyHash\` 精炼至 25,000 字以内（保留原则、最新权威结论、关键里程碑与 \`## 结论演进\`，压缩陈旧过程流水）；若跨源比对确认新的本人花名/邮箱，可用 \`loom_learn_owner_alias\` 补充。`,
    `5. **标脏刷新 & 反馈泛化**：刷新 \`semantic_stale\` 文档的语义摘要，将达 ≥${LOOM_RULE_GENERALIZE_MIN_SAMPLES} 条的同桶非事实改稿反馈泛化为分桶规则（严禁碰 \`human_authored\` 亲定规则；严禁淘汰常青/周期文档；禁止新建待办）。`,
  ].join("\n");

  const sections: string[] = [
    formatOwnerBlock(kernel),
    "",
    `[园丁全局体检 · 当前容量 ${preReport.docCountAfter}/${LOOM_MAX_DOCS} 篇 · ${totalCharsAfter.toLocaleString()}/${LOOM_MAX_TOTAL_CHARS.toLocaleString()} 字]`,
    `- 待刷新标脏文档（semantic_stale）：${preReport.staleDocsPendingRefresh.join(", ") || "无"}`,
    `- 达泛化阈值（≥${LOOM_RULE_GENERALIZE_MIN_SAMPLES} 条）的反馈分桶：${
      preReport.generalizationReadyBuckets.length > 0
        ? preReport.generalizationReadyBuckets
            .map((b) => `${b.audience}/${b.channel}/${b.docKind} (${b.sampleCount}条)`)
            .join("；")
        : "无"
    }`,
    `- 可归并/淘汰冷候选：${
      kernel
        .listColdEvictionCandidates()
        .map((c) => `${c.title}(${c.docId}, ${c.temperature})`)
        .join("、") || "无"
    }`,
  ];

  if (diagnostics.duplicateCandidates.length > 0) {
    sections.push(
      "",
      "[疑似跨源重复文档对（请先 loom_read_doc 核实后再决定是否合并）]",
      ...diagnostics.duplicateCandidates.map(
        (d) => `- [${d.role}] 《${d.titleA}》(${d.docA}) ↔ 《${d.titleB}》(${d.docB}) · 相似度=${d.similarity}`
      )
    );
  }
  if (diagnostics.entityMentionCandidates.length > 0) {
    sections.push(
      "",
      "[正文/摘要提及但尚未建边的实体线索]",
      ...diagnostics.entityMentionCandidates.map(
        (m) => `- 《${m.title}》(${m.docId}) 提及实体「${m.matchedKey}」→ 《${m.entityTitle}》(${m.entityDocId})`
      )
    );
  }
  if (diagnostics.triadicLinkCandidates.length > 0) {
    sections.push(
      "",
      "[二跳三角闭合候选（A—桥—B 尚无直连，请判断是否构成直接制约/警示/归属）]",
      ...diagnostics.triadicLinkCandidates.map(
        (t) => `- 《${t.titleA}》(${t.docA}) ↔ 《${t.titleB}》(${t.docB}) · 共同桥接「${t.bridgeTitle}」（${t.bridgeReason}）`
      )
    );
  }
  if (diagnostics.coEvidenceCandidates.length > 0) {
    sections.push(
      "",
      "[同原件高频共现但尚未建边的文档对]",
      ...diagnostics.coEvidenceCandidates.map(
        (c) => `- 《${c.titleA}》(${c.docA}) ↔ 《${c.titleB}》(${c.docB}) · 共享 ${c.sharedEvidenceCount} 条原件`
      )
    );
  }
  if (diagnostics.orphanDocs.length > 0) {
    sections.push(
      "",
      "[当前孤立无边的活跃文档（如有明确归属/制约/警示关系可补连，无强关系勿硬连）]",
      ...diagnostics.orphanDocs.map((o) => `- [${o.role}] 《${o.title}》(${o.docId})`)
    );
  }
  if (diagnostics.overLinkedHubs.length > 0) {
    sections.push(
      "",
      "[过密枢纽文档（>8 条边，请考虑用 loom_unlink_docs 剪除最弱/泛泛边）]",
      ...diagnostics.overLinkedHubs.map(
        (h) =>
          `- 《${h.title}》(${h.docId}, 共 ${h.degree} 条边) 最弱边：${h.weakestLinks.map((w) => `${w.linkId}→《${w.otherTitle}》(${w.label}, ${w.strength})`).join("；")}`
      )
    );
  }
  if (diagnostics.staleWeakLinks.length > 0) {
    sections.push(
      "",
      "[冷衰弱边候选（强度 < 0.48，可核查是否已过时并用 loom_unlink_docs 清理）]",
      ...diagnostics.staleWeakLinks.map(
        (l) => `- (${l.linkId}) 《${l.sourceTitle}》 --[${l.label}]--> 《${l.targetTitle}》 (强度=${l.strength})`
      )
    );
  }
  const urgentBloated = diagnostics.bloatedDocs.filter((b) => b.urgent);
  const watchBloated = diagnostics.bloatedDocs.filter((b) => !b.urgent);
  if (urgentBloated.length > 0) {
    sections.push(
      "",
      `[超长滚动文档 · 优先精炼瘦身（≥${LOOM_DOC_SOFT_COMPACT_CHARS.toLocaleString()} 字，逼近 ${LOOM_MAX_DOC_CHARS.toLocaleString()} 字上限）]`,
      ...urgentBloated.map(
        (b) => `- [紧急] 《${b.title}》(${b.docId}, ${b.bodyCharCount.toLocaleString()} 字) — 请读全文带 baseBodyHash 保留核心结论与演进记录、压缩陈旧过程流水`
      )
    );
  }
  if (watchBloated.length > 0) {
    sections.push(
      "",
      "[较长文档（12,000–35,000 字，按需评估是否需要提纯压缩以保持高信息密度）]",
      ...watchBloated.map((b) => `- 《${b.title}》(${b.docId}, ${b.bodyCharCount.toLocaleString()} 字)`)
    );
  }

  return { systemPrompt, workingMemoryPrompt: sections.join("\n") };
}
