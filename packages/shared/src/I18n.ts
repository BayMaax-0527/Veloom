export type VeloomLocale = "zh-CN" | "en-US";

export const VELOOM_MESSAGES = {
  "zh-CN": {
    "common.confirm": "确定",
    "common.cancel": "取消",
    "common.stop": "停止",
    "budget.unavailable": "未获取预算数据",
    "budget.period.daily": "今日",
    "budget.period.monthly": "近 30 天",
    "budget.noneReported": "暂无已上报的美元费用",
    "budget.underMinUsd": "已报不足 $0.0001",
    "budget.reportedUsd": "已报 {formattedUsd}",
    "budget.unverifiedAlso": "，另有 {count} 次未计入",
    "budget.unverifiedOnly": "，{count} 次未计入",
    "budget.dailyLimitReached": "今日费用已达上限",
    "budget.monthlyLimitReached": "近 30 天费用已达上限",
    "budget.pausedBackgroundSuffix": "，已暂停脉络模型调用与定时任务。",
    "budget.periodStopSuffix": "。",
    "budget.loomGapNotice":
      "{period}有脉络费用无法计入美元预算，剩余额度未知。已暂停脉络自动更新，仍可手动更新。",
    "budget.allowUnpricedAction": "允许无美元报价继续自动更新",
    "loom.scopeSettings": "脉络设置",
    "loom.scopeLabel": "范围",
    "loom.refresh": "更新脉络",
    "loom.search.open": "页内搜索 (⌘F)",
    "loom.search.placeholder": "搜索历史轮次、卡片与表格内容…",
    "loom.search.allDomains": "全部",
    "loom.search.work": "工作",
    "loom.search.personal": "个人",
    "loom.search.deliverablesOnly": "仅看成果",
    "loom.search.dateLabel": "日期快跳",
    "loom.search.today": "今天",
    "loom.search.clearDate": "不限日期",
    "loom.search.indexing": "历史索引正在分批构建（已索引 {indexed} / {total}），当前结果仅覆盖已索引范围。",
    "loom.search.empty": "未找到匹配的可见记录",
    "loom.search.revoked": "该记录的来源权限已撤回或内容已清除，已从结果中移除。",
    "loom.search.viewingHistory": "正在查看历史位置",
    "loom.search.returnOrigin": "返回原位置",
    "loom.search.returnLatest": "回到最新",
    "loom.search.returnLatestWithCount": "有 {count} 条新消息 · 回到最新",
    "loom.search.close": "关闭搜索",
    "quote.ask": "引用追问",
    "quote.more": "更多操作",
    "quote.saveTodo": "记为待办",
    "quote.saveLoomi": "存入 Loomi",
    "quote.workDomain": "工作",
    "quote.personalDomain": "个人",
    "quote.remove": "移除引用",
    "quote.invalid": "所选引文的原内容已变更或权限已撤回，请重新选择或移除后继续。",
    "quote.crossMessageNarrow": "跨消息选区无法可靠定位，请缩小到单条消息或连续段落后重试。",
    "export.turn": "导出本轮",
    "export.brief": "导出简报",
    "export.compile": "汇编导出",
    "export.unsentDraft": "未发送",
    "template.sectionTitle": "常用提示词模板",
    "template.add": "新建模板",
    "template.save": "保存模板",
    "template.delete": "删除",
    "template.edit": "编辑",
    "template.restoreDefaults": "恢复默认示例",
    "template.triggerLabel": "触发词（不含 /）",
    "template.titleLabel": "标题",
    "template.descLabel": "简要说明",
    "template.bodyLabel": "模板正文",
    "template.sourcePersonal": "个人模板",
    "template.sourceConflict": "个人模板 · 同名冲突",
    "template.conflictBadge": "同名冲突",
    "webSearch.toggleLabel": "本轮允许搜索",
    "webSearch.offNotice": "本轮不使用网页搜索。问题仍会发给所选模型。",
    "webSearch.modePerCall": "逐次确认",
    "webSearch.modeSession": "本会话允许",
    "webSearch.revokeSession": "撤回本会话许可",
    "webSearch.previewable": "查询词可预览",
    "webSearch.vendorGenerated": "由模型厂商自主生成查询词",
    "webSearch.unverifiedTitle": "未能联网核实",
    "webSearch.settingsTitle": "公开网页搜索服务",
    "webSearch.testButton": "测试搜索",
    "webSearch.scheduledPermission": "允许联网搜索",
    "modelRetry.menuLabel": "换模型重答",
    "modelRetry.newBranch": "在新分支回答",
    "modelRetry.newBranchRecommended": "在新分支回答（推荐）",
    "modelRetry.inPlace": "在当前会话重答",
    "modelRetry.returnOrigin": "回到原问题",
    "modelRetry.viewBranch": "查看分支回答",
    "modelRetry.confirmTitle": "确认切换模型重答",
    "connector.mail.browserLogin": "用浏览器登录",
    "connector.mail.relogin": "重新用浏览器登录",
    "connector.mail.revokeOAuth": "撤销 OAuth 授权",
    "connector.mail.oauthLoggingIn": "等待浏览器完成授权…",
    "connector.mail.oauthReadOnlyBadge": "已登录（仅只读）",
    "connector.mail.oauthLoggedInBadge": "已登录",
    "connector.mail.oauthNeedsReauthBadge": "需重新登录",
    "connector.mail.capInbox": "收件箱",
    "connector.mail.capSent": "已发箱",
    "connector.mail.capSmtp": "可发件",
    "connector.mail.capSmtpRestricted": "仅只读（SMTP 受限）",
    "connector.calendar.refreshMacList": "刷新系统日历列表",
    "connector.calendar.writable": "可写",
    "connector.calendar.readOnly": "只读",
    "connector.calendar.boundId": "已绑定唯一标识",
    "connector.calendar.exportIcs": "导出 .ics",
    "connector.calendar.exportingIcs": "导出中…",
    "connector.groups.fetch": "拉取群列表",
    "connector.groups.refresh": "刷新群列表",
    "connector.groups.loadMore": "加载更多",
    "connector.groups.manualAdd": "添加群 ID",
    "connector.groups.save": "保存群列表",
    "delivery.mail.ccLabel": "抄送（Cc）",
    "delivery.mail.ccPlaceholder": "输入抄送邮箱（不支持密送），按回车添加",
    "delivery.mail.ccAdd": "添加抄送",
    "delivery.mail.ccHint": "抄送人仅由本人手动添加，不支持密送（Bcc），发送前须逐一核对。",
    "delivery.mail.attachLabel": "附带空间文件（仅限已授权空间原件）",
    "delivery.mail.attachLimitHint": "最多 4 个文件且合计不超过 512 KiB，发送前由主进程复核 SHA-256 版本。",
    "delivery.calendar.writeButton": "写入系统日历",
    "delivery.calendar.writeTitle": "审阅写入 macOS 日历",
    "delivery.calendar.writeBadge": "支持写入 macOS 日历",
    "delivery.plugin.createTask": "创建飞书任务",
    "delivery.plugin.sendGroup": "发送群消息",
  },
  "en-US": {
    "common.confirm": "Confirm",
    "common.cancel": "Cancel",
    "common.stop": "Stop",
    "budget.unavailable": "Budget data unavailable",
    "budget.period.daily": "Today: ",
    "budget.period.monthly": "Last 30 days: ",
    "budget.noneReported": "no reported USD usage",
    "budget.underMinUsd": "reported < $0.0001",
    "budget.reportedUsd": "reported {formattedUsd}",
    "budget.unverifiedAlso": ", plus {count} unpriced turns",
    "budget.unverifiedOnly": ", {count} unpriced turns",
    "budget.dailyLimitReached": "Daily budget limit reached",
    "budget.monthlyLimitReached": "30-day budget limit reached",
    "budget.pausedBackgroundSuffix": "; background Loom calls and schedules are paused.",
    "budget.periodStopSuffix": ".",
    "budget.loomGapNotice":
      "{period}includes Loom turns without USD pricing; remaining budget is unknown. Auto-updates are paused (manual refresh remains available).",
    "budget.allowUnpricedAction": "Allow auto-updates for unpriced models",
    "loom.scopeSettings": "Loom Settings",
    "loom.scopeLabel": "Scope",
    "loom.refresh": "Refresh Loom",
    "loom.search.open": "Find in timeline (⌘F)",
    "loom.search.placeholder": "Search past turns, cards, and table values…",
    "loom.search.allDomains": "All",
    "loom.search.work": "Work",
    "loom.search.personal": "Personal",
    "loom.search.deliverablesOnly": "Deliverables only",
    "loom.search.dateLabel": "Jump to date",
    "loom.search.today": "Today",
    "loom.search.clearDate": "Any date",
    "loom.search.indexing":
      "Building history index in batches ({indexed} / {total} indexed); current results cover indexed entries only.",
    "loom.search.empty": "No matching visible records",
    "loom.search.revoked": "This record's source permission was revoked or cleared and has been removed.",
    "loom.search.viewingHistory": "Viewing history",
    "loom.search.returnOrigin": "Return to previous position",
    "loom.search.returnLatest": "Jump to latest",
    "loom.search.returnLatestWithCount": "{count} new messages · Jump to latest",
    "loom.search.close": "Close search",
    "quote.ask": "Quote & ask",
    "quote.more": "More actions",
    "quote.saveTodo": "Save as to-do",
    "quote.saveLoomi": "Save to Loomi",
    "quote.workDomain": "Work",
    "quote.personalDomain": "Personal",
    "quote.remove": "Remove quote",
    "quote.invalid":
      "The quoted source has changed or its permission was revoked. Re-select or remove it to continue.",
    "quote.crossMessageNarrow":
      "Cross-message selection could not be reliably located. Please narrow your selection.",
    "export.turn": "Export turn",
    "export.brief": "Export brief",
    "export.compile": "Compiled export",
    "export.unsentDraft": "Unsent",
    "template.sectionTitle": "Prompt Templates",
    "template.add": "New template",
    "template.save": "Save template",
    "template.delete": "Delete",
    "template.edit": "Edit",
    "template.restoreDefaults": "Restore defaults",
    "template.triggerLabel": "Trigger (without /)",
    "template.titleLabel": "Title",
    "template.descLabel": "Description",
    "template.bodyLabel": "Template body",
    "template.sourcePersonal": "Personal template",
    "template.sourceConflict": "Personal template · Name conflict",
    "template.conflictBadge": "Name conflict",
    "webSearch.toggleLabel": "Allow web search",
    "webSearch.offNotice":
      "Web search is off for this turn. Your prompt is still sent to the selected model.",
    "webSearch.modePerCall": "Confirm each query",
    "webSearch.modeSession": "Allow this session",
    "webSearch.revokeSession": "Revoke session grant",
    "webSearch.previewable": "Queries previewable",
    "webSearch.vendorGenerated": "Queries generated by model vendor",
    "webSearch.unverifiedTitle": "Unable to verify online",
    "webSearch.settingsTitle": "Public Web Search Services",
    "webSearch.testButton": "Test search",
    "webSearch.scheduledPermission": "Allow web search",
    "modelRetry.menuLabel": "Retry with another model",
    "modelRetry.newBranch": "Answer in new branch",
    "modelRetry.newBranchRecommended": "Answer in new branch (Recommended)",
    "modelRetry.inPlace": "Retry in current session",
    "modelRetry.returnOrigin": "Back to original prompt",
    "modelRetry.viewBranch": "View branched reply",
    "modelRetry.confirmTitle": "Confirm model switch retry",
    "connector.mail.browserLogin": "Sign in with browser",
    "connector.mail.relogin": "Sign in again",
    "connector.mail.revokeOAuth": "Revoke OAuth",
    "connector.mail.oauthLoggingIn": "Waiting for browser authorization…",
    "connector.mail.oauthReadOnlyBadge": "Signed in (Read-only)",
    "connector.mail.oauthLoggedInBadge": "Signed in",
    "connector.mail.oauthNeedsReauthBadge": "Needs sign-in",
    "connector.mail.capInbox": "Inbox",
    "connector.mail.capSent": "Sent",
    "connector.mail.capSmtp": "SMTP ready",
    "connector.mail.capSmtpRestricted": "Read-only (SMTP restricted)",
    "connector.calendar.refreshMacList": "Refresh system calendars",
    "connector.calendar.writable": "Writable",
    "connector.calendar.readOnly": "Read-only",
    "connector.calendar.boundId": "ID bound",
    "connector.calendar.exportIcs": "Export .ics",
    "connector.calendar.exportingIcs": "Exporting…",
    "connector.groups.fetch": "Fetch groups",
    "connector.groups.refresh": "Refresh groups",
    "connector.groups.loadMore": "Load more",
    "connector.groups.manualAdd": "Add group ID",
    "connector.groups.save": "Save groups",
    "delivery.mail.ccLabel": "Cc",
    "delivery.mail.ccPlaceholder": "Enter Cc email (Bcc unsupported), press Enter",
    "delivery.mail.ccAdd": "Add Cc",
    "delivery.mail.ccHint":
      "Cc recipients are added manually only (no Bcc); verify every address before sending.",
    "delivery.mail.attachLabel": "Attach authorized space files",
    "delivery.mail.attachLimitHint":
      "Up to 4 files totaling 512 KiB; SHA-256 is re-verified by host before sending.",
    "delivery.calendar.writeButton": "Write to system calendar",
    "delivery.calendar.writeTitle": "Review macOS calendar write",
    "delivery.calendar.writeBadge": "Writable macOS calendar",
    "delivery.plugin.createTask": "Create Feishu task",
    "delivery.plugin.sendGroup": "Send group message",
  },
} as const;

export type I18nKey = keyof (typeof VELOOM_MESSAGES)["zh-CN"];

type LocaleListener = (locale: VeloomLocale) => void;

let activeLocale: VeloomLocale = "zh-CN";
const localeListeners = new Set<LocaleListener>();

export function isSupportedVeloomLocale(raw: unknown): raw is VeloomLocale {
  return raw === "zh-CN" || raw === "en-US";
}

export function getActiveLocale(): VeloomLocale {
  return activeLocale;
}

export function setActiveLocale(next: VeloomLocale): void {
  if (!isSupportedVeloomLocale(next) || next === activeLocale) return;
  activeLocale = next;
  for (const listener of localeListeners) {
    listener(activeLocale);
  }
}

export function subscribeLocale(listener: LocaleListener): () => void {
  localeListeners.add(listener);
  return () => {
    localeListeners.delete(listener);
  };
}

export function t(
  key: I18nKey,
  params?: Record<string, string | number>,
  localeOverride?: VeloomLocale
): string {
  const locale = localeOverride ?? activeLocale;
  const table = VELOOM_MESSAGES[locale] ?? VELOOM_MESSAGES["zh-CN"];
  let template: string = table[key] ?? VELOOM_MESSAGES["zh-CN"][key] ?? key;
  if (!params) return template;
  for (const [paramKey, rawVal] of Object.entries(params)) {
    template = template.replaceAll(`{${paramKey}}`, String(rawVal));
  }
  return template;
}
