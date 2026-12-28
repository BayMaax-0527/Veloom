import type { Page } from "playwright-core";

export interface TurnRunOutcome {
  finalText: string;
  toolCalls: string[];
  ttftMs: number | null;
  turnError: string | null;
  canceledEarly: boolean;
}

export async function runOneTurnInBrowser(
  page: Page,
  params: {
    sessionId: string;
    prompt: string;
    timeoutMs: number;
    cancelAfterFirstDelta?: boolean;
  }
): Promise<TurnRunOutcome> {
  return page.evaluate(
    async ({ sid, text, maxMs, cancelEarly }) => {
      const w = window as unknown as {
        veloom: {
          sessions: {
            getMessages: (
              sessionId: string
            ) => Promise<Array<{ id?: string; role: string; text?: string; content?: string }>>;
          };
          chat: {
            send: (sessionId: string, prompt: string) => Promise<unknown>;
            cancel: (sessionId: string) => Promise<unknown>;
            respondPermission: (requestId: string, optionId: string | null) => Promise<unknown>;
            onEvent: (cb: (ev: Record<string, unknown>) => void) => () => void;
          };
        };
      };

      const beforeMsgs = await w.veloom.sessions.getMessages(sid).catch(() => []);
      const beforeAssistantCount = beforeMsgs.filter((m) => m.role === "assistant").length;
      const toolCalls: string[] = [];
      let streamedText = "";
      let firstTokenAt: number | null = null;
      let turnError: string | null = null;
      let canceledEarly = false;
      const sendStartedAt = Date.now();

      await new Promise<void>((resolveDone) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          turnError = `Timed out after ${maxMs}ms`;
          void w.veloom.chat.cancel(sid).catch(() => {});
          unsub();
          resolveDone();
        }, maxMs);

        const unsub = w.veloom.chat.onEvent((ev) => {
          if (ev.sessionId && ev.sessionId !== sid) return;
          const kind = String(ev.type ?? "");
          if ((kind === "text_delta" || kind === "thought_delta") && typeof ev.text === "string") {
            if (firstTokenAt === null && ev.text.trim()) firstTokenAt = Date.now();
            if (kind === "text_delta") streamedText += ev.text;
            if (
              cancelEarly &&
              !canceledEarly &&
              (streamedText.length >= 24 || (kind === "thought_delta" && ev.text.length >= 16))
            ) {
              canceledEarly = true;
              void w.veloom.chat.cancel(sid).catch(() => {});
            }
          }
          if (kind === "tool_call") {
            const toolObj = ev.tool as { name?: string; title?: string } | undefined;
            const name = String(toolObj?.name ?? toolObj?.title ?? "tool");
            if (!toolCalls.includes(name)) toolCalls.push(name);
          }
          if (kind === "permission_request") {
            const req = ev.request as
              | { requestId?: string; options?: Array<{ optionId?: string; kind?: string }> }
              | undefined;
            const reqId = String(req?.requestId ?? "");
            const options = Array.isArray(req?.options) ? req.options : [];
            const allowOpt =
              options.find((o) => String(o.kind ?? "").includes("allow"))?.optionId ??
              options[0]?.optionId ??
              "allow_once";
            if (reqId) {
              void w.veloom.chat.respondPermission(reqId, allowOpt).catch(() => {});
            }
          }
          if (kind === "history_preview") {
            const reqId = String(ev.requestId ?? "");
            if (reqId) {
              void w.veloom.chat.respondPermission(reqId, null).catch(() => {});
            }
            if (!turnError) {
              turnError = `Unexpected history_preview modal in same-provider opencode session (${String(ev.source ?? "")} -> ${String(ev.target ?? "")})`;
            }
          }
          if (kind === "turn_error") {
            if (!turnError) turnError = String(ev.error ?? "Unknown turn error");
          }
          if (kind === "turn_released") {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            unsub();
            resolveDone();
          }
        });

        w.veloom.chat
          .send(sid, text)
          .then((res) => {
            const r = res as { ok?: boolean; error?: string } | undefined;
            if (r && r.ok === false && !settled) {
              settled = true;
              turnError = r.error || "chat.send returned ok=false";
              clearTimeout(timer);
              unsub();
              resolveDone();
            }
          })
          .catch((err: unknown) => {
            if (settled) return;
            settled = true;
            turnError = err instanceof Error ? err.message : String(err);
            clearTimeout(timer);
            unsub();
            resolveDone();
          });
      });

      const afterMsgs = await w.veloom.sessions.getMessages(sid).catch(() => []);
      const newAssistants = afterMsgs.filter((m) => m.role === "assistant").slice(beforeAssistantCount);
      const persistedText = newAssistants
        .map((m) => m.content ?? m.text ?? "")
        .join("\n")
        .trim();
      return {
        finalText: persistedText || streamedText.trim(),
        toolCalls,
        ttftMs: firstTokenAt ? firstTokenAt - sendStartedAt : null,
        turnError,
        canceledEarly,
      };
    },
    {
      sid: params.sessionId,
      text: params.prompt,
      maxMs: params.timeoutMs,
      cancelEarly: Boolean(params.cancelAfterFirstDelta),
    }
  );
}

export async function runQueueDrainLiveScenario(
  page: Page,
  params: {
    sessionId: string;
    prompt: string;
    queuedFollowupPrompt: string;
    timeoutMs: number;
  }
): Promise<TurnRunOutcome> {
  return page.evaluate(
    async ({ sid, p1, p2, maxMs }) => {
      const w = window as unknown as {
        veloom: {
          sessions: {
            getMessages: (s: string) => Promise<Array<{ role: string; content?: string; text?: string }>>;
          };
          chat: {
            send: (s: string, text: string) => Promise<{ ok?: boolean; error?: string }>;
            cancel: (s: string) => Promise<unknown>;
            respondPermission: (reqId: string, opt: string | null) => Promise<unknown>;
            onEvent: (cb: (ev: Record<string, unknown>) => void) => () => void;
          };
          agent: {
            queueFollowup: (s: string, text: string) => Promise<{ ok?: boolean; error?: string }>;
          };
        };
      };

      const toolCalls: string[] = [];
      let firstTokenAt: number | null = null;
      let turnError: string | null = null;
      let queued = false;
      let releasedCount = 0;
      const sendStartedAt = Date.now();

      await new Promise<void>((resolveDone) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          turnError = `Queue drain timed out after ${maxMs}ms (released=${releasedCount}, queued=${queued})`;
          void w.veloom.chat.cancel(sid).catch(() => {});
          unsub();
          resolveDone();
        }, maxMs);

        const unsub = w.veloom.chat.onEvent((ev) => {
          if (ev.sessionId && ev.sessionId !== sid) return;
          const kind = String(ev.type ?? "");
          if ((kind === "text_delta" || kind === "thought_delta") && typeof ev.text === "string") {
            if (firstTokenAt === null && ev.text.trim()) firstTokenAt = Date.now();
            if (!queued) {
              queued = true;
              void w.veloom.agent.queueFollowup(sid, p2).catch((err: unknown) => {
                if (!turnError) turnError = err instanceof Error ? err.message : String(err);
              });
            }
          }
          if (kind === "tool_call") {
            const toolObj = ev.tool as { name?: string; title?: string } | undefined;
            const name = String(toolObj?.name ?? toolObj?.title ?? "tool");
            if (!toolCalls.includes(name)) toolCalls.push(name);
          }
          if (kind === "permission_request") {
            const req = ev.request as
              | { requestId?: string; options?: Array<{ optionId?: string; kind?: string }> }
              | undefined;
            const reqId = String(req?.requestId ?? "");
            const options = Array.isArray(req?.options) ? req.options : [];
            const allowOpt =
              options.find((o) => String(o.kind ?? "").includes("allow"))?.optionId ??
              options[0]?.optionId ??
              "allow_once";
            if (reqId) void w.veloom.chat.respondPermission(reqId, allowOpt).catch(() => {});
          }
          if (kind === "turn_error" && !turnError) {
            turnError = String(ev.error ?? "Unknown turn error");
          }
          if (kind === "turn_released") {
            releasedCount += 1;
            // If Turn 1 finished so fast that we hadn't queued yet, enqueue now (auto-drains immediately!)
            if (releasedCount === 1 && !queued) {
              queued = true;
              void w.veloom.agent.queueFollowup(sid, p2).catch((err: unknown) => {
                if (!turnError) turnError = err instanceof Error ? err.message : String(err);
              });
            }
            if (releasedCount >= 2 || turnError) {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              unsub();
              resolveDone();
            }
          }
        });

        w.veloom.chat
          .send(sid, p1)
          .then((res) => {
            if (res && res.ok === false && !settled) {
              settled = true;
              turnError = res.error || "chat.send returned ok=false";
              clearTimeout(timer);
              unsub();
              resolveDone();
            }
          })
          .catch((err: unknown) => {
            if (settled) return;
            settled = true;
            turnError = err instanceof Error ? err.message : String(err);
            clearTimeout(timer);
            unsub();
            resolveDone();
          });
      });

      const msgs = await w.veloom.sessions.getMessages(sid).catch(() => []);
      const lastAssistant = [...msgs].reverse().find((m) => m.role === "assistant");
      return {
        finalText: (lastAssistant?.content ?? lastAssistant?.text ?? "").trim(),
        toolCalls,
        ttftMs: firstTokenAt ? firstTokenAt - sendStartedAt : null,
        turnError,
        canceledEarly: false,
      };
    },
    { sid: params.sessionId, p1: params.prompt, p2: params.queuedFollowupPrompt, maxMs: params.timeoutMs }
  );
}

export async function runEditRetryLiveTurn(
  page: Page,
  params: {
    sessionId: string;
    userMessageId: string;
    editedText: string;
    timeoutMs: number;
  }
): Promise<TurnRunOutcome> {
  return page.evaluate(
    async ({ sid, msgId, edited, maxMs }) => {
      const w = window as unknown as {
        veloom: {
          sessions: {
            getMessages: (s: string) => Promise<Array<{ role: string; content?: string; text?: string }>>;
          };
          chat: {
            retryFromMessage: (
              s: string,
              mId: string,
              text: string
            ) => Promise<{ ok?: boolean; error?: string }>;
            cancel: (s: string) => Promise<unknown>;
            onEvent: (cb: (ev: Record<string, unknown>) => void) => () => void;
          };
        };
      };

      const toolCalls: string[] = [];
      let streamedText = "";
      let firstTokenAt: number | null = null;
      let turnError: string | null = null;
      const sendStartedAt = Date.now();

      await new Promise<void>((resolveDone) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          turnError = `retryFromMessage timed out after ${maxMs}ms`;
          void w.veloom.chat.cancel(sid).catch(() => {});
          unsub();
          resolveDone();
        }, maxMs);

        const unsub = w.veloom.chat.onEvent((ev) => {
          if (ev.sessionId && ev.sessionId !== sid) return;
          const kind = String(ev.type ?? "");
          if ((kind === "text_delta" || kind === "thought_delta") && typeof ev.text === "string") {
            if (firstTokenAt === null && ev.text.trim()) firstTokenAt = Date.now();
            if (kind === "text_delta") streamedText += ev.text;
          }
          if (kind === "turn_error" && !turnError) turnError = String(ev.error ?? "Retry turn error");
          if (kind === "turn_released") {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            unsub();
            resolveDone();
          }
        });

        w.veloom.chat
          .retryFromMessage(sid, msgId, edited)
          .then((res) => {
            if (res && res.ok === false && !settled) {
              settled = true;
              turnError = res.error || "retryFromMessage returned ok=false";
              clearTimeout(timer);
              unsub();
              resolveDone();
            }
          })
          .catch((err: unknown) => {
            if (settled) return;
            settled = true;
            turnError = err instanceof Error ? err.message : String(err);
            clearTimeout(timer);
            unsub();
            resolveDone();
          });
      });

      const msgs = await w.veloom.sessions.getMessages(sid).catch(() => []);
      const lastAssistant = [...msgs].reverse().find((m) => m.role === "assistant");
      return {
        finalText: (lastAssistant?.content ?? lastAssistant?.text ?? "").trim() || streamedText.trim(),
        toolCalls,
        ttftMs: firstTokenAt ? firstTokenAt - sendStartedAt : null,
        turnError,
        canceledEarly: false,
      };
    },
    { sid: params.sessionId, msgId: params.userMessageId, edited: params.editedText, maxMs: params.timeoutMs }
  );
}
