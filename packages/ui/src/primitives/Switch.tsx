import React from "react";
import * as RadixSwitch from "@radix-ui/react-switch";
import styles from "./Switch.module.css";

export type SwitchSize = "sm" | "md";

export interface SwitchProps
  extends Omit<React.ComponentPropsWithoutRef<typeof RadixSwitch.Root>, "asChild"> {
  size?: SwitchSize;
}

export const Switch = React.forwardRef<HTMLButtonElement, SwitchProps>(function Switch(
  { size = "md", className, ...rest },
  ref
) {
  const classes = [
    styles.root,
    size === "sm" ? styles.sizeSm : styles.sizeMd,
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <RadixSwitch.Root ref={ref} data-vl-primitive="switch" className={classes} {...rest}>
      <RadixSwitch.Thumb className={styles.thumb} />
    </RadixSwitch.Root>
  );
});
