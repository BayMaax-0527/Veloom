import type { LookbackReply, LookbackTarget } from "../../../packages/context-loom/src/core/Lookback.js";
import type {
  EventQuota,
  SourceEvent,
  CoreDecision,
  CoreEdit,
  CorePreviewEdit,
  CoreProgress,
  CoreState,
  CoreRevision,
  LoomCoreBridge,
  MatterRecheck,
  RunTrigger,
} from "../../../packages/shared/src/LoomCoreTypes.js";
import type { LoomActionItem } from "../../../packages/shared/src/LoomTypes.js";
import type {
  Authorization,
  Binding,
  RunOptions,
  Request,
  ReadPage,
  ReadIndex,
  ModelResponse,
} from "../../../packages/context-loom/src/core/Contracts.js";
import type { CoreBackup } from "../../../packages/context-loom/src/core/SnapshotSchema.js";
import type { TaskOperation } from "../../../packages/context-loom/src/core/TaskContract.js";

/** A write during a real source read can only be checked once that exact read has finished. */
export type ReviewTarget = MatterRecheck & { afterRun?: string };
export type Projection = Omit<CoreState, "options">;
export type WireApi = import("../../../packages/context-loom/src/core/Brief.js").BriefWire &
  import("../../../packages/context-loom/src/core/Forget.js").ForgetWire &
  import("../../../packages/context-loom/src/core/Pulse.js").PulseWire &
  import("../../../packages/context-loom/src/core/Delivery.js").DeliveryWire &
  Pick<LoomCoreBridge, "cancel"> & {
    history(id: string): Promise<CoreRevision[]>;
    decide(input: CoreDecision): Promise<CoreRevision>;
    editPreview(input: CorePreviewEdit): Promise<CoreRevision>;
    inspect(id: string, ref: string): Promise<{ content: string; start: number; end: number; label: string }>;
    remember(
      input: import("../../../packages/shared/src/LoomMemoryTypes.js").MemoryInput
    ): Promise<ReviewTarget | undefined>;
    edit(input: CoreEdit): Promise<CoreRevision & { reviewTargets?: ReviewTarget[] }>;
    resolveReview(item: ReviewTarget): Promise<MatterRecheck | undefined>;
    authorize(input: Authorization, expected: number): Promise<Authorization>;
    auth(): Promise<Authorization>;
    clearWatermarks(): Promise<Record<string, number>>;
    guardKeys(): Promise<string[]>;
    handover(): Promise<import("../../../packages/context-loom/src/core/Snapshot.js").Personal[]>;
    priorities(batch?: {
      runId: string;
      revision: number;
      trigger: RunTrigger;
      targets?: string[];
      clock: boolean;
    }): Promise<{
      charge?: boolean;
      eventQuota?: EventQuota;
      sourceEvents?: SourceEvent[];
      retryEvents?: SourceEvent[];
      cursor: number;
      priority?: Record<string, string[]>;
    }>;
    settled(
      run: CoreProgress,
      cursor: number,
      judgment?: { confirmed: string[]; clock: boolean }
    ): Promise<void>;
    planJournal(
      command: import("./CorePlanJournal.js").PlanJournal
    ): Promise<import("./CorePlanJournal.js").PlanProgress | undefined>;
    exportOrigins(): Promise<string[]>;
    recordExportOrigin(digest: string): Promise<void>;
    view(stale?: string[]): Promise<Projection>;
    update(task: TaskOperation): Promise<LoomActionItem>;
    begin(token: string, model: string, revision: number, options?: RunOptions): Promise<CoreProgress>;
    interruptRun(): Promise<void>;
    backup(): Promise<CoreBackup>;
    restore(snapshot: CoreBackup, resetScope?: boolean): Promise<string>;
    stop(): Promise<void>;
  };
export type Job = {
  [K in keyof WireApi]: { type: "job"; id: number; operation: K; args: Parameters<WireApi[K]> };
}[keyof WireApi];
export type HostQuery =
  | { kind: "lookback"; binding: Binding; target: LookbackTarget; until: string }
  | { kind: "check" }
  | { kind: "infer"; request: Request }
  | { kind: "pull"; binding: Binding; until: string; cursor: string; known?: ReadIndex; priority?: string[] }
  | { kind: "release"; source: string };
export type HostResult = ReadPage | LookbackReply | ModelResponse | null | void;
export type HostJob = { type: "request"; id: number; token: string; query: HostQuery };
export type Response = { type: "answer"; id: number; result?: unknown; error?: string };
export type ToWorker = Job | Response;
export type ToHost =
  | HostJob
  | Response
  | { type: "changed"; token: string; progress: CoreProgress }
  | { type: "interrupt"; id: number; token: string };
export type Change = CoreDecision | CoreEdit | CorePreviewEdit;
