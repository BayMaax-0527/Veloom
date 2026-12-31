export const EN_LOOMI_TODO = {
  // Common / shared across LoomiTodo bucket
  "lt.common.work": "Work",
  "lt.common.personal": "Personal",
  "lt.common.loading": "Loading",
  "lt.common.sensitiveInfo": "Sensitive info",
  "lt.common.maybeSensitive": "May contain sensitive info",
  "lt.common.maybeSensitiveCheck": "May contain sensitive info — verify outbound scope",
  "lt.common.listSep": ", ",
  "lt.common.engineDefaultModel": "Engine default model",
  "lt.common.checkOutboundScope": "Verify outbound scope",
  "lt.common.applyRedaction": "Apply redaction",
  "lt.common.previewRedaction": "Preview redaction",

  // CoreSettingsScope
  "lt.scope.domainAria": "Domain for {label}",

  // CoreSettingsSources
  "lt.sources.workspaceTitle": "Workspaces",
  "lt.sources.workspaceHint":
    "Reads Markdown, plain text, and spreadsheet text. Skips symlinks, hidden folders, and backups.",
  "lt.sources.workspaceEmpty": "No workspaces available yet. Open a folder in Space first.",
  "lt.sources.readOfficeAria": "Read Office and PDF text for {name}",
  "lt.sources.readOfficeLabel": "Also read Word, Excel, PPT, and PDF text",
  "lt.sources.readOfficeHint":
    "Extracts readable text only. Images, formulas, and complex layouts may be incomplete.",
  "lt.sources.mailTitle": "Mail",
  "lt.sources.mailHint": "Reads Inbox and Sent only. Attachments are ignored; read status is never modified.",
  "lt.sources.mailEmpty": "Add mail accounts in Plugin Mail settings.",
  "lt.sources.captureTitle": "{loomiName} Notes",
  "lt.sources.captureLabel": "Work & personal quick notes",
  "lt.sources.captureScopeAria": "{loomiName} notes reading scope",
  "lt.sources.captureTextOnly": "Text only",
  "lt.sources.captureLocal": "Extract attachment text locally",
  "lt.sources.captureVision": "Allow model vision when needed",
  "lt.sources.captureBackfillHint":
    "Unprocessed quick notes older than 30 days are indexed in batches with their original timestamps.",
  "lt.sources.captureAttachHintVision":
    "Quick notes and extracted attachment text are sent to the selected model. When local extraction is unclear, images or scanned pages may be sent to this source's screening model.",
  "lt.sources.captureAttachHintLocal":
    "Quick notes and extracted attachment text are sent to the selected model. Original images and scanned pages stay on this device.",
  "lt.sources.calendarTitle": "Calendars",
  "lt.sources.calendarKindMacos": "System Calendar",
  "lt.sources.calendarKindIcs": "ICS File",
  "lt.sources.calendarKindSub": "Subscribed Calendar",
  "lt.sources.calendarHint":
    "Reads events from the past 30 days and next 7 days. Busy-only time blocks stay on this device.",
  "lt.sources.calendarEmpty":
    "Add ICS files, subscriptions, or authorized system calendars in Plugin Calendar settings.",
  "lt.sources.calendarModeAria": "Reading mode for {name}",
  "lt.sources.calendarModeBusy": "Check availability locally only",
  "lt.sources.calendarModeDetail": "Send event details to model",
  "lt.sources.calendarPersonalWarn":
    "Titles, locations, and descriptions from this personal calendar will be sent to the selected model.",
  "lt.sources.calendarMacosNote":
    "System calendars require read permission, and the full name must match a single calendar.",
  "lt.sources.chatTitle": "Chats",
  "lt.sources.chatHint":
    "Only lists chats with {loomiName} reference enabled. Reads your prompts only, excluding model replies and attachments.",
  "lt.sources.autoProjectChats": "Auto-include chats from authorized projects",
  "lt.sources.autoProjectChatsDesc":
    "Existing and new chats with {loomiName} reference in authorized projects are included automatically using the project's domain",
  "lt.sources.searchChatAria": "Search chats",
  "lt.sources.searchChatPlaceholder": "Filter by chat or workspace name",
  "lt.sources.noMatchingChats": "No matching chats.",
  "lt.sources.noEligibleChats": "No eligible chats right now.",
  "lt.sources.untitledChat": "Untitled chat",
  "lt.sources.autoIncludedWithProject": "{name} · Auto-included with project",
  "lt.sources.pluginInstanceChanged": "Plugin instance changed. Reopen Settings to verify.",
  "lt.sources.duplicateToolVersion":
    "Multiple tool versions detected for the same account. Please inspect again.",
  "lt.sources.noReadOnlyTools": "No read-only tools available. Check plugin settings and sign-in status.",
  "lt.sources.inspectFailed": "Failed to inspect this connection",
  "lt.sources.unverifiedGrant": "Could not verify in this check; can still be removed",
  "lt.sources.supportsEvents": " · Supports change checks",
  "lt.sources.inspectConnectorAria": "Inspect accounts and tools for {title}",
  "lt.sources.inspecting": "Inspecting…",
  "lt.sources.reinspect": "Inspect again",
  "lt.sources.inspectAccountsTools": "Inspect accounts & tools",
  "lt.sources.existingGrantRemovable": "Existing grants can still be removed.",
  "lt.sources.toolRevisionChanged": "Tool version changed. Revoke access, inspect again, and re-authorize.",
  "lt.sources.effectMarkRead": "Allow this tool to mark messages as read (may send read receipts)",
  "lt.sources.effectLeaveTrace": "Allow this tool to leave access records visible to others",
  "lt.sources.authorizeAccountAllAria": "Authorize all read-only capabilities for {account}",
  "lt.sources.accountEnabledCount": "{enabled}/{total} read-only capabilities enabled",
  "lt.sources.accountEnableAllCount": "Enable all {count} read-only capabilities",
  "lt.sources.viewToolDetails": "View {count} tool details",
  "lt.sources.pluginsTitle": "Plugins & MCP",
  "lt.sources.pluginsHint":
    "Connects only when you click Inspect. Authorize per account and tool before reading.",
  "lt.sources.pluginsEmpty": "No read-only CLI or MCP connectors available.",

  // CoreSettingsModels
  "lt.models.prefixScreen": "Loomi screening",
  "lt.models.prefixOrganize": "Background Loomi organizing",
  "lt.models.prefixPrivacy": "Loomi privacy",
  "lt.models.followOrganize": "Follow organizing model",
  "lt.models.followDefaultChat": "Follow default chat model",
  "lt.models.followGlobalPrivacy": "Inherit global privacy model",
  "lt.models.thoughtLevelValue": "Reasoning effort: {level}",
  "lt.models.defaultThoughtLevel": "Default reasoning effort",
  "lt.models.screenTitle": "Screening Model",
  "lt.models.organizeTitle": "Organizing Model",
  "lt.models.privacyTitle": "Privacy Model",
  "lt.models.screenDesc": "Extracts facts from large volumes of material. A lower-cost model is recommended.",
  "lt.models.organizeDesc": "Connects insights across sources, reasons over them, and drafts replies.",
  "lt.models.privacyDesc":
    "Used for local-only sources and sensitive content when Privacy Mode is on; leave empty to inherit the global privacy model.",
  "lt.models.privacyModeOffNotice": "Global Privacy Mode is off; regular models are used for all sources.",
  "lt.models.currentConfig": "Configured",
  "lt.models.currentUsing": "Active",
  "lt.models.engineUnavailable":
    "Selected engine is unavailable; Veloom will not switch models automatically.",
  "lt.models.deferredNotice": "Model-based organizing is paused. Choose an engine first.",
  "lt.models.noDefaultEngine":
    "Choose an organizing engine directly, or set a default engine under Chat & Execution.",
  "lt.models.noSourcesUsingScreen": "No sources currently use this screening setup.",
  "lt.models.loadModelsFailed": "Unable to load model list. Keeping your previous selection.",
  "lt.models.engineAria": "{prefix} engine",
  "lt.models.deferOption": "Configure later · Pause organizing",
  "lt.models.providerUnavailable": "{provider} · Unavailable",
  "lt.models.providerOption": "{label} ({vendor})",
  "lt.models.directApi": "Direct API",
  "lt.models.needsKey": "API key required",
  "lt.models.needsLogin": "Sign in required",
  "lt.models.notReady": "Not ready",
  "lt.models.modelAria": "{prefix} model",
  "lt.models.loadingModels": "Loading models…",
  "lt.models.useEngineDefault": "Use engine default model",
  "lt.models.notInList": "Not in list",
  "lt.models.thoughtAria": "{prefix} reasoning effort",
  "lt.models.thoughtDefault": "Reasoning effort · Default",
  "lt.models.thoughtOption": "Reasoning effort · {name}",
  "lt.models.saveFailed": "Failed to save Loomi model selection",

  // CoreOverview
  "lt.priority.critical": "Urgent",
  "lt.priority.high": "Important",
  "lt.overview.verifiedMultiple": "{count} deliveries verified",
  "lt.overview.verifiedPatch": "File edits verified",
  "lt.overview.verifiedMail": "Reply verified in Sent mail",
  "lt.overview.lastUpdateJudgment": "Judgment from last update",
  "lt.overview.preDeliveryJudgment": "Pre-delivery judgment",
  "lt.overview.viewJudgment": "View judgment",
  "lt.overview.stalePreviewNeedRecheck": "Previous preview is outdated and needs re-verification",
  "lt.overview.stageS0": "Checking sources",
  "lt.overview.stageS1": "Analyzing new material",
  "lt.overview.stageS2": "Checking progress",
  "lt.overview.stageS3": "Synthesizing results",
  "lt.overview.stageS4": "Saving progress",
  "lt.overview.elapsedMinSec": "{mins}m {sec}s",
  "lt.overview.elapsedSec": "{sec}s",
  "lt.overview.modelFallback": "model",
  "lt.overview.concurrentModels": "{count} concurrent models",
  "lt.overview.callsDone": "{count} done",
  "lt.overview.waited": "waited {elapsed}",
  "lt.overview.callingModel": "{stage} · Calling {model}",
  "lt.overview.callingModelWithMeta": "{stage} · Calling {model} ({meta})",
  "lt.overview.checkingSources": "Checking sources…",
  "lt.overview.stageCallsDone": "{stage} · {count} model calls completed",
  "lt.overview.cancelled": "Stopped; completed work kept",
  "lt.overview.failed": "Update could not be completed",
  "lt.overview.interrupted": "Last update was interrupted; ready to resume",
  "lt.overview.partial": "Update incomplete; ready to continue",
  "lt.overview.completedNoChange": "Checked — no changes requiring re-evaluation",
  "lt.overview.completed": "Update complete",
  "lt.overview.pendingSourceChanged": "Evidence changed; re-verification needed",
  "lt.overview.pendingOldPreview": "Previous preview outdated",
  "lt.overview.pendingJudgment": "Judgment incomplete",
  "lt.overview.pendingPreview": "Preview incomplete",
  "lt.overview.unreadPending": "{labels} not read yet",
  "lt.overview.unreadPendingMany": "{labels} ({count} sources) not read yet",
  "lt.overview.unreadPartial": "{labels} partially read",
  "lt.overview.unreadPartialMany": "{labels} ({count} sources) partially read",
  "lt.overview.blocksRemaining": "{count} blocks unindexed",
  "lt.overview.pendingMatters": "{count} matters pending review or retry",
  "lt.overview.pendingJudgments": "{count} judgments pending review or retry",
  "lt.overview.warningSep": "; ",

  // CoreRedaction
  "lt.redaction.keepOriginal": "Keep original",
  "lt.redaction.localPreviewAria": "Local redaction preview",
  "lt.redaction.hint":
    "Masks flagged items only; still check for other sensitive info. The original stays in history.",
  "lt.redaction.checkFileShare": "May contain sensitive info — verify file sharing scope",
  "lt.redaction.confirmRecipient": "Please confirm whether recipient {recipient} needs to see this content.",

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
  "lt.mem.drawerBtn": "Loomi Memory Drawer",
  "lt.mem.drawerTitle": "{loomiName} Memory Drawer",
  "lt.mem.drawerSubtitle":
    "Inspect, correct with a principal lock, withdraw, unbind aliases, or unmute items transparently.",
  "lt.mem.domainWork": "Work",
  "lt.mem.domainPersonal": "Personal",
  "lt.mem.domainGroupAria": "Memory domain",
  "lt.mem.editAreaAria": "Correction text",
  "lt.mem.tabRules": "Rules & Preferences",
  "lt.mem.tabFacts": "Key Facts",
  "lt.mem.tabAliases": "Entity Aliases",
  "lt.mem.tabMuted": "Muted & Quiet",
  "lt.mem.ownerLocked": "Principal Lock",
  "lt.mem.inferredBadge": "Inferred",
  "lt.mem.evidenceCount": "{count} edits verified",
  "lt.mem.effectiveAt": "Effective {time}",
  "lt.mem.scopeLabel": "Scope: {scope}",
  "lt.mem.editAction": "Correct",
  "lt.mem.saveAction": "Save Correction",
  "lt.mem.cancelAction": "Cancel",
  "lt.mem.withdrawAction": "Withdraw",
  "lt.mem.stopPrefAction": "Stop Using",
  "lt.mem.unbindAction": "Unbind",
  "lt.mem.rebindAction": "Restore",
  "lt.mem.unmuteAction": "Unmute",
  "lt.mem.restoreNotifyAction": "Restore Alerts",
  "lt.mem.emptyRules": "No hard constraints, preferences, or style notes yet.",
  "lt.mem.emptyFacts": "No settled key facts yet.",
  "lt.mem.emptyAliases": "No merged cross-channel entity aliases yet.",
  "lt.mem.emptyMuted": "No muted matters or downgraded topics.",
  "lt.mem.unboundHeading": "Manually Unbound Alias Pairs",
  "lt.mem.mutedWorksHeading": "Muted Matters",
  "lt.mem.downgradedHeading": "Downgraded Topics",
  "lt.mem.loading": "Loading memory…",
  "lt.brief.btn": "30s Pre-Meeting Brief",
  "lt.brief.title": "30-Second People & Meeting Brief",
  "lt.brief.subtitle":
    "On-demand summary of open to-dos, commitments, and recent originals for this person or meeting.",
  "lt.brief.searchPlaceholder": "Enter a person name, email, or topic and press Enter…",
  "lt.brief.searchAria": "Search person or meeting keywords",
  "lt.brief.searchAction": "Preview",
  "lt.brief.upcomingBanner": "Starting Soon · {title}",
  "lt.brief.upcomingAction": "30s Brief",
  "lt.brief.attendees": "Attendees: {list}",
  "lt.brief.openTodos": "Open To-Dos",
  "lt.brief.awaitingOthers": "Awaiting Others / Commitments",
  "lt.brief.ownCommitments": "Your Commitments & Decisions",
  "lt.brief.recentOriginals": "Recent Key Originals",
  "lt.brief.constraints": "Applicable Constraints & Style",
  "lt.brief.emptySection": "No matching records",
  "lt.brief.loading": "Projecting brief…",
  "lt.brief.emptyPrompt":
    "Pick an upcoming meeting or search any person/email for an instant read-only brief.",
  "lt.palette.memoryKw": "memory drawer rules preferences facts aliases muted {loomiName}",
  "lt.palette.briefKw": "pre-meeting brief 30s people person attendees calendar",
  "lt.style.addBtn": "Add Writing / Reporting Style",
  "lt.style.scopePlaceholder": "Target person or context (leave empty for global)",
  "lt.style.scopeAria": "Style target or context",
  "lt.style.categoryAria": "Style category",
  "lt.style.textPlaceholder": "e.g., Lead executive updates with 3 bullet takeaways before details",
  "lt.style.textAria": "Style rule content",
  "lt.style.saveBtn": "Save Style",
  "lt.style.catTone": "Tone",
  "lt.style.catSalutation": "Salutation",
  "lt.style.catStructure": "Structure",
  "lt.style.catReporting": "Reporting",
} as const;
