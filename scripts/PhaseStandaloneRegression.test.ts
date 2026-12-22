import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, test } from "node:test";
import { formatConfirmationFields, deliveryActionLabel } from "../apps/desktop/src/CoreConfirmFormat.js";
import {
  buildMacAxSelectedTextJxa,
  evaluateMacExternalSelectionProbe,
  ExternalSelectionEpochGate,
  readMacExternalSelection,
} from "../apps/desktop/src/MacExternalSelection.js";
import { buildTrayCopy, formatTrayScanTime } from "../apps/desktop/src/TrayMenuLabels.js";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import {
  extractI18nPlaceholders,
  formatLocaleDateTime,
  formatLocaleNumber,
  formatLocalePlural,
  getActiveLocale,
  resolveLocalePreference,
  setActiveLocale,
  t,
} from "../packages/shared/src/I18n.js";
import { EN_US_MESSAGES } from "../packages/shared/src/i18n/EnUs.js";
import { ZH_CN_MESSAGES } from "../packages/shared/src/i18n/ZhCn.js";
import { EXTERNAL_SELECTION_MAX_CHARS } from "../packages/shared/src/ExternalSelectionTypes.js";
import type { DeliveryReview } from "../packages/shared/src/LoomDelivery.js";
import { getSettingsSearchIndex } from "../packages/ui/src/components/SettingsSectionMeta.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";

afterEach(() => {
  setActiveLocale("zh-CN");
});

test("B3-01: JXA script reads ONLY AXSelectedText without prompting, clipboard, keystrokes, or screen capture", () => {
  const script = buildMacAxSelectedTextJxa();
  assert.ok(script.includes("AXIsProcessTrusted()"));
  assert.ok(script.includes("IsSecureEventInputEnabled"));
  assert.ok(script.includes("AXFocusedUIElement"));
  assert.ok(script.includes("AXRole"));
  assert.ok(script.includes("AXSelectedText"));
  assert.ok(script.includes("AXSecureTextField"));

  for (const forbidden of [
    "NSPasteboard",
    "pbpaste",
    "pbcopy",
    "keystroke",
    "CGEventCreateKeyboardEvent",
    "AXIsProcessTrustedWithOptions",
    "CGWindowListCreateImage",
    "ScreenCapture",
  ]) {
    assert.equal(script.includes(forbidden), false, `JXA script must not reference ${forbidden}`);
  }
});

test("B3-01: evaluateMacExternalSelectionProbe accepts browser/editor text and safely truncates 8,000 code points", () => {
  const normal = evaluateMacExternalSelectionProbe(
    JSON.stringify({
      status: "ok",
      appName: "Safari",
      bundleId: "com.apple.Safari",
      pid: 4120,
      role: "AXWebArea",
      secureInput: false,
      selectedText: "第一行合同条款\r\n第二行报价 ¥12,800",
    }),
    { epoch: 7, selfPid: 9999 }
  );
  assert.ok(normal.snapshot);
  assert.equal(normal.snapshot.appName, "Safari");
  assert.equal(normal.snapshot.bundleId, "com.apple.Safari");
  assert.equal(normal.snapshot.text, "第一行合同条款\n第二行报价 ¥12,800");
  assert.equal(normal.snapshot.truncated, false);
  assert.equal(normal.snapshot.epoch, 7);

  // Mix CJK + surrogate-pair emoji beyond 8,000 code points
  const longText = "中🚀".repeat(4500);
  const clipped = evaluateMacExternalSelectionProbe(
    {
      status: "ok",
      appName: "Code",
      bundleId: "com.microsoft.VSCode",
      pid: 5120,
      role: "AXTextArea",
      secureInput: false,
      selectedText: longText,
    },
    { epoch: 8, selfPid: 9999 }
  );
  assert.ok(clipped.snapshot);
  assert.equal(clipped.snapshot.truncated, true);
  assert.equal(clipped.snapshot.charCount, EXTERNAL_SELECTION_MAX_CHARS);
  assert.equal(clipped.snapshot.originalCharCount, 9000);
  assert.equal(Array.from(clipped.snapshot.text).length, EXTERNAL_SELECTION_MAX_CHARS);
  // Ensure no orphan UTF-16 surrogates remain at boundary
  assert.equal(/[\uD800-\uDBFF]$/.test(clipped.snapshot.text), false);
});

test("B3-01: hard-blocks Veloom self, password managers, keychains, high-risk apps, secure fields, and unknown roles", async () => {
  const blockedCases: Array<{ appName: string; bundleId?: string; pid?: number }> = [
    { appName: "Veloom", bundleId: "com.veloom.desktop", pid: 777 },
    { appName: "AnyApp", pid: 777 },
    { appName: "1Password", bundleId: "com.1password.1password" },
    { appName: "Bitwarden", bundleId: "com.bitwarden.desktop" },
    { appName: "KeePassXC", bundleId: "org.keepassxc.keepassxc" },
    { appName: "Keychain Access", bundleId: "com.apple.keychainaccess" },
    { appName: "Passwords", bundleId: "com.apple.Passwords" },
    { appName: "钥匙串访问" },
    { appName: "System Settings", bundleId: "com.apple.systempreferences" },
    { appName: "系统设置" },
    { appName: "支付宝" },
    { appName: "PrivateVault" },
  ];

  for (const item of blockedCases) {
    const res = evaluateMacExternalSelectionProbe(
      {
        status: "ok",
        appName: item.appName,
        bundleId: item.bundleId,
        pid: item.pid ?? 4000,
        role: "AXTextField",
        secureInput: false,
        selectedText: "secret token value",
      },
      {
        epoch: 1,
        selfPid: 777,
        selfBundleId: "com.veloom.desktop",
        appRules: [
          {
            appKey: "privatevault",
            appName: "PrivateVault",
            decision: "always_deny",
            updatedAt: "2026-12-22T00:00:00Z",
          },
        ],
      }
    );
    assert.equal(res.snapshot, null, `${item.appName} must be blocked`);
    assert.equal(res.skipReason, "blocked_app", `${item.appName} skipReason should be blocked_app`);
  }

  // Secure input & password fields & unknown role (fail-closed)
  assert.equal(
    evaluateMacExternalSelectionProbe(
      {
        status: "ok",
        appName: "Safari",
        role: "AXTextField",
        secureInput: true,
        selectedText: "hunter2",
      },
      { epoch: 1 }
    ).skipReason,
    "secure_input"
  );
  assert.equal(
    evaluateMacExternalSelectionProbe(
      {
        status: "ok",
        appName: "Safari",
        role: "AXSecureTextField",
        selectedText: "hunter2",
      },
      { epoch: 1 }
    ).skipReason,
    "secure_field"
  );
  assert.equal(
    evaluateMacExternalSelectionProbe(
      {
        status: "ok",
        appName: "Safari",
        role: "AXTextField",
        subrole: "AXSecureTextField",
        selectedText: "hunter2",
      },
      { epoch: 1 }
    ).skipReason,
    "secure_field"
  );
  assert.equal(
    evaluateMacExternalSelectionProbe(
      {
        status: "ok",
        appName: "UnknownCustomApp",
        role: "",
        selectedText: "cannot verify field safety",
      },
      { epoch: 1 }
    ).skipReason,
    "unknown_role"
  );
  assert.equal(
    evaluateMacExternalSelectionProbe({ status: "untrusted" }, { epoch: 1 }).skipReason,
    "untrusted"
  );
  assert.equal(
    evaluateMacExternalSelectionProbe(
      { status: "ok", appName: "Notes", role: "AXTextArea", selectedText: "   \n\t " },
      { epoch: 1 }
    ).skipReason,
    "empty"
  );

  // Non-darwin and runner timeout fail silently
  const nonMac = await readMacExternalSelection({
    epoch: 2,
    platform: "linux",
    runner: async () => {
      throw new Error("should not run on linux");
    },
  });
  assert.equal(nonMac.snapshot, null);
  assert.equal(nonMac.skipReason, "untrusted");

  const timedOut = await readMacExternalSelection({
    epoch: 3,
    platform: "darwin",
    runner: async () => {
      throw new Error("osascript timed out");
    },
  });
  assert.equal(timedOut.snapshot, null);
  assert.equal(timedOut.skipReason, "error");
});

test("B3-01: ExternalSelectionEpochGate prevents late probes after hide, rapid toggle, or project switch", () => {
  const gate = new ExternalSelectionEpochGate();
  const e1 = gate.beginShow();
  assert.equal(gate.canDeliver(e1), true);

  // Rapid hide invalidates e1
  const eHide = gate.invalidate();
  assert.ok(eHide > e1);
  assert.equal(gate.canDeliver(e1), false);
  assert.equal(gate.canDeliver(eHide), false);

  // Next show gets new monotonic epoch; stale e1 still rejected
  const e2 = gate.beginShow();
  assert.ok(e2 > eHide);
  assert.equal(gate.canDeliver(e1), false);
  assert.equal(gate.canDeliver(e2), true);

  // Project switch / toggle off invalidates e2
  gate.invalidate();
  assert.equal(gate.canDeliver(e2), false);
});

test("B3-01 & B4-03: ConfigStore persists external selection default false and preserves legacy zh-CN locale", async (ctx) => {
  const rootFresh = isolatedRoot(ctx);
  const storeFresh = new ConfigStore(rootFresh, join(rootFresh, "plugins"));
  const initial = await storeFresh.getAppPreferences();
  assert.equal(initial.loomiImportExternalSelection, false);
  assert.equal(initial.locale, "system");

  await storeFresh.setAppPreferences({ loomiImportExternalSelection: true, locale: "en-US" });
  const reloaded = new ConfigStore(rootFresh, join(rootFresh, "plugins"));
  const afterReload = await reloaded.getAppPreferences();
  assert.equal(afterReload.loomiImportExternalSelection, true);
  assert.equal(afterReload.locale, "en-US");

  // Legacy saved preferences.json without `locale` keeps Chinese ("zh-CN")
  const rootLegacy = isolatedRoot(ctx);
  writeFileSync(
    join(rootLegacy, "preferences.json"),
    JSON.stringify({ contentFontSize: 15, enterKeyMode: "enter" }),
    "utf8"
  );
  const storeLegacy = new ConfigStore(rootLegacy, join(rootLegacy, "plugins"));
  const legacyPrefs = await storeLegacy.getAppPreferences();
  assert.equal(legacyPrefs.locale, "zh-CN");
  assert.equal(legacyPrefs.loomiImportExternalSelection, false);
});

test("B4-03: ZhCn and EnUs dictionaries maintain strict key/placeholder parity and stay browser-safe", () => {
  const zhKeys = Object.keys(ZH_CN_MESSAGES).sort();
  const enKeys = Object.keys(EN_US_MESSAGES).sort();
  assert.ok(zhKeys.length >= 250, `Expected comprehensive i18n dictionary, got ${zhKeys.length} keys`);
  assert.deepEqual(enKeys, zhKeys);

  for (const key of zhKeys as Array<keyof typeof ZH_CN_MESSAGES>) {
    const zhText = ZH_CN_MESSAGES[key];
    const enText = EN_US_MESSAGES[key];
    assert.ok(zhText.trim().length > 0, `Empty zh-CN value for ${key}`);
    assert.ok(enText.trim().length > 0, `Empty en-US value for ${key}`);
    assert.deepEqual(
      extractI18nPlaceholders(enText),
      extractI18nPlaceholders(zhText),
      `Placeholder mismatch for key "${key}"`
    );
  }

  for (const rel of [
    "packages/shared/src/I18n.ts",
    "packages/shared/src/i18n/ZhCn.ts",
    "packages/shared/src/i18n/EnUs.ts",
    "packages/shared/src/i18n/zh/Common.ts",
    "packages/shared/src/i18n/zh/Onboarding.ts",
    "packages/shared/src/i18n/zh/Chat.ts",
    "packages/shared/src/i18n/zh/Settings.ts",
    "packages/shared/src/i18n/zh/Loomi.ts",
    "packages/shared/src/i18n/zh/Space.ts",
    "packages/shared/src/i18n/zh/Schedules.ts",
    "packages/shared/src/i18n/zh/Plugins.ts",
    "packages/shared/src/i18n/en/Common.ts",
    "packages/shared/src/i18n/en/Onboarding.ts",
    "packages/shared/src/i18n/en/Chat.ts",
    "packages/shared/src/i18n/en/Settings.ts",
    "packages/shared/src/i18n/en/Loomi.ts",
    "packages/shared/src/i18n/en/Space.ts",
    "packages/shared/src/i18n/en/Schedules.ts",
    "packages/shared/src/i18n/en/Plugins.ts",
  ]) {
    const src = readFileSync(resolve(rel), "utf8");
    assert.equal(src.includes("node:"), false, `${rel} must remain browser-safe without node:* imports`);
  }
});

test("B4-03: resolveLocalePreference and locale formatting helpers work for zh-CN and en-US", () => {
  assert.equal(resolveLocalePreference("system", "en-US"), "en-US");
  assert.equal(resolveLocalePreference("system", "en-GB"), "en-US");
  assert.equal(resolveLocalePreference("system", "fr-FR"), "en-US");
  assert.equal(resolveLocalePreference("system", "zh-CN"), "zh-CN");
  assert.equal(resolveLocalePreference("system", "zh-Hans-CN"), "zh-CN");
  assert.equal(resolveLocalePreference("system", ""), "zh-CN");
  assert.equal(resolveLocalePreference(undefined, "en-US", true), "zh-CN");
  assert.equal(resolveLocalePreference("en-US", "zh-CN", true), "en-US");
  assert.equal(resolveLocalePreference("zh-CN", "en-US", false), "zh-CN");

  assert.equal(formatLocaleNumber(8000, undefined, "en-US"), "8,000");
  assert.equal(formatLocaleNumber(8000, undefined, "zh-CN"), "8,000");
  assert.equal(
    formatLocalePlural(1, { zh: "找到 {count} 项", one: "{count} match", other: "{count} matches" }, "en-US"),
    "1 match"
  );
  assert.equal(
    formatLocalePlural(3, { zh: "找到 {count} 项", one: "{count} match", other: "{count} matches" }, "en-US"),
    "3 matches"
  );
  assert.equal(
    formatLocalePlural(3, { zh: "找到 {count} 项", one: "{count} match", other: "{count} matches" }, "zh-CN"),
    "找到 3 项"
  );
  const formattedDate = formatLocaleDateTime(
    Date.UTC(2026, 11, 22, 10, 0),
    { month: "short", day: "numeric" },
    "en-US"
  );
  assert.ok(formattedDate.includes("22") || formattedDate.includes("21"));

  setActiveLocale("en-US");
  assert.equal(getActiveLocale(), "en-US");
  assert.equal(t("settings.section.general"), "General");
});

test("B4-03: CoreConfirmFormat and TrayMenuLabels localize cleanly across zh-CN and en-US", () => {
  const baseMeta = {
    item: { id: "item-1", revision: 1, proposal: "prop-1" },
    title: "Q4 Quote",
    risk: "",
    expiresAt: "2026-12-23T00:00:00Z",
  };
  const mailReview: DeliveryReview = {
    ...baseMeta,
    reviewId: "del-1",
    kind: "draft",
    channel: "mail_reply",
    from: "alice@example.com",
    target: "bob@example.com",
    cc: ["carol@example.com", "dave@example.com"],
    subject: "Q4 Quote Confirmation",
    body: "Please see attached quote.",
    attachmentNames: ["quote.xlsx"],
    attachmentSizes: [20480],
    attachmentVersions: ["abcdef1234567890"],
  };
  const taskReview: DeliveryReview = {
    ...baseMeta,
    reviewId: "del-2",
    kind: "draft",
    channel: "plugin_cli",
    from: "lark:alice",
    target: "Procurement List",
    subject: "Review supplier contract",
    body: "",
    pluginActionLabel: "Create Feishu Task",
    pluginTaskMeta: {
      title: "Review supplier contract",
      assignee: "Bob",
      dueAt: "2026-12-25",
      listName: "Procurement",
    },
  };
  const calendarReview: DeliveryReview = {
    ...baseMeta,
    reviewId: "del-3",
    kind: "draft",
    channel: "calendar_write",
    from: "iCloud",
    target: "Work Calendar",
    subject: "Contract Sync",
    body: "Confirm delivery dates.",
    calendarMeta: {
      account: "iCloud",
      calendarTitle: "Work Calendar",
      startIso: "2026-12-23T10:00:00+08:00",
      endIso: "2026-12-23T11:00:00+08:00",
      timezone: "Asia/Shanghai",
      location: "Room 302",
    },
  };

  assert.equal(deliveryActionLabel(mailReview, "en-US"), "Send Email");
  assert.equal(deliveryActionLabel(mailReview, "zh-CN"), "发送邮件");
  assert.equal(deliveryActionLabel(calendarReview, "en-US"), "Write to macOS Calendar");
  assert.equal(deliveryActionLabel(calendarReview, "zh-CN"), "写入 macOS 系统日历");

  const enLines = formatConfirmationFields([mailReview, taskReview, calendarReview], {}, "en-US").join("\n");
  assert.ok(enLines.includes("From Account: alice@example.com"));
  assert.ok(enLines.includes("Cc: carol@example.com, dave@example.com"));
  assert.ok(enLines.includes("Attachment: quote.xlsx (20.0 KiB) · version abcdef123456"));
  assert.ok(enLines.includes("Task Title: Review supplier contract"));
  assert.ok(enLines.includes("Calendar: Work Calendar"));
  assert.ok(enLines.includes("Creates your personal calendar event only with no external invitations"));

  const zhLines = formatConfirmationFields([mailReview], {}, "zh-CN").join("\n");
  assert.ok(zhLines.includes("发件账户　alice@example.com"));
  assert.ok(zhLines.includes("抄送（Cc）　carol@example.com、dave@example.com"));
  assert.ok(zhLines.includes("附件　quote.xlsx（20.0 KiB）　版本 abcdef123456"));

  const nowMs = Date.UTC(2026, 11, 22, 12, 0);
  const tenMinsAgo = new Date(nowMs - 10 * 60_000).toISOString();
  assert.equal(formatTrayScanTime(tenMinsAgo, "en-US", nowMs), "Organized 10m ago");
  assert.equal(formatTrayScanTime(tenMinsAgo, "zh-CN", nowMs), "10 分钟前已整理");

  const trayEn = buildTrayCopy({
    loomiName: "Loomi",
    workCount: 2,
    personalCount: 1,
    enabledSchedulesCount: 1,
    scanNote: "Organized 10m ago",
    independent: true,
    running: true,
    openInteractive: false,
    locale: "en-US",
  });
  assert.equal(trayEn.todoHeader, "Open To-Dos: Work 2 · Personal 1");
  assert.equal(trayEn.openMainWindow, "Open Veloom Main Window");
  assert.equal(trayEn.pauseOrResume, "Pause auto-organize for 1 hour");
  assert.ok(trayEn.tooltip.includes("3 open"));

  const trayZh = buildTrayCopy({
    loomiName: "Loomi",
    workCount: 2,
    personalCount: 1,
    enabledSchedulesCount: 1,
    scanNote: "10 分钟前已整理",
    independent: true,
    running: true,
    openInteractive: false,
    locale: "zh-CN",
  });
  assert.equal(trayZh.todoHeader, "待跟进事项：工作 2 · 个人 1");
  assert.equal(trayZh.openMainWindow, "打开 Veloom 主窗口");
});

test("B4-03: Settings search index supports both Chinese and English keywords and localized titles", () => {
  const enIndex = getSettingsSearchIndex("en-US");
  const zhIndex = getSettingsSearchIndex("zh-CN");

  const enLocaleHit = enIndex.find((e) => e.id === "general-locale");
  assert.ok(enLocaleHit);
  assert.equal(enLocaleHit.title, "Display Language (Follow System / Simplified Chinese / English)");
  assert.equal(enLocaleHit.sectionLabel, "General");
  assert.ok(enLocaleHit.keywords.toLowerCase().includes("language"));
  assert.ok(enLocaleHit.keywords.includes("语言"));

  const enSelHit = enIndex.find((e) => e.id === "loomi-external-selection");
  assert.ok(enSelHit);
  assert.ok(enSelHit.keywords.toLowerCase().includes("accessibility"));

  const zhLocaleHit = zhIndex.find((e) => e.id === "general-locale");
  assert.ok(zhLocaleHit);
  assert.equal(zhLocaleHit.title, "界面语言（跟随系统 / 简体中文 / English）");
  assert.equal(zhLocaleHit.sectionLabel, "常规");
});

test("B3-01: selfPid match is numeric boundary exact, rejects literal [object Ref], and honors JXA pre-truncation", () => {
  // pid 1234 must NOT block pid 12345
  const nonSelf = evaluateMacExternalSelectionProbe(
    {
      status: "ok",
      appName: "Safari",
      bundleId: "com.apple.Safari",
      pid: 12345,
      role: "AXWebArea",
      selectedText: "valid selection",
    },
    { epoch: 10, selfPid: 1234 }
  );
  assert.ok(nonSelf.snapshot);

  // literal "[object Ref]" role or text must fail closed
  const refRole = evaluateMacExternalSelectionProbe(
    {
      status: "ok",
      appName: "Safari",
      pid: 2222,
      role: "[object Ref]",
      selectedText: "secret",
    },
    { epoch: 11, selfPid: 9999 }
  );
  assert.equal(refRole.snapshot, null);
  assert.equal(refRole.skipReason, "unknown_role");

  // JXA pre-truncated metadata is preserved accurately
  const preTrunc = evaluateMacExternalSelectionProbe(
    {
      status: "ok",
      appName: "Code",
      pid: 3333,
      role: "AXTextArea",
      selectedText: "a".repeat(EXTERNAL_SELECTION_MAX_CHARS),
      originalCharCount: 25000,
      truncated: true,
    },
    { epoch: 12, selfPid: 9999 }
  );
  assert.ok(preTrunc.snapshot);
  assert.equal(preTrunc.snapshot.truncated, true);
  assert.equal(preTrunc.snapshot.charCount, EXTERNAL_SELECTION_MAX_CHARS);
  assert.equal(preTrunc.snapshot.originalCharCount, 25000);
});

test("B3-01 (macOS live JXA): buildMacAxSelectedTextJxa executes cleanly via osascript with valid ObjC bridging", {
  skip: process.platform !== "darwin",
}, async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const script = buildMacAxSelectedTextJxa();
  assert.ok(script.includes("$(attrName)"));
  assert.ok(script.includes("ObjC.castRefToObject"));
  assert.ok(script.includes("AXUIElementGetPid"));
  const { stdout } = await promisify(execFile)("osascript", ["-l", "JavaScript", "-e", script], {
    timeout: 5000,
  });
  const parsed = JSON.parse(stdout.trim()) as { status?: string; role?: string; selectedText?: string };
  assert.ok(
    [
      "ok",
      "untrusted",
      "secure_input",
      "unknown_app",
      "no_focus",
      "unknown_role",
      "secure_field",
      "empty",
    ].includes(String(parsed.status)),
    `Unexpected JXA status: ${stdout}`
  );
  assert.notEqual(parsed.role, "[object Ref]");
  assert.notEqual(parsed.selectedText, "[object Ref]");
});
