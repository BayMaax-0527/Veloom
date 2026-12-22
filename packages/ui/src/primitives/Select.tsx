import React from "react";
import styles from "./Select.module.css";

export type SelectSize = "sm" | "md" | "lg";

export interface SelectProps extends Omit<React.SelectHTMLAttributes<HTMLSelectElement>, "size"> {
  size?: SelectSize;
  fullWidth?: boolean;
  invalid?: boolean;
}

const SIZE_CLASS: Record<SelectSize, string> = {
  sm: styles.sizeSm,
  md: styles.sizeMd,
  lg: styles.sizeLg,
};

export const Select = React.forwardRef<HTMLSelectElement, SelectProps>(function Select(
  { size = "md", fullWidth = false, invalid = false, className, children, ...rest },
  ref
) {
  const classes = [
    styles.select,
    SIZE_CLASS[size],
    fullWidth ? styles.fullWidth : "",
    invalid ? styles.invalid : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <select
      ref={ref}
      data-vl-primitive="select"
      aria-invalid={invalid || undefined}
      className={classes}
      {...rest}
    >
      {children}
    </select>
  );
});
