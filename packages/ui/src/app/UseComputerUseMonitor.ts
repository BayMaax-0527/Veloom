import {
  type ComputerUseMonitorSnapshot,
  EMPTY_COMPUTER_USE_MONITOR_SNAPSHOT,
} from "@veloom/shared/ComputerUseTypes";
import { useEffect, useState } from "react";
import { useVeloomClient } from "../services/VeloomClient.js";

export function useComputerUseMonitor(): ComputerUseMonitorSnapshot {
  const client = useVeloomClient();
  const [snapshot, setSnapshot] = useState<ComputerUseMonitorSnapshot>(EMPTY_COMPUTER_USE_MONITOR_SNAPSHOT);

  useEffect(() => {
    let active = true;
    const cua = client?.computerUse;
    if (!cua) return;
    void cua
      .getMonitorSnapshot?.()
      .then((initial) => {
        if (active && initial) setSnapshot(initial);
      })
      .catch(() => {});
    const unsubscribe = cua.onMonitorSnapshot?.((next) => {
      if (active && next) setSnapshot(next);
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [client]);

  return snapshot;
}
