// Crockford base32: no I, L, O or U, so the six characters read unambiguously.
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** The name shown for an account without a handle: "User" plus six characters
 * derived from its author id (FNV-1a, 30 bits), so the same account reads the
 * same everywhere and on every device. Never a handle and never a claim. */
export function fallbackUserName(authorId: string): string {
  let hash = 0x811c9dc5;
  for (const char of authorId) {
    hash ^= char.codePointAt(0)!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  let suffix = "";
  for (let index = 0; index < 6; index++) {
    suffix += ALPHABET[hash & 31];
    hash >>>= 5;
  }
  return "User " + suffix;
}
