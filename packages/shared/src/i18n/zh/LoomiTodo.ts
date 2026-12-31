export const ZH_LOOMI_TODO = {
  // Common / shared across LoomiTodo bucket
  "lt.common.work": "工作",
  "lt.common.personal": "个人",
  "lt.common.loading": "读取中",
  "lt.common.sensitiveInfo": "敏感信息",
  "lt.common.maybeSensitive": "可能含敏感信息",
  "lt.common.maybeSensitiveCheck": "可能含敏感信息，请核对外发范围",
  "lt.common.listSep": "、",
  "lt.common.engineDefaultModel": "引擎默认模型",
  "lt.common.checkOutboundScope": "请核对外发范围",
  "lt.common.applyRedaction": "采用遮盖建议",
  "lt.common.previewRedaction": "预览遮盖建议",

  // CoreSettingsScope
  "lt.scope.domainAria": "{label}归属",

  // CoreSettingsSources
  "lt.sources.workspaceTitle": "工作区",
  "lt.sources.workspaceHint": "读取 Markdown、纯文本和表格文本。跳过链接、隐藏目录和备份。",
  "lt.sources.workspaceEmpty": "还没有可选的工作区，请先在空间中打开一个文件夹。",
  "lt.sources.readOfficeAria": "{name}读取 Office 和 PDF 正文",
  "lt.sources.readOfficeLabel": "也读取 Word、Excel、PPT 和 PDF 正文",
  "lt.sources.readOfficeHint": "仅提取可读文字。图片、公式和复杂版式可能不完整。",
  "lt.sources.mailTitle": "邮箱",
  "lt.sources.mailHint": "只读收件箱和已发送。邮件可能包含附件，仅归纳正文，不改变已读状态。",
  "lt.sources.mailEmpty": "可在插件的邮箱设置里添加账户。",
  "lt.sources.captureTitle": "{loomiName} 记录",
  "lt.sources.captureLabel": "工作和个人速记",
  "lt.sources.captureScopeAria": "{loomiName} 记录读取范围",
  "lt.sources.captureTextOnly": "仅文字",
  "lt.sources.captureLocal": "本机提取附件文字",
  "lt.sources.captureVision": "必要时允许模型识图",
  "lt.sources.captureBackfillHint": "超过 30 天的未归纳速记会分批补入记忆，保留记录原时间。",
  "lt.sources.captureAttachHintVision":
    "速记和附件提取的文字会交给所选模型归纳。本机读不清时，允许将图片或扫描页发送给该来源的初筛模型。",
  "lt.sources.captureAttachHintLocal": "速记和附件提取的文字会交给所选模型归纳。原图和扫描页仅在本机读取。",
  "lt.sources.calendarTitle": "日历",
  "lt.sources.calendarKindMacos": "系统日历",
  "lt.sources.calendarKindIcs": "日历文件",
  "lt.sources.calendarKindSub": "订阅日历",
  "lt.sources.calendarHint": "查看最近 30 天和未来 7 天的日程。仅比对忙闲时，时段留在本机。",
  "lt.sources.calendarEmpty": "可在插件的日历设置中添加文件、订阅或已授权的系统日历。",
  "lt.sources.calendarModeAria": "{name}读取方式",
  "lt.sources.calendarModeBusy": "只在本机比对忙闲",
  "lt.sources.calendarModeDetail": "交给模型整理详情",
  "lt.sources.calendarPersonalWarn": "此个人日历的标题、地点和描述等内容会交给所选模型。",
  "lt.sources.calendarMacosNote": "系统日历须已有读取权限，且完整名称仅对应一本日历。",
  "lt.sources.chatTitle": "对话",
  "lt.sources.chatHint": "仅列出开启了 {loomiName} 引用的对话。只读取你输入的文字，排除模型回复和附件。",
  "lt.sources.autoProjectChats": "自动纳入已授权项目的对话",
  "lt.sources.autoProjectChatsDesc": "已授权项目内开启 {loomiName} 引用的新旧对话自动生效，沿用项目归属",
  "lt.sources.searchChatAria": "查找对话",
  "lt.sources.searchChatPlaceholder": "按对话或工作区名称查找",
  "lt.sources.noMatchingChats": "没有匹配的对话。",
  "lt.sources.noEligibleChats": "当前没有符合条件的对话。",
  "lt.sources.untitledChat": "未命名对话",
  "lt.sources.autoIncludedWithProject": "{name} · 已跟随项目自动纳入",
  "lt.sources.pluginInstanceChanged": "插件实例已变化，请重新打开设置核对。",
  "lt.sources.duplicateToolVersion": "同一账户的工具版本不唯一，请重新检查。",
  "lt.sources.noReadOnlyTools": "没有可用的只读工具，请核对插件设置和登录状态。",
  "lt.sources.inspectFailed": "未能检查这项连接",
  "lt.sources.unverifiedGrant": "本次未能核实，仍可移除",
  "lt.sources.supportsEvents": " · 支持变化检查",
  "lt.sources.inspectConnectorAria": "检查 {title} 的账户与工具",
  "lt.sources.inspecting": "检查中…",
  "lt.sources.reinspect": "重新检查",
  "lt.sources.inspectAccountsTools": "检查账户与工具",
  "lt.sources.existingGrantRemovable": "已有授权仍可移除。",
  "lt.sources.toolRevisionChanged": "工具版本已变化，请撤销授权，重新检查后再授权。",
  "lt.sources.effectMarkRead": "允许此工具将消息标为已读，可能发出已读回执",
  "lt.sources.effectLeaveTrace": "允许此工具留下他人可能看见的访问记录",
  "lt.sources.authorizeAccountAllAria": "授权账户 {account} 的全部只读能力",
  "lt.sources.accountEnabledCount": "已启用 {enabled}/{total} 项只读能力",
  "lt.sources.accountEnableAllCount": "一键启用 {count} 项只读能力",
  "lt.sources.viewToolDetails": "查看 {count} 项工具明细",
  "lt.sources.pluginsTitle": "插件和 MCP",
  "lt.sources.pluginsHint": "点击检查后才会连接插件。按账户和工具授权，确认后才允许读取。",
  "lt.sources.pluginsEmpty": "没有可选的 CLI 或 MCP 只读连接。",

  // CoreSettingsModels
  "lt.models.prefixScreen": "Loomi 初筛",
  "lt.models.prefixOrganize": "后台 Loomi 整理",
  "lt.models.prefixPrivacy": "Loomi 隐私信息",
  "lt.models.followOrganize": "跟随整理模型",
  "lt.models.followDefaultChat": "跟随默认对话模型",
  "lt.models.followGlobalPrivacy": "继承全局隐私信息模型",
  "lt.models.thoughtLevelValue": "思考强度 {level}",
  "lt.models.defaultThoughtLevel": "默认思考强度",
  "lt.models.screenTitle": "初筛模型",
  "lt.models.organizeTitle": "整理模型",
  "lt.models.privacyTitle": "隐私信息模型",
  "lt.models.screenDesc": "从大量材料中提取事实，建议选用成本较低的模型。",
  "lt.models.organizeDesc": "关联不同来源的信息，推理并起草回复。",
  "lt.models.privacyDesc":
    "处理仅本机来源与敏感内容时优先使用；留空则继承「对话与执行」中的全局隐私信息模型。",
  "lt.models.privacyModeOffNotice": "全局隐私模式已关闭，当前全部使用常规模型。",
  "lt.models.currentConfig": "当前配置",
  "lt.models.currentUsing": "当前使用",
  "lt.models.engineUnavailable": "所选引擎不可用，不会自动换用其他模型。",
  "lt.models.deferredNotice": "已暂停依赖模型的整理，请先选择引擎。",
  "lt.models.noDefaultEngine": "请直接选择整理引擎，或先在「对话与执行」指定默认引擎。",
  "lt.models.noSourcesUsingScreen": "暂无来源使用此初筛设置。",
  "lt.models.loadModelsFailed": "无法读取模型列表，已保留原有选择。",
  "lt.models.engineAria": "{prefix}引擎",
  "lt.models.deferOption": "稍后配置 · 暂停整理",
  "lt.models.providerUnavailable": "{provider} · 不可用",
  "lt.models.providerOption": "{label}（{vendor}）",
  "lt.models.directApi": "直连 API",
  "lt.models.needsKey": "待补密钥",
  "lt.models.needsLogin": "待登录",
  "lt.models.notReady": "未就绪",
  "lt.models.modelAria": "{prefix}模型",
  "lt.models.loadingModels": "读取模型中…",
  "lt.models.useEngineDefault": "使用该引擎默认模型",
  "lt.models.notInList": "未在列表中",
  "lt.models.thoughtAria": "{prefix}思考强度",
  "lt.models.thoughtDefault": "思考强度 · 跟随默认设置",
  "lt.models.thoughtOption": "思考强度 · {name}",
  "lt.models.saveFailed": "未能保存 Loomi 模型选择",

  // CoreOverview
  "lt.priority.critical": "紧急",
  "lt.priority.high": "重要",
  "lt.overview.verifiedMultiple": "{count} 项签发结果已核验",
  "lt.overview.verifiedPatch": "文件修改已核验",
  "lt.overview.verifiedMail": "已在已发送邮件中核验回复",
  "lt.overview.lastUpdateJudgment": "上次更新时的判断",
  "lt.overview.preDeliveryJudgment": "签发前判断",
  "lt.overview.viewJudgment": "查看判断",
  "lt.overview.stalePreviewNeedRecheck": "旧预览已失效，需重新核实",
  "lt.overview.stageS0": "核对来源",
  "lt.overview.stageS1": "理解新增资料",
  "lt.overview.stageS2": "核对工作进展",
  "lt.overview.stageS3": "整理结果",
  "lt.overview.stageS4": "保存进度",
  "lt.overview.elapsedMinSec": "{mins} 分 {sec} 秒",
  "lt.overview.elapsedSec": "{sec} 秒",
  "lt.overview.modelFallback": "模型",
  "lt.overview.concurrentModels": "{count} 个并发模型",
  "lt.overview.callsDone": "已完成 {count} 次",
  "lt.overview.waited": "已等待 {elapsed}",
  "lt.overview.callingModel": "{stage} · 正在调用 {model}",
  "lt.overview.callingModelWithMeta": "{stage} · 正在调用 {model}（{meta}）",
  "lt.overview.checkingSources": "正在核对来源…",
  "lt.overview.stageCallsDone": "{stage} · 已完成 {count} 次模型调用",
  "lt.overview.cancelled": "已停止，保留已完成部分",
  "lt.overview.failed": "未能完成本次更新",
  "lt.overview.interrupted": "上次更新中断，可以继续",
  "lt.overview.partial": "本次更新未完成，可继续更新",
  "lt.overview.completedNoChange": "已检查，没有需要重新判断的变化",
  "lt.overview.completed": "更新完成",
  "lt.overview.pendingSourceChanged": "依据已变，待重新核实",
  "lt.overview.pendingOldPreview": "旧预览已失效",
  "lt.overview.pendingJudgment": "判断尚未完成",
  "lt.overview.pendingPreview": "预览尚未完成",
  "lt.overview.unreadPending": "{labels}尚未读取",
  "lt.overview.unreadPendingMany": "{labels}等 {count} 处尚未读取",
  "lt.overview.unreadPartial": "{labels}未完整读取",
  "lt.overview.unreadPartialMany": "{labels}等 {count} 处未完整读取",
  "lt.overview.blocksRemaining": "{count} 段未归纳",
  "lt.overview.pendingMatters": "{count} 个事项待核实或重试",
  "lt.overview.pendingJudgments": "{count} 项判断待核实或重试",
  "lt.overview.warningSep": "，",

  // CoreRedaction
  "lt.redaction.keepOriginal": "保留原稿",
  "lt.redaction.localPreviewAria": "本地遮盖预览",
  "lt.redaction.hint": "仅遮盖标出的内容，仍需检查其他敏感信息。采用后原稿保留在历史中。",
  "lt.redaction.checkFileShare": "可能含敏感信息，请核对文件共享范围",
  "lt.redaction.confirmRecipient": "请确认收件人 {recipient} 是否需要了解这些内容。",

  // CoreToolbar

  // LoomCatalog & LoomCatalogViews

  // LoomCoverageCard

  // LoomLibraryObservations

  // LoomLibraryReader

  // LoomLibraryStars

  // TodoReviewHubHelpers

  // TodoCatalogControls

  // TodoCatalogRow

  // TodoCatalogList

  // TodoDeliveriesPanel

  // TodoDuePicker

  // TodoManuscripts

  // TodoReviewHubPanels

  // TodoReviewHubView

  // TodoSidebar

  // TodoUserDetailEditor

  // Loomi Memory Drawer & Pre-Meeting Brief
  "lt.mem.drawerBtn": "Loomi 记忆抽屉",
  "lt.mem.drawerTitle": "{loomiName} 记忆抽屉",
  "lt.mem.drawerSubtitle": "透明查看并随时纠偏、撤回、解绑或取消静音，修改将写入本人纠偏锁。",
  "lt.mem.domainWork": "工作",
  "lt.mem.domainPersonal": "个人",
  "lt.mem.tabRules": "硬约束与偏好",
  "lt.mem.tabFacts": "关键事实",
  "lt.mem.tabAliases": "人物别名",
  "lt.mem.tabMuted": "已静音与降噪",
  "lt.mem.ownerLocked": "本人纠偏锁",
  "lt.mem.inferredBadge": "自动提炼",
  "lt.mem.evidenceCount": "{count} 次修订印证",
  "lt.mem.effectiveAt": "生效 {time}",
  "lt.mem.scopeLabel": "适用：{scope}",
  "lt.mem.editAction": "纠偏",
  "lt.mem.saveAction": "保存纠偏",
  "lt.mem.cancelAction": "取消",
  "lt.mem.withdrawAction": "撤回",
  "lt.mem.stopPrefAction": "停止采用",
  "lt.mem.unbindAction": "解除合并",
  "lt.mem.rebindAction": "恢复合并",
  "lt.mem.unmuteAction": "取消静音",
  "lt.mem.restoreNotifyAction": "恢复提醒",
  "lt.mem.emptyRules": "暂无硬约束、偏好或风格条。",
  "lt.mem.emptyFacts": "暂无已沉淀关键事实。",
  "lt.mem.emptyAliases": "暂无已合并的跨渠道人物别名。",
  "lt.mem.emptyMuted": "暂无已静音事项或降噪静音主题。",
  "lt.mem.unboundHeading": "已手动解除的别名对",
  "lt.mem.mutedWorksHeading": "已静音事项",
  "lt.mem.downgradedHeading": "已降噪静音主题",
  "lt.mem.loading": "正在读取记忆…",
  "lt.brief.btn": "会前 30 秒速览",
  "lt.brief.title": "会前 30 秒人物与事项速览",
  "lt.brief.subtitle": "纯按需实时投影（零持久缓存），复用已验证 1-Hop 人物别名图。",
  "lt.brief.searchPlaceholder": "输入人名、邮箱或事项关键词后回车…",
  "lt.brief.searchAction": "速览",
  "lt.brief.upcomingBanner": "即将开始 · {title}",
  "lt.brief.upcomingAction": "30 秒速览",
  "lt.brief.attendees": "参会人：{list}",
  "lt.brief.openTodos": "未结待办",
  "lt.brief.awaitingOthers": "对方承诺与等待",
  "lt.brief.ownCommitments": "我方承诺与关键决定",
  "lt.brief.recentOriginals": "最近关键原件",
  "lt.brief.constraints": "适用约束与风格偏好",
  "lt.brief.emptySection": "暂无相关记录",
  "lt.brief.loading": "正在实时投影速览…",
  "lt.brief.emptyPrompt": "选择临近会议或输入任意人物姓名/邮箱，立即生成 30 秒只读速览。",
  "lt.palette.memoryKw": "记忆 抽屉 偏好 风格 别名 静音 纠偏 memory drawer alias preference {loomiName}",
  "lt.palette.briefKw": "会前 速览 人物 会议 参会人 meeting brief people person 30s",
} as const;
