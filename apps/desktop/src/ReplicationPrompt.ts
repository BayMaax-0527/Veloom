import { canReplay, matchReplaySkill, parseReplicationCommand } from "@veloom/shared/Replication.js";
import type { PromptAttachment, SessionGoalState, SkillInfo } from "@veloom/shared/Types.js";
import type { GoalDriver } from "./GoalDriver.js";

type Binding = NonNullable<SessionGoalState["replication"]>;

// Only replace complete argv entries that resolve to a file picked for this run.
// The program and arbitrary argument strings stay masked.
export function replicationPythonArgs(
  args: Record<string, unknown>,
  selected: ReadonlySet<string> | undefined,
  shield?: { unmask: (text: string) => string } | null
) {
  if (!shield || !selected?.size || !Array.isArray(args.args)) return args;
  return {
    ...args,
    args: args.args.map((value) => {
      if (typeof value !== "string") return value;
      const path = shield.unmask(value);
      return selected.has(path) ? path : value;
    }),
  };
}

export function continuingReplication(goal: SessionGoalState | null | undefined) {
  return goal && ((goal.status === "active" && goal.activation === "armed") || goal.status === "waiting_user")
    ? goal.replication
    : undefined;
}

export function resolveReplication(
  text: string,
  available: SkillInfo[],
  continuation?: Binding,
  selectedSkillId?: string
) {
  const command = parseReplicationCommand(text);
  const mode = command?.mode ?? continuation?.mode;
  if (!mode) return null;
  if (mode === "replicate") return { binding: { mode } as Binding, skill: undefined };
  const id = command ? selectedSkillId : continuation?.skillId;
  const skill =
    command && !id
      ? matchReplaySkill(command.args, available)
      : available.find((s) => canReplay(s) && s.managedPersonalId === id);
  if (!skill && !command) return null;
  if (!skill)
    throw new Error(
      command?.args || continuation
        ? "未找到可用的参数对照表，请检查对照表名称和启用状态。"
        : "请在 /replay 后选择已保存的参数对照表。"
    );
  return { binding: { mode, skillId: skill.managedPersonalId } as Binding, skill };
}

// Use the existing goal as the task identity. A different command never borrows the old run's files.
export function startReplicationGoal(driver: GoalDriver, sessionId: string, text: string, binding: Binding) {
  if (!parseReplicationCommand(text)) {
    const current = driver.getGoal(sessionId);
    const active = continuingReplication(current);
    return active?.mode === binding.mode && active.skillId === binding.skillId ? current : null;
  }
  const result = driver.createGoal(sessionId, text, 30, { initialRoundCount: 1, replication: binding });
  if (!result.ok) throw new Error(result.error ?? "无法启动复刻任务");
  return result.goal;
}

export function materialKey(file: Pick<PromptAttachment, "path" | "docScope">) {
  return file.docScope ? JSON.stringify([file.path, file.docScope]) : file.path!;
}

export function currentReplicationInputs(
  text: string,
  attachments: readonly PromptAttachment[],
  prior: readonly {
    id?: string;
    role: string;
    content: string;
    attachments?: readonly PromptAttachment[] | null;
  }[],
  authorized: ReadonlySet<string>,
  inputMessageId?: string,
  supplementIds?: string[],
  currentOnly = false
) {
  const inputs = new Map<string, PromptAttachment>();
  const add = (items: readonly PromptAttachment[]) => {
    for (const item of items) {
      if (!item.path || !authorized.has(item.path) || item.kind !== "file") continue;
      const key = materialKey(item);
      const role = item.replicationRole ?? inputs.get(key)?.replicationRole;
      inputs.set(key, role ? { ...item, replicationRole: role } : item);
    }
  };
  if (currentOnly) {
    add(attachments);
    return inputs;
  }
  const command = parseReplicationCommand(text);
  if (inputMessageId || !command) {
    const start = inputMessageId
      ? prior.findIndex((m) => m.id === inputMessageId)
      : prior.findLastIndex((m) => m.role === "user" && parseReplicationCommand(m.content));
    if (start >= 0) {
      // With a bound task, only the anchor and its recorded supplements belong
      // to it. Messages sent while the goal was paused may concern another job.
      for (const m of inputMessageId ? [prior[start]] : prior.slice(start)) {
        if (m.role !== "user") continue;
        if (m !== prior[start] && parseReplicationCommand(m.content)) break;
        add(m.attachments ?? []);
      }
    }
  }
  if (supplementIds?.length) {
    // Compatibility for legacy goals. Attachment IDs can be path-derived and
    // therefore recur across tasks. Never reach back before this task's anchor.
    const start = inputMessageId ? prior.findIndex((message) => message.id === inputMessageId) : -1;
    const known = new Set(supplementIds);
    for (const message of start >= 0 ? prior.slice(start + 1) : []) {
      if (message.role === "user" && message.attachments)
        add(message.attachments.filter((item) => known.has(item.id)));
    }
  }
  add(attachments);
  return inputs;
}

// One built-in method for every work item. The reference supplied alongside it
// describes that item's evidence and parameters, never a second agent program.
export const REPLICATION_METHOD = [
  "以完成用户本期目标为准。同一项工作分为核心复刻逻辑和参考参数对照表，逻辑优先。先依据核心逻辑和本期材料确定内容和结构，找出变化，纠正数据并核实上下游结果。再以实测参数和原件风格为参考，在满足用户明确要求的前提下，为本期内容选最清晰、完整、易用的版式。Excel 可以随数据重排图表，PPT 可以调整图文占比或续页。坐标、行数或页数不同本身无需纠正。",
  "发现偏差先查原始证据、上下游关系、公式和计算过程。区分提取或生成错误、本期正常变化与业务口径改变。能从证据确定的自行纠正或适配，继续其余工作。确实找不到依据或关键材料、可能改变口径且用户未明确时，归并同一根因，一轮问清需要决定的事项。已确认的内容无需重复询问。",
  "按业务主键和实际内容认领来源，核实同一笔记录在不同材料中的关系。区分有效折叠行、隐藏作废行、筛选结果、重复小计与真实明细。让行数、引用范围、系列、结论和分页随本期事实变化。",
  "需要查看页面时调用 veloom_document_render。参考件传清单路径，草稿传任务目录中的完整路径。PPT 和 Word 可指定 pages，默认前 3 页，系统分批取回。Excel 可按 sheet、range 或 chart 查看首屏、区域或图表。首次提炼逐页对照目标与彩排，重跑检查改动页、新增页、续页、易溢出区域、末页和图表区。跨页影响或疑点延伸时主动扩查，用户要求全检时逐页完成。结合原生引用判断画面，不能看图时核对数据与结构并说明视觉检验缺口。",
  "普通报表用对照表和本期原料重建。只有不可重建的原生部件（宏、专有母版等）或本期缺少的期初、滚存数据才需参考件。可推导的版式和图表按本期内容重建，不要要求用户每期提供模板、上月成品或额外选择字段。优先从原料识别期别、组织和单位。",
  "可用 veloom_run_python 在任务目录 VELOOM_SCRATCH_DIR 实算。含隐私占位符的完整路径经 args 传到 sys.argv。跨段需要中间表时可用 DuckDB 交接，关闭连接后再读取。核对各段控制数、排除项和分项之和。跨段保留尚未解决的差异、影响和依据，必要时在任务目录用 issues_ledger.json 交接。",
  "保留可编辑的原生对象。Excel 用本机 Python 从原料逐笔汇总，金额按业务精度用 Decimal 算。核对活公式、实际引用和缓存。简单表格也可用 veloom_generate_xlsx，公式格传 {formula, result}，result 是独立计算值。用 Python 生成时可从 veloom_office_kit 导入 write_dual_formula 和 finalize_xlsx_dual_cache。用 values={} 收集 values.update(write_dual_formula(ws, coord, '=公式', 独立计算值, number_format=None))，最后一次 wb.save(path) 后调用 finalize_xlsx_dual_cache(path, values)。",
  "提炼时用 inspect_xlsx_anatomy(path) 建立原件基线，按业务排序，用 expand_dynamic_band(ws, 起始行, 原行数, 新行数) 调整明细，series_scopes 可按原数值引用指定 full、fixed 或 rolling。透视表、切片器或宏工作簿用 swap_pivot_or_dashboard_source(原件, 新件, {表名: {单元格: 值}}) 保留原包及扩展名，也支持按区域替换。对最终文件用 audit_xlsx_completeness(path, expected_census=本期普查基线, require_full_calc=True) 核验公式、缓存、图表和结构。原始普查基线保留，按本期证据在副本标注已核实的引用和系列范围，区分全量、固定与滚动。保留宏不等于执行过宏。外部重算只用于副本交叉验证。",
  "PPT、Word 可用同一库的 inspect_pptx_reference、paginate_pptx_text、replace_pptx_chart、apply_pptx_timing_preset、inspect_docx_reference、update_docx_content、set_docx_pagination、audit_docx_content。用 help 查看所需函数。从本期趋势推导结论，联动更新图表、正文、表格及引用。同段多个数字用 quote 或 span 对准具体事实。检查分节、编号、页眉、签字区及续页。静态画面、动效绑定与实际播放分别核实。",
  "彩排和重跑都要重新打开最终文件。按源材料独立查齐本期维度、有效记录与应有区块，解释新增、退出或未认领项。按单位、精度和舍入环节独立算控制总数，再从成品逐项反查分部、抵销与总表，区分空白、零和缺失。检查可编辑对象和明细到汇总的实际联动，逐格核金额、公式和引用，逐页核内容和版式。同一指标跨文件、表图文按期间相互核对。回查异常趋势、量级和结论，保留真实业务变化。未核实的内容明确说明。",
].join("\n");

export function replicationPrompt(binding: Binding, scheduled = false) {
  const learn = binding.mode === "replicate";
  return [
    "<veloom_replication>",
    REPLICATION_METHOD,
    learn
      ? "用户通过 /replicate 请求提炼本项工作的参数对照表。先盘点成品，再用原料实算，从来源、换算、抵销追到下游结果。区分长期口径与本期巧合，单月数字吻合不足以证明固定比例或差额。"
      : "/replay 先读所选工作的核心逻辑和相关分片，核实本期数据和内容。再用 veloom_read_skill 读取目录中的 parameters 及相关参数，按本期结果调整表达。旧版合写的记录按同样的优先顺序理解。本期例外仅用于本次。",
    scheduled
      ? "定时任务已绑定参数对照表。缺件或口径未决时用 veloom_ask_user 在原结果集中列明。用 veloom_present_files 交付。涉及长期变更时仅在结果中提出建议。"
      : learn
        ? "分开记录推导逻辑与实测参数，标明依据、适用条件和可变部分。Excel 逻辑含多源语义匹配、清洗过滤、跨表整合、多级公式依赖和双向钩稽等式，参数含表头层级、位置尺寸、主辅色 Hex、数字格式与精度、公式和汇总保护区域、图表类型与系列映射。Word 逻辑含章节组织、语气和表文数字一致性，参数含各级标题、正文、图表注的字体字号粗细、行段距、缩进、对齐、页眉页脚和编号。PPT 逻辑含叙事、信息密度和超容量续页，参数含页面原型、配色和字号梯度、图文及色块位置和占比、切换和动画节奏。只写相关事实，不写通用步骤、工具指令、脚本、样本答案或本机路径。"
        : "用户明确以后沿用时，用 veloom_save_personal_skill(mode=update, kind=replication) 更新原对照表。只提交有改动的字段或分片供一次审阅。读取原文并保留其中未变的内容，提交的是替换全文。",
    learn
      ? "对照表复用受管保存工具 veloom_save_personal_skill。首轮传 kind=replication、工作名称 name、简介 description、核心逻辑 referenceMarkdown、参考参数对照表 parametersMarkdown、主成品 targetFormat。附加内容按需写入 shards。长表可分批 stageOnly=true。传 rehearse={} 用同一内置方法、候选对照表和本期原料在全新会话独立生成。目标已正确分离时默认使用源附件。未标目标、需校正预标或使用项目文件时，在 rehearse.sources 中列出实际来源，排除目标。references 只传任务目录中已清除历史内容及缓存的必要参考部件。"
      : "一次交付本期成品和简短的全局对账回执，只写终稿实核结果及例外。复杂 Excel 用四五行列明源表、有效及分类排除数、口径、适用分片与图表覆盖数、公式缓存、分项与总计的实际差额。PPT 说明数据、续页与动效验证，Word 说明表文与排版。小任务可用一句话。",
    learn
      ? "若多种推导在样本中碰巧同值，用来源和业务关系辨别，仍有实质歧义时集中确认。生成后按主键从原料逐笔反查归属和数值，再逐项核对原件普查中的区块、指标和原生对象。合理的版式优化可直接保留。偏差若出在生成过程，沿用对照表重试；仅当逻辑或参数记录本身有误或缺漏时，修订对应事实并重验。核对通过后调用同一工具提交暂存表供一次审阅，省略 rehearse 即可。每项工作只维护自身对照表，不创建个人技能。"
      : !scheduled
        ? "交付后用 veloom_update_goal 标记 complete。"
        : "",
    "</veloom_replication>",
  ]
    .filter(Boolean)
    .join("\n");
}

export function replicationGoalPrompt(goal: SessionGoalState) {
  return `复刻目标已启动，当前状态 ${goal.status}。用 veloom_update_goal 及 expectedRevision=${goal.revision} 更新进度，后续使用工具返回的最新 revision。需要补件或业务答疑时必须先调用 veloom_update_goal 将状态改为 waiting_user，progressSummary 记录已验证结果和待决问题。再一次性提问，仅展示一次，不为材料中没出现的假想情况追问。等待期间根据用户本轮意图判断，插话仅正常回复并继续等待，答复或补件可推进时设 active，在原任务接续，完成或用户结束任务时设 complete。不要另建目标。`;
}
