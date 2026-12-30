// SMTP local parts may be case-sensitive. Only fold the domain for identity,
// routing, and verification of a standalone envelope.
export function mailAddress(value: string): string {
  const at = value.lastIndexOf("@");
  return at < 0 ? value : value.slice(0, at) + value.slice(at).toLowerCase();
}
