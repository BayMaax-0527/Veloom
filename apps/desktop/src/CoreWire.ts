import type { CoreDecision, CoreEdit, CorePreviewEdit, CoreProgress, CoreState, LoomCoreBridge } from "../../../packages/shared/src/LoomCoreTypes.js";
import type { LoomActionItem } from "../../../packages/shared/src/LoomTypes.js";
import type { Authorization, Binding, Request, ReadPage, ReadIndex, ModelResponse } from "../../../packages/context-loom/src/core/Contracts.js";
import type { CoreBackup } from "../../../packages/context-loom/src/core/Snapshot.js";
import type { TaskOperation } from "../../../packages/context-loom/src/core/Tasks.js";

export type Projection = Omit<CoreState, "options">;
export type WireApi = Pick<LoomCoreBridge, "history" | "edit" | "decide" | "editPreview" | "inspect" | "cancel"> & {
  authorize(input: Authorization, expected: number): Promise<Authorization>;
  auth(): Promise<Authorization>;
  view(): Promise<Projection>;
  update(task: TaskOperation): Promise<LoomActionItem>;
  begin(token: string, model: string, revision: number): Promise<CoreProgress>;
  backup(): Promise<CoreBackup>;
  restore(snapshot: CoreBackup): Promise<string>;
  stop(): Promise<void>;
};
export type Job = { [K in keyof WireApi]: { type: "job"; id: number; operation: K; args: Parameters<WireApi[K]> } }[keyof WireApi];
export type HostQuery = { kind: "check" } | { kind: "infer"; request: Request } |
  { kind: "pull"; binding: Binding; until: string; cursor: string; known?: ReadIndex } | { kind: "release"; source: string };
export type HostResult = ReadPage | ModelResponse | null | void;
export type HostJob = { type: "request"; id: number; token: string; query: HostQuery };
export type Response = { type: "answer"; id: number; result?: unknown; error?: string };
export type ToWorker = Job | Response;
export type ToHost = HostJob | Response | { type: "changed"; token: string; progress: CoreProgress } |
  { type: "interrupt"; id: number; token: string };
export type Change = CoreDecision | CoreEdit | CorePreviewEdit;
