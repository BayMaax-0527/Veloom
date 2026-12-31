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
        ? "未找到可用的复刻技能，请检查技能名称和启用状态。"
        : "请在 /replay 后选择已保存的复刻技能。"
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
  supplementIds?: string[]
) {
  const inputs = new Map<string, PromptAttachment>();
  const add = (items: readonly PromptAttachment[]) => {
    for (const item of items) {
      if (!item.path || !authorized.has(item.path) || item.kind !== "file") continue;
      const role = item.replicationRole ?? inputs.get(item.path)?.replicationRole;
      inputs.set(item.path, role ? { ...item, replicationRole: role } : item);
    }
  };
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
    const known = new Set(supplementIds);
    for (const message of prior) {
      if (message.role === "user" && message.attachments)
        add(message.attachments.filter((item) => known.has(item.id)));
    }
  }
  add(attachments);
  return inputs;
}

export function replicationPrompt(binding: Binding) {
  const learn = binding.mode === "replicate";
  return [
    "<veloom_replication>",
    learn
      ? "用户已通过 /replicate 要求提炼并审阅保存一项周期办公技能。依据当前原料及对应成品，识别每个区块、指标、跨表公式、图表、叙事和版式。先建立独立的目标清单，禁止依据生成结果缩小范围。按来源、清洗、换算、抵销和下游传导逐段实算验证。"
      : "用户通过 /replay 要求执行下列已选复刻技能。按本期要求和实际材料重算。主动处理表头偏移、同义列、拆分合并、组织增减和重复小计。有效隐藏行应计入。按当期事实重写叙述与排版，不能沿用上期金额与结论。按总纲读取并落实本期需要的分片。交付后仅当用户希望以后沿用新规则时才用 mode=update 提交增量更新，只传改变部分。",
    "需要查看页面时调用 veloom_document_render。参考件传清单路径，草稿传任务目录中的完整路径。PPT 和 Word 可指定 pages，默认前 3 页，系统分批取回。Excel 可按 sheet、range 或 chart 查看首屏、区域或图表。首次提炼逐页对照目标与彩排，重跑检查改动页、续页、易溢出区域、末页和图表区。结合原生引用判断画面，不能看图时核对数据与结构并说明视觉检验缺口。",
    "普通报表只凭技能和本期原料即可重建。只有不可重建的原生部件（宏、专有母版等）或本期缺少的期初、滚存数据才需参考件。可推导的版式和图表要用规则重建，不要要求用户每期提供模板、上月答案或额外选择字段。优先从原料识别期别、组织和单位。",
    "材料是本期数据，按本期要求识别表头、单位、期别、组织维度、重复小计和隐藏行的实际含义。可用 veloom_run_python 在任务目录 VELOOM_SCRATCH_DIR 实算。含隐私占位符的完整路径经 args 传到 sys.argv。跨段需要中间表时可用 relay.duckdb 交接，关闭连接后再读取。核对各段控制数、排除项和分项之和。",
    "保留可编辑的原生对象。Excel 金额按业务精度用 Decimal 算，核对活公式、实际引用和缓存。可从 veloom_office_kit 导入 write_dual_formula 和 finalize_xlsx_dual_cache。用 values={} 收集 values.update(write_dual_formula(ws, coord, '=公式', 独立计算值, number_format=None))，最后一次 wb.save(path) 后调用 finalize_xlsx_dual_cache(path, values)。",
    "提炼时用 inspect_xlsx_anatomy(path) 建立原件基线，按业务排序，用 expand_dynamic_band(ws, 起始行, 原行数, 新行数) 调整明细。透视表、切片器或宏工作簿用 swap_pivot_or_dashboard_source(原件, 新件, {表名: {单元格: 值}}) 保留原包及扩展名，也支持按区域替换。对最终文件用 audit_xlsx_completeness(path, expected_census=None) 核验公式、缓存、图表和结构，并从来源独立核算。保留宏不等于执行过宏。外部重算只用于副本交叉验证。",
    "PPT、Word 可用同一库的 inspect_pptx_reference、paginate_pptx_text、replace_pptx_chart、apply_pptx_timing_preset、inspect_docx_reference、update_docx_content、set_docx_pagination、audit_docx_content。用 help 查看所需函数。按本期结论安排论证、续页和节奏，联动更新图表、正文、表格及引用。",
    "先查现有证据并完成可独立推进的部分。同一结果可能来自多种规则，如逐笔抵销与固定占比，本期恰好相等不能决定长期口径。把仍影响结果、需要用户决定的差异按根因合并，在同一轮问清，说明影响及可选解释。无疑点直接推进。",
    learn
      ? "本次交付是技能。将候选总纲 SKILL.md 和需要的业务分片 shards/<name>.md 放在任务目录，说明适用场景、来源识别、分片依赖、推导、例外、交付及核对方法。记录足以重建布局、样式、可变边界、公式和原生对象的参数。区分长期规则和本期特例，去掉本机路径和样本答案。"
      : "从落盘成品核对完整性、双向勾稽、可用性和业务合理性。交付成品和简短对账回执，说明实际来源、有效及排除行数、分片和图表覆盖、公式缓存、差额及例外。完成后用 veloom_update_goal 标记 complete。",
    learn
      ? "在任务目录仅凭候选技能、本期原料和必要的参考部件独立生成完整彩排件，隔开原答案、旧代码、中间结果和看过答案的上下文。生成后再对照原件逐格逐页检查，逐项核销独立清单，差异修正后复验受影响部分。核对通过后用 veloom_save_personal_skill 提交已验证的总纲、全部分片和 targetFormat，由用户一次审阅。较长内容可分次 stageOnly=true 暂存，最终提交时省略。未验证的部分如实说明。"
      : "",
    "</veloom_replication>",
  ].join("\n");
}

export function replicationGoalPrompt(goal: SessionGoalState) {
  return `复刻目标已启动，当前状态 ${goal.status}。用 veloom_update_goal 及 expectedRevision=${goal.revision} 更新进度，后续使用工具返回的最新 revision。需要补件或业务答疑时必须先调用 veloom_update_goal 将状态改为 waiting_user，progressSummary 记录已验证结果和待决问题。再一次性提问，仅展示一次，不为材料中没出现的假想情况追问。等待期间根据用户本轮意图判断，插话仅正常回复并继续等待，答复或补件可推进时设 active，在原任务接续，完成或用户结束任务时设 complete。不要另建目标。`;
}
