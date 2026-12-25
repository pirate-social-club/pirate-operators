// Narrow preview contracts used by the composer. The active rewrite does not
// yet carry the historical post-card feature, so the composer keeps this
// type-only seam local until the shared card contract is introduced.

export interface PostCardEventPlace {
  label: string;
  address?: string;
  lat: number;
  lon: number;
  source: "geoapify" | "manual";
  providerPlaceId?: string;
  countryCode?: string;
  city?: string;
}
