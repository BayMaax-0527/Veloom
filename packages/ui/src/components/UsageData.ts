import { t } from "@veloom/shared/I18n.js";
import { useEffect, useState, useSyncExternalStore } from "react";
import type {
  OfficialCliUsageProbe,
  ProviderInfo,
  UsageRange,
  UsageStatsSummary,
} from "../../../shared/src/Types.js";
import { getVeloomClient } from "../services/VeloomClient.js";

export const RANGE_OPTIONS: ReadonlyArray<{ id: UsageRange; label: string }> = [
  {
    id: "today",
    get label() {
      return t("cm.usage.rangeToday");
    },
  },
  {
    id: "7d",
    get label() {
      return t("cm.panorama.recent7Days");
    },
  },
  {
    id: "30d",
    get label() {
      return t("cm.usage.range30d");
    },
  },
  {
    id: "all",
    get label() {
      return t("cm.common.all");
    },
  },
];

export function formatTokens(n: number) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return n.toLocaleString();
}

export function formatReportedTokens(n: number, group?: { turns: number; reportedTokenTurns: number }) {
  if (!group?.turns) return "—";
  return group.reportedTokenTurns > 0 ? formatTokens(n) : t("cm.usage.notReported");
}

export function formatCosts(costs: Record<string, number>) {
  return Object.entries(costs)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, amount]) => {
      const prefix = currency === "USD" ? "$" : `${currency} `;
      return prefix + amount.toFixed(amount < 0.01 ? 4 : 2);
    })
    .join(" · ");
}

const cliNames: Record<string, string> = {
  antigravity: "Antigravity",
  codex: "Codex",
  gemini: "Gemini CLI",
};

export function providerNames(providers: ProviderInfo[]) {
  return { ...cliNames, ...Object.fromEntries(providers.map((p) => [p.id, p.label])) };
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

const pendingLedgerReads = new Map<string, Promise<UsageStatsSummary>>();

function readLedger(range: UsageRange, projectId: string | null) {
  const key = JSON.stringify([range, projectId]);
  let pending = pendingLedgerReads.get(key);
  if (!pending) {
    pending = getVeloomClient()
      .usage.getStats(range, projectId)
      .finally(() => pendingLedgerReads.delete(key));
    pendingLedgerReads.set(key, pending);
  }
  return pending;
}

export function useUsageLedger(range: UsageRange, projectId: string | null, enabled: boolean) {
  const [refreshId, requestRefresh] = useState(0);
  const [receipt, setReceipt] = useState<{ key: string; stats?: UsageStatsSummary; error?: string } | null>(
    null
  );
  const key = JSON.stringify([range, projectId, refreshId]);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    void readLedger(range, projectId).then(
      (stats) => {
        if (current) setReceipt({ key, stats });
      },
      (error) => {
        if (current) setReceipt({ key, error: errorMessage(error) || t("cm.usage.readFailed") });
      }
    );
    return () => {
      current = false;
    };
  }, [range, projectId, key, enabled]);

  const result = enabled && receipt?.key === key ? receipt : null;
  return {
    stats: result?.stats,
    error: result?.error,
    loading: enabled && !result,
    refresh: () => requestRefresh((v) => v + 1),
  };
}

interface CliUsageStatus {
  probes: OfficialCliUsageProbe[] | null;
  pending: boolean;
  error: string | null;
}

let cliStatus: CliUsageStatus = { probes: null, pending: false, error: null };
const cliListeners = new Set<() => void>();

function setCliStatus(next: CliUsageStatus) {
  cliStatus = next;
  for (const notify of cliListeners) notify();
}
function subscribeCli(listener: () => void) {
  cliListeners.add(listener);
  return () => {
    cliListeners.delete(listener);
  };
}
function currentCliStatus() {
  return cliStatus;
}

export function useOfficialCliUsage() {
  return useSyncExternalStore(subscribeCli, currentCliStatus, currentCliStatus);
}

export async function refreshOfficialClis() {
  if (cliStatus.pending) return;
  setCliStatus({ ...cliStatus, pending: true, error: null });
  try {
    const probes = await getVeloomClient().usage.probeOfficialClis();
    setCliStatus({ probes, pending: false, error: null });
  } catch (error) {
    setCliStatus({ ...cliStatus, pending: false, error: errorMessage(error) || t("cm.usage.probeFailed") });
  }
}
