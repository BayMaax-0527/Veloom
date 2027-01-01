import type { VeloomApi } from "./BridgeTypes.js";

type ListenerPayload<T> = T extends (listener: (payload: infer P) => void) => unknown ? P : never;

/**
 * Single Source of Truth (SSOT) compile-time contract for all Main -> Renderer
 * push event channels, derived directly from `VeloomApi` listener signatures.
 */
export interface VeloomPushEventMap {
  "veloom:providers:cliInstallEvent": ListenerPayload<VeloomApi["providers"]["onCliInstallEvent"]>;
  "veloom:providers:cliAuthEvent": ListenerPayload<VeloomApi["providers"]["onCliAuthEvent"]>;
  "veloom:terminal:event": ListenerPayload<VeloomApi["terminal"]["onEvent"]>;
  "veloom:event": ListenerPayload<VeloomApi["chat"]["onEvent"]>;
  "veloom:loom2:updated": ListenerPayload<VeloomApi["loom2"]["onUpdated"]>;
  "veloom:core:progress": ListenerPayload<VeloomApi["loom2"]["onProgress"]>;
  "veloom:tray:navigate": ListenerPayload<VeloomApi["loom2"]["onTrayNavigate"]>;
  "veloom:speech:installProgress": ListenerPayload<VeloomApi["speech"]["onInstallProgress"]>;
  "veloom:speech:event": ListenerPayload<VeloomApi["speech"]["onSessionEvent"]>;
  "veloom:speech:fileTranscribeProgress": ListenerPayload<VeloomApi["speech"]["onFileTranscribeProgress"]>;
  "veloom:runtime:installProgress": ListenerPayload<VeloomApi["portableRuntime"]["onInstallProgress"]>;
  "veloom:browserBridge:state": ListenerPayload<VeloomApi["browserBridge"]["onStateChange"]>;
  "veloom:cua:monitor": ListenerPayload<VeloomApi["computerUse"]["onMonitorSnapshot"]>;
  "veloom:loomi:replicationChanged": ListenerPayload<VeloomApi["loomiPopup"]["onReplicationChanged"]>;
  "veloom:loomi:externalSelection": ListenerPayload<
    NonNullable<VeloomApi["loomiPopup"]["onExternalSelection"]>
  >;
  "veloom:settings:localeChanged": ListenerPayload<NonNullable<VeloomApi["settings"]["onLocaleChanged"]>>;
  "veloom:agent:inboxUpdated": ListenerPayload<VeloomApi["agent"]["onInboxUpdated"]>;
  "veloom:agent:recoveryUpdated": ListenerPayload<VeloomApi["agent"]["onRecoveryUpdated"]>;
  "veloom:agent:workflowUpdated": ListenerPayload<VeloomApi["agent"]["onWorkflowUpdated"]>;
  "veloom:agent:sessionStatusesUpdated": ListenerPayload<VeloomApi["agent"]["onSessionStatusesUpdated"]>;
  "veloom:agent:jobsUpdated": ListenerPayload<VeloomApi["agent"]["onJobsUpdated"]>;
  "veloom:agent:sidechatEvent": ListenerPayload<VeloomApi["agent"]["onSidechatEvent"]>;
  "veloom:agent:subagentsUpdated": ListenerPayload<VeloomApi["agent"]["onSubagentsUpdated"]>;
  "veloom:agent:teamBoardUpdated": ListenerPayload<VeloomApi["agent"]["onTeamBoardUpdated"]>;
  "veloom:agent:goalUpdated": ListenerPayload<VeloomApi["agent"]["onGoalUpdated"]>;
  "veloom:workbench:stateUpdated": ListenerPayload<NonNullable<VeloomApi["workbench"]>["onStateUpdated"]>;
  "veloom:workbench:dropTargetUpdated": ListenerPayload<
    NonNullable<VeloomApi["workbench"]>["onDropTargetUpdated"]
  >;
  "veloom:workbench:forwardedToMainChat": ListenerPayload<
    NonNullable<VeloomApi["workbench"]>["onForwardedToMainChat"]
  >;
  "veloom:workbench:windowCommand": ListenerPayload<
    NonNullable<NonNullable<VeloomApi["workbench"]>["onWindowCommand"]>
  >;
}

export type VeloomPushChannel = keyof VeloomPushEventMap;

type FnContract<TFn extends (...args: never[]) => unknown> = {
  args: Parameters<TFn>;
  result: Awaited<ReturnType<TFn>>;
};

/**
 * Single Source of Truth (SSOT) compile-time invoke contract map derived directly
 * from `VeloomApi` (`BridgeTypes.ts`). Bind main-process IPC handlers and Preload
 * bridges to these channel entries so signature drift fails `typecheck` immediately.
 */
export interface VeloomInvokeContractMap {
  "veloom:surface:app": FnContract<VeloomApi["surface"]["app"]>;
  "veloom:surface:promote": FnContract<VeloomApi["surface"]["promote"]>;
  "veloom:surface:sendMail": FnContract<VeloomApi["surface"]["sendMail"]>;
  "veloom:surface:createCalendarEvent": FnContract<VeloomApi["surface"]["createCalendarEvent"]>;
  "veloom:surface:state": FnContract<VeloomApi["surface"]["state"]>;
  // Providers
  "veloom:providers:list": FnContract<VeloomApi["providers"]["list"]>;
  "veloom:providers:getConfig": FnContract<VeloomApi["providers"]["getConfig"]>;
  "veloom:providers:listMentionContext": FnContract<VeloomApi["providers"]["listMentionContext"]>;
  "veloom:providers:testCli": FnContract<VeloomApi["providers"]["testCli"]>;
  "veloom:providers:getCliCatalog": FnContract<VeloomApi["providers"]["getCliCatalog"]>;
  "veloom:providers:installCli": FnContract<VeloomApi["providers"]["installCli"]>;
  "veloom:providers:startCliAuth": FnContract<VeloomApi["providers"]["startCliAuth"]>;
  "veloom:providers:sendCliAuthInput": FnContract<VeloomApi["providers"]["sendCliAuthInput"]>;
  "veloom:providers:resizeCliAuth": FnContract<VeloomApi["providers"]["resizeCliAuth"]>;
  "veloom:providers:cancelCliAuth": FnContract<VeloomApi["providers"]["cancelCliAuth"]>;
  "veloom:providers:listApiProfiles": FnContract<VeloomApi["providers"]["listApiProfiles"]>;
  "veloom:providers:upsertApiProfile": FnContract<VeloomApi["providers"]["upsertApiProfile"]>;
  "veloom:providers:securityStatus": FnContract<VeloomApi["providers"]["getSecurityStatus"]>;

  // Projects
  "veloom:projects:list": FnContract<VeloomApi["projects"]["list"]>;
  "veloom:projects:pick": FnContract<VeloomApi["projects"]["pickAndOpen"]>;
  "veloom:projects:createShowcase": FnContract<NonNullable<VeloomApi["projects"]["createShowcase"]>>;
  "veloom:projects:ensureDefault": FnContract<VeloomApi["projects"]["ensureDefault"]>;
  "veloom:projects:remove": FnContract<VeloomApi["projects"]["remove"]>;
  "veloom:projects:rebindPath": FnContract<NonNullable<VeloomApi["projects"]["rebindPath"]>>;
  "veloom:files:inspectPdf": FnContract<VeloomApi["files"]["inspectPdf"]>;
  "veloom:files:editPdf": FnContract<VeloomApi["files"]["editPdf"]>;
  "veloom:files:editOffice": FnContract<VeloomApi["files"]["editOffice"]>;
  "veloom:files:exportMarkdownTableXlsx": FnContract<VeloomApi["files"]["exportMarkdownTableXlsx"]>;
  "veloom:files:inspectZipEntries": FnContract<VeloomApi["files"]["inspectZipEntries"]>;
  "veloom:files:extractZipToSubfolder": FnContract<VeloomApi["files"]["extractZipToSubfolder"]>;
  "veloom:files:mergeFilesToPdf": FnContract<VeloomApi["files"]["mergeFilesToPdf"]>;
  "veloom:files:packCleanZip": FnContract<VeloomApi["files"]["packCleanZip"]>;
  "veloom:git:commit": FnContract<VeloomApi["git"]["commit"]>;
  "veloom:git:applyHunk": FnContract<VeloomApi["git"]["applyHunk"]>;
  "veloom:terminal:attach": FnContract<NonNullable<VeloomApi["terminal"]["attach"]>>;

  // Detachable Workbench Multi-Window
  "veloom:workbench:getState": FnContract<NonNullable<VeloomApi["workbench"]>["getState"]>;
  "veloom:workbench:syncMainGroup": FnContract<NonNullable<VeloomApi["workbench"]>["syncMainGroup"]>;
  "veloom:workbench:detachTabs": FnContract<NonNullable<VeloomApi["workbench"]>["detachTabs"]>;
  "veloom:workbench:mergeTabs": FnContract<NonNullable<VeloomApi["workbench"]>["mergeTabs"]>;
  "veloom:workbench:dockWindow": FnContract<NonNullable<VeloomApi["workbench"]>["dockWindow"]>;
  "veloom:workbench:closeEmptyWindow": FnContract<NonNullable<VeloomApi["workbench"]>["closeEmptyWindow"]>;
  "veloom:workbench:openFileInDetachedWindow": FnContract<
    NonNullable<NonNullable<VeloomApi["workbench"]>["openFileInDetachedWindow"]>
  >;
  "veloom:workbench:findDetachedFile": FnContract<
    NonNullable<NonNullable<VeloomApi["workbench"]>["findDetachedFile"]>
  >;
  "veloom:workbench:consumeTransfer": FnContract<NonNullable<VeloomApi["workbench"]>["consumeTransfer"]>;
  "veloom:workbench:forwardToMainChat": FnContract<NonNullable<VeloomApi["workbench"]>["forwardToMainChat"]>;
  "veloom:workbench:reportDropZones": FnContract<NonNullable<VeloomApi["workbench"]>["reportDropZones"]>;
  "veloom:workbench:dragStart": FnContract<NonNullable<VeloomApi["workbench"]>["dragStart"]>;
  "veloom:workbench:dragMove": FnContract<NonNullable<VeloomApi["workbench"]>["dragMove"]>;
  "veloom:workbench:dragEnd": FnContract<NonNullable<VeloomApi["workbench"]>["dragEnd"]>;
  "veloom:workbench:moveWindow": FnContract<NonNullable<VeloomApi["workbench"]>["moveWindow"]>;
  "veloom:workbench:toggleMaximizeWindow": FnContract<
    NonNullable<NonNullable<VeloomApi["workbench"]>["toggleMaximizeWindow"]>
  >;
  "veloom:workbench:requestCloseWindow": FnContract<
    NonNullable<NonNullable<VeloomApi["workbench"]>["requestCloseWindow"]>
  >;
  "veloom:workbench:restoreLayout": FnContract<NonNullable<VeloomApi["workbench"]>["restoreLayout"]>;
  "veloom:workbench:listWindows": FnContract<NonNullable<VeloomApi["workbench"]>["listWindows"]>;

  // Chat & Settings
  "veloom:chat:send": FnContract<VeloomApi["chat"]["send"]>;
  "veloom:chat:previewModelRetry": FnContract<VeloomApi["chat"]["previewModelRetry"]>;
  "veloom:chat:retryWithModel": FnContract<VeloomApi["chat"]["retryWithModel"]>;
  "veloom:chat:rewindFiles": FnContract<NonNullable<VeloomApi["chat"]["rewindFiles"]>>;
  "veloom:chat:createContinuationSession": FnContract<
    NonNullable<VeloomApi["chat"]["createContinuationSession"]>
  >;
  "veloom:agent:steer": FnContract<VeloomApi["agent"]["steer"]>;
  "veloom:agent:queueFollowup": FnContract<VeloomApi["agent"]["queueFollowup"]>;
  "veloom:agent:editQueued": FnContract<VeloomApi["agent"]["editQueued"]>;
  "veloom:agent:promoteQueued": FnContract<VeloomApi["agent"]["promoteQueued"]>;
  "veloom:agent:removeQueued": FnContract<VeloomApi["agent"]["removeQueued"]>;
  "veloom:agent:clearQueue": FnContract<VeloomApi["agent"]["clearQueue"]>;
  "veloom:agent:getQueue": FnContract<VeloomApi["agent"]["getQueue"]>;
  "veloom:agent:listInterrupted": FnContract<VeloomApi["agent"]["listInterrupted"]>;
  "veloom:agent:resumeInterrupted": FnContract<VeloomApi["agent"]["resumeInterrupted"]>;
  "veloom:agent:dismissInterrupted": FnContract<VeloomApi["agent"]["dismissInterrupted"]>;
  "veloom:agent:getWorkflowState": FnContract<VeloomApi["agent"]["getWorkflowState"]>;
  "veloom:agent:listSessionStatuses": FnContract<VeloomApi["agent"]["listSessionStatuses"]>;
  "veloom:agent:markSessionSeen": FnContract<VeloomApi["agent"]["markSessionSeen"]>;
  "veloom:agent:answerQuestion": FnContract<VeloomApi["agent"]["answerQuestion"]>;
  "veloom:agent:setPlanMode": FnContract<VeloomApi["agent"]["setPlanMode"]>;
  "veloom:agent:resolvePlanReview": FnContract<VeloomApi["agent"]["resolvePlanReview"]>;
  "veloom:agent:resolveActionCard": FnContract<VeloomApi["agent"]["resolveActionCard"]>;
  "veloom:agent:listJobs": FnContract<VeloomApi["agent"]["listJobs"]>;
  "veloom:agent:getJobOutput": FnContract<VeloomApi["agent"]["getJobOutput"]>;
  "veloom:agent:killJob": FnContract<VeloomApi["agent"]["killJob"]>;
  "veloom:agent:createSidechat": FnContract<VeloomApi["agent"]["createSidechat"]>;
  "veloom:agent:sendSidechatMessage": FnContract<VeloomApi["agent"]["sendSidechatMessage"]>;
  "veloom:agent:stopSidechat": FnContract<VeloomApi["agent"]["stopSidechat"]>;
  "veloom:agent:listSidechats": FnContract<VeloomApi["agent"]["listSidechats"]>;
  "veloom:agent:closeSidechat": FnContract<VeloomApi["agent"]["closeSidechat"]>;
  "veloom:agent:getTrajectory": FnContract<VeloomApi["agent"]["getTrajectory"]>;
  "veloom:agent:listSubagents": FnContract<VeloomApi["agent"]["listSubagents"]>;
  "veloom:agent:interruptSubagent": FnContract<VeloomApi["agent"]["interruptSubagent"]>;
  "veloom:agent:sendSubagentMessage": FnContract<VeloomApi["agent"]["sendSubagentMessage"]>;
  "veloom:agent:setTeamMode": FnContract<VeloomApi["agent"]["setTeamMode"]>;
  "veloom:agent:getTeamBoard": FnContract<VeloomApi["agent"]["getTeamBoard"]>;
  "veloom:agent:listSessionCandidates": FnContract<VeloomApi["agent"]["listSessionCandidates"]>;
  "veloom:agent:getGoal": FnContract<VeloomApi["agent"]["getGoal"]>;
  "veloom:agent:createGoal": FnContract<VeloomApi["agent"]["createGoal"]>;
  "veloom:agent:updateGoal": FnContract<VeloomApi["agent"]["updateGoal"]>;
  "veloom:agent:pauseGoal": FnContract<VeloomApi["agent"]["pauseGoal"]>;
  "veloom:agent:resumeGoal": FnContract<VeloomApi["agent"]["resumeGoal"]>;
  "veloom:agent:clearGoal": FnContract<VeloomApi["agent"]["clearGoal"]>;
  "veloom:sessions:listBranches": FnContract<VeloomApi["sessions"]["listBranches"]>;
  "veloom:webSearch:getConfig": FnContract<VeloomApi["webSearch"]["getConfig"]>;
  "veloom:webSearch:setConfig": FnContract<VeloomApi["webSearch"]["setConfig"]>;
  "veloom:webSearch:testProvider": FnContract<VeloomApi["webSearch"]["testProvider"]>;
  "veloom:webSearch:getStatus": FnContract<VeloomApi["webSearch"]["getStatus"]>;
  "veloom:chat:respondElicitation": FnContract<VeloomApi["chat"]["respondElicitation"]>;
  "veloom:chat:revokeTempAttachmentPaths": FnContract<VeloomApi["chat"]["revokeTempAttachmentPaths"]>;
  "veloom:settings:getPermissionPolicy": FnContract<VeloomApi["settings"]["getPermissionPolicy"]>;
  "veloom:settings:setPermissionPolicy": FnContract<VeloomApi["settings"]["setPermissionPolicy"]>;
  "veloom:settings:getPreferences": FnContract<VeloomApi["settings"]["getPreferences"]>;
  "veloom:settings:setPreferences": FnContract<VeloomApi["settings"]["setPreferences"]>;
  "veloom:security:listEgressLedger": FnContract<NonNullable<VeloomApi["settings"]["listEgressLedger"]>>;
  "veloom:updater:getStatus": FnContract<NonNullable<VeloomApi["settings"]["getUpdaterStatus"]>>;
  "veloom:updater:check": FnContract<NonNullable<VeloomApi["settings"]["checkForUpdates"]>>;
  "veloom:updater:download": FnContract<NonNullable<VeloomApi["settings"]["downloadUpdate"]>>;
  "veloom:settings:getStartupRecoveryNotice": {
    args: [];
    result: {
      kind: "db_corrupted_quarantined";
      dbPath: string;
      quarantinedPath: string | null;
      backupDir: string;
      error: string;
      occurredAt: string;
    } | null;
  };
  "veloom:settings:dismissStartupRecoveryNotice": {
    args: [];
    result: { ok: boolean };
  };
  "veloom:lifecycle:rendererReady": {
    args: [];
    result: { ok: boolean };
  };
  "veloom:ext:openPluginAuthWindow": FnContract<VeloomApi["extensions"]["openPluginAuthWindow"]>;
  "veloom:ext:importLocalCliTokenToMcp": FnContract<VeloomApi["extensions"]["importLocalCliTokenToMcp"]>;
  "veloom:ext:startMailOAuthLogin": FnContract<VeloomApi["extensions"]["startMailOAuthLogin"]>;
  "veloom:ext:revokeMailOAuth": FnContract<VeloomApi["extensions"]["revokeMailOAuth"]>;
  "veloom:ext:probePluginSettingOptions": FnContract<VeloomApi["extensions"]["probePluginSettingOptions"]>;
  "veloom:ext:listMacCalendars": FnContract<VeloomApi["extensions"]["listMacCalendars"]>;
  "veloom:ext:exportCalendarIcs": FnContract<VeloomApi["extensions"]["exportCalendarIcs"]>;
  "veloom:ext:listPersonalSkills": FnContract<NonNullable<VeloomApi["extensions"]["listPersonalSkills"]>>;
  "veloom:ext:readPersonalSkill": FnContract<NonNullable<VeloomApi["extensions"]["readPersonalSkill"]>>;
  "veloom:ext:savePersonalSkill": FnContract<NonNullable<VeloomApi["extensions"]["savePersonalSkill"]>>;
  "veloom:ext:resolvePersonalSkillReview": FnContract<
    NonNullable<VeloomApi["extensions"]["resolvePersonalSkillReview"]>
  >;
  "veloom:ext:togglePersonalSkill": FnContract<NonNullable<VeloomApi["extensions"]["togglePersonalSkill"]>>;
  "veloom:ext:approveRestoredPersonalSkill": FnContract<
    NonNullable<VeloomApi["extensions"]["approveRestoredPersonalSkill"]>
  >;
  "veloom:ext:removePersonalSkill": FnContract<NonNullable<VeloomApi["extensions"]["removePersonalSkill"]>>;

  // Schedules, QuickInbox & Speech
  "veloom:schedules:list": FnContract<VeloomApi["schedules"]["list"]>;
  "veloom:schedules:upsert": FnContract<VeloomApi["schedules"]["upsert"]>;
  "veloom:loomi:hide": FnContract<VeloomApi["loomiPopup"]["hide"]>;
  "veloom:loomi:setPinned": FnContract<VeloomApi["loomiPopup"]["setPinned"]>;
  "veloom:loomi:context": FnContract<VeloomApi["loomiPopup"]["context"]>;
  "veloom:loomi:drop": { args: [string[]]; result: void };
  "veloom:loomi:stop": FnContract<VeloomApi["loomiPopup"]["stop"]>;
  "veloom:loomi:getReplication": FnContract<VeloomApi["loomiPopup"]["getReplication"]>;
  "veloom:loomi:controlReplication": FnContract<VeloomApi["loomiPopup"]["controlReplication"]>;
  "veloom:loomi:chat": FnContract<VeloomApi["loomiPopup"]["chat"]>;
  "veloom:loomi:createTodo": FnContract<VeloomApi["loomiPopup"]["createTodo"]>;
  "veloom:loomi:open": FnContract<VeloomApi["loomiPopup"]["open"]>;
  "veloom:loomi:respondPermission": FnContract<NonNullable<VeloomApi["loomiPopup"]["respondPermission"]>>;
  "veloom:loomi:respondElicitation": FnContract<NonNullable<VeloomApi["loomiPopup"]["respondElicitation"]>>;
  "veloom:loomi:inspectReplication": FnContract<NonNullable<VeloomApi["loomiPopup"]["inspectReplication"]>>;
  "veloom:loomi:listProjectFiles": FnContract<NonNullable<VeloomApi["loomiPopup"]["listProjectFiles"]>>;
  "veloom:quickInbox:submit": FnContract<VeloomApi["quickInbox"]["submit"]>;
  "veloom:speech:getStatus": FnContract<VeloomApi["speech"]["getStatus"]>;
  "veloom:speech:startSession": FnContract<VeloomApi["speech"]["startSession"]>;
  "veloom:speech:cancelFileTranscribe": FnContract<VeloomApi["speech"]["cancelFileTranscribe"]>;
  "veloom:speech:transcribeWorkspaceMedia": FnContract<VeloomApi["speech"]["transcribeWorkspaceMedia"]>;
  "veloom:speech:ingestDocToLoomi": FnContract<VeloomApi["speech"]["ingestDocToLoomi"]>;
  "veloom:runtime:getStatus": FnContract<VeloomApi["portableRuntime"]["getStatus"]>;
  "veloom:runtime:install": FnContract<VeloomApi["portableRuntime"]["install"]>;
  "veloom:runtime:cancelInstall": FnContract<VeloomApi["portableRuntime"]["cancelInstall"]>;
  "veloom:runtime:uninstall": FnContract<VeloomApi["portableRuntime"]["uninstall"]>;
  "veloom:browserBridge:getState": FnContract<VeloomApi["browserBridge"]["getState"]>;
  "veloom:browserBridge:pause": FnContract<VeloomApi["browserBridge"]["pause"]>;
  "veloom:browserBridge:resume": FnContract<VeloomApi["browserBridge"]["resume"]>;
  "veloom:browserBridge:cancel": FnContract<VeloomApi["browserBridge"]["cancel"]>;
  "veloom:cua:getStatus": FnContract<VeloomApi["computerUse"]["getStatus"]>;
  "veloom:cua:installRuntime": FnContract<VeloomApi["computerUse"]["installRuntime"]>;
  "veloom:cua:openPermissionSettings": FnContract<VeloomApi["computerUse"]["openPermissionSettings"]>;
  "veloom:cua:revealHelper": FnContract<VeloomApi["computerUse"]["revealHelper"]>;
  "veloom:cua:setRoutePolicy": FnContract<VeloomApi["computerUse"]["setRoutePolicy"]>;
  "veloom:cua:removeAppRule": FnContract<VeloomApi["computerUse"]["removeAppRule"]>;
  "veloom:cua:emergencyStop": FnContract<VeloomApi["computerUse"]["emergencyStop"]>;
  "veloom:cua:getMonitorSnapshot": FnContract<VeloomApi["computerUse"]["getMonitorSnapshot"]>;
  "veloom:cua:bringWindowToFront": FnContract<VeloomApi["computerUse"]["bringWindowToFront"]>;
  "veloom:cua:setOverlayVisible": FnContract<VeloomApi["computerUse"]["setOverlayVisible"]>;
  "veloom:cua:dismissMonitor": FnContract<VeloomApi["computerUse"]["dismissMonitor"]>;

  // Context Loom Core (all 25 LoomCoreBridge methods)
  "veloom:core:overview": FnContract<VeloomApi["loom2"]["core"]["overview"]>;
  "veloom:core:lite": FnContract<VeloomApi["loom2"]["core"]["lite"]>;
  "veloom:core:setEnabled": FnContract<VeloomApi["loom2"]["core"]["setEnabled"]>;
  "veloom:core:configure": FnContract<VeloomApi["loom2"]["core"]["configure"]>;
  "veloom:core:run": FnContract<VeloomApi["loom2"]["core"]["run"]>;
  "veloom:core:retry": FnContract<VeloomApi["loom2"]["core"]["retry"]>;
  "veloom:core:inspectConnector": FnContract<VeloomApi["loom2"]["core"]["inspectConnector"]>;
  "veloom:core:clearSource": FnContract<VeloomApi["loom2"]["core"]["clearSource"]>;
  "veloom:core:resetSourceClear": FnContract<VeloomApi["loom2"]["core"]["resetSourceClear"]>;
  "veloom:core:deliveryIssue": FnContract<VeloomApi["loom2"]["core"]["deliveryIssue"]>;
  "veloom:core:deliveryBatch": FnContract<VeloomApi["loom2"]["core"]["deliveryBatch"]>;
  "veloom:core:deliveryList": FnContract<VeloomApi["loom2"]["core"]["deliveryList"]>;
  "veloom:core:deliveryVerify": FnContract<VeloomApi["loom2"]["core"]["deliveryVerify"]>;
  "veloom:core:deliveryRevoke": FnContract<VeloomApi["loom2"]["core"]["deliveryRevoke"]>;
  "veloom:core:deliveryReview": FnContract<VeloomApi["loom2"]["core"]["deliveryReview"]>;
  "veloom:core:controlBackground": FnContract<VeloomApi["loom2"]["core"]["controlBackground"]>;
  "veloom:core:cancel": FnContract<VeloomApi["loom2"]["core"]["cancel"]>;
  "veloom:core:saveQuote": FnContract<VeloomApi["loom2"]["core"]["saveQuote"]>;
  "veloom:core:previewBriefExport": FnContract<VeloomApi["loom2"]["core"]["previewBriefExport"]>;
  "veloom:core:exportBrief": FnContract<VeloomApi["loom2"]["core"]["exportBrief"]>;
  "veloom:core:listAttachableFiles": FnContract<NonNullable<VeloomApi["loom2"]["listAttachableFiles"]>>;
}

export type VeloomTypedInvokeChannel = keyof VeloomInvokeContractMap;
export type IpcInvokeArgs<C extends VeloomTypedInvokeChannel> = VeloomInvokeContractMap[C]["args"];
export type IpcInvokeResult<C extends VeloomTypedInvokeChannel> = VeloomInvokeContractMap[C]["result"];
