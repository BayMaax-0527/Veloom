/** Shorten only a redundant routing prefix. Never change the value sent to the provider. */
export function modelDisplayName(providerId: string, label: string, raw?: string | null) {
  const value = raw?.trim() ?? "";
  const own = [providerId.toLowerCase(), label.trim().toLowerCase()];
  if (value === "default" || own.includes(value.toLowerCase())) return "";
  const slash = value.indexOf("/");
  return slash > 0 && own.includes(value.slice(0, slash).toLowerCase()) ? value.slice(slash + 1) : value;
}
