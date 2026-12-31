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
      for (const m of prior.slice(start)) {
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
    "普通报表只凭技能和本期原料即可重建。只有不可重建的原生部件（宏、专有母版等）或本期缺少的期初、滚存数据才需参考件。可推导的版式和图表要用规则重建，不要要求用户每期提供模板、上月答案或额外选择字段。优先从原料识别期别、组织和单位。",
    "材料仅用于本期业务推导，历史附件不自动成为本期输入。使用 veloom_run_python 实算。若路径含隐私占位符，通过 args 逐项传入清单中的完整路径，由 Python 按 sys.argv 读取，不要把脱敏路径写进代码。临时文件放 VELOOM_SCRATCH_DIR。交接时核对原始明细、各段控制数、排除项和分项之和。保留原生可编辑对象，Excel 写入活公式及正确缓存，PPT、Word 核对内容、分页、样式和图表。",
    "Excel 标量公式可 from veloom_office_kit import write_dual_formula, finalize_xlsx_dual_cache。用 openpyxl 生成新文件，values={}，每格 values.update(write_dual_formula(ws, coord, '=公式', 独立计算值, number_format=None))，最后一次 wb.save(path) 后执行 finalize_xlsx_dual_cache(path, values)，分开读回公式及缓存。金额用 Decimal。不要改动输入原件。",
    "先实查合并表头、隐藏行排除依据、单位与期别、重复小计和可变业务维度。相同结果若可能来自不同规则，区分原始输入和业务假设，不能用当前一期数值反推长期政策。多份表格跨步合并时将已核对的本期中间表落到任务目录 relay.duckdb，关闭连接，下一次调用重开后再聚合、封装。每个新任务重新读取本期输入。",
    "Excel 交付需可编辑。跨表引用、明细公式、汇总区及每个原生图表的数据和分类范围须随本期明细扩缩。从工作簿实际锚点（含两端坐标与偏移）提取图表占位。表下对象以动态表尾加间隔定位，防止扩行遮盖或缩行留下空洞。openpyxl 的 width / height 是厘米，读回时可能为默认值，以 OOXML anchor 为准。以目标展示次序为准，明细主键顺序和组织汇总顺序分别验证，不能以拖入先后代替。比较原生系列和实际公式引用并用原始数据独立计算预期，不要只看缓存。校验四项：对象与维度齐全、源到成品双向勾稽、公式与图表联动、业务合理性。",
    "先完成能独立推进的工作。提问前复核每项来源到成品的映射，尤其区分“本期数字能对上”和“已有证据决定未来的做法”。例如逐笔金额与固定占比完全重合时，未来逐笔抵销、按比例或一次性调整会分叉；即使存在金额列，也要确认长期取值依据。期别截点、抵销等独立疑点须同轮提出。先查证据，仅将有证据冲突或存在多种合理解释、会实质改变结果且仍需用户决定的疑点按根因合并，一轮问完。材料已明示的条件与一般结构变化由你处理。仅在目标根本无法辨认时提前问。不要用固定差额、文件名或行号代替业务规则。",
    learn
      ? "本次交付是技能。Python 工作目录即本任务草稿，分析、核对记录和彩排不要发布到项目。先解决业务疑点，再把候选总纲写入任务目录 SKILL.md，简短技能只需总纲。复杂技能按业务段写入 shards/<name>.md，总纲说明各片读取时机、输入输出及核对关系，说明输入识别、逐段推导、核对依据和可调参考参数。对照目标精确记录布局坐标、合并标题和动态边界、列宽行高、颜色样式、排序、公式及图表位置和数据引用，使首次接手的同事无需看目标也能重建。只用候选规则、原料及必要模板部件从头生成完整彩排件，不能读取旧答案、旧代码和中间结果。完成生成后再与原成品逐格逐页比对，不留未认领区块或图表。在技能中保留能重建每个区块、样式、图表、引用和核对的精确可变规则，不存历史绝对路径、一次性文件名或样本数值。彩排必须另起 Python 调用，从空白文档只读原料、候选总纲及其分片重建，在本任务目录保存。禁止把目标复制或直接加载后换数当作独立生成。比对再用另一次调用。确认通过再调用 veloom_save_personal_skill，提交彩排通过的总纲及所有原文分片，附 targetFormat。长技能可多次用 stageOnly=true 暂存，最后一次省略该参数，由用户一次审阅整包。无法独立验证时如实说明，不能把同期数字吻合当作已掌握规则。"
      : "直接读取交付文件，核对全部对象和维度、从源表到总表的双向钩稽、公式缓存及系列、商业合理性。按币种及约定精度核对，源端小计与回执结论用相同精度，说明实际差额。交付成品和简短对账回执，列实际来源、有效及排除行数、图表覆盖和例外。完成核验并展示成果后，当轮立即用 veloom_update_goal 标记 complete，避免重复发布。",
    "</veloom_replication>",
  ].join("\n");
}

export function replicationGoalPrompt(goal: SessionGoalState) {
  return `复刻目标已启动，当前状态 ${goal.status}。用 veloom_update_goal 及 expectedRevision=${goal.revision} 更新进度，后续使用工具返回的最新 revision。需要补件或业务答疑时必须先调用 veloom_update_goal 将状态改为 waiting_user，progressSummary 记录已验证结果和待决问题。再一次性提问，仅展示一次，不为材料中没出现的假想情况追问。等待期间根据用户本轮意图判断，插话仅正常回复并继续等待，答复或补件可推进时设 active，在原任务接续，完成或用户结束任务时设 complete。不要另建目标。`;
}
