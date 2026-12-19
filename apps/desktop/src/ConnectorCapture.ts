import { check, date, iso, type Binding, type Original } from "@veloom/context-loom/core/Contracts";
import { windowStart } from "@veloom/context-loom/core/WindowAging";
import type { ConnectorChangeSet } from "@veloom/shared/ConnectorReadTypes.js";
import type { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import type { Access } from "./CoreAccess.js";
import { toLiteOriginal } from "./LiteSources.js";
import { sourceCursor, skippedAfterClear } from "./LiteSourcesScope.js";

/** Accept just the versions fetched by the authorized sensor. The regular listing still
 * verifies membership, gaps and revocations. A push never advances its coverage cursor. */
export function captureConnectorVersions(
  store: LoomLiteDb,
  access: Access,
  binding: Binding,
  set: ConnectorChangeSet<Original>,
  now = Date.now()
) {
  check(
    access.enabled &&
      access.auth.selection.automation?.events &&
      access.auth.bindings.some(
        (b) => b.source === binding.source && b.fingerprint === binding.fingerprint
      ) &&
      !access.auth.selection.paused?.includes(binding.source) &&
      !binding.localOnly &&
      (binding.category === "cli" || binding.category === "mcp"),
    "即时采集授权已改变"
  );
  const versions = new Set(
    set.changes.map(({ object, version, when }) => JSON.stringify([object, version, when]))
  );
  const from = date(windowStart(iso(now)));
  store.tx(() => {
    const mark = sourceCursor(store, binding);
    for (const item of set.capture ?? []) {
      const when = date(item.when);
      check(
        item.origin &&
          item.object &&
          item.version &&
          item.locator &&
          item.text.trim() &&
          item.text.length <= 256000 &&
          !item.mail &&
          !item.calendar &&
          when <= now &&
          when >= from &&
          versions.has(JSON.stringify([item.object, item.version, item.when])),
        "即时采集原件与信号不一致"
      );
      if (skippedAfterClear(item, mark)) continue;
      store.ingestVersion(toLiteOriginal(binding, item, now), "signal");
    }
  });
}
