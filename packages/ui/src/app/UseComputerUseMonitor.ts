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
    let receivedPush = false;
    const cua = client?.computerUse;
    if (!cua) return;
    const unsubscribe = cua.onMonitorSnapshot?.((next) => {
      if (active && next) {
        receivedPush = true;
        setSnapshot(next);
      }
    });
    void cua
      .getMonitorSnapshot?.()
      .then((initial) => {
        if (active && !receivedPush && initial) setSnapshot(initial);
      })
      .catch(() => {});
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [client]);

  return snapshot;
}
