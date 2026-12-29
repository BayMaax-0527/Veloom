import { formatLocaleDateTime } from "@veloom/shared/I18n.js";

export const workDateFormatter = {
  format: (value: Date | number) =>
    formatLocaleDateTime(value, {
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }),
};
