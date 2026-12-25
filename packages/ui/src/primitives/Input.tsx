import React from "react";
import styles from "./Input.module.css";

export type InputSize = "sm" | "md" | "lg";

export interface InputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "size"> {
  size?: InputSize;
  pill?: boolean;
  invalid?: boolean;
  leading?: React.ReactNode;
  trailing?: React.ReactNode;
  containerClassName?: string;
}

const SIZE_CLASS: Record<InputSize, string> = {
  sm: styles.sizeSm,
  md: styles.sizeMd,
  lg: styles.sizeLg,
};

export const Input = React.forwardRef<HTMLInputElement, InputProps>(function Input(
  {
    size = "md",
    pill = false,
    invalid = false,
    leading,
    trailing,
    disabled,
    containerClassName,
    className,
    ...rest
  },
  ref
) {
  const wrapperClasses = [
    styles.wrapper,
    SIZE_CLASS[size],
    pill ? styles.pill : "",
    invalid ? styles.invalid : "",
    disabled ? styles.disabled : "",
    containerClassName ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <span className={wrapperClasses}>
      {leading ? (
        <span className={styles.slot} aria-hidden="true">
          {leading}
        </span>
      ) : null}
      <input
        ref={ref}
        data-vl-primitive="input"
        className={[styles.field, className ?? ""].filter(Boolean).join(" ")}
        disabled={disabled}
        aria-invalid={invalid || undefined}
        {...rest}
      />
      {trailing ? <span className={styles.slot}>{trailing}</span> : null}
    </span>
  );
});
