import { createHash } from "node:crypto";
import type { McpOAuthGrant, VaultEntry } from "./StoreHelpers.js";
import { httpEndpoint } from "./StoreHelpers.js";

export type Renewal = "ready" | "changed" | "revoked" | "later" | "cooldown";
type Flight = { controller: AbortController; waiters: number; task: Promise<Renewal> };
const running = new Map<string, Flight>();
const delayed = new Map<string, { until: number; failures: number }>();
const digest = (...values: unknown[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");

/** Login, removal, replacement and revocation change this generation. A successful
 * refresh of the same grant changes its bearer and refresh token, never its authority. */
export function grantIdentity(id: string, source: string, entry: VaultEntry, grant: McpOAuthGrant) {
  return digest(
    "mcp-grant-v1",
    id,
    source,
    entry.url,
    entry.generation,
    grant.resource,
    grant.tokenEndpoint,
    grant.clientId
  );
}

export function validToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 65_536 &&
    !/[\p{Cc}\s]|^•+$|^enc:v1:|\$\{|\{\{/u.test(value)
  );
}

export function matchesResource(entry: VaultEntry, grant: McpOAuthGrant) {
  if (!httpEndpoint(entry.url, true)) return false;
  if (grant.resource === undefined) return true;
  if (!httpEndpoint(grant.resource, true)) return false;
  const target = new URL(entry.url);
  const resource = new URL(grant.resource);
  const path = (u: URL) => u.pathname.replace(/\/?$/, "/");
  return (
    resource.origin === target.origin &&
    path(target).startsWith(path(resource)) &&
    (!resource.search || resource.search === target.search)
  );
}

export function canRenew(entry: VaultEntry, grant: McpOAuthGrant) {
  if (
    !validToken(grant.refreshToken) ||
    typeof grant.clientId !== "string" ||
    !grant.clientId.trim() ||
    !entry.generation ||
    !httpEndpoint(grant.tokenEndpoint, true) ||
    !matchesResource(entry, grant)
  )
    return false;
  const local = (url: URL) => /^(?:localhost|\[::1\]|127\.\d+\.\d+\.\d+)$/.test(url.hostname);
  return local(new URL(entry.url)) || !local(new URL(grant.tokenEndpoint!));
}

function wait<T>(task: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return task;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    task.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** A foreground and background read may share a renewal. Cancelling one must
 * not interrupt the rest. Never key queues or diagnostics by a plaintext token. */
export async function renewOnce(
  configDir: string,
  id: string,
  entry: VaultEntry,
  operation: (signal: AbortSignal) => Promise<Renewal>,
  caller?: AbortSignal
): Promise<Renewal> {
  caller?.throwIfAborted();
  const key = digest(configDir, id, entry.generation, entry.url, entry.secret);
  const penalty = delayed.get(key);
  if (penalty && penalty.until > Date.now()) return "cooldown";
  let flight = running.get(key);
  if (!flight || flight.controller.signal.aborted) {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
    const task = wait(operation(signal), signal)
      .catch((): Renewal => "later")
      .then((result) => {
        if (controller.signal.aborted) return "changed" as const;
        if (result === "later") {
          const failures = Math.min((penalty?.failures ?? 0) + 1, 7);
          delayed.delete(key);
          const until = Date.now() + Math.min(300_000, 5000 * 2 ** (failures - 1));
          delayed.set(key, { failures, until });
          if (delayed.size > 256) delayed.delete(delayed.keys().next().value!);
        } else delayed.delete(key);
        return result;
      })
      .finally(() => {
        if (running.get(key)?.controller === controller) running.delete(key);
      });
    flight = { controller, waiters: 0, task };
    running.set(key, flight);
  }
  flight.waiters++;
  try {
    return await wait(flight.task, caller);
  } finally {
    if (--flight.waiters === 0 && running.get(key) === flight) flight.controller.abort();
  }
}
