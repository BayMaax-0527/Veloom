import * as RadixDialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import React from "react";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import styles from "./Dialog.module.css";

export const Dialog = RadixDialog.Root;
export const DialogTrigger = RadixDialog.Trigger;
export const DialogClose = RadixDialog.Close;

export type DialogSize = "sm" | "md" | "lg";

export interface DialogContentProps extends React.ComponentPropsWithoutRef<typeof RadixDialog.Content> {
  size?: DialogSize;
  showCloseButton?: boolean;
  closeLabel?: string;
}

const POPOVER_PORTAL_SELECTOR = '.vl-picker-popover, [data-vl-popover-portal="true"]';

function isPopoverPortalEvent(event: Event): boolean {
  const candidates: EventTarget[] = [];
  if (event.target) candidates.push(event.target);
  const original = (event as CustomEvent<{ originalEvent?: Event }>).detail?.originalEvent;
  if (original?.target) candidates.push(original.target);
  return candidates.some(
    (target) => target instanceof Element && Boolean(target.closest(POPOVER_PORTAL_SELECTOR))
  );
}

export const DialogContent = React.forwardRef<HTMLDivElement, DialogContentProps>(function DialogContent(
  {
    size = "md",
    showCloseButton = false,
    closeLabel,
    className,
    children,
    onEscapeKeyDown,
    onPointerDownOutside,
    onInteractOutside,
    ...rest
  },
  ref
) {
  const { t } = useT();
  const resolvedCloseLabel = closeLabel ?? t("ah.closeDialog");
  const sizeClass = size === "sm" ? styles.sizeSm : size === "lg" ? styles.sizeLg : "";
  return (
    <RadixDialog.Portal>
      <RadixDialog.Overlay className={styles.overlay} data-vl-modal-overlay="true" />
      <RadixDialog.Content
        ref={ref}
        aria-modal="true"
        className={[styles.content, sizeClass, className ?? ""].filter(Boolean).join(" ")}
        onEscapeKeyDown={(e) => {
          if (isImeComposing(e)) {
            e.preventDefault();
            return;
          }
          if (document.querySelector(POPOVER_PORTAL_SELECTOR)) {
            e.preventDefault();
            return;
          }
          onEscapeKeyDown?.(e);
        }}
        onPointerDownOutside={(e) => {
          if (isPopoverPortalEvent(e)) {
            e.preventDefault();
            return;
          }
          onPointerDownOutside?.(e);
        }}
        onInteractOutside={(e) => {
          if (isPopoverPortalEvent(e)) {
            e.preventDefault();
            return;
          }
          onInteractOutside?.(e);
        }}
        {...rest}
      >
        {children}
        {showCloseButton ? (
          <RadixDialog.Close asChild>
            <button
              type="button"
              data-vl-primitive="dialog-close"
              className={`${styles.closeBtn} ${styles.floatingCloseBtn}`}
              aria-label={resolvedCloseLabel}
            >
              <X size={16} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </RadixDialog.Close>
        ) : null}
      </RadixDialog.Content>
    </RadixDialog.Portal>
  );
});

export interface DialogHeaderProps extends React.HTMLAttributes<HTMLDivElement> {
  showClose?: boolean;
  closeLabel?: string;
}

export function DialogHeader({
  showClose = true,
  closeLabel,
  className,
  children,
  ...rest
}: DialogHeaderProps) {
  const { t } = useT();
  const resolvedCloseLabel = closeLabel ?? t("ah.closeDialog");
  return (
    <div className={[styles.header, className ?? ""].filter(Boolean).join(" ")} {...rest}>
      <div className={styles.titleBlock}>{children}</div>
      {showClose ? (
        <RadixDialog.Close asChild>
          <button
            type="button"
            data-vl-primitive="dialog-close"
            className={styles.closeBtn}
            aria-label={resolvedCloseLabel}
          >
            <X size={16} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </RadixDialog.Close>
      ) : null}
    </div>
  );
}

export const DialogTitle = React.forwardRef<
  HTMLHeadingElement,
  React.ComponentPropsWithoutRef<typeof RadixDialog.Title>
>(function DialogTitle({ className, ...rest }, ref) {
  return (
    <RadixDialog.Title
      ref={ref}
      className={[styles.title, className ?? ""].filter(Boolean).join(" ")}
      {...rest}
    />
  );
});

export const DialogDescription = React.forwardRef<
  HTMLParagraphElement,
  React.ComponentPropsWithoutRef<typeof RadixDialog.Description>
>(function DialogDescription({ className, ...rest }, ref) {
  return (
    <RadixDialog.Description
      ref={ref}
      className={[styles.description, className ?? ""].filter(Boolean).join(" ")}
      {...rest}
    />
  );
});

export function DialogBody({ className, ...rest }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={[styles.body, className ?? ""].filter(Boolean).join(" ")} {...rest} />;
}

export function DialogFooter({ className, ...rest }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={[styles.footer, className ?? ""].filter(Boolean).join(" ")} {...rest} />;
}
