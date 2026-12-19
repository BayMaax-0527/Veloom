import { createServer, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import type { MailAccountConfig } from "../../packages/shared/src/OfficeConnectorTypes.js";

export interface MailSample {
  id: string;
  body: string;
  title: string;
  reply?: string;
  ccOnly?: boolean;
  to?: string;
  sender?: string;
  when?: string;
  arrived?: string;
  internalDate?: string;
  literalBytes?: number;
  uidAfterBody?: boolean;
  dateHeader?: string;
  metadataUid?: number;
  mimeHeaders?: string[];
}

/** A loopback IMAP test service. Any attempt to change state or speak SMTP is a test failure. */
export async function mailboxServer(sentName = "Sent", literalName = false) {
  const quoted = '"' + sentName.replaceAll("\\", "\\\\").replaceAll('"', '\\"') + '"';
  const inbox: MailSample[] = [];
  const sent: MailSample[] = [];
  const commands: string[] = [];
  const sockets = new Set<Socket>();
  let failSent = false,
    validity = 99,
    specialSent = true;
  const refused = new Set<number>();
  const gone = new Set<number>();
  const wrongUid = new Set<number>();
  const missingSize = new Set<number>();
  const duplicateSize = new Set<number>();
  const account: MailAccountConfig = {
    id: "test",
    name: "样本邮箱",
    preset: "custom",
    email: "chen@example.test",
    imapHost: "127.0.0.1",
    imapPort: 0,
    imapTls: false,
    smtpHost: "",
    smtpPort: 0,
    smtpTls: false,
    username: "chen@example.test",
    password: "local-placeholder",
    enabled: true,
    hasPassword: true,
    domainScope: "work",
  };
  const mailDate = (item: MailSample, outgoing: boolean) =>
    new Date(item.when ?? (outgoing ? "2026-12-08T03:01:00Z" : "2026-12-07T05:00:00Z")).toUTCString();
  const render = (item: MailSample, outgoing: boolean) => {
    const address = outgoing ? "lead@example.test" : item.ccOnly ? "other@example.test" : account.email;
    return [
      "Message-ID: <" + item.id + "@example.test>",
      ...(item.reply ? ["In-Reply-To: <" + item.reply + "@example.test>"] : []),
      "Subject: " + item.title,
      "From: " + (item.sender ?? (outgoing ? account.email : "lead@example.test")),
      "To: " + (item.to ?? address),
      ...(item.ccOnly ? ["Cc: " + account.email] : []),
      "Date: " + mailDate(item, outgoing),
      ...(item.mimeHeaders ?? ["Content-Type: text/plain; charset=utf-8"]),
      "",
      item.body,
    ].join("\r\n");
  };
  const server = createServer((socket) => {
    socket.setNoDelay(true);
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.write("* OK local test only\r\n");
    let folder = "",
      pending = "",
      login = false;
    socket.on("data", (chunk) => {
      pending += String(chunk);
      while (pending.includes("\r\n")) {
        const [line] = pending.split("\r\n");
        pending = pending.slice(line.length + 2);
        const [tag, verb] = line.split(" ");
        const command = line.slice(tag.length + 1);
        commands.push(verb === "LOGIN" ? "LOGIN" : command);
        const finish = (ok: boolean) => socket.write(tag + (ok ? " OK" : " NO") + " end\r\n");
        if (verb === "LOGIN") {
          login = command === 'LOGIN "chen@example.test" "local-placeholder"';
          finish(login);
        } else if (!login) finish(false);
        else if (verb === "LIST") {
          const mailbox = literalName ? "{" + Buffer.byteLength(sentName) + "}\r\n" + sentName : quoted;
          socket.write("* LIST (" + (specialSent ? "\\Sent" : "") + ') "/" ' + mailbox + "\r\n");
          finish(true);
        } else if (verb === "EXAMINE") {
          folder = command === "EXAMINE " + quoted ? "sent" : "inbox";
          socket.write("* OK [UIDVALIDITY " + validity + "] valid\r\n");
          finish(folder !== "sent" || !failSent);
        } else if (folder && command.startsWith("UID SEARCH SINCE ")) {
          const messages = folder === "sent" ? sent : inbox;
          socket.write(
            "* SEARCH" + messages.map((_, i) => (gone.has(i + 1) ? "" : " " + (i + 1))).join("") + "\r\n"
          );
          finish(true);
        } else if (
          folder &&
          /^UID FETCH \d+ \(UID BODY\.PEEK\[HEADER\.FIELDS \((FROM|TO|IN-REPLY-TO REFERENCES)\)\]\)$/.test(
            command
          )
        ) {
          const uid = Number(command.split(" ")[2]);
          const item = (folder === "sent" ? sent : inbox)[uid - 1];
          if (!item) {
            finish(false);
            continue;
          }
          const fields = command.includes("(FROM)")
            ? "FROM"
            : command.includes("(TO)")
              ? "TO"
              : "IN-REPLY-TO REFERENCES";
          const header =
            render(item, folder === "sent")
              .split("\r\n\r\n")[0]
              .split("\r\n")
              .filter((line) => fields.split(" ").includes(line.split(":")[0].toUpperCase()))
              .join("\r\n") + "\r\n\r\n";
          socket.write(
            "* 1 FETCH (UID " +
              uid +
              " BODY[HEADER.FIELDS (" +
              fields +
              ")] {" +
              Buffer.byteLength(header) +
              "}\r\n" +
              header +
              ")\r\n"
          );
          finish(true);
        } else if (
          folder &&
          /^UID FETCH \d+(?:,\d+){0,15} \(UID RFC822\.SIZE BODY\.PEEK\[HEADER\.FIELDS \(DATE\)\] INTERNALDATE\)$/.test(
            command
          )
        ) {
          const outgoing = folder === "sent";
          const messages = outgoing ? sent : inbox;
          // Sequences, response order and attribute order are independent of the requested UIDs.
          for (const uid of command.split(" ")[2].split(",").map(Number).reverse()) {
            const item = messages[uid - 1];
            if (!item || missingSize.has(uid)) continue;
            const bytes = item.literalBytes ?? Buffer.byteLength(render(item, outgoing));
            const header = item.dateHeader ?? "Date: " + mailDate(item, outgoing) + "\r\n\r\n";
            const arrival = new Date(item.arrived ?? mailDate(item, outgoing)).toUTCString();
            const internal =
              item.internalDate ??
              arrival.slice(5, 16).replaceAll(" ", "-") + " " + arrival.slice(17, 25) + " +0000";
            const identifier = "UID " + (item.metadataUid ?? uid) + ' INTERNALDATE "' + internal + '"';
            const literal =
              (uid % 2 ? 'BODY[HEADER.FIELDS ("Date")]' : "BODY[HEADER.FIELDS (DATE)]") +
              " {" +
              Buffer.byteLength(header) +
              "}\r\n" +
              header;
            const attrs =
              uid % 2
                ? literal + " RFC822.SIZE " + bytes + " " + identifier
                : identifier + " RFC822.SIZE " + bytes + " " + literal;
            const line = "* " + (uid + 9) + " FETCH (" + attrs + ")\r\n";
            socket.write(line);
            if (duplicateSize.has(uid)) socket.write(line);
          }
          finish(true);
        } else if (folder && /^UID FETCH \d+ \(UID BODY\.PEEK\[\]\)$/.test(command)) {
          const uid = Number(command.split(" ")[2]);
          const outgoing = folder === "sent";
          const item = (outgoing ? sent : inbox)[uid - 1];
          if (!item || refused.has(uid)) {
            finish(false);
            continue;
          }
          const raw = render(item, outgoing);
          if (item.literalBytes && item.literalBytes > 32 * 1024 * 1024) {
            // The legacy reader aborts on the literal header alone. No huge allocation is needed.
            socket.end("* " + uid + " FETCH (UID " + uid + " BODY[] {" + item.literalBytes + "}\r\n");
            return;
          }
          const identifier = "UID " + (wrongUid.has(uid) ? uid + 1 : uid);
          const literal = "BODY[] {" + Buffer.byteLength(raw) + "}\r\n" + raw;
          if (item.uidAfterBody) socket.write("* 1 FETCH (UID 1 FLAGS (\\Seen))\r\n");
          const attrs = item.uidAfterBody ? literal + " " + identifier : identifier + " " + literal;
          socket.write("* " + uid + " FETCH (" + attrs + ")\r\n");
          finish(true);
        } else finish(false);
      }
    });
  });
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", done);
  });
  account.imapPort = (server.address() as AddressInfo).port;
  return {
    setSpecialSent(on: boolean) {
      specialSent = on;
    },
    account,
    inbox,
    sent,
    commands,
    refused,
    gone,
    wrongUid,
    missingSize,
    duplicateSize,
    render,
    bumpValidity() {
      ++validity;
    },
    setUnavailable(on: boolean) {
      failSent = on;
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
