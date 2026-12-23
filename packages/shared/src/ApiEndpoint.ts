import type { ApiProtocol } from "./CoreTypes.js";

export function sanitizeApiBaseUrl(raw: string, protocol: ApiProtocol): { url: string; stripped?: string } {
  const clean = raw.trim().replace(/\/+$/, "");
  if (!clean) return { url: "" };

  const patterns =
    protocol === "gemini"
      ? [
          /\/models\/[^/?#]+:(?:streamGenerateContent|generateContent)(?:\?[^#]*)?(?:#.*)?$/i,
          /\/models(?:\?[^#]*)?(?:#.*)?$/i,
        ]
      : [
          /\/chat\/completions(?:\?[^#]*)?(?:#.*)?$/i,
          /\/responses(?:\?[^#]*)?(?:#.*)?$/i,
          /\/completions(?:\?[^#]*)?(?:#.*)?$/i,
          /\/audio\/transcriptions(?:\?[^#]*)?(?:#.*)?$/i,
          /\/models(?:\?[^#]*)?(?:#.*)?$/i,
        ];

  for (const pattern of patterns) {
    const match = clean.match(pattern);
    if (match) {
      const url = clean.slice(0, clean.length - match[0].length).replace(/\/+$/, "");
      if (url) return { url, stripped: match[0] };
    }
  }
  return { url: clean };
}
