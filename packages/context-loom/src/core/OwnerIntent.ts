import { compareLatest, type Entry } from "./MemoryStore.js";

/** These flags can only restrict existing requests. A positive statement restores normal
 * handling. It never creates an assignment, grants approval or identifies a new assignee. */
export interface RoutineIntent {
  responsible?: boolean;
  reminders?: boolean;
}

const indirect =
  /[“”"'‘’「」『』《》?<>]|转述|转发|引用|原话|比方|举例|例子|例如|假设|如果|假如|除非|是否|听说|据说|说过|并非|不是说|不代表|没有说|没说|不确定|可能|尚未|草案|暂时|下周|下月|明年|明天/;
const scope = /^(?:这个项目|该项目|本项目|当前项目|这件事|本事项|本次|这次)的?/;
const routine = /^(?:日常|例行|常规)的?(?:工作|事务|任务|事项|执行|操作|安排)/;
const majorOnly =
  /^(?:我|本人)(?:现在|目前|当前|今后|以后)?(?:只|仅)(?:负责|参与|处理)(?:重大|重要)(?:事项|问题|事务|事件)?的?(?:决策|决定|拍板|审批)$/;
const keepMajor =
  /^(?:重大|重要)(?:事项|决策|决定)(?:仍然|仍|还是|继续)?(?:需要|要|需)?(?:提醒我|我拍板|由我(?:负责|拍板|决定))$/;
const mute =
  /^(?:现在|以后|今后)?(?:请)?(?:不用|不要|别|无需|无须|不必|不需要|不再)(?:再)?(?:提醒|催促|催)我$/;
const resume = /^(?:请)?(?:仍然|仍|还是|还|现在|以后|也)?(?:要|请|需要)?(?:继续|恢复|重新|照常|正常)?提醒我$/;
const released = /^(?:不再|不)(?:由|归)(?:我|本人)(?:负责|执行|处理|跟进)?$/;
const resumed = /^(?:现在|目前|还是|仍然)?(?:也|重新|继续|改回)?(?:由|归)(?:我|本人)(?:负责|执行|处理|跟进)$/;
// An unverified handover can accompany a direct first-person rule, but cannot itself set one.
const handover =
  /^(?:(?:去年|今年)?(?:已经|已|就)?(?:交给|移交给|转给)|(?:项目)?负责人(?:是|为|改为))[\p{Script=Han}]{2,10}了?$/u;

function instruction(text: string, topic: string, daily = false): RoutineIntent | undefined {
  const note = text
    .normalize("NFKC")
    .replace(/[ \t]/g, "")
    .replace(/^更正:/, "");
  // Check the complete original note. Never drop "例如" or a reporting clause and act on
  // the remainder, even if a more recent appointment has superseded another part of it.
  if (indirect.test(note) || /(?:说|表示|转告|要求|建议)[:,]/.test(note)) return;
  const result: RoutineIntent = {};
  const label = topic.normalize("NFKC").replace(/[ \t]/g, "");
  // Recognize clear direct English routine instructions alongside Chinese.
  const rawLower = text.normalize("NFKC").trim().toLowerCase();
  if (
    /^[a-z0-9 ,.'"-]+$/.test(rawLower) &&
    !/\b(?:if|maybe|suppose|example|heard|said|whether|might|draft|next week|next month)\b/.test(rawLower)
  ) {
    const enResult: RoutineIntent = {};
    if (
      /\b(?:no longer|don't|do not|stop)\s+(?:handle|own|manage|do)\s+(?:routine|daily|regular)\b/.test(
        rawLower
      ) ||
      /\bonly\s+(?:handle|own|approve|decide)\s+(?:major|key|critical)\s+decisions?\b/.test(rawLower)
    ) {
      enResult.responsible = false;
    } else if (
      /\b(?:resume|still|continue)\s+(?:handling|owning|managing)\s+(?:routine|daily|regular)\b/.test(
        rawLower
      )
    ) {
      enResult.responsible = true;
    }
    if (
      /\b(?:mute|stop|no|don't|do not)\s+(?:send\s+)?(?:routine|daily|regular)?\s*reminders?\b/.test(rawLower)
    ) {
      enResult.reminders = false;
    } else if (
      /\b(?:resume|enable|re-enable|turn on)\s+(?:routine|daily|regular)?\s*reminders?\b/.test(rawLower)
    ) {
      enResult.reminders = true;
    }
    if (enResult.responsible !== undefined || enResult.reminders !== undefined) return enResult;
  }
  for (let s of note.split(/[,。;!\r\n]/).filter(Boolean)) {
    if (label.length >= 2 && s.startsWith(label)) s = s.slice(label.length).replace(/^的/, "");
    s = s.replace(scope, "");
    if (!s || handover.test(s) || keepMajor.test(s)) continue;
    s = s.replace(/^(.+提醒我)((?:日常|例行|常规)(?:工作|事务|任务|事项))$/, "$2$1");
    let rule: RoutineIntent;
    if (/^(?:日常|例行|常规)(?:工作|事务|事项|任务)?不提醒我?$/.test(s)) rule = { reminders: false };
    else if (majorOnly.test(s)) rule = { responsible: false };
    else if (
      /^(?:我|本人)(?:现在|目前|以后)?(?:不再|不)(?:负责|处理|执行)(?:日常|例行|常规)(?:工作|任务|事项|事务)$/.test(
        s
      )
    ) {
      daily = true;
      rule = { responsible: false };
    } else if (
      /^(?:我|本人)(?:现在|目前|以后)?(?:也|仍|继续|重新)?(?:负责|处理|执行)(?:日常|例行|常规)(?:工作|任务|事项|事务)$/.test(
        s
      )
    ) {
      daily = true;
      rule = { responsible: true };
    } else if (/^(?:请)?(?:恢复|开启|重新开启)(?:日常|例行|常规)(?:工作|事务|任务|事项)的?提醒$/.test(s)) {
      rule = { reminders: true };
    } else {
      const prefix = s.match(routine)?.[0];
      if (prefix) daily = true;
      if (!daily) return;
      const rest = s.slice(prefix?.length ?? 0);
      if (mute.test(rest)) rule = { reminders: false };
      else if (resume.test(rest) || /^(?:请)?(?:恢复|重新开启)提醒$/.test(rest)) rule = { reminders: true };
      else if (released.test(rest)) rule = { responsible: false };
      else if (resumed.test(rest)) rule = { responsible: true };
      else return;
    }
    for (const axis of ["responsible", "reminders"] as const) {
      const value = rule[axis];
      if (value === undefined) continue;
      if (result[axis] !== undefined && result[axis] !== value) return;
      result[axis] = value;
    }
  }
  if (result.responsible !== undefined || result.reminders !== undefined) return result;
}

/** A dated handover is a report by the owner. It never appoints a new holder. */
export function directHandover(text: string, topic: string) {
  const rule = instruction(text, topic);
  if (rule?.responsible !== false || rule.reminders !== false) return false;
  const chunks = text
    .normalize("NFKC")
    .replace(/[ \t]/g, "")
    .replace(/^更正:/, "")
    .split(/[,。;!\r\n]/)
    .filter(Boolean);
  const label = topic.normalize("NFKC").replace(/[ \t]/g, "");
  const normalizeChunk = (chunk: string) => {
    let s = chunk;
    if (label.length >= 2 && s.startsWith(label)) s = s.slice(label.length).replace(/^的/, "");
    return s.replace(scope, "");
  };
  const cleaned = chunks.map(normalizeChunk).filter(Boolean);
  if (cleaned.length < 2 || cleaned.length > 5) return false;
  const handoverClause = cleaned.find(
    (c) => handover.test(c) && /^(?:去年|今年|已|就|交给|移交给|转给)/.test(c)
  );
  if (!handoverClause) return false;
  return (
    !/转述|未|不|拟|吗|吧|的话|说|建议|考虑|计划|准备|打算|之后|以后|除外|待定/.test(handoverClause) &&
    cleaned.some((s) => s !== handoverClause && majorOnly.test(s))
  );
}

/** Each dimension follows the newest clear instruction on this same matter. Caller supplies
 * the owner's scoped records before the model hint budget. */
export function routineIntent(records: readonly Entry[], topic: string): RoutineIntent | undefined {
  const result: RoutineIntent = {};
  for (const { text } of records.filter((r) => r.kind === "correction").sort(compareLatest)) {
    const rule = instruction(text, topic);
    if (!rule) continue;
    if (rule.responsible !== undefined) result.responsible ??= rule.responsible;
    if (rule.reminders !== undefined) result.reminders ??= rule.reminders;
    if (result.responsible !== undefined && result.reminders !== undefined) break;
  }
  if (result.responsible !== undefined || result.reminders !== undefined) return result;
}

function differs(rule?: RoutineIntent, current?: RoutineIntent) {
  return (["responsible", "reminders"] as const).some(
    (axis) => rule?.[axis] !== undefined && current?.[axis] !== undefined && rule[axis] !== current[axis]
  );
}

/** AFTER request-ID replay checks. Reasserting A after an explicit B is a fresh
 * correction. Keep the previous A and B independently undoable. */
export function reassertsRoutine(text: string, topic: string, records: readonly Entry[]) {
  return changedDirection(text, topic, routineIntent(records, topic));
}

export function changedDirection(text: string, topic: string, current?: RoutineIntent) {
  return differs(instruction(text, topic), current);
}

/** Suppress only obsolete directions. Leave the person's original record untouched for
 * history and undo. A reported or conditional statement cannot become a direction by clipping. */
export function activeRoutineText(
  original: string,
  retained: string,
  topic: string,
  current?: RoutineIntent
) {
  if (!current || !differs(instruction(original, topic), current)) return retained;
  // A dependent second clause ("日常工作由我处理，请恢复提醒") inherits the scope
  // only after the whole original was recognized as a direct, unqualified instruction.
  return retained
    .split(/(?<=[，,。；;!！\n])/)
    .filter((s) => !differs(instruction(s, topic, true), current))
    .join("")
    .trim();
}
