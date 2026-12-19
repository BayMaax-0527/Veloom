import assert from "node:assert/strict";
import { mkdirSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Socket, type AddressInfo } from "node:net";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { MailAccountConfig } from "../../packages/shared/src/OfficeConnectorTypes.js";
import type { DeliveryReview, DeliverySelection } from "../../packages/shared/src/LoomDelivery.js";
import {
  DeliveryJournal,
  type DeliveryCommand,
  type DeliveryResult,
} from "../../packages/context-loom/src/core/Delivery.js";
import { iso } from "../../packages/context-loom/src/core/Contracts.js";
import {
  DesktopDelivery,
  type ConfirmDelivery,
  type ConfirmDeliveryBatch,
  type DeliveryAccess,
} from "../../apps/desktop/src/CoreDelivery.js";
import { projectBinding, readProject } from "../../apps/desktop/src/CoreSources.js";
import { mailBinding, readMailbox } from "../../apps/desktop/src/CoreMail.js";
import { noon, owner, samples } from "./CoreSamples.js";
import { setUp, task } from "./CoreHarness.js";

// Only the loopback interface, a random free port and fake credentials are used.
async function endpoint(t: TestContext, ready: (socket: Socket) => void) {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.setNoDelay();
    socket.setEncoding("utf8");
    ready(socket);
  });
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", done);
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((done) => server.close(() => done()));
  });
  return (server.address() as AddressInfo).port;
}

export async function deliveryServices(t: TestContext, extraHeaders: string[]) {
  const account: MailAccountConfig = {
    id: "local",
    name: "回环测试邮箱",
    preset: "custom",
    email: "chen@example.test",
    username: "chen@example.test",
    password: "loopback-secret",
    hasPassword: true,
    enabled: true,
    imapHost: "127.0.0.1",
    imapPort: 0,
    imapTls: false,
    smtpHost: "127.0.0.1",
    smtpPort: 0,
    smtpTls: false,
    domainScope: "work",
  };
  const original = [
    "Message-ID: <ask@example.test>",
    "Subject: 统计",
    "From: lead@example.test",
    "To: chen@example.test",
    "Date: Mon, 07 Dec 2026 05:00:00 GMT",
    "Content-Type: text/plain; charset=utf-8",
    ...extraHeaders,
    "",
    samples.ask,
  ].join("\r\n");
  const events = {
    inbox: [original],
    sent: [] as string[],
    imap: [] as string[],
    smtp: [] as string[],
    payloads: [] as string[],
    imapConnections: 0,
    smtpConnections: 0,
    validity: 99,
    specialSent: true,
    literalSent: false,
    wrongUid: false,
    appendSent: true,
    response: "250 accepted\r\n",
    onData: async () => {},
    onAuth: () => {},
    threadSearch: [] as string[],
    threadReply: (row: string): string | false => row,
  };
  account.imapPort = await endpoint(t, (socket) => {
    events.imapConnections++;
    socket.write("* OK test\r\n");
    let login = false,
      folder = "",
      pending = "";
    socket.on("data", (chunk) => {
      pending += chunk;
      while (pending.includes("\r\n")) {
        const [line] = pending.split("\r\n");
        pending = pending.slice(line.length + 2);
        const [tag, verb] = line.split(" ");
        const command = line.slice(tag.length + 1);
        events.imap.push(verb === "LOGIN" ? "LOGIN" : command);
        const finish = (ok: boolean) => socket.write(tag + (ok ? " OK" : " NO") + " done\r\n");
        const messages = folder === "Sent" ? events.sent : events.inbox;
        if (verb === "LOGIN") {
          login = command === 'LOGIN "chen@example.test" "loopback-secret"';
          finish(login);
        } else if (!login) finish(false);
        else if (command === 'LIST "" "*"') {
          if (events.specialSent && events.literalSent) socket.write('* LIST (\\Sent) "/" {9}\r\n已发送\r\n');
          else if (events.specialSent) socket.write('* LIST (\\Sent) "/" "Sent"\r\n');
          finish(true);
        } else if (/^EXAMINE "(INBOX|Sent|已发送)"$/.test(command)) {
          folder = command.split('"')[1].replace("已发送", "Sent");
          socket.write("* OK [UIDVALIDITY " + events.validity + "] valid\r\n");
          finish(true);
        } else if (folder && command.startsWith("UID SEARCH SINCE ")) {
          socket.write("* SEARCH" + messages.map((_, i) => " " + (i + 1)).join("") + "\r\n");
          finish(true);
        } else if (
          folder &&
          /^UID FETCH \d+ \(UID BODY\.PEEK\[HEADER\.FIELDS \((FROM|TO)\)\]\)$/.test(command)
        ) {
          const uid = Number(command.split(" ")[2]);
          const raw = messages[uid - 1];
          const field = command.includes("(FROM)") ? "FROM" : "TO";
          const header = (raw?.match(new RegExp("^" + field + ": .+$", "im"))?.[0] ?? "") + "\r\n\r\n";
          socket.write(
            "* 1 FETCH (UID " +
              uid +
              " BODY[HEADER.FIELDS (" +
              field +
              ")] {" +
              Buffer.byteLength(header) +
              "}\r\n" +
              header +
              ")\r\n"
          );
          finish(!!raw);
        } else if (folder === "INBOX" && command.startsWith("UID SEARCH OR ")) {
          events.threadSearch.push(command);
          const terms = [...command.matchAll(/HEADER (In-Reply-To|References) "(<[^"]+>)"/g)];
          if (
            ![2, 4].includes(terms.length) ||
            command !==
              "UID SEARCH " +
                (terms.length === 4 ? "OR " : "") +
                terms.map(([raw], i) => (i % 2 ? "" : "OR ") + raw).join(" ")
          ) {
            finish(false);
            continue;
          }
          const ids = messages.flatMap((raw, i) => {
            const headers = raw
              .split("\r\n\r\n", 1)[0]
              .replace(/\r\n[ \t]+/g, " ")
              .toLowerCase()
              .split("\r\n");
            return terms.some(([, name, id]) =>
              headers.some((h) => h.startsWith(name.toLowerCase() + ":") && h.includes(id.toLowerCase()))
            )
              ? [i + 1]
              : [];
          });
          const row = events.threadReply(["* SEARCH", ...ids].join(" "));
          if (row !== false && row) socket.write(row + "\r\n");
          finish(row !== false);
        } else if (
          folder === "Sent" &&
          /^UID SEARCH HEADER (In-Reply-To|Message-ID) "<[^"]+>"$/.test(command)
        ) {
          const header = command.split(" ")[3] + ": " + command.split('"')[1];
          const rows = messages.map((raw, i) =>
            raw.split("\r\n\r\n")[0].split("\r\n").includes(header) ? " " + (i + 1) : ""
          );
          socket.write("* SEARCH" + rows.join("") + "\r\n");
          finish(true);
        } else if (
          folder &&
          /^UID FETCH \d+(?:,\d+)* \(UID RFC822\.SIZE BODY\.PEEK\[HEADER\.FIELDS \(DATE\)\](?: INTERNALDATE)?\)$/.test(
            command
          )
        ) {
          for (const id of command.split(" ")[2].split(",").map(Number)) {
            const raw = messages[id - 1];
            if (!raw) continue;
            const date = raw.match(/^Date: .+$/m)![0] + "\r\n\r\n";
            const internal =
              new Date(date.slice(6).trim())
                .toUTCString()
                .slice(5, 25)
                .replace(/^(\d+) (\w+) /, "$1-$2-") + " +0000";
            socket.write(
              "* " +
                id +
                " FETCH (UID " +
                id +
                (command.includes(" INTERNALDATE") ? ' INTERNALDATE "' + internal + '"' : "") +
                " RFC822.SIZE " +
                Buffer.byteLength(raw) +
                " BODY[HEADER.FIELDS (DATE)] {" +
                Buffer.byteLength(date) +
                "}\r\n" +
                date +
                ")\r\n"
            );
          }
          finish(true);
        } else if (folder && /^UID FETCH \d+ \(UID BODY\.PEEK\[\]\)$/.test(command)) {
          const id = Number(command.split(" ")[2]);
          const raw = messages[id - 1];
          if (!raw) {
            finish(false);
            continue;
          }
          socket.write(
            "* " +
              id +
              " FETCH (UID " +
              (events.wrongUid ? id + 1 : id) +
              " BODY[] {" +
              Buffer.byteLength(raw) +
              "}\r\n" +
              raw +
              ")\r\n"
          );
          finish(true);
        } else finish(false);
      }
    });
  });
  account.smtpPort = await endpoint(t, (socket) => {
    events.smtpConnections++;
    socket.write("220 test server\r\n");
    let pending = "",
      body = false,
      login = false;
    const lines: string[] = [];
    socket.on("data", (chunk) => {
      pending += chunk;
      while (pending.includes("\r\n")) {
        const [line] = pending.split("\r\n");
        pending = pending.slice(line.length + 2);
        if (body) {
          if (line !== ".") {
            lines.push(line);
            continue;
          }
          body = false;
          const payload = lines.join("\r\n");
          events.payloads.push(payload);
          if (events.appendSent) events.sent.push(payload);
          socket.end(events.response);
          continue;
        }
        events.smtp.push(line.startsWith("AUTH ") ? "AUTH" : line);
        if (line === "EHLO veloom.local") socket.write("250-test\r\n250 AUTH PLAIN\r\n");
        else if (
          line ===
          "AUTH PLAIN " + Buffer.from("\0chen@example.test\0loopback-secret").toString("base64")
        ) {
          events.onAuth();
          login = true;
          socket.write("235 OK\r\n");
        } else if (login && (line.startsWith("MAIL FROM:") || line.startsWith("RCPT TO:")))
          socket.write("250 OK\r\n");
        else if (login && line === "DATA") {
          body = true;
          void events.onData().then(
            () => {
              if (!socket.destroyed) socket.write("354 go ahead\r\n");
            },
            () => socket.destroy()
          );
        } else socket.end("550 refused\r\n");
      }
    });
  });
  return { events, account };
}

interface Hooks {
  enabled: boolean;
  paused: string[];
  before?: (command: DeliveryCommand) => void;
  after?: (command: DeliveryCommand, result: DeliveryResult) => void;
  confirm?: ConfirmDelivery;
  confirmBatch?: ConfirmDeliveryBatch;
  changed?: () => void;
  trash?: (area: string) => Promise<void>;
  written?: (path: string) => void;
}

export async function deliverySample(t: TestContext, headers: string[] = [], pair = false, roster = "") {
  const { events, account } = await deliveryServices(t, headers);
  if (pair) events.inbox.push(events.inbox[0].replace("<ask@", "<other@").replace("lead@", "partner@"));
  const h = setUp(t, []);
  const project = { id: "one", name: "测试项目", path: join(h.root, "p") };
  mkdirSync(project.path);
  const path = join(project.path, "说明书.md");
  const guide = "\uFEFF" + samples.guide;
  const originals = { "说明书.md": guide, "要求.md": samples.pilot, "依据.md": samples.approved + roster };
  const date = new Date("2026-12-07T04:00:00.000Z");
  for (const [file, text] of Object.entries(originals)) {
    const name = join(project.path, file);
    writeFileSync(name, text, { mode: 0o640 });
    utimesSync(name, date, date);
  }
  const workspace = await projectBinding(project);
  const inbox = mailBinding(account, "mail"),
    sent = mailBinding(account, "sent");
  const selection = { ...owner, projectIds: [project.id], mailIds: [account.id] };
  h.configure([workspace, inbox, sent], selection);
  const signal = new AbortController().signal;
  for await (const page of readProject(workspace, project, noon, signal)) {
    assert.deepEqual(page.gaps, []);
    h.set(workspace, ...page.items);
  }
  for (const source of [inbox, sent]) {
    for await (const page of readMailbox(account, source, noon, signal)) {
      assert.deepEqual(page.gaps, []);
      h.set(source, ...page.items);
    }
  }
  const progress = await h.run();
  assert.equal(progress.status, "completed", JSON.stringify(progress.issues));
  events.imap.length = 0;
  events.imapConnections = 0;
  const hooks: Hooks = { enabled: true, paused: [] };
  const accounts = [account];
  const writer = {
    current: new DeliveryJournal(h.journal),
    async call(_operation: "delivery", request: DeliveryCommand) {
      const command = structuredClone(request);
      hooks.before?.(command);
      const result = structuredClone(writer.current.handle(command));
      hooks.after?.(command, result);
      return result;
    },
  };
  const confirms: DeliveryReview[] = [];
  const batches: DeliveryReview[][] = [];
  const access = async (): Promise<DeliveryAccess> => {
    const auth = h.db.auth;
    if (hooks.paused.length) Object.assign(auth.selection, { paused: hooks.paused });
    return {
      auth,
      enabled: hooks.enabled,
      options: { selection: auth.selection, projects: [project] },
      excludedRoot: "",
    };
  };
  const trashArea = join(h.root, "回收");
  const make = (batch = true) => {
    const desktop = new DesktopDelivery(
      { dataDir: h.root, configStore: { listMailAccountsWithSecrets: async () => accounts } },
      writer,
      access,
      async (review, window) => {
        confirms.push(structuredClone(review));
        return hooks.confirm?.(review, window) ?? true;
      },
      () => hooks.changed?.(),
      {
        now: () => h.journal.now(),
        confirmBatch: batch
          ? async (views, window) => {
              batches.push(structuredClone(views));
              return hooks.confirmBatch?.(views, window) ?? true;
            }
          : undefined,
        trash: async (area) => {
          if (hooks.trash) await hooks.trash(area);
          else renameSync(area, trashArea);
        },
        written: (file) => hooks.written?.(file),
      }
    );
    t.after(() => desktop.close());
    return desktop;
  };
  const desktop = make();
  const item = (kind = "draft"): DeliverySelection => {
    const doc = h.docs.list().find((d) => d.proposals.some((p) => p.kind === kind && p.state === "preview"));
    assert.ok(doc, "Missing " + kind + " preview");
    return { id: doc.id, revision: doc.revision, proposal: doc.proposals.find((p) => p.kind === kind)!.id };
  };
  const edit = (body = "修改后的回信正文。") => {
    const d = item();
    return h.docs.change("preview", { ...task(d.id, d.revision), proposal: d.proposal, body });
  };
  const issue = async (kind = "draft", delay = 0) => {
    const { reviewId } = await desktop.deliveryReview(item(kind));
    return desktop.deliveryIssue({ reviewId, ...(delay ? { notBefore: iso(h.journal.now() + delay) } : {}) });
  };
  return {
    events,
    account,
    accounts,
    hooks,
    h,
    inbox,
    sent,
    workspace,
    desktop,
    writer,
    confirms,
    batches,
    make,
    project,
    issue,
    item,
    edit,
    trashArea,
    path,
    guide,
  };
}
