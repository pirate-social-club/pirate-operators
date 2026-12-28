/** Share one format check across the form and host. A slug is a lookup
 * value, never a URL to fetch or a source for an inferred numeric ID. */
export function songReference(input: unknown): string | undefined {
  if (typeof input !== "string" || input.length > 1024 || /[\p{Cc}\p{Cf}]/u.test(input)) return;
  const value = input.trim();
  const path = /^https:\/\/(?:www\.)?genius\.com\/([^?#]+?)(?:[?#].*)?$/i.exec(value)?.[1];
  const digits = path === undefined
    ? /^[1-9]\d*$/.exec(value)?.[0]
    : /^songs\/([1-9]\d*)\/?$/.exec(path)?.[1];
  if (digits && Number.isSafeInteger(Number(digits))) return digits;
  if (!path) return;
  try {
    const slug = decodeURIComponent(path.replace(/\/$/, "")).normalize("NFC");
    if (/^[\p{L}\p{N}][\p{L}\p{N}\p{M}'’.-]*-lyrics$/iu.test(slug)) return "https://genius.com/" + slug;
  } catch {
    // Reject truncated escapes and malformed UTF-8.
  }
}

/** Match typography without discarding edition or featured-artist words. */
export const recordingLabel = (value: unknown) => typeof value === "string"
  ? value.replace(/[\u200B-\u200D\uFEFF]/gu, "").normalize("NFC").trim().replace(/\s+/gu, " ")
      .replace(/[‘’]/gu, "'").replace(/[“”]/gu, '"').replace(/[‐‑‒–—]/gu, "-").toLowerCase()
  : "";
