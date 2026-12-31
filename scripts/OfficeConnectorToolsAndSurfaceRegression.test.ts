import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { HOST_WORKSPACE_READ_TOOL_NAMES } from "@veloom/workspace-mcp/OfficeWriteApproval.js";
import { createDynamicToolPiiShield } from "../apps/desktop/src/EgressLedgerService.js";
import { OFFICE_FOUNDATIONS_IPC_SCHEMAS } from "../apps/desktop/src/IpcOfficeFoundationsSchemas.js";
import {
  executeOfficeConnectorTool,
  OFFICE_CONNECTOR_TOOL_NAMES,
  type OfficeConnectorToolRuntime,
} from "../apps/desktop/src/OfficeConnectorTools.js";
import {
  executeOpenWorkbenchViewTool,
  OPEN_WORKBENCH_VIEW_TOOL_NAME,
} from "../apps/desktop/src/WorkbenchFocusTool.js";
import {
  buildAcpMountedToolsSummary,
  buildDirectApiToolVisibilitySupplement,
  buildWorkbenchMentalModelLines,
} from "../apps/desktop/src/WorkbenchPromptCatalog.js";
import { mailboxServer } from "./fixtures/CoreMailbox.js";

const REPO_ROOT = join(import.meta.dirname, "..");

async function makeTempDir(prefix: string): Promise<string> {
  const base = await realpath(tmpdir()).catch(() => tmpdir());
  return mkdtemp(join(base, prefix));
}

test("EML viewer/reader files are completely removed and mail/calendar plugins declare dual-mode support", async () => {
  assert.equal(existsSync(join(REPO_ROOT, "packages/shared/src/EmlDocumentReader.ts")), false);
  assert.equal(existsSync(join(REPO_ROOT, "packages/ui/src/components/EmlPreviewStage.tsx")), false);
  assert.equal(existsSync(join(REPO_ROOT, "packages/ui/src/components/DocumentComparePanel.tsx")), false);

  const mailManifest = JSON.parse(
    await readFile(join(REPO_ROOT, "plugins/connectors/mail/plugin.json"), "utf8")
  ) as { description?: string };
  const calManifest = JSON.parse(
    await readFile(join(REPO_ROOT, "plugins/connectors/calendar/plugin.json"), "utf8")
  ) as { description?: string };
  assert.ok(mailManifest.description?.includes("常规对话"));
  assert.ok(calManifest.description?.includes("常规对话"));
});

test("Mail/Calendar read tools and veloom_open_workbench_view are bridged to ACP and visible in prompts", () => {
  for (const toolName of [...OFFICE_CONNECTOR_TOOL_NAMES, OPEN_WORKBENCH_VIEW_TOOL_NAME]) {
    assert.ok(
      (HOST_WORKSPACE_READ_TOOL_NAMES as readonly string[]).includes(toolName),
      `${toolName} missing from HOST_WORKSPACE_READ_TOOL_NAMES`
    );
  }

  const mental = buildWorkbenchMentalModelLines({
    isLoomi: false,
    hasSurface: true,
    hasCharts: true,
    hasMailOrCalendar: true,
  }).join("\n");
  assert.ok(mental.includes("veloom_open_workbench_view"));
  assert.ok(mental.includes("veloom_mail_search"));
  assert.ok(mental.includes("veloom_calendar_list_events"));
  assert.ok(mental.includes("LoomiDraft"));
  assert.ok(mental.includes("LoomiEvent"));

  const acpSummary = buildAcpMountedToolsSummary({
    isLoomi: false,
    hasCharts: true,
    hasSurface: true,
  }).join("\n");
  assert.ok(acpSummary.includes("veloom_git_inspect"));
  assert.ok(acpSummary.includes("veloom_transcribe_audio"));
  assert.ok(acpSummary.includes("veloom_document_convert"));

  const apiSupplement = buildDirectApiToolVisibilitySupplement({ isLoomi: false });
  assert.ok(apiSupplement.includes("veloom_open_workbench_view"));
  assert.ok(apiSupplement.includes("veloom_transcribe_audio"));
  const readOnly = buildDirectApiToolVisibilitySupplement({
    isLoomi: false,
    mounted: new Set(["veloom_read_document", "veloom_read_pdf"]),
  });
  assert.ok(readOnly.includes("veloom_read_pdf"));
  assert.doesNotMatch(readOnly, /veloom_(?:edit|propose|generate|run_command)|web_fetch/);
});

test("OfficeConnectorTools fail gracefully when disabled or unconfigured without throwing", async () => {
  const mockRt = {
    configStore: {
      loomSwitches: async () => ({ mailEnabled: false, calendarEnabled: false }),
      listMailAccounts: async () => [],
      listMailAccountsWithSecrets: async () => [],
      listCalendarFeeds: async () => [],
    },
    mailOAuth: undefined,
  } as unknown as OfficeConnectorToolRuntime;

  const mailRes = await executeOfficeConnectorTool(
    mockRt,
    "veloom_mail_list_accounts",
    {},
    AbortSignal.timeout(5_000)
  );
  assert.equal(mailRes.isError, true);
  assert.ok(mailRes.outputText.includes("邮箱"));

  const calRes = await executeOfficeConnectorTool(
    mockRt,
    "veloom_calendar_list_sources",
    {},
    AbortSignal.timeout(5_000)
  );
  assert.equal(calRes.isError, true);
  assert.ok(calRes.outputText.includes("日历"));
});

test("Surface IPC Zod schemas strictly validate veloom:surface:sendMail and createCalendarEvent", () => {
  const sendMailSchema = OFFICE_FOUNDATIONS_IPC_SCHEMAS["veloom:surface:sendMail"];
  const createCalSchema = OFFICE_FOUNDATIONS_IPC_SCHEMAS["veloom:surface:createCalendarEvent"];
  assert.ok(sendMailSchema);
  assert.ok(createCalSchema);

  const validOwner = { kind: "chat", sessionId: "s1", messageId: "m1", blockId: "b1" };
  const validDigest = "a".repeat(64);
  assert.equal(
    sendMailSchema.safeParse([
      {
        owner: validOwner,
        slot: 0,
        digest: validDigest,
        to: "partner@example.com",
        subject: "续约确认",
        body: "您好，请查收确认。",
      },
    ]).success,
    true
  );
  assert.equal(
    sendMailSchema.safeParse([
      {
        owner: validOwner,
        slot: 0,
        digest: validDigest,
        to: "not-an-email",
        subject: "续约确认",
        body: "hi",
      },
    ]).success,
    false
  );

  assert.equal(
    createCalSchema.safeParse([
      {
        owner: validOwner,
        slot: 1,
        digest: validDigest,
        title: "项目评审会",
        startIso: "2026-06-01T10:00:00+08:00",
        endIso: "2026-06-01T11:00:00+08:00",
      },
    ]).success,
    true
  );
  assert.equal(
    createCalSchema.safeParse([
      {
        owner: validOwner,
        slot: 1,
        digest: validDigest,
        title: "无效时间",
        startIso: "2026-06-01T12:00:00Z",
        endIso: "2026-06-01T11:00:00Z",
      },
    ]).success,
    false
  );
});

test("veloom_open_workbench_view rejects outside-project and sensitive paths while focusing valid project files", async () => {
  const root = await makeTempDir("veloom-focus-proj-");
  const dataDir = await makeTempDir("veloom-focus-data-");
  try {
    const docPath = join(root, "report.md");
    await writeFile(docPath, "# Report\n", "utf8");
    const envPath = join(root, ".env");
    await writeFile(envPath, "TOKEN=1\n", "utf8");

    const sent: unknown[] = [];
    const fakeRt = {
      dataDir,
      mainWindow: {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          send: (_ch: string, payload: unknown) => sent.push(payload),
        },
      },
      workbenchHub: undefined,
      db: undefined,
      loomiPopup: undefined,
    } as unknown as Parameters<typeof executeOpenWorkbenchViewTool>[1]["rt"];

    const badEnv = await executeOpenWorkbenchViewTool(
      { view: "file", path: ".env" },
      { rt: fakeRt, sessionId: "s1", projectRoot: root }
    );
    assert.equal(badEnv.isError, true);

    const badOutside = await executeOpenWorkbenchViewTool(
      { view: "file", path: "/etc/hosts" },
      { rt: fakeRt, sessionId: "s1", projectRoot: root }
    );
    assert.equal(badOutside.isError, true);

    const okFile = await executeOpenWorkbenchViewTool(
      { view: "file", path: "report.md", anchor: "L1" },
      { rt: fakeRt, sessionId: "s1", projectRoot: root }
    );
    assert.equal(okFile.isError, undefined);

    const okDrafts = await executeOpenWorkbenchViewTool(
      { view: "changes_drafts", draftId: "draft-123" },
      { rt: fakeRt, sessionId: "s1", projectRoot: root }
    );
    assert.equal(okDrafts.isError, undefined);
    assert.equal(sent.length, 2);
  } finally {
    await moveToSystemTrash(root).catch(() => {});
    await moveToSystemTrash(dataDir).catch(() => {});
  }
});

test("foreground reads respect domain and busy-only calendars without requiring background indexing", async () => {
  const signal = new AbortController().signal;
  const accounts = [
    { id: "biz", name: "Desk", email: "desk@example.test", enabled: true },
    { id: "off", name: "Disabled", email: "old@example.test", enabled: false },
    { id: "home", name: "Home", email: "home@example.test", enabled: true, domainScope: "personal" },
  ];
  const feeds = [
    { id: "work", enabled: true },
    { id: "busy", enabled: true },
    { id: "home", enabled: true, domainScope: "personal" },
  ];
  const configStore = {
    loomSwitches: async () => ({ mailEnabled: true, calendarEnabled: true }),
    listMailAccounts: async () => accounts,
    listMailAccountsWithSecrets: async () => accounts,
    listCalendarFeeds: async () => feeds,
  };
  const global = { configStore } as unknown as OfficeConnectorToolRuntime;
  const rt: OfficeConnectorToolRuntime = { ...global, scope: { domain: "work", busyCalendarIds: ["busy"] } };
  const list = async (ctx: OfficeConnectorToolRuntime, name: string, field: string) =>
    JSON.parse((await executeOfficeConnectorTool(ctx, name, {}, signal)).outputText)[field].map(
      (row: { id: string }) => row.id
    );
  assert.deepEqual(await list(rt, "veloom_mail_list_accounts", "accounts"), ["biz"]);
  assert.deepEqual(await list(global, "veloom_mail_list_accounts", "accounts"), ["biz", "home"]);
  assert.deepEqual(await list(rt, "veloom_calendar_list_sources", "calendars"), ["work"]);
  assert.equal(
    (await executeOfficeConnectorTool(rt, "veloom_mail_search", { account: "home" }, signal)).isError,
    true
  );
  const restricted = buildDirectApiToolVisibilitySupplement({
    isLoomi: false,
    mounted: new Set(["veloom_document_render"]),
  });
  assert.match(restricted, /veloom_document_render/);
  assert.doesNotMatch(
    restricted,
    /veloom_mail_search|veloom_calendar_list_events|veloom_open_workbench_view|veloom_document_convert/
  );
  const summary = buildAcpMountedToolsSummary({ isLoomi: true, hasSurface: true, hasCharts: true }).join(
    "\n"
  );
  assert.doesNotMatch(
    summary,
    /veloom_mail_search|veloom_document_convert|veloom_git_inspect|veloom_transcribe_audio/
  );
});

test("two loopback IMAP accounts with matching UIDs return the selected body and original Reply-To under privacy protection", async (t) => {
  const first = await mailboxServer();
  t.after(first.close);
  const second = await mailboxServer();
  t.after(second.close);
  const when = new Date(Date.now() - 60000).toISOString();
  for (const [id, host] of [
    ["alpha", first],
    ["beta", second],
  ] as const) {
    host.account.id = id;
    host.account.email = id + "@example.test";
    host.inbox.push({
      id,
      when,
      arrived: when,
      title: "Review",
      body: "Content " + id,
      mimeHeaders: [
        "Cc: team@example.test",
        "Reply-To: owner@example.test",
        "Content-Type: text/plain; charset=utf-8",
      ],
    });
  }
  const rt = {
    configStore: {
      loomSwitches: async () => ({ mailEnabled: true, calendarEnabled: true }),
      listMailAccountsWithSecrets: async () => [first.account, second.account],
    },
  } as unknown as OfficeConnectorToolRuntime;
  const eg = createDynamicToolPiiShield({
    initialEnabled: true,
    privacyModeEnabled: true,
    isCloudModel: true,
  });
  const args = {
    account: eg.maskToolOutput(second.account.email),
    sender: eg.maskToolOutput("team@example.test"),
  };
  assert.notEqual(args.account, second.account.email);
  assert.deepEqual(eg.unmaskArgsForTool("mcp__other__veloom_mail_search", args), args);
  const ask = async (name: string, data: Record<string, unknown>) =>
    executeOfficeConnectorTool(rt, name, eg.unmaskArgsForTool(name, data), AbortSignal.timeout(5000));
  const hits = await ask("veloom_mail_search", args);
  assert.ok(!hits.isError, hits.outputText);
  const [hit] = JSON.parse(eg.maskToolOutput(hits.outputText)).messages;
  assert.ok(hit, hits.outputText);
  assert.ok(!JSON.stringify(hit).includes("@example.test"));
  const read = await ask("veloom_mail_read", { objectId: hit.objectId });
  const result = JSON.parse(read.outputText);
  assert.equal(result.account.id, second.account.id);
  assert.equal(result.message.body.trim(), "Content beta");
  assert.deepEqual(result.message.replyTo, ["owner@example.test"]);
  assert.ok((await ask("veloom_mail_read", { objectId: hit.objectId, account: "alpha" })).isError);
  second.account.enabled = false;
  assert.ok((await ask("veloom_mail_read", { objectId: hit.objectId })).isError);
  assert.equal(first.commands.length, 0);
  assert.ok(second.commands.some((line) => line.includes("BODY.PEEK[]")));
});
