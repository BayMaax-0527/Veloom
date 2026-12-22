import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import React from "react";
import { useT } from "../app/UseLocale.js";

/** Read-only detail stays outside the current page's layout. Radix restores the
 * trigger on Escape. Prevent it stealing focus when jumping to another record. */
export function LoomReadingSheet({
  title,
  trigger,
  children,
}: {
  title: string;
  trigger: React.ReactElement;
  children: (leave: () => void) => React.ReactNode;
}) {
  const { t } = useT();
  const [visible, setVisible] = React.useState(false);
  const navigating = React.useRef(false);
  function leave() {
    navigating.current = true;
    setVisible(false);
  }
  return (
    <Dialog.Root
      open={visible}
      onOpenChange={(next) => {
        navigating.current = false;
        setVisible(next);
      }}
    >
      <Dialog.Trigger asChild>{trigger}</Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="vl-dialog-overlay lc-sheet-overlay" />
        <Dialog.Content
          className="lc vl-dialog-content lc-reading-sheet"
          aria-describedby={undefined}
          onCloseAutoFocus={(event) => {
            if (navigating.current) event.preventDefault();
          }}
        >
          <header className="lc-bar">
            <Dialog.Title className="vl-dialog-title">{title}</Dialog.Title>
            <Dialog.Close asChild>
              <button type="button" aria-label={t("common.close")} className="vl-settings-close">
                <X size={16} />
              </button>
            </Dialog.Close>
          </header>
          <div className="lc-scroll">{visible && children(leave)}</div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
