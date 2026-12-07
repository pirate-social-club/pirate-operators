import {
  CATALOG_RELEASE_POLICY,
  OWNER_RELEASE_POLICY,
} from "./community-contracts.ts";

const CURATED_RELEASE_POLICY = "pirate-owner-curated/2026-11-05/1";

const LANGUAGE_FALLBACKS: Readonly<Record<string, string>> = {
  en: "English",
  es: "Spanish",
  fr: "French",
  de: "German",
  pt: "Portuguese",
  it: "Italian",
  ja: "Japanese",
  ko: "Korean",
  zh: "Chinese",
  nl: "Dutch",
  ar: "Arabic",
  hi: "Hindi",
  und: "Unspecified",
};

/**
 * Translate a wire policy version identifier into plain member-facing copy.
 * Never returns raw machine slugs, dates, or internal brand words.
 */
export function formatReleasePolicy(policy: string): string {
  const normalized = policy.trim();
  if (normalized === CATALOG_RELEASE_POLICY) return "Catalog release";
  if (normalized === OWNER_RELEASE_POLICY) return "Community release";
  if (normalized === CURATED_RELEASE_POLICY) return "Curated release";
  return "Standard release";
}

/**
 * Translate a BCP-47 language tag (such as "en") into a human-readable display
 * name (such as "English").
 */
export function formatReleaseLanguage(code: string): string {
  const normalized = code.trim();
  if (!normalized || normalized.toLowerCase() === "und") return "Unspecified";
  const direct = LANGUAGE_FALLBACKS[normalized.toLowerCase()];
  if (direct) return direct;
  try {
    if (typeof Intl !== "undefined" && typeof Intl.DisplayNames === "function") {
      const names = new Intl.DisplayNames(["en"], { type: "language" });
      const resolved = names.of(normalized);
      if (resolved && resolved.toLowerCase() !== normalized.toLowerCase()) {
        return resolved.charAt(0).toUpperCase() + resolved.slice(1);
      }
    }
  } catch {
    // Fall back to base language subtag below.
  }
  const base = normalized.split("-")[0]?.toLowerCase() ?? "";
  return LANGUAGE_FALLBACKS[base] ?? "Unspecified";
}
