import { useCallback, useEffect, useRef, useState } from "react";
import type { LiteDomain } from "@veloom/shared/LoomLite";
import type { QuickInboxImageInput } from "@veloom/shared/Types";

type Mode = "chat" | "record" | "todo";
type Destination = Exclude<Mode, "chat">;
interface Draft {
  text: string;
  paths: string[];
  domain?: LiteDomain;
  images: (QuickInboxImageInput & { id: string })[];
  copies: Record<string, string>;
  receipt?: { entryId?: string };
  source?: Draft;
}
type Drafts = Record<string, Draft>;
const empty: Draft = { text: "", paths: [], images: [], copies: {} };
const retries = "veloom.velo.pendingAnswers";

// Only already-saved questions survive a reload in this window. Never store image bytes,
// reply content or ordinary unsent drafts, and never submit automatically on restore.
function restored(): Drafts {
  const result: Drafts = {};
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(retries) || "[]");
    for (const { key, text, paths, domain, entryId } of saved) {
      if (
        typeof key === "string" &&
        (key === "chat" || key.startsWith("chat:")) &&
        typeof text === "string" &&
        Array.isArray(paths) &&
        paths.length &&
        paths.length <= 8 &&
        paths.every((p) => typeof p === "string" && p.length <= 4096) &&
        (domain === "work" || domain === "personal") &&
        typeof entryId === "string"
      )
        result[key] = { ...empty, text, paths, domain, receipt: { entryId } };
    }
  } catch {
    // Session storage can be unavailable.
  }
  return result;
}

export function useVeloDrafts(projectId?: string | null, focus = "chat") {
  const project = JSON.stringify(projectId ?? null);
  const chatKey = "chat:" + project + ":" + focus;
  const [drafts, setDrafts] = useState<Drafts>(restored);
  const [saving, setSaving] = useState(false);
  const locked = useRef(false);
  const [target, setTarget] = useState<{ mode: Mode; origin?: string }>({ mode: "chat" });
  const [recordSignal, requestRecord] = useState(0);
  const setMode = useCallback((mode: Mode) => setTarget({ mode }), []);
  const pending = Object.entries(drafts).flatMap(([key, { text, paths, domain, receipt }]) =>
    receipt?.entryId ? [{ key, text, paths, domain, entryId: receipt.entryId }] : []
  );
  const serialized = pending.length ? JSON.stringify(pending) : "";
  useEffect(() => {
    try {
      if (serialized) window.sessionStorage.setItem(retries, serialized);
      else window.sessionStorage.removeItem(retries);
    } catch {
      // The in-memory receipt still covers focus changes and view refreshes.
    }
  }, [serialized]);

  const read = (key: string) => drafts[key] ?? empty;
  function edit(key: string, patch: Partial<Draft> | ((draft: Draft) => Partial<Draft>)) {
    setDrafts((all) => {
      const previous = all[key] ?? empty;
      const changes = typeof patch === "function" ? patch(previous) : patch;
      return { ...all, [key]: { ...previous, receipt: undefined, ...changes } };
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
    // Stage separately so pre-existing notes and tasks (including images and copy flags)
    // are never merged with the transferred material.
    const key = mode + ":" + chatKey;
    setDrafts((all) => {
      const source = all[chatKey];
      if (!source || all[key]?.source === source) return all;
      return { ...all, [key]: { ...empty, text: source.text, paths: source.paths, domain, source } };
    });
    setTarget({ mode, origin: chatKey });
  }
  function markSaved(key: string, draft: Draft, domain: LiteDomain, entryId?: string) {
    const saved = { ...draft, domain, receipt: { entryId } };
    setDrafts((all) => (all[key] === draft ? { ...all, [key]: saved } : all));
    return saved;
  }
  function finish(key: string, sent: Draft) {
    setDrafts((all) => {
      const next = { ...all };
      const draft = next[key];
      if (draft !== sent) return all;
      if (sent.source || key === chatKey) delete next[key];
      else next[key] = { ...empty, domain: sent.domain };
      const origin = sent.source ? target.origin : key === chatKey ? key : undefined;
      if (origin && (origin === key || next[origin] === sent.source)) {
        const source = sent.source ?? sent;
        const paths = source.paths.filter((path) => !sent.paths.includes(path));
        const text = sent.text === source.text ? "" : source.text;
        if (paths.length || text || origin.endsWith(":chat")) {
          next[origin] = { ...empty, domain: source.domain, text, paths };
        } else delete next[origin];
        delete next["record:" + origin];
        delete next["todo:" + origin];
      }
      return next;
    });
  }
  return {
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
    markSaved,
    openRecord,
    recordSignal,
  };
}
