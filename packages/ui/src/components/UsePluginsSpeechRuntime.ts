import type { SpeechInstallProgress, SpeechRuntimeStatus } from "@veloom/shared";
import type React from "react";
import { useCallback, useEffect, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";

export interface UsePluginsSpeechRuntimeOptions {
  mountedRef: React.RefObject<boolean>;
  runAction: (key: string, action: () => Promise<void>) => Promise<void>;
  showNotice: (text: string, kind?: "info" | "error") => void;
}

export function usePluginsSpeechRuntime({
  mountedRef,
  runAction,
  showNotice,
}: UsePluginsSpeechRuntimeOptions) {
  const { t } = useT();
  const [speechStatus, setSpeechStatus] = useState<SpeechRuntimeStatus | null>(null);
  const [speechProgress, setSpeechProgress] = useState<SpeechInstallProgress | null>(null);

  const refreshSpeechStatus = useCallback(async () => {
    const getStatus = tryGetVeloomClient()?.speech?.getStatus;
    if (typeof getStatus !== "function") return;
    try {
      const next = await getStatus();
      if (!mountedRef.current) return;
      setSpeechStatus(next);
      if (
        next.progress &&
        (next.state === "downloading" || next.state === "extracting" || next.state === "verifying")
      ) {
        setSpeechProgress(next.progress);
      } else {
        setSpeechProgress(null);
      }
    } catch {
      // Ignore if speech IPC is unavailable in isolated test hosts.
    }
  }, [mountedRef]);

  useEffect(() => {
    void refreshSpeechStatus();
    const onFocus = () => void refreshSpeechStatus();
    window.addEventListener("focus", onFocus);
    const onInstallProgress = tryGetVeloomClient()?.speech?.onInstallProgress;
    const unsub =
      typeof onInstallProgress === "function"
        ? onInstallProgress((evt) => {
            if (!mountedRef.current) return;
            setSpeechProgress(evt);
            if (evt.state === "ready" || evt.state === "error" || evt.state === "not_installed") {
              void refreshSpeechStatus();
            } else {
              setSpeechStatus((prev) =>
                prev
                  ? {
                      ...prev,
                      state: evt.state,
                      progress: evt,
                    }
                  : prev
              );
            }
          })
        : undefined;
    return () => {
      window.removeEventListener("focus", onFocus);
      unsub?.();
    };
  }, [mountedRef, refreshSpeechStatus]);

  const speechInstalling =
    speechStatus?.state === "downloading" ||
    speechStatus?.state === "extracting" ||
    speechStatus?.state === "verifying";

  const handleInstallSpeech = useCallback(
    async (itemId: string) => {
      await runAction("install:" + itemId, async () => {
        const install = tryGetVeloomClient()?.speech?.install;
        if (typeof install !== "function") return;
        const res = await install();
        await refreshSpeechStatus();
        if (res.ok) {
          showNotice(t("pc.workbench.speechInstalled"));
        } else if (
          !res.canceled &&
          res.error &&
          !/cancel/i.test(res.error) &&
          // i18n-allow-cjk: match backend Chinese cancellation error string
          !res.error.includes("取消")
        ) {
          showNotice(t("pc.workbench.speechInstallFailed", { error: res.error }), "error");
        }
      });
    },
    [refreshSpeechStatus, runAction, showNotice, t]
  );

  const handleCancelSpeechInstall = useCallback(async () => {
    const cancelInstall = tryGetVeloomClient()?.speech?.cancelInstall;
    if (typeof cancelInstall !== "function") return;
    await runAction("cancel-speech", async () => {
      await cancelInstall();
      await refreshSpeechStatus();
      showNotice(t("pc.workbench.speechInstallCanceled"));
    });
  }, [refreshSpeechStatus, runAction, showNotice, t]);

  const handleUninstallSpeech = useCallback(async () => {
    const uninstall = tryGetVeloomClient()?.speech?.uninstall;
    if (typeof uninstall !== "function") return;
    await runAction("install:runtime:speech", async () => {
      const res = await uninstall();
      await refreshSpeechStatus();
      if (res.ok) showNotice(t("pc.workbench.speechUninstalled"));
      else showNotice(res.error || t("pc.workbench.speechUninstallFailed"), "error");
    });
  }, [refreshSpeechStatus, runAction, showNotice, t]);

  const handleOpenSpeechSettings = useCallback(() => {
    const openSettings = tryGetVeloomClient()?.speech?.openSettings;
    if (typeof openSettings === "function") {
      void openSettings();
    }
  }, []);

  return {
    speechStatus,
    speechProgress,
    speechInstalling,
    handleInstallSpeech,
    handleCancelSpeechInstall,
    handleUninstallSpeech,
    handleOpenSpeechSettings,
  };
}
