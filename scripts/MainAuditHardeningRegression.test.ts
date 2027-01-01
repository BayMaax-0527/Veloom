import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import JSZip from "jszip";
import { validateElicitationUrl } from "../apps/desktop/src/AcpInteractions.js";
import { sanitizeSkill } from "../apps/desktop/src/BackupConfig.js";
import { parseIcsEvents } from "../apps/desktop/src/CalendarSense.js";
import { pruneExpiredCliScreenshots } from "../apps/desktop/src/CliToolMediaStore.js";
import { decodeRfc2047Header, parseRawMimeMessage } from "../apps/desktop/src/MailClient.js";
import { editDocxInPlace, editXlsxInPlace } from "../apps/desktop/src/OfficeInPlaceEditor.js";
import {
  evaluateShellCommandPolicy,
  isProtectedSensitiveFile,
  resolveTrustedExternalPath,
} from "../apps/desktop/src/SecurityRules.js";
import { assertSafePublicHttpUrl, isPrivateOrReservedIp } from "../apps/desktop/src/WorkspaceToolsExtra.js";
import { DEFAULT_PERMISSION_POLICY } from "../packages/config-store/src/StoreHelpers.js";
import { createDefaultMindMap, parseMindMapDraftItems } from "../packages/shared/src/Mindmap.js";
import { generatePptxBuffer, generateXlsxBuffer } from "../packages/shared/src/OfficeDeliverables.js";

async function makeTempDir(prefix: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), prefix)));
}

test("Shell policy blocks newline/background/subshell/redirect bypasses while preserving safe chains", () => {
  const policy = DEFAULT_PERMISSION_POLICY;
  // Deny bypasses via newline, single &, command substitution, backticks
  assert.equal(evaluateShellCommandPolicy("ls .\nrm -rf /", policy).decision, "deny");
  assert.equal(evaluateShellCommandPolicy("ls . & rm -rf ~", policy).decision, "deny");
  assert.equal(evaluateShellCommandPolicy("ls $(sudo whoami)", policy).decision, "deny");
  assert.equal(evaluateShellCommandPolicy("git status `sudo id`", policy).decision, "deny");

  // Output redirection and benign command substitutions must NOT be auto-allowed
  assert.equal(evaluateShellCommandPolicy("git status > ~/.zshrc", policy).decision, "ask");
  assert.equal(evaluateShellCommandPolicy("ls $(echo .)", policy).decision, "ask");

  // Safe allowlisted chains still auto-allow
  assert.equal(evaluateShellCommandPolicy("git status && ls -la", policy).decision, "allow");
});

test("SSRF & elicitation URL validation blocks IPv4-mapped IPv6 targets and allows public fc*/fd* domains", async () => {
  // IPv4-mapped / IPv4-translated / NAT64 IPv6 must all be blocked
  assert.equal(isPrivateOrReservedIp("::ffff:7f00:1"), true);
  assert.equal(isPrivateOrReservedIp("::ffff:127.0.0.1"), true);
  assert.equal(isPrivateOrReservedIp("::ffff:a9fe:a9fe"), true);
  assert.equal(isPrivateOrReservedIp("::ffff:0:7f00:1"), true);
  assert.equal(isPrivateOrReservedIp("64:ff9b::7f00:1"), true);
  assert.equal(isPrivateOrReservedIp("fe90::1"), true);

  await assert.rejects(() => assertSafePublicHttpUrl("http://[::ffff:127.0.0.1]/"));
  await assert.rejects(() => assertSafePublicHttpUrl("http://[::ffff:169.254.169.254]/latest/meta-data/"));
  assert.equal(validateElicitationUrl("https://[::ffff:127.0.0.1]/admin"), null);
  assert.equal(validateElicitationUrl("https://[::ffff:169.254.169.254]/latest/meta-data"), null);
  assert.equal(validateElicitationUrl("https://[fe90::1]/login"), null);

  // Legitimate public domains starting with fc* / fd* MUST be allowed
  assert.equal(validateElicitationUrl("https://fcm.googleapis.com/auth"), "https://fcm.googleapis.com/auth");
  assert.equal(validateElicitationUrl("https://fdic.gov/login"), "https://fdic.gov/login");
});

test("resolveTrustedExternalPath canonicalizes intermediate directory symlinks for protected-file checks", async (t) => {
  const root = await makeTempDir("veloom-ext-symlink-");
  try {
    const shared = join(root, "shared");
    const secrets = join(shared, "secrets");
    await mkdir(secrets, { recursive: true });
    await writeFile(join(secrets, "config.txt"), "top-secret", "utf8");
    try {
      await symlink(secrets, join(shared, "public"));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
        t.skip("symlink requires elevation on Windows");
        return;
      }
      throw err;
    }

    const rawAttempt = join(shared, "public", "config.txt");
    assert.equal(
      isProtectedSensitiveFile(rawAttempt, DEFAULT_PERMISSION_POLICY.protectedFilePatterns).protected,
      false
    );

    const canonical = await resolveTrustedExternalPath(rawAttempt, [shared], root);
    assert.equal(canonical, join(secrets, "config.txt"));
    assert.equal(
      isProtectedSensitiveFile(canonical!, DEFAULT_PERMISSION_POLICY.protectedFilePatterns).protected,
      true
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Mail MIME parser handles nested multipart + GBK headers, and ICS parser ignores nested VALARM", () => {
  const nestedMime = [
    "Message-ID: <nested-1@example.com>",
    "Subject: =?GBK?B?suLK1NPKvP4=?=",
    "From: alice@example.com",
    "To: bob@example.com",
    'Content-Type: multipart/mixed; boundary="OUTER"',
    "",
    "--OUTER",
    'Content-Type: multipart/alternative; boundary="INNER"',
    "",
    "--INNER",
    'Content-Type: text/plain; charset="utf-8"',
    "",
    "这是嵌套多段邮件正文内容",
    "--INNER",
    'Content-Type: text/html; charset="utf-8"',
    "",
    "<p>HTML 内容</p>",
    "--INNER--",
    "--OUTER",
    'Content-Type: application/pdf; name="report.pdf"',
    'Content-Disposition: attachment; filename="report.pdf"',
    "",
    "BINARYDATA",
    "--OUTER--",
  ].join("\r\n");

  const parsed = parseRawMimeMessage(nestedMime);
  assert.equal(parsed.subject, "测试邮件");
  assert.equal(parsed.textBody, "这是嵌套多段邮件正文内容");
  assert.equal(decodeRfc2047Header("=?GB18030?B?suLK1NPKvP4=?="), "测试邮件");

  const now = Date.parse("2026-12-10T10:00:00Z");
  const ics = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:evt-valarm-1",
    "DTSTART:20261210T120000Z",
    "DTEND:20261210T130000Z",
    "SUMMARY:Q4 复盘评审会",
    "DESCRIPTION:真实议程与参会链接 https://meet.example/q4",
    "BEGIN:VALARM",
    "ACTION:DISPLAY",
    "DESCRIPTION:Reminder",
    "SUMMARY:Alarm Summary Should Be Ignored",
    "END:VALARM",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const events = parseIcsEvents(ics, now);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.summary, "Q4 复盘评审会");
  assert.equal(events[0]!.description, "真实议程与参会链接 https://meet.example/q4");
});

test("Office OOXML, MindMap update_node, BackupConfig skill JSON, and fallback CLI screenshot pruning", async () => {
  const root = await makeTempDir("veloom-office-audit-");
  try {
    // 1. Excel: History & quoted sheet names + fullCalcOnLoad on ExcelJS workbook without calcChain
    const xlsxBuf = await generateXlsxBuffer({
      title: "财务测试",
      sheets: [
        {
          name: "History",
          headers: ["项目", "金额"],
          rows: [
            ["A", 10],
            ["B", 20],
            ["合计", "=SUM(B2:B3)"],
          ],
        },
        { name: "'Summary'", headers: ["项"], rows: [["ok"]] },
      ],
    });
    const originalZip = await JSZip.loadAsync(xlsxBuf);
    assert.match(await originalZip.file("xl/workbook.xml")!.async("text"), /fullCalcOnLoad="1"/);
    const xlsxPath = join(root, "calc.xlsx");
    await writeFile(xlsxPath, xlsxBuf);
    await editXlsxInPlace(xlsxPath, [{ op: "set_cell", sheet: "Sheet1", cell: "B2", value: 999 }]);
    const editedZip = await JSZip.loadAsync(await (await import("node:fs/promises")).readFile(xlsxPath));
    const wbXml = await editedZip.file("xl/workbook.xml")!.async("text");
    assert.match(wbXml, /fullCalcOnLoad="1"/);
    await assert.rejects(() =>
      editXlsxInPlace(xlsxPath, [
        { op: "bogus_op" } as unknown as Parameters<typeof editXlsxInPlace>[1][number],
      ])
    );

    // 2. PPTX: empty two_column side has valid <a:p>, notesSlide has back-rels, control chars stripped
    const pptBuf = await generatePptxBuffer({
      title: "演示\x0b标题",
      slides: [
        {
          layout: "two_column",
          title: "对比",
          leftTitle: "左列",
          leftBullets: ["要点\x0b一"],
          rightBullets: [],
        },
        { layout: "bullets", title: "备注页", bullets: ["正文"], notes: "演讲\x0b备注" },
      ],
    });
    const pptZip = await JSZip.loadAsync(pptBuf);
    const slide2Xml = await pptZip.file("ppt/slides/slide2.xml")!.async("text");
    assert.doesNotMatch(slide2Xml, /<a:lstStyle\/><\/p:txBody>/);
    assert.equal(slide2Xml.includes("\x0b"), false);
    const notesRel = await pptZip.file("ppt/notesSlides/_rels/notesSlide3.xml.rels")?.async("text");
    assert.ok(notesRel && notesRel.includes("../slides/slide3.xml"));

    // 3. DOCX: inline <w:pPr><w:sectPr> not corrupted by append_paragraph + textbox does not drop trailing runs
    const docZip = new JSZip();
    docZip.file(
      "word/document.xml",
      '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
        "<w:p><w:pPr><w:sectPr/></w:pPr><w:r><w:t>Before </w:t></w:r>" +
        "<w:r><w:drawing><w:txbxContent><w:p><w:r><w:t>Box</w:t></w:r></w:p></w:txbxContent></w:drawing></w:r>" +
        "<w:r><w:t>TARGET</w:t></w:r></w:p></w:body></w:document>"
    );
    const docxPath = join(root, "tbx.docx");
    await writeFile(docxPath, await docZip.generateAsync({ type: "nodebuffer" }));
    const docxRes = await editDocxInPlace(docxPath, [
      { op: "replace_text", find: "TARGET", replace: "REPLACED\x0bOK" },
      { op: "append_paragraph", text: "末尾段落" },
    ]);
    assert.equal(docxRes.replacements, 1);
    assert.equal(docxRes.appendedParagraphs, 1);
    const nextDocXml = await (
      await JSZip.loadAsync(await (await import("node:fs/promises")).readFile(docxPath))
    )
      .file("word/document.xml")!
      .async("text");
    assert.ok(nextDocXml.includes("REPLACEDOK"));
    assert.equal(nextDocXml.includes("\x0b"), false);
    assert.ok(nextDocXml.includes("<w:pPr><w:sectPr/></w:pPr>"));
    assert.ok(
      nextDocXml.endsWith(
        '<w:p><w:r><w:t xml:space="preserve">末尾段落</w:t></w:r></w:p></w:body></w:document>'
      )
    );

    // 4. MindMap update_node preserves url/filePath-only edits
    const baseMap = createDefaultMindMap("主题");
    const firstChildId = baseMap.nodes[baseMap.rootId]!.children[0]!;
    const draftItems = parseMindMapDraftItems(
      baseMap,
      JSON.stringify({ ops: [{ op: "update_node", nodeId: firstChildId, url: "https://example.com/spec" }] })
    );
    assert.equal(draftItems.length, 1);
    assert.equal(draftItems[0]!.url, "https://example.com/spec");

    // 5. BackupConfig sanitizeSkill tolerates non-object env/headers arrays
    const scrubbed = sanitizeSkill(
      "meta.json",
      Buffer.from(JSON.stringify({ env: ["NODE_ENV"], headers: ["X-Test"] }))
    );
    assert.deepEqual(JSON.parse(scrubbed.toString("utf8")), { env: ["NODE_ENV"], headers: ["X-Test"] });

    // 6. pruneExpiredCliScreenshots prunes cli-media/<provider>/<session> at session level, preserving recent sessions
    const dataDir = join(root, "app-data");
    const providerDir = join(dataDir, "cli-media", "codex");
    const oldSessionDir = join(providerDir, "sess-old");
    const newSessionDir = join(providerDir, "sess-new");
    await mkdir(oldSessionDir, { recursive: true });
    await mkdir(newSessionDir, { recursive: true });
    const oldShot = join(oldSessionDir, "shot-1.png");
    const newShot = join(newSessionDir, "shot-2.png");
    await writeFile(oldShot, "old");
    await writeFile(newShot, "new");
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    await utimes(oldShot, tenDaysAgo, tenDaysAgo);
    await utimes(oldSessionDir, tenDaysAgo, tenDaysAgo);
    await utimes(providerDir, tenDaysAgo, tenDaysAgo);

    await pruneExpiredCliScreenshots({ dataDir, homeDir: join(root, "empty-home") });
    await assert.rejects(() => stat(oldSessionDir));
    assert.equal((await stat(newShot)).isFile(), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Quick Chat expand/collapse, instant hover tooltips, and /compact slash command", async () => {
  const { readFile } = await import("node:fs/promises");
  const { buildSlashOptions } = await import("../packages/ui/src/components/ComposerHelpers.js");
  const [navSrc, titlebarSrc, quickChatSrc, chatActionsSrc, chatSlashSrc, shellCss] = await Promise.all([
    readFile("packages/ui/src/app/UseAppNavigation.ts", "utf8"),
    readFile("packages/ui/src/app/AppTitlebar.tsx", "utf8"),
    readFile("packages/ui/src/app/AppQuickChat.tsx", "utf8"),
    readFile("packages/ui/src/app/UseChatActions.ts", "utf8"),
    readFile("packages/ui/src/app/ChatSlashCommands.ts", "utf8"),
    readFile("packages/ui/src/styles/theme/ThemeShell.css", "utf8"),
  ]);
  const combinedChatActionsSrc = `${chatActionsSrc}\n${chatSlashSrc}`;

  // Expanding quick chat records origin tab; collapsing restores origin tab + quick chat panel
  assert.match(navSrc, /quickChatReturnOrigin/);
  assert.match(navSrc, /async function collapseBackToQuickChat\(\)/);
  assert.match(navSrc, /setQuickShowTranscript\(true\);\s*setQuickOpen\(true\);/);

  // Titlebar Minimize2 button is dedicated strictly to collapsing back to Quick Chat; compact removed from titlebar
  assert.match(
    titlebarSrc,
    /aria-label=\{t\("titlebar\.collapseQuickChatAria"\)\}[\s\S]*onClick=\{onCollapseToQuickChat\}[\s\S]*<Minimize2/
  );
  assert.doesNotMatch(titlebarSrc, /压缩/);

  // Quick Chat header buttons carry instant optical hover tooltips (data-tooltip) backed by GlobalOpticalTooltip portal
  const mainTsxSrc = await readFile(join(process.cwd(), "packages/ui/src/Main.tsx"), "utf8");
  assert.match(quickChatSrc, /data-tooltip=\{t\("ah\.quick\.backToBar"\)\}/);
  assert.match(
    quickChatSrc,
    /data-tooltip=\{quickDocked \? t\("ah\.quick\.unpinRight"\) : t\("ah\.quick\.pinRight"\)\}/
  );
  assert.match(quickChatSrc, /data-tooltip=\{t\("ah\.quick\.openFullChat"\)\}/);
  assert.match(quickChatSrc, /data-tooltip=\{t\("ah\.quick\.collapseTooltip"\)\}/);
  assert.match(shellCss, /\.vl-optical-tooltip\s*\{/);
  assert.match(mainTsxSrc, /<GlobalOpticalTooltip\s*\/>/);

  // /compact is always available in slash commands (even for Direct API engines with empty availableCommands)
  const directApiSlash = buildSlashOptions("comp", [], [], []);
  assert.equal(
    directApiSlash.some((o) => o.name === "compact" && o.category === "command"),
    true
  );
  assert.match(combinedChatActionsSrc, /\^\\\/compact\$/);
  assert.match(combinedChatActionsSrc, /await (?:handle|on)CompactSession\(\);/);
});
