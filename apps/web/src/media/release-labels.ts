import {
  CATALOG_RELEASE_POLICY,
  OWNER_RELEASE_POLICY,
} from "./community-contracts.ts";

const CURATED_RELEASE_POLICY = "pirate-owner-curated/2026-11-05/1";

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
