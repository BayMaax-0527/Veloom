import type { LiteDomain } from "@veloom/shared/LoomLite";
import { type ReplaySelection, replaySelection } from "@veloom/shared/Replication.js";
import type { SelectionQuotePayload } from "@veloom/shared/SelectionQuote.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { disposeImageAnnotateDrafts } from "../components/ImageAnnotateTypes.js";

type Mode = "chat" | "record" | "todo";
type Destination = Exclude<Mode, "chat">;
export type LoomiAttachment =
  | {
      id: string;
      kind: "file";
      name: string;
      path: string;
      isExternal: true;
      isDirectory?: boolean;
      replicationSingle?: boolean;
      replicationStructure?: import("@veloom/shared/Types.js").PromptAttachment["replicationStructure"];
      replicationRole?: "source" | "target";
    }
  | {
      id: string;
      kind: "image";
      name: string;
      mimeType: string;
      dataBase64: string;
      size: number;
      sourcePath?: string;
    }
  | { id: string; kind: "quote"; name: string; quote: SelectionQuotePayload };
interface Draft {
  replay?: ReplaySelection;
  text: string;
  domain?: LiteDomain;
  attachments: LoomiAttachment[];
  copies: Record<string, string>;
  legacy?: boolean;
  source?: Draft;
}
type Drafts = Record<string, Draft>;
const empty: Draft = { text: "", attachments: [], copies: {} };
const retries = "veloom.loomi.pendingAnswers";

// Prior versions recorded only names in chat. An old path isn't consent to send the file.
function restored(): Drafts {
  const result: Drafts = {};
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(retries) || "[]");
    for (const { key, text, domain } of saved) {
      if (
        typeof key === "string" &&
        (key === "chat" || key.startsWith("chat:")) &&
        typeof text === "string" &&
        (domain === "work" || domain === "personal")
      )
        result[key] = { ...empty, text, domain, legacy: true };
    }
  } catch {
    // Session storage can be unavailable.
  }
  return result;
}

export function useLoomiDrafts(projectId?: string | null, focus = "chat") {
  const project = JSON.stringify(projectId ?? null);
  const chatKey = "chat:" + project + ":" + focus;
  const [drafts, setDrafts] = useState<Drafts>(restored);
  const [reading, setReading] = useState(0);
  const [saving, setSaving] = useState(false);
  const locked = useRef(false);
  const [target, setTarget] = useState<{ mode: Mode; origin?: string }>({ mode: "chat" });
  const [recordSignal, requestRecord] = useState(0);
  const setMode = useCallback(
    (mode: Mode, domain?: LiteDomain) => {
      if (domain) {
        const key = mode === "chat" ? chatKey : mode + ":" + project;
        setDrafts((all) => {
          const draft = all[key] ?? (key.endsWith(":chat") ? all.chat : undefined) ?? empty;
          if (draft.text || draft.attachments.length || draft.source || draft.domain === domain) return all;
          return { ...all, [key]: { ...draft, domain } };
        });
      }
      setTarget({ mode });
    },
    [chatKey, project]
  );
  const pending = Object.entries(drafts).flatMap(([key, { text, domain, legacy }]) =>
    legacy ? [{ key, text, domain }] : []
  );
  const serialized = pending.length ? JSON.stringify(pending) : "";
  useEffect(() => {
    try {
      if (serialized) window.sessionStorage.setItem(retries, serialized);
      else window.sessionStorage.removeItem(retries);
    } catch {
      // New drafts and attachment payloads always stay in memory.
    }
  }, [serialized]);

  const read = (key: string) => drafts[key] ?? (key.endsWith(":chat") ? drafts.chat : undefined) ?? empty;
  function edit(key: string, patch: Partial<Draft> | ((draft: Draft) => Partial<Draft>)) {
    setDrafts((all) => {
      const previous = all[key] ?? (key.endsWith(":chat") ? all.chat : undefined) ?? empty;
      const changes = typeof patch === "function" ? patch(previous) : patch;
      const draft = { ...previous, legacy: undefined, ...changes };
      if (draft.replay) draft.replay = replaySelection(draft.text, draft.replay);
      const next: Drafts = { ...all, [key]: draft };
      if (key.endsWith(":chat") && next.chat) delete next.chat;
      return next;
    });
  }
  function current(enabled: boolean) {
    const mode = target.mode === "chat" && !enabled ? "record" : target.mode;
    const origin = target.origin?.startsWith("chat:" + project + ":") ? target.origin : undefined;
    const key = mode === "chat" ? chatKey : mode + ":" + (origin ?? project);
    return { mode, key, draft: read(key) };
  }
  function openRecord() {
    if (target.mode !== "record") setMode("record");
    requestRecord((v) => v + 1);
  }
  function transfer(mode: Destination, domain: LiteDomain) {
    // Stage separately so pre-existing notes and tasks are never merged with transferred material.
    const key = mode + ":" + chatKey;
    setDrafts((all) => {
      const source = all[chatKey];
      if (!source || all[key]?.source === source) return all;
      const attachments = source.attachments.filter((item) =>
        mode === "record" ? item.kind === "file" || item.kind === "image" : item.kind === "file"
      );
      return { ...all, [key]: { ...empty, text: source.text, attachments, domain, source } };
    });
    setTarget({ mode, origin: chatKey });
  }
  function finish(key: string, sent: Draft) {
    disposeImageAnnotateDrafts(sent.attachments.flatMap((item) => (item.kind === "image" ? [item.id] : [])));
    setDrafts((all) => {
      const next = { ...all };
      const isLegacyMatch = key.endsWith(":chat") && !next[key] && next.chat === sent;
      if (next[key] !== sent && !isLegacyMatch) return all;
      if (isLegacyMatch) delete next.chat;
      else if (sent.source || key === chatKey || key.startsWith("supplement:")) delete next[key];
      else next[key] = { ...empty, domain: sent.domain };
      const origin = sent.source ? target.origin : key === chatKey ? key : undefined;
      if (origin && (origin === key || next[origin] === sent.source)) {
        const source = sent.source ?? sent;
        const submitted = new Set(sent.attachments.map((item) => item.id));
        const attachments = source.attachments.filter((item) => !submitted.has(item.id));
        const text = sent.text === source.text ? "" : source.text;
        if (attachments.length || text || origin.endsWith(":chat")) {
          next[origin] = {
            ...empty,
            domain: source.domain,
            text,
            attachments,
            replay: replaySelection(text, source.replay),
          };
        } else delete next[origin];
        delete next["record:" + origin];
        delete next["todo:" + origin];
      }
      return next;
    });
  }
  return {
    reading,
    setReading,
    saving,
    setSaving,
    locked,
    current,
    edit,
    read,
    chatKey,
    setMode,
    transfer,
    finish,
    openRecord,
    recordSignal,
  };
}
