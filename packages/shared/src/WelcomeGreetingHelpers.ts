import { getActiveLocale, type VeloomLocale } from "./I18nRuntime.js";
import type {
  LoomActionItem,
  LoomActionStatus,
  LoomActivityEntry,
  LoomDocSummaryCard,
  LoomSelfAnchor,
  LoomWelcomeGreetingCache,
  WelcomeTimePeriod,
} from "./LoomTypes.js";

export const WELCOME_GREETING_CURSOR_KEY = "system:welcome_greeting_v1";
export const WELCOME_PIGGYBACK_MARKER = "VELOOM_GREETING_JSON:";

const OPEN_ACTION_STATUSES = new Set<LoomActionStatus>([
  "pending",
  "draft_saved",
  "plan_saved",
  "executing",
  "awaiting_review",
  "unknown",
  "issued",
]);

const WEEKDAY_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

const PERIOD_LABEL_ZH: Record<WelcomeTimePeriod, string> = {
  morning: "清晨",
  forenoon: "上午",
  noon: "午间",
  afternoon: "下午",
  evening: "晚间",
  late_night: "深夜",
};

export interface WelcomeRecentScheduleRun {
  id: string;
  taskId: string;
  taskName: string;
  status: import("./WorkspaceTypes.js").ScheduledTaskRunRecord["status"];
  finishedAt: string | null;
  startedAt: string;
  summary: string;
}

export interface WelcomeContextSnapshot {
  dayKey: string;
  period: WelcomeTimePeriod;
  periodLabel: string;
  weekdayLabel: string;
  isMondayMorning: boolean;
  isFridayAfternoon: boolean;
  isMonthEnd: boolean;
  ownerName: string;
  ownerRole: string;
  projectName: string;
  openTodoCount: number;
  dueTodayOrOverdueCount: number;
  draftReadyCount: number;
  topTodos: Array<{
    actionId: string;
    title: string;
    kind: LoomActionItem["actionKind"];
    status: LoomActionStatus;
    dueTag: "overdue" | "today" | "soon" | null;
    hasDraftOrPlan: boolean;
  }>;
  recentDocs: Array<{
    docId: string;
    title: string;
    updatedAt: string;
    hoursAgo: number;
  }>;
  recentActivities: Array<{
    title: string;
    detail: string;
    createdAt: string;
  }>;
  latestFinishedRun: WelcomeRecentScheduleRun | null;
  contextDigest: string;
}

export function getWelcomeTimePeriod(date: Date): WelcomeTimePeriod {
  const hour = date.getHours();
  const minute = date.getMinutes();
  const hm = hour * 60 + minute;
  if (hm >= 5 * 60 && hm < 9 * 60) return "morning";
  if (hm >= 9 * 60 && hm < 11 * 60 + 30) return "forenoon";
  if (hm >= 11 * 60 + 30 && hm < 13 * 60 + 30) return "noon";
  if (hm >= 13 * 60 + 30 && hm < 18 * 60) return "afternoon";
  if (hm >= 18 * 60 && hm < 22 * 60) return "evening";
  return "late_night";
}

export function formatLocalDayKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function classifyDueTag(dueAt: string | null | undefined, now: Date): "overdue" | "today" | "soon" | null {
  if (!dueAt) return null;
  const dueMs = Date.parse(dueAt);
  if (!Number.isFinite(dueMs)) return null;
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const endOfToday = startOfToday + 24 * 60 * 60 * 1000 - 1;
  if (dueMs < now.getTime() && dueMs < startOfToday) return "overdue";
  if (dueMs <= endOfToday) return "today";
  if (dueMs <= endOfToday + 48 * 60 * 60 * 1000) return "soon";
  return null;
}

function isSnoozedAt(action: LoomActionItem, nowMs: number): boolean {
  if (!action.snoozedUntil) return false;
  const ms = Date.parse(action.snoozedUntil);
  return Number.isFinite(ms) && ms > nowMs;
}

export function isTodoActionActiveOpen(action: LoomActionItem, nowMs: number): boolean {
  if (action.status === "deleted") return false;
  if (!OPEN_ACTION_STATUSES.has(action.status)) return false;
  return !isSnoozedAt(action, nowMs);
}

export function scoreTodoUrgency(action: LoomActionItem, now: Date): number {
  let score = 0;
  const dueTag = classifyDueTag(action.dueAt, now);
  if (dueTag === "overdue") score += 400;
  else if (dueTag === "today") score += 300;
  else if (dueTag === "soon") score += 120;
  if (action.status === "awaiting_review") score += 220;
  if (action.status === "draft_saved" || action.status === "plan_saved") score += 180;
  if (action.actionKind === "decision") score += 140;
  else if (action.actionKind === "draft" || action.actionKind === "plan") score += 110;
  const updatedMs = Date.parse(action.updatedAt);
  if (Number.isFinite(updatedMs)) {
    const ageHours = Math.max(0, (now.getTime() - updatedMs) / 3_600_000);
    score += Math.max(0, 60 - Math.min(60, ageHours));
  }
  return score;
}

export function buildWelcomeContextSnapshot(params: {
  selfAnchor?: LoomSelfAnchor | null;
  actions?: readonly LoomActionItem[];
  docs?: readonly LoomDocSummaryCard[];
  activities?: readonly LoomActivityEntry[];
  projectName?: string | null;
  recentRuns?: readonly WelcomeRecentScheduleRun[];
  now?: Date;
}): WelcomeContextSnapshot {
  const now = params.now ?? new Date();
  const nowMs = now.getTime();
  const dayKey = formatLocalDayKey(now);
  const period = getWelcomeTimePeriod(now);
  const weekday = now.getDay();
  const weekdayLabel = WEEKDAY_ZH[weekday] ?? "";
  const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const isMonthEnd = daysInMonth - now.getDate() <= 3;
  const isMondayMorning = weekday === 1 && (period === "morning" || period === "forenoon");
  const isFridayAfternoon = weekday === 5 && (period === "afternoon" || period === "evening");

  const ownerName =
    params.selfAnchor?.ownerName?.trim() ||
    params.selfAnchor?.ownerAliases?.find((a) => a.trim().length > 0)?.trim() ||
    "";
  const ownerRole = params.selfAnchor?.role?.trim() || "";
  const projectName = params.projectName?.trim() || "";

  const openActions = (params.actions ?? [])
    .filter((a) => isTodoActionActiveOpen(a, nowMs))
    .slice()
    .sort((a, b) => scoreTodoUrgency(b, now) - scoreTodoUrgency(a, now));

  const topTodos = openActions.slice(0, 3).map((a) => ({
    actionId: a.actionId,
    title: a.origin === "ai" ? a.title.trim() : a.shortLabel?.trim() || a.title.trim(),
    kind: a.actionKind,
    status: a.status,
    dueTag: classifyDueTag(a.dueAt, now),
    hasDraftOrPlan: Boolean(
      (a.origin === "ai" && a.draftText) || a.aiDraftText || a.executionPlan || a.aiExecutionPlan
    ),
  }));

  const dueTodayOrOverdueCount = openActions.filter((a) => {
    const tag = classifyDueTag(a.dueAt, now);
    return tag === "overdue" || tag === "today";
  }).length;

  const draftReadyCount = openActions.filter(
    (a) =>
      a.status === "draft_saved" ||
      a.status === "plan_saved" ||
      a.status === "awaiting_review" ||
      Boolean((a.origin === "ai" && a.draftText) || a.aiDraftText || a.aiExecutionPlan)
  ).length;

  const recentDocs = (params.docs ?? [])
    .filter((d) => d.lifecycle !== "superseded" && d.temperature !== "cold")
    .slice()
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 3)
    .map((d) => {
      const updatedMs = Date.parse(d.updatedAt);
      const hoursAgo = Number.isFinite(updatedMs) ? Math.max(0, (nowMs - updatedMs) / 3_600_000) : 999;
      return {
        docId: d.docId,
        title: d.title.trim(),
        updatedAt: d.updatedAt,
        hoursAgo,
      };
    });

  const recentActivities = (params.activities ?? [])
    .filter((a) => a.kind !== "source_error")
    .slice(0, 3)
    .map((a) => ({
      title: a.title.trim(),
      detail: a.detail.trim(),
      createdAt: a.createdAt,
    }));

  const latestFinishedRun =
    (params.recentRuns ?? [])
      .filter((r) => r.status === "succeeded")
      .slice()
      .sort((a, b) => (b.finishedAt ?? b.startedAt).localeCompare(a.finishedAt ?? a.startedAt))
      .find((r) => {
        const ts = Date.parse(r.finishedAt ?? r.startedAt);
        return Number.isFinite(ts) && nowMs - ts <= 24 * 60 * 60 * 1000;
      }) ?? null;

  const digestSource = JSON.stringify({
    dayKey,
    period,
    ownerName,
    projectName,
    todos: topTodos.map((t) => `${t.actionId}:${t.status}:${t.dueTag ?? ""}`),
    docs: recentDocs.map((d) => `${d.docId}:${d.updatedAt.slice(0, 16)}`),
    run: latestFinishedRun ? `${latestFinishedRun.id}:${latestFinishedRun.status}` : "",
  });

  return {
    dayKey,
    period,
    periodLabel: PERIOD_LABEL_ZH[period],
    weekdayLabel,
    isMondayMorning,
    isFridayAfternoon,
    isMonthEnd,
    ownerName,
    ownerRole,
    projectName,
    openTodoCount: openActions.length,
    dueTodayOrOverdueCount,
    draftReadyCount,
    topTodos,
    recentDocs,
    recentActivities,
    latestFinishedRun,
    contextDigest: fnv1aHex(digestSource),
  };
}

const MAX_CACHE_AGE_MS = 3.5 * 60 * 60 * 1000;
const MIN_DIGEST_CHANGE_REFRESH_MS = 15 * 60 * 1000;

export function shouldRefreshWelcomeGreeting(
  cache: LoomWelcomeGreetingCache | null | undefined,
  snapshot: WelcomeContextSnapshot,
  nowMs = Date.now()
): boolean {
  if (!cache || cache.source !== "llm" || cache.candidates.length === 0) return true;
  const generatedMs = Date.parse(cache.generatedAt);
  if (!Number.isFinite(generatedMs)) return true;
  const ageMs = nowMs - generatedMs;
  if (ageMs >= MAX_CACHE_AGE_MS) return true;
  const cachedDayKey = formatLocalDayKey(new Date(generatedMs));
  if (cachedDayKey !== snapshot.dayKey || cache.period !== snapshot.period) return true;
  if (cache.contextDigest !== snapshot.contextDigest && ageMs >= MIN_DIGEST_CHANGE_REFRESH_MS) {
    return true;
  }
  return false;
}

/** Put the subject first on narrow surfaces. The original title remains the accessible
 * name, hover text and reference target. Leave free-form titles intact. */
function matterTitleParts(title: string) {
  return /^([^·\n]+) · (\d{4}年(?:第?[一二三四1-4]季度|(?:0?[1-9]|1[0-2])月|[上下]半年)) · ([^·\n]+)$/.exec(
    title
  );
}

export function matterCaption(title: string) {
  const match = matterTitleParts(title);
  return match ? [match[3], match[1], match[2]].join(" · ") : title;
}

function truncateTopic(raw: string, maxChars = 11): string {
  const cleaned = raw
    .replace(/^《|》$/g, "")
    .replace(/^\[[^\]]+\]\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 1)}…`;
}

const EMOJI_OR_HYPE_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu;

function containsHanChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) return true;
  }
  return false;
}

export function sanitizeWelcomeGreetingLine(raw: string): string | null {
  let s = raw
    .replace(EMOJI_OR_HYPE_RE, "")
    .replace(/^[-*•\d.)、\s]+/, "")
    .replace(/^(?:「(.+)」|『(.+)』|"(.+)"|“(.+)”|'(.+)'|‘(.+)’)$/, "$1$2$3$4$5$6")
    .replace(/\s+/g, " ")
    .trim();
  s = s.replace(/[!！]+$/g, "").trim();
  if (!s || s.includes("\n")) return null;
  const maxLen = containsHanChar(s) ? 32 : 68;
  if (s.length < 6 || s.length > maxLen) return null;
  return s;
}

export function parseWelcomeGreetingCandidates(rawText: string): string[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];

  const jsonCandidates: string[] = [];
  const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fencedMatch?.[1]) jsonCandidates.push(fencedMatch[1].trim());
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    jsonCandidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (const candidate of jsonCandidates) {
    try {
      const parsed = JSON.parse(candidate) as { candidates?: unknown; greetings?: unknown };
      const list = Array.isArray(parsed.candidates)
        ? parsed.candidates
        : Array.isArray(parsed.greetings)
          ? parsed.greetings
          : [];
      const cleaned: string[] = [];
      for (const item of list) {
        if (typeof item !== "string") continue;
        const line = sanitizeWelcomeGreetingLine(item);
        if (line && !cleaned.includes(line)) cleaned.push(line);
        if (cleaned.length >= 3) break;
      }
      if (cleaned.length > 0) return cleaned;
    } catch {
      // try next JSON slice
    }
  }
  return [];
}

export function extractPiggybackWelcomeGreetings(summaryText: string): string[] {
  if (!summaryText) return [];
  const idx = summaryText.lastIndexOf(WELCOME_PIGGYBACK_MARKER);
  if (idx < 0) return [];
  const tail = summaryText.slice(idx + WELCOME_PIGGYBACK_MARKER.length).trim();
  return parseWelcomeGreetingCandidates(tail);
}

export function buildWelcomeGreetingPrompt(
  snapshot: WelcomeContextSnapshot,
  previousCandidates: readonly string[] = [],
  localeOverride?: VeloomLocale
): { systemPrompt: string; workingMemoryPrompt: string } {
  const locale = localeOverride ?? getActiveLocale();
  if (locale === "en-US") {
    const systemPrompt = [
      'You are the personal assistant in the Veloom desktop workbench generating 3 centered welcome lines for the "New Chat" page.',
      "Strict requirements:",
      "1. Write in natural, concise English, 6–14 words per line (single centered line, never two sentences or a paragraph).",
      "2. Tone: calm, capable, informed senior partner — no exclamation marks, no emoji, no hype, no customer-support clichés.",
      "3. Focus each line on at most 1 real signal right now (a ready draft or decision, due items, a recent Loomi topic, a finished scheduled brief, or the Monday/Friday/month-end/late-night rhythm); do not list inventories or cram numbers.",
      "4. Leave the next move open for the user's input box below; if the user has a name, include it naturally in at most 1–2 lines.",
      "5. Never reveal private body content — only mention topic titles or work cadence.",
      '6. Output strict JSON only with no explanation: {"candidates":["...","...","..."]}',
    ].join("\n");
    const periodEn: Record<WelcomeTimePeriod, string> = {
      morning: "Early morning",
      forenoon: "Morning",
      noon: "Midday",
      afternoon: "Afternoon",
      evening: "Evening",
      late_night: "Late night",
    };
    const lines: string[] = [
      `Current time: ${snapshot.dayKey} ${periodEn[snapshot.period]}${snapshot.isMondayMorning ? " (Monday kickoff)" : ""}${snapshot.isFridayAfternoon ? " (Friday wrap-up)" : ""}${snapshot.isMonthEnd ? " (Month-end window)" : ""}`,
      snapshot.ownerName
        ? `User name: ${snapshot.ownerName}${snapshot.ownerRole ? ` (${snapshot.ownerRole})` : ""}`
        : "User name: not set",
      snapshot.projectName ? `Workspace: ${snapshot.projectName}` : "Workspace: Personal chat",
    ];
    if (snapshot.topTodos.length > 0) {
      lines.push(
        `Open items (${snapshot.openTodoCount} total, ${snapshot.dueTodayOrOverdueCount} due today/overdue, ${snapshot.draftReadyCount} with draft/plan):`
      );
      for (const item of snapshot.topTodos) {
        const tags = [
          item.dueTag === "overdue" ? "overdue" : item.dueTag === "today" ? "due today" : null,
          item.hasDraftOrPlan ? "draft/plan ready" : null,
        ].filter(Boolean);
        lines.push(`- ${item.title}${tags.length > 0 ? ` (${tags.join(", ")})` : ""}`);
      }
    } else {
      lines.push("Open items: none urgent");
    }
    if (snapshot.recentDocs.length > 0) {
      lines.push("Recent Loomi activity:");
      for (const d of snapshot.recentDocs) {
        const age =
          d.hoursAgo < 1
            ? "just now"
            : d.hoursAgo < 24
              ? `${Math.round(d.hoursAgo)}h ago`
              : `${Math.round(d.hoursAgo / 24)}d ago`;
        lines.push(`- "${d.title}" (${age})`);
      }
    }
    if (snapshot.latestFinishedRun) {
      lines.push(`Recent scheduled task output: "${snapshot.latestFinishedRun.taskName}" completed`);
    }
    if (previousCandidates.length > 0) {
      lines.push(`Recently shown (avoid repeating): ${previousCandidates.slice(0, 3).join(" / ")}`);
    }
    return { systemPrompt, workingMemoryPrompt: lines.join("\n") };
  }

  const systemPrompt = [
    "你是 Veloom 桌面工作台的个人助理，正在为用户「新对话」页面生成 3 条居中主欢迎语。",
    "严格要求：",
    "1. 每条长度控制在 10–22 个汉字（单行居中展示，绝不写两句话或长段落）。",
    "2. 调性像靠谱、克制、知情但不越界的资深工作搭档：禁止感叹号、禁止 emoji、禁止鸡汤励志、禁止客服腔。",
    "3. 每条只聚焦当下最值得留意的 1 个真实信号（如已备好的草稿/待拍板决策、到期事项、近期持续推进的 Loomi 主题、刚生成的定时简报、或周一/周五/月末/深夜节奏）；不要报流水账，也不要把数字全堆进一句话。",
    "4. 落点保持开放，把决定权留给用户下方的输入框；若用户有称呼，3 条中最多 1–2 条自然带入即可。",
    "5. 严禁泄露隐私正文，只点到主题名称或工作节奏。",
    '6. 仅输出严格 JSON，不要解释：{"candidates":["...","...","..."]}',
  ].join("\n");

  const lines: string[] = [
    `当前时刻：${snapshot.dayKey} ${snapshot.weekdayLabel} ${snapshot.periodLabel}${snapshot.isMondayMorning ? "（周一开局）" : ""}${snapshot.isFridayAfternoon ? "（周五收尾）" : ""}${snapshot.isMonthEnd ? "（月末窗口）" : ""}`,
    snapshot.ownerName
      ? `用户称呼：${snapshot.ownerName}${snapshot.ownerRole ? `（${snapshot.ownerRole}）` : ""}`
      : "用户称呼：未设置",
    snapshot.projectName ? `当前空间：${snapshot.projectName}` : "当前空间：个人对话",
  ];

  if (snapshot.topTodos.length > 0) {
    lines.push(
      `待处理事项（共 ${snapshot.openTodoCount} 项，到期/今日 ${snapshot.dueTodayOrOverdueCount} 项，已备草稿/方案 ${snapshot.draftReadyCount} 项）：`
    );
    for (const t of snapshot.topTodos) {
      const tags = [
        t.dueTag === "overdue" ? "已逾期" : t.dueTag === "today" ? "今日到期" : null,
        t.hasDraftOrPlan ? "已有草稿/方案" : null,
      ].filter(Boolean);
      lines.push(`- ${t.title}${tags.length > 0 ? `（${tags.join("，")}）` : ""}`);
    }
  } else {
    lines.push("待处理事项：暂无紧急待办");
  }

  if (snapshot.recentDocs.length > 0) {
    lines.push("近期 Loomi 动态：");
    for (const d of snapshot.recentDocs) {
      const age =
        d.hoursAgo < 1
          ? "刚刚"
          : d.hoursAgo < 24
            ? `${Math.round(d.hoursAgo)} 小时前`
            : `${Math.round(d.hoursAgo / 24)} 天前`;
      lines.push(`- 《${d.title}》（${age}）`);
    }
  }

  if (snapshot.latestFinishedRun) {
    lines.push(`近期定时任务产出：「${snapshot.latestFinishedRun.taskName}」已完成`);
  }

  if (previousCandidates.length > 0) {
    lines.push(`近期已用过（请避免雷同）：${previousCandidates.slice(0, 3).join(" / ")}`);
  }

  return {
    systemPrompt,
    workingMemoryPrompt: lines.join("\n"),
  };
}

export function buildFallbackWelcomeGreetings(
  snapshot: WelcomeContextSnapshot,
  localeOverride?: VeloomLocale
): string[] {
  const locale = localeOverride ?? getActiveLocale();
  const out: string[] = [];
  const push = (text: string) => {
    const clean = sanitizeWelcomeGreetingLine(text);
    if (clean && !out.includes(clean)) out.push(clean);
  };

  const topTodo = snapshot.topTodos[0];
  const freshDoc = snapshot.recentDocs.find((d) => d.hoursAgo <= 48) ?? snapshot.recentDocs[0];

  if (locale === "en-US") {
    const namePrefix = snapshot.ownerName ? `${snapshot.ownerName}, ` : "";
    if (snapshot.period === "late_night") {
      push(`${namePrefix}late night—jot down a quick thought or wrap up.`);
      if (topTodo) push(`Save a note on "${truncateTopic(topTodo.title, 20)}" for tomorrow.`);
    }
    if (topTodo?.kind === "decision") {
      const title = topTodo.title.trim();
      if (title.length <= 40) push(`Decision needed on "${title}"`);
      else push("A decision is waiting—want to compare the trade-offs?");
    } else if (topTodo?.hasDraftOrPlan && topTodo.kind === "plan") {
      push(`Plan ready to review for "${truncateTopic(topTodo.title, 22)}"`);
    } else if (topTodo?.hasDraftOrPlan) {
      push(`Draft ready for "${truncateTopic(topTodo.title, 22)}"—review it first?`);
    } else if (snapshot.dueTodayOrOverdueCount > 0) {
      push(
        `${namePrefix}${snapshot.dueTodayOrOverdueCount} item${snapshot.dueTodayOrOverdueCount === 1 ? "" : "s"} due today—where to start?`
      );
    } else if (topTodo) {
      push(`${namePrefix}tackle "${truncateTopic(topTodo.title, 22)}" or start fresh?`);
    }
    if (snapshot.latestFinishedRun) {
      push(`"${truncateTopic(snapshot.latestFinishedRun.taskName, 22)}" finished—take a quick look?`);
    }
    if (freshDoc) {
      const subject = truncateTopic(matterTitleParts(freshDoc.title)?.[3] ?? freshDoc.title, 24);
      if (freshDoc.hoursAgo <= 24) push(`"${subject}" just updated—want to review it?`);
      else push(`Continue "${subject}" or start something new?`);
    }
    if (snapshot.isFridayAfternoon) {
      push(`${namePrefix}wrapping up the week—what's left to close out?`);
    } else if (snapshot.isMondayMorning) {
      push(`${namePrefix}fresh week—what should we kick off first?`);
    } else if (snapshot.isMonthEnd) {
      push(`${namePrefix}month-end window—want to review key priorities?`);
    }
    if (snapshot.openTodoCount === 0 && !freshDoc) {
      if (snapshot.projectName) {
        push(`In "${truncateTopic(snapshot.projectName, 22)}", where would you like to start?`);
      }
      push(`${namePrefix}your queue is clear—good time to move a big goal forward.`);
      push("What would you like to work on?");
    } else if (out.length < 2) {
      push(`${namePrefix}what would you like to start with?`);
    }
    return out.slice(0, 3);
  }

  const namePrefix = snapshot.ownerName ? `${snapshot.ownerName}，` : "";

  if (snapshot.period === "late_night") {
    push(`${namePrefix}夜深了，记下想法或收个尾就行`);
    if (topTodo) push(`记一笔「${truncateTopic(topTodo.title, 9)}」，明天再接着推`);
  }

  if (topTodo?.kind === "decision") {
    const title = topTodo.title.trim();
    if (/[？?]$/.test(title) && sanitizeWelcomeGreetingLine(title) === title) push(title);
    else if (title.length <= 24) push("请你决定「" + title + "」");
    else push("有个选择需要你定，先看看两种做法的影响？");
  } else if (topTodo?.hasDraftOrPlan && topTodo.kind === "plan") {
    push("「" + truncateTopic(topTodo.title, 10) + "」的方案可以看了");
  } else if (topTodo?.hasDraftOrPlan) {
    push(`「${truncateTopic(topTodo.title, 10)}」已有草稿，先过目这个吗？`);
  } else if (snapshot.dueTodayOrOverdueCount > 0) {
    push(`${namePrefix}今天有 ${snapshot.dueTodayOrOverdueCount} 项到期事项，先处理哪件？`);
  } else if (topTodo) {
    push(`${namePrefix}先处理「${truncateTopic(topTodo.title, 10)}」，还是开新事？`);
  }

  if (snapshot.latestFinishedRun) {
    push(`「${truncateTopic(snapshot.latestFinishedRun.taskName, 10)}」已产出，先看一眼吗？`);
  }

  if (freshDoc) {
    const subject = truncateTopic(matterTitleParts(freshDoc.title)?.[3] ?? freshDoc.title, 12);
    if (freshDoc.hoursAgo <= 24) {
      push(`《${subject}》刚更新，要看一下吗？`);
    } else {
      push(`先看《${subject}》，还是处理新事？`);
    }
  }

  if (snapshot.isFridayAfternoon) {
    push(`${namePrefix}周五收尾，先理清这周剩下的事？`);
  } else if (snapshot.isMondayMorning) {
    push(`${namePrefix}新的一周，先从哪件事切入？`);
  } else if (snapshot.isMonthEnd) {
    push(`${namePrefix}临近月末，先盘一盘手头重点？`);
  }

  if (snapshot.openTodoCount === 0 && !freshDoc) {
    if (snapshot.projectName) {
      push(`在「${truncateTopic(snapshot.projectName, 10)}」里，准备从哪件事开始？`);
    }
    push(`${namePrefix}手头暂时清净，适合推一件长期的事`);
    push("准备从哪件事开始？");
  } else if (out.length < 2) {
    push(`${namePrefix}准备从哪件事开始？`);
  }

  return out.slice(0, 3);
}

export function selectDisplayWelcomeGreeting(params: {
  cache: LoomWelcomeGreetingCache | null | undefined;
  snapshot: WelcomeContextSnapshot;
  rotationSeed: number;
  nowMs?: number;
  locale?: VeloomLocale;
}): { text: string; source: "llm" | "local" } {
  const locale = params.locale ?? getActiveLocale();
  const nowMs = params.nowMs ?? Date.now();
  const { cache, snapshot, rotationSeed } = params;
  const cacheUsable = (() => {
    if (!cache || cache.candidates.length === 0) return false;
    if (cache.source !== "llm") return false;
    if (locale === "en-US" && cache.candidates.some((c) => containsHanChar(c))) return false;
    const generatedMs = Date.parse(cache.generatedAt);
    if (!Number.isFinite(generatedMs)) return false;
    // Allow slightly stale cached LLM greetings within 12h same-day to avoid jarring fallback drop
    // while background refresh quietly prepares a fresher set.
    const sameDay = formatLocalDayKey(new Date(generatedMs)) === snapshot.dayKey;
    return sameDay && nowMs - generatedMs < 12 * 60 * 60 * 1000;
  })();

  if (cacheUsable && cache) {
    const idx = Math.abs(rotationSeed) % cache.candidates.length;
    return { text: cache.candidates[idx]!, source: "llm" };
  }

  const fallbacks = buildFallbackWelcomeGreetings(snapshot, locale);
  const idx = Math.abs(rotationSeed) % Math.max(1, fallbacks.length);
  return {
    text: fallbacks[idx] ?? (locale === "en-US" ? "What would you like to work on?" : "准备从哪件事开始？"),
    source: "local",
  };
}
