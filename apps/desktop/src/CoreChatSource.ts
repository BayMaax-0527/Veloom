import {
  check,
  hash,
  key,
  type Binding,
  type ReadIndex,
  type ReadPage,
  type Original,
} from "../../../packages/context-loom/src/core/Contracts.js";
import { windowStart } from "../../../packages/context-loom/src/core/WindowAging.js";
import { extractPureUserChatTextForLoom } from "../../../packages/shared/src/ChatUserTextFilter.js";
import type { VeloomDatabase } from "./Database.js";

type Conversations = Pick<VeloomDatabase, "getSession" | "matterChatRows">;
export function chatBinding(db: Conversations, id: string, domain: Binding["domain"]): Binding {
  const session = db.getSession(id);
  check(session?.loomReferenceEnabled && !session.archived, "对话未开启脉络或已归档");
  const fingerprint = hash("manual-chat-text-v1", id, session.projectId, session.createdAt, domain);
  return {
    category: "chat",
    source: "chat:" + key(fingerprint),
    label: session.title,
    domain,
    account: id,
    fingerprint,
  };
}

export async function* readChat(
  db: Conversations,
  b: Binding,
  until: string,
  signal: AbortSignal,
  known: ReadIndex
): AsyncGenerator<ReadPage> {
  const from = windowStart(until);
  const reuse = new Map(known.map((k) => [k.object, k]));
  const changed = () => {
    signal.throwIfAborted();
    check(chatBinding(db, b.account, b.domain).source === b.source, "对话授权有变");
    return db.getSession(b.account)!.updatedAt;
  };
  const head = changed();
  let cursor = "";
  const gaps: string[] = [];
  for (let skip = 0; ; skip += 24) {
    check(head === changed(), "对话已变化，稍后继续");
    const rows = db.matterChatRows(b.account, from, until, skip);
    const items: Original[] = [];
    const unchanged: string[] = [];
    for (const row of rows) {
      // A copied turn belongs to the original session. A fork cannot reauthorize it.
      if (row.origin) continue;
      const pureText = extractPureUserChatTextForLoom(row.content);
      if (!pureText.trim()) continue;
      if (pureText.length > 256000) {
        gaps.push("有较长的本人消息未归纳");
        continue;
      }
      const version = hash(row.at, pureText);
      const old = reuse.get(row.id);
      if (old?.version === version) unchanged.push(old.id);
      else
        items.push({
          object: row.id,
          version,
          when: row.at,
          actor: "本人输入，未经事实核验",
          title: "本人对话记录",
          locator: "本人对话 · " + row.at,
          origin: key("chat", row.id),
          text: pureText,
        });
    }
    const next = rows.length === 24 ? "chat:" + (skip + 24) : "";
    yield {
      source: b.source,
      fingerprint: b.fingerprint,
      from,
      until,
      items,
      unchanged,
      cursor,
      next,
      gaps: [...new Set(gaps)],
      complete: !next && !gaps.length,
    };
    cursor = next;
    if (!cursor) return;
  }
}
