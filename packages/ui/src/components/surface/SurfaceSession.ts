import {
  applySurfaceState,
  type SurfacePlan,
  type SurfaceState,
  surfaceSnapshot,
} from "@veloom/shared/surface/SurfaceProtocol.js";
import type {
  SurfaceActionResult,
  SurfaceCreateCalendarEvent,
  SurfaceOwner,
  SurfaceRecord,
  SurfaceRequest,
  SurfaceSendMail,
} from "@veloom/shared/surface/SurfaceStorage.js";
import { useState, useSyncExternalStore } from "react";
import { tryGetVeloomClient } from "../../services/VeloomClient.js";
import { fingerprint } from "./SurfaceDigest.js";

export type SurfaceLocation = { owner: SurfaceOwner; slot: number; quick?: boolean };
export type SurfaceMailDraftInput = Omit<SurfaceSendMail, "owner" | "slot" | "digest">;
export type SurfaceCalendarEventInput = Omit<SurfaceCreateCalendarEvent, "owner" | "slot" | "digest">;
export interface SurfaceBridge extends Pick<SurfaceRecord, "targets" | "receipts" | "outboundBlocked"> {
  location?: SurfaceLocation;
  delivery?: Pick<SurfaceSession, "editDelivery" | "current">;
  prefill?: (draft: string) => void | boolean | Promise<void | boolean>;
  draftKey?: string;
  quick?: boolean;
  referenceScope?: (editing: boolean) => string | undefined;
  allowChatTodo?: boolean;
  promote?: (title: string, domain: "work" | "personal") => Promise<boolean>;
  sendMail?: (input: SurfaceMailDraftInput) => Promise<SurfaceActionResult>;
  createCalendarEvent?: (input: SurfaceCalendarEventInput) => Promise<SurfaceActionResult>;
  domain?: "work" | "personal";
}
type Snapshot = Pick<SurfaceRecord, "targets" | "receipts" | "outboundBlocked"> & {
  state: SurfaceState;
  edits?: Record<string, Record<string, string | boolean>>;
  status: "loading" | "ready" | "pending" | "failed";
  canShare: boolean;
};
const sessions = new Map<string, SurfaceSession>();

class SurfaceSession {
  private listeners = new Set<() => void>();
  private snapshot: Snapshot;
  private request?: SurfaceRequest;
  get source() {
    return this.request;
  }
  private revision = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private writing = false;
  private dirty = false;
  private loading = false;
  private loadFailed = false;
  private saveFailed = false;
  private readonly client = tryGetVeloomClient()?.surface;
  constructor(
    private key: string,
    private plan: SurfacePlan,
    private location?: SurfaceLocation
  ) {
    this.snapshot = { state: plan.source.state, status: location ? "loading" : "ready", canShare: !location };
  }
  current = () => this.snapshot;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    if (this.location) {
      sessions.set(this.key, this);
      if (!this.loading && this.snapshot.status === "loading") void this.load();
      window.addEventListener("pagehide", this.flush);
    }
    return () => {
      this.listeners.delete(fn);
      if (!this.listeners.size) {
        window.removeEventListener("pagehide", this.flush);
        this.flush();
        this.release();
      }
    };
  };
  private release() {
    if (!this.listeners.size && !this.writing && !this.dirty && sessions.get(this.key) === this)
      sessions.delete(this.key);
  }
  private publish(patch: Partial<Snapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const fn of this.listeners) fn();
  }
  // Delivery edits are private to the open views. Never include them in shared state or snapshots sent to IPC.
  editDelivery(key: string, patch: Record<string, string | boolean>) {
    const edits = this.snapshot.edits;
    this.publish({ edits: { ...edits, [key]: { ...edits?.[key], ...patch } } });
  }
  private async load() {
    if (!this.location) return;
    this.loading = true;
    try {
      if (!this.client) throw Error();
      this.request = {
        owner: this.location.owner,
        slot: this.location.slot,
        digest: await fingerprint(JSON.stringify(this.plan.source)),
      };
      const elements = Object.values(this.plan.source.elements);
      const mail = elements.some((el) => el.type === "LoomiDraft");
      const calendar = elements.some((el) => el.type === "LoomiEvent");
      const record = await this.client.state(
        mail || calendar
          ? { ...this.request, targets: mail && calendar ? "both" : mail ? "mail" : "calendar" }
          : this.request
      );
      this.revision = record.revision;
      this.publish({
        state: applySurfaceState(this.plan, this.plan.source.state, record.changes),
        status: "ready",
        canShare: record.canShare,
        targets: record.targets,
        receipts: record.receipts,
        outboundBlocked: record.outboundBlocked,
      });
    } catch {
      this.loadFailed = true;
      this.publish({ status: "failed", canShare: false });
    } finally {
      this.loading = false;
      this.release();
    }
  }
  async promoteChat(title: string, domain: "work" | "personal") {
    if (!this.request || this.request.owner.kind !== "chat" || !this.client) return false;
    return this.client.promote({ ...this.request, title, domain });
  }
  private record(key: string, result: SurfaceActionResult) {
    if (result.ok || result.status === "unknown")
      this.publish({ receipts: { ...this.snapshot.receipts, [key]: result } });
    return result;
  }
  async sendSurfaceMail(input: SurfaceMailDraftInput): Promise<SurfaceActionResult> {
    if (!this.request || !this.client?.sendMail) {
      return { ok: false, error: "Surface mail bridge unavailable" };
    }
    return this.record(
      "mail:" + (input.elementId ?? "default"),
      await this.client.sendMail({ ...this.request, ...input })
    );
  }
  async createSurfaceCalendarEvent(input: SurfaceCalendarEventInput): Promise<SurfaceActionResult> {
    if (!this.request || !this.client?.createCalendarEvent) {
      return { ok: false, error: "Surface calendar bridge unavailable" };
    }
    return this.record(
      "cal:" + (input.elementId ?? "default"),
      await this.client.createCalendarEvent({ ...this.request, ...input })
    );
  }
  async allowShare() {
    if (!this.location) return true;
    if (!this.request || !this.client || !this.snapshot.canShare) return false;
    try {
      const result = await this.client.state(this.request);
      if (!result.canShare) this.publish({ canShare: false });
      return result.canShare;
    } catch {
      return false;
    }
  }
  update = (changes?: SurfaceState) => {
    if (this.snapshot.status === "loading") return;
    const state = changes
      ? applySurfaceState(this.plan, this.snapshot.state, changes)
      : this.plan.source.state;
    const snapshot = surfaceSnapshot(this.plan, state);
    const changed =
      JSON.stringify(snapshot) !== JSON.stringify(surfaceSnapshot(this.plan, this.snapshot.state));
    const persist = Boolean(this.location && !this.loadFailed && (changed || this.saveFailed));
    this.publish({ state, ...(persist ? { status: "pending" } : {}) });
    if (persist) {
      this.dirty = true;
      clearTimeout(this.timer);
      this.timer = setTimeout(this.flush, 300);
    }
    return changed || !changes ? snapshot : undefined;
  };
  private flush = () => {
    clearTimeout(this.timer);
    if (this.writing || !this.dirty || !this.request || !this.client) return;
    this.dirty = false;
    this.writing = true;
    const request = this.request;
    const client = this.client;
    const resync = this.saveFailed;
    const changes = surfaceSnapshot(this.plan, this.snapshot.state);
    void (async () => {
      if (resync) {
        const latest = await client.state(request);
        this.revision = latest.revision;
      }
      return client.state({ ...request, save: { changes, revision: this.revision } });
    })()
      .then((result) => {
        this.saveFailed = false;
        this.revision = result.revision;
        this.publish({ status: this.dirty ? "pending" : "ready", canShare: result.canShare });
      })
      .catch(() => {
        this.saveFailed = true;
        this.publish({ status: this.dirty ? "pending" : "failed", canShare: false });
      })
      .finally(() => {
        this.writing = false;
        this.flush();
        this.release();
      });
  };
}
export function useSurfaceSession(plan: SurfacePlan, location?: SurfaceLocation) {
  // Panel is keyed by location and source, so a parent render keeps this subscription.
  // Both views may mount in the same commit. Acquire at subscription time so
  // abandoned renders do not populate the cache and the second view joins the first.
  const [store] = useState(() => {
    const key = JSON.stringify([location?.owner, location?.slot, plan.source]);
    const fallback = new SurfaceSession(key, plan, location);
    const get = () => sessions.get(key) ?? fallback;
    return {
      get,
      subscribe: (fn: () => void) => get().subscribe(fn),
      current: () => get().current(),
    };
  });
  const snapshot = useSyncExternalStore(store.subscribe, store.current, store.current);
  return { session: store.get(), ...snapshot };
}
