import { hash, selectionSchema } from "@veloom/context-loom/core/Contracts";
import { defaultEventBatchLimit, eventBatchNames } from "@veloom/shared/LoomCoreTypes.js";
import type { LoomiSetting } from "@veloom/context-loom/lite/LoomSettings";
import type {
  CoreOptions,
  CoreSelection,
  CoreAutomation,
  LoomDomain,
  BackgroundStatus,
} from "@veloom/shared/LoomCoreTypes";
import type { MainRuntime } from "./MainRuntime.js";
import { sourceSetting } from "./LoomiSourceSetting.js";

type Inspection = Extract<LoomiSetting, { op: "inspect" }>["topic"];
const off: CoreAutomation = { cadence: "manual", events: false, notifications: false, independent: false };
const cadence = { manual: "只手动整理", daily: "每天 09:00 整理", weekly: "每周一 09:00 整理" };

function describeTiming(s: CoreAutomation, status?: BackgroundStatus) {
  const limit = s.eventBatchLimit ?? defaultEventBatchLimit;
  const quota = status?.eventQuota;
  const clock =
    status?.pausedUntil &&
    new Date(status.pausedUntil).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  return (
    [
      (s.cadence === "manual" && s.events ? "未设定期整理" : cadence[s.cadence]) +
        (s.events ? "，发现变化时也会更新" : "，不检查来源变化"),
      `事件采集为${eventBatchNames[limit]}档，滚动 24 小时最多 ${limit} 批` +
        (s.events && quota?.limit === limit ? `，还可采集 ${quota.remaining} 批` : ""),
      s.digestTime ? "每天 " + s.digestTime + " 汇总新进展" : "有重要进展时及时汇报",
      s.notifications ? "桌面提醒已开启" : "桌面提醒已关闭",
      s.allowQuietOverride ? "已允许重大风险提醒突破应用勿扰" : "遵守应用勿扰时段",
      s.crossDomain ? "已允许关联工作与个人范围内的同一事项，原隐私和披露限制不变" : "工作和个人范围保持隔离",
      s.publicResearch ? "已允许针对具体事件联网求证" : "未授权联网求证",
      clock
        ? (status?.userPaused ? "自动整理暂停至 " : "系统暂缓至 ") + clock
        : status &&
          (!status.running
            ? (status.issue?.endsWith("。") ? status.issue.slice(0, -1) : status.issue) || "后台未运行"
            : "后台运行中"),
    ]
      .filter(Boolean)
      .join("。") + "。"
  );
}

function describeProfile(s: CoreSelection, suggested?: CoreOptions["suggestedIdentity"]) {
  return (
    [
      s.name ? "姓名：" + s.name : suggested?.name && "识别到的姓名：" + suggested.name,
      s.role && "职责：" + s.role,
      s.rules && "规则：" + s.rules,
    ]
      .filter(Boolean)
      .join("\n\n") || "你还没有设置姓名、职责和常用规则。"
  );
}

export function inspectSettings(
  o: CoreOptions,
  status: BackgroundStatus | undefined,
  domain: LoomDomain,
  topic: Inspection
) {
  const s = o.selection;
  if (topic === "help")
    return "你可以问我在跟进什么、何时整理、用哪个模型，也可以让我调整汇报时间、切换事件采集档位（节省、均衡、积极）、暂停整理、修改职责或规则。你可以给初筛和整理分别指定模型。新增读取范围、切换模型和清除历史都需要你确认。插件账号要先在「视野」里核对。";
  const answer: string[] = [];
  const sources = o.sources?.filter((item) => item.domain === domain) ?? [];
  if (topic === "sources" || topic === "all") {
    const items = sources.map(
      (item) => item.label + (item.paused ? "（暂停）" : item.localOnly ? "（仅本机忙闲）" : "")
    );
    answer.push(
      (domain === "personal" ? "个人" : "工作") +
        "范围" +
        (items.length ? "已授权 " + items.join("、") + "。" : "还没有授权来源。") +
        (o.scopeIssue ?? "")
    );
  }
  if (topic === "timing" || topic === "all") answer.push(describeTiming(s.automation ?? off, status));
  if (topic === "profile" || topic === "all")
    answer.push(
      describeProfile(s, o.suggestedIdentity),
      s.blockOutbound ? "已禁止 Loomi 对外发送消息和邮件。" : "对外发送消息和邮件须有明确授权。"
    );
  if (topic === "models" || topic === "all") {
    const model = (p?: string, m?: string, t?: string | null) =>
      [o.engines?.find((e) => e.id === p)?.label, m === "default" ? "引擎默认模型" : m, t]
        .filter(Boolean)
        .join(" · ") || "未配置";
    const main = model(o.provider, o.model, o.thoughtLevel);
    const light = o.lightProvider
      ? model(o.lightProvider, o.lightModel, o.lightThoughtLevel)
      : o.defaultReader
        ? model(o.defaultReader.provider, o.defaultReader.model) + "（暂无来源使用）"
        : "跟随整理模型";
    const overrides = sources.flatMap((src) => {
      const route = s.readers?.find((r) => r.source === src.source);
      return route ? [src.label + " 用 " + model(route.provider, route.model, route.thoughtLevel)] : [];
    });
    answer.push(
      ["初筛：" + light, "整理：" + main, ...overrides, o.unavailable].filter(Boolean).join("。") + "。"
    );
    if (topic === "models")
      answer.push("大批量读取可以单独用成本更低的初筛模型。告诉我具体型号，或在「设置 → 模型服务」中选择。");
  }
  return answer.join("\n\n");
}

export async function confirmSetting(rt: MainRuntime, message: string, detail: string) {
  const win = rt.mainWindow;
  if (!win || win.isDestroyed() || !win.isVisible() || !win.isFocused() || rt.isQuitting) return false;
  const { dialog } = await import("electron");
  const ok = await dialog.showMessageBox(win, {
    type: "question",
    message,
    detail,
    buttons: ["取消", "确认更改"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  return (
    ok.response === 1 && rt.mainWindow === win && !win.isDestroyed() && win.isVisible() && !rt.isQuitting
  );
}

function updateTiming(previous: CoreAutomation | undefined, action: Extract<LoomiSetting, { op: "timing" }>) {
  const { op: _, digestTime, ...rest } = action;
  const next = { ...(previous ?? off), ...rest };
  if (digestTime === null) delete next.digestTime;
  else if (digestTime) next.digestTime = digestTime;
  return next;
}

const unchanged = "已保留原设置。";
const stale = "设置已变化，请核对后再试。";
type Undo = { revision: number; domain: LoomDomain; patch: Partial<CoreSelection>; after: string };
type Ask = typeof confirmSetting;

/** Resolve account and provider identities locally. Model output never supplies a revision,
 * permission token, file path, external address, credential, or arbitrary preference patch. */
export class LoomiSettings {
  private last?: Undo;
  constructor(
    private readonly rt: MainRuntime,
    private readonly confirm: Ask = confirmSetting
  ) {}
  async handle(
    request: LoomiSetting,
    original: CoreOptions,
    domain: LoomDomain,
    text: string,
    popup = false
  ): Promise<string> {
    const { rt } = this;
    const host = rt.loomCore;
    const state = await host.overview();
    const o = state.options,
      s = o.selection;
    if (!o.enabled || original.revision !== o.revision || hash(original.selection) !== hash(s)) return stale;
    if (request.op === "inspect") return inspectSettings(o, state.background, domain, request.topic);
    if (request.op === "temporary") return "请在 Loomi 对话中调整临时关注。";
    if (request.op === "delegation") throw new Error("需在本人对话中办理委托");
    if (popup) return "请在主窗口的 Loomi 对话里调整设置。小窗不会更改设置。";
    if (request.op === "background") {
      const paused = !!state.background?.pausedUntil;
      if (request.action === "pause" && !state.background?.running)
        return paused ? "自动整理已暂停。" : "当前没有运行中的自动整理。";
      if (request.action === "resume" && paused && !state.background?.userPaused)
        return state.background?.issue || "系统暂缓了自动整理。";
      if (request.action === "resume" && !paused) return "目前没有暂停的自动整理。";
      await host.controlBackground(request.action);
      const live = (await host.overview()).background;
      return live?.pausedUntil
        ? "自动整理已暂停至 " +
            new Date(live.pausedUntil).toLocaleString("zh-CN") +
            "。已确认的预约照常执行。"
        : live?.running
          ? "自动整理已恢复。"
          : live?.issue || "当前没有开启自动整理。";
    }
    if (o.scopeIssue) return "有来源已离线或身份变化，请先在「视野」核对读取范围。";
    if (request.op === "model") return this.changeModel(request, o, text);
    if (request.op === "source") return sourceSetting(request, o, domain, text, rt, this.confirm);
    let next: CoreSelection, previous: Partial<CoreSelection>;
    if (request.op === "undo") {
      const prior = this.last;
      if (!prior || domain !== prior.domain || prior.revision !== o.revision || hash(s) !== prior.after)
        return "没有可以安全撤销的近期设置变更。";
      await host.configure({ ...s, ...prior.patch }, o.revision);
      this.last = undefined;
      return "已撤销上次设置变更。";
    }
    if (request.op === "timing") {
      const automation = updateTiming(s.automation, request);
      if (hash(s.automation ?? off) === hash(automation)) return describeTiming(automation, state.background);
      previous = { automation: s.automation };
      next = { ...s, automation };
      if (
        (automation.events && !s.automation?.events) ||
        (automation.cadence !== "manual" && automation.cadence !== s.automation?.cadence)
      ) {
        if (
          !(await this.confirm(
            rt,
            "调整 Loomi 自动整理？",
            describeTiming(automation) + " 自动整理将读取已授权来源并调用所选模型，可能产生费用。"
          ))
        )
          return unchanged;
      }
    } else {
      const { name, role, rule, blockOutbound } = request;
      if (![name, role, rule].every((v) => !v || text.includes(v)))
        return "请直接提供要写入的姓名、职责或规则。";
      previous = { name: s.name, role: s.role, rules: s.rules };
      const rules =
        rule && !s.rules.split("\n").includes(rule) ? [s.rules, rule].filter(Boolean).join("\n") : s.rules;
      next = {
        ...s,
        name: name ?? s.name,
        role: role ?? s.role,
        rules,
        ...(blockOutbound ? { blockOutbound: true } : {}),
      };
      if (hash(next) === hash(s)) return describeProfile(s);
      if (next.rules.length > 2000) return "规则已超出长度限制，请先在「视野」里整理已有规则。";
    }
    await host.configure(selectionSchema.parse(next), o.revision);
    const live = await host.overview();
    if (live.options.revision !== o.revision + 1 || !live.options.enabled)
      return "设置已更新，请核对最新状态。";
    this.last =
      request.op === "profile" && request.blockOutbound
        ? undefined
        : {
            revision: live.options.revision,
            domain,
            patch: previous,
            after: hash(live.options.selection),
          };
    const answer =
      request.op === "timing"
        ? describeTiming(live.options.selection.automation ?? off, live.background)
        : [
            request.name && "姓名已改为「" + request.name + "」。",
            request.role && "职责已改为「" + request.role + "」。",
            request.blockOutbound &&
              "已禁止外发消息和邮件。如需恢复，请在我的设置中关闭「禁止外发消息和邮件」。",
            request.rule && "已记下规则「" + request.rule + "」。",
          ]
            .filter(Boolean)
            .join("");
    return this.last ? answer + "可直接告诉我撤销这次更改。" : answer;
  }

  private async changeModel(action: Extract<LoomiSetting, { op: "model" }>, o: CoreOptions, text: string) {
    const { rt } = this;
    const resolve = (options: CoreOptions) =>
      options.engines?.flatMap((e) =>
        action.provider && action.provider !== e.label && action.provider !== e.id
          ? []
          : e.models
              .filter((m) => m.toLowerCase() === action.model.toLowerCase())
              .map((model) => ({ model, id: e.id, label: e.label }))
      ) ?? [];
    const choices = resolve(o);
    if (!text.toLowerCase().includes(action.model.toLowerCase()) || choices.length !== 1)
      return "请提供已接入的服务商和准确型号。你也可以在「设置 → 模型服务」查看可用模型。";
    const { model, id, label } = choices[0];
    const screen = action.use === "screen",
      name = screen ? "初筛" : "整理";
    const title = label + " · " + model;
    const accepted = await this.confirm(
      rt,
      "将 Loomi " + name + "模型切换为 " + title + "？",
      (screen
        ? "未单独指定模型的来源会用它读取材料。"
        : "已授权资料和相关记忆会交给此模型处理，跟随它的初筛模型也会变化。") +
        "费用按该服务计算。已确认但未执行的交付可能需要重新确认。"
    );
    if (!accepted) return unchanged;
    const live = (await rt.loomCore.overview()).options;
    if (!live.enabled || live.revision !== o.revision || hash(resolve(live)) !== hash(choices)) return stale;
    rt.cachedPreferences = await rt.configStore.setAppPreferences(
      screen
        ? { loomLightProviderId: id, loomLightModelId: model, loomLightThoughtLevel: null }
        : { loomBackgroundProviderId: id, loomBackgroundModelId: model, loomBackgroundThoughtLevel: null }
    );
    await rt.loomCore.settingsChanged();
    const updated = await rt.loomCore.overview();
    return (
      "已将 Loomi " +
      name +
      "模型设为 " +
      title +
      "。" +
      (updated.options.unavailable ?? updated.background?.issue ?? "")
    );
  }
}
