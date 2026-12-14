import { realpathSync } from "node:fs";
import { z } from "zod";
import { coreCompletion } from "../../apps/desktop/src/CoreModel.js";
import { sameCoreCredentials } from "../../apps/desktop/src/CoreProvider.js";
import {
  check,
  date,
  hash,
  type ModelResponse,
  type Request,
} from "../../packages/context-loom/src/core/Contracts.js";
import type { ApiProviderProfile } from "../../packages/shared/src/CoreTypes.js";
import { replay } from "../fixtures/CoreReplay.js";
import { fileName, id, readJsonFile, type Group, type HistoryPlan, type Route } from "./HistoryInput.js";

export function selectModel(plan: HistoryPlan, group: Group, stage: Request["stage"]): Route {
  return group === "ordinary" || (group === "mixed" && stage === "S1")
    ? plan.models.ordinary
    : plan.models.high;
}

export interface ModelSource {
  kind: "fixture" | "recording" | "approved-api";
  group: Group;
  identity: string;
  assertPlan(input: HistoryPlan, requested: Group): void;
  infer(
    day: number,
    ordinal: number,
    route: Route,
    request: Request,
    signal: AbortSignal
  ): Promise<ModelResponse>;
  finishDay?(day: number, count: number): void;
}

export const fixtureModels = {
  ordinary: { provider: "local-fixture", model: "replay-ordinary", revision: "1", thoughtLevel: "low" },
  high: { provider: "local-fixture", model: "replay-high", revision: "1", thoughtLevel: "high" },
};

export function offlineModel(plan: HistoryPlan, group: Group): ModelSource {
  check(plan.material === "synthetic" && hash(plan.models) === hash(fixtureModels), "替身仅接受指定合成样例");
  return {
    kind: "fixture",
    group,
    identity: hash(group, fixtureModels),
    assertPlan(input, requested) {
      check(
        requested === group && input.material === "synthetic" && hash(input.models) === hash(fixtureModels),
        "合成替身的模型或副本不符"
      );
    },
    async infer(_day, _index, route, request, signal) {
      signal.throwIfAborted();
      const fixture = Object.values(fixtureModels).find((m) => hash(m) === hash(route));
      check(fixture, "合成模型未绑定");
      // This double supplies no token or currency measurement.
      return { reported: fixture.model, text: JSON.stringify(replay(request)) };
    },
  };
}

const sha = z.string().regex(/^[0-9a-f]{64}$/);
const count = z.number().int().nonnegative().optional();
const record = z.strictObject({
  requestHash: sha,
  stage: z.enum(["S1", "S2", "S3", "S4"]),
  routeHash: sha,
  source: id.optional(),
  response: z.strictObject({
    text: z.string().max(4 * 1024 * 1024),
    reported: id,
    rejected: z.string().max(500).optional(),
    tokens: count,
    inputTokens: count,
    outputTokens: count,
  }),
});

/** Recording folders and their manifests are specific to one group. Open at most one day, on demand. */
export function recordedModel(path: string, plan: HistoryPlan, group: Group): ModelSource {
  const root = realpathSync(path);
  const manifest = z
    .strictObject({ archive: sha, group: id, days: z.array(sha) })
    .safeParse(readJsonFile(root, "Plan.json"));
  check(
    manifest.success &&
      manifest.data.archive === hash(plan) &&
      manifest.data.group === group &&
      manifest.data.days.length === plan.days.length,
    "录制模型不属于当前组或时段"
  );
  const { days } = manifest.data;
  let active = 0;
  let calls: Array<z.infer<typeof record>> = [];
  function load(day: number) {
    if (day === active) return;
    const parsed = z.array(record).safeParse(readJsonFile(root, fileName(day)));
    check(parsed.success && hash(parsed.data) === days[day - 1], "录制响应不完整或已变更");
    calls = parsed.data;
    active = day;
  }
  return {
    kind: "recording",
    group,
    identity: hash(manifest.data),
    assertPlan(input, requested) {
      check(requested === group && hash(input) === manifest.data.archive, "录制组或副本不符");
    },
    async infer(day, ordinal, route, request, signal) {
      signal.throwIfAborted();
      load(day);
      const item = calls[ordinal];
      const source = (request as Request & { source?: string }).source;
      check(
        item &&
          item.stage === request.stage &&
          item.source === source &&
          item.routeHash === hash(route) &&
          item.requestHash === request.hash,
        "录制请求与本次材料、阶段、来源或型号不符"
      );
      return item.response;
    },
    finishDay(day, count) {
      load(day);
      check(calls.length === count, "本组存在未消费的录制请求");
      calls = [];
      active = 0;
    },
  };
}

export interface HistoryPermit {
  archive: string;
  group: Group;
  expires: string;
  /** Per-account authorization handle supplied by the host, never an API key or credential digest. */
  authorization: string;
  endpoints: ReadonlyMap<string, string>;
  profiles(): Promise<ApiProviderProfile[]>;
  checkBudget(route: Route, signal: AbortSignal): Promise<void>;
  usage(route: Route, result: Pick<ModelResponse, "inputTokens" | "outputTokens" | "tokens">): void;
  send: typeof fetch;
}

/** No CLI path loads the user's settings or invokes this opt-in API adapter. The host supplies
 * separate permission for this exact archival copy, group, account epoch and model endpoints. */
export async function approvedApi(plan: HistoryPlan, permit: HistoryPermit): Promise<ModelSource> {
  const { group, authorization, archive, expires, send } = permit;
  const endpoints = new Map(permit.endpoints);
  const allowed = () =>
    check(
      authorization &&
        archive === hash(plan) &&
        permit.archive === archive &&
        permit.group === group &&
        permit.authorization === authorization &&
        permit.expires === expires &&
        permit.send === send &&
        endpoints.size === permit.endpoints.size &&
        [...endpoints].every(([provider, url]) => permit.endpoints.get(provider) === url) &&
        Date.now() < date(expires),
      "本次历史模型授权不匹配或已失效"
    );
  allowed();
  async function locate(route: Route) {
    const matches = (await permit.profiles()).filter((p) => "api:" + p.id === route.provider);
    const item = matches[0];
    check(
      matches.length === 1 &&
        item.enabled &&
        item.protocol === "openai-compatible" &&
        !item.credentialsUnavailable &&
        endpoints.get(route.provider) === item.baseUrl,
      "获准的模型实例或地址不可用"
    );
    return structuredClone(item);
  }
  const selected = new Map<string, ApiProviderProfile>();
  for (const stage of ["S1", "S2"] as const) {
    const route = selectModel(plan, group, stage);
    if (!selected.has(route.provider)) selected.set(route.provider, await locate(route));
  }
  return {
    kind: "approved-api",
    group,
    identity: hash(group, authorization, archive, [...endpoints].sort()),
    assertPlan(input, requested) {
      check(requested === group && hash(input) === archive, "获准模型组或副本不符");
      allowed();
    },
    async infer(_day, _index, route, request, signal) {
      signal.throwIfAborted();
      allowed();
      check(hash(route) === hash(selectModel(plan, group, request.stage)), "禁止跨组更换模型");
      const profile = selected.get(route.provider);
      await permit.checkBudget(route, signal);
      check(profile && sameCoreCredentials(profile, await locate(route)), "获准的模型凭据已变更");
      allowed();
      const response = await coreCompletion(
        profile,
        route.model,
        request,
        signal,
        send,
        ({ inputTokens, outputTokens, tokens }) => permit.usage(route, { inputTokens, outputTokens, tokens }),
        route.thoughtLevel
      );
      check(sameCoreCredentials(profile, await locate(route)), "模型响应期间凭据已变更");
      allowed();
      signal.throwIfAborted();
      return response;
    },
  };
}
