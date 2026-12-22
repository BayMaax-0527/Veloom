import React from "react";
import { Search, X } from "lucide-react";
import { useT } from "../app/UseLocale.js";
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

export interface SearchInputProps extends Omit<InputProps, "leading" | "trailing" | "value" | "onChange"> {
  value: string;
  onValueChange: (value: string) => void;
  clearLabel?: string;
}

export const SearchInput = React.forwardRef<HTMLInputElement, SearchInputProps>(function SearchInput(
  { value, onValueChange, clearLabel, pill = true, size = "md", disabled, ...rest },
  ref
) {
  const { t } = useT();
  const resolvedClearLabel = clearLabel ?? t("ah.clearSearch");
  return (
    <Input
      ref={ref}
      type="search"
      pill={pill}
      size={size}
      disabled={disabled}
      value={value}
      onChange={(e) => onValueChange(e.target.value)}
      leading={<Search size={14} strokeWidth={1.75} />}
      trailing={
        value && !disabled ? (
          <button
            type="button"
            data-vl-primitive="input-clear"
            className={styles.clearBtn}
            aria-label={resolvedClearLabel}
            onClick={() => onValueChange("")}
          >
            <X size={12} strokeWidth={2} aria-hidden="true" />
          </button>
        ) : undefined
      }
      {...rest}
    />
  );
});
