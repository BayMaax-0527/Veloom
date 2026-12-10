import React, { useEffect, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";

export interface ConfirmDialogOptions {
  title: string;
  description?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "default" | "danger";
}

interface PendingConfirm extends ConfirmDialogOptions {
  resolve: (accepted: boolean) => void;
}

type ConfirmListener = (pending: PendingConfirm | null) => void;
const listeners = new Set<ConfirmListener>();
let activeConfirm: PendingConfirm | null = null;

function notify() {
  for (const listener of listeners) listener(activeConfirm);
}

/**
 * Unified theme-aligned Radix confirmation modal replacing native blocking `window.confirm()`.
 */
export function confirmAction(options: ConfirmDialogOptions): Promise<boolean> {
  if (activeConfirm) {
    activeConfirm.resolve(false);
    activeConfirm = null;
  }
  return new Promise<boolean>((resolve) => {
    activeConfirm = { ...options, resolve };
    notify();
  });
}

export function ConfirmDialogHost() {
  const [pending, setPending] = useState<PendingConfirm | null>(activeConfirm);

  useEffect(() => {
    const listener: ConfirmListener = (next) => setPending(next);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);

  const settle = (accepted: boolean) => {
    const current = activeConfirm;
    activeConfirm = null;
    notify();
    current?.resolve(accepted);
  };

  return (
    <Dialog.Root
      open={Boolean(pending)}
      onOpenChange={(open) => {
        if (!open) settle(false);
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="vl-confirm-mask" />
        <Dialog.Content className="vl-confirm-panel" aria-describedby={pending?.description ? "vl-confirm-desc" : undefined}>
          <Dialog.Title className="vl-confirm-title">{pending?.title ?? ""}</Dialog.Title>
          {pending?.description && (
            <Dialog.Description id="vl-confirm-desc" className="vl-confirm-desc">
              {pending.description}
            </Dialog.Description>
          )}
          <div className="vl-confirm-actions">
            <button type="button" className="vl-modal-text-btn" onClick={() => settle(false)}>
              {pending?.cancelLabel ?? "取消"}
            </button>
            <button
              type="button"
              className={pending?.tone === "danger" ? "vl-modal-pill-btn is-danger" : "vl-modal-pill-btn is-primary"}
              onClick={() => settle(true)}
            >
              {pending?.confirmLabel ?? "确定"}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
