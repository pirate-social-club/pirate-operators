import type { D1Database } from "@cloudflare/workers-types";
import { CommunityError, hashJson } from "../packages/community/common.ts";

/** Replaced with the native plan, never removed by releasing work. */
export const CURRENT_RETURN = "communityReturn:current";
export const permitDigest = (permit: unknown) => hashJson(permit).slice(2);
export const validDigest = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export async function currentReturn(db: D1Database) {
  try {
    const row = await db.withSession("first-primary").prepare("SELECT value FROM karaoke_state WHERE key=?")
      .bind(CURRENT_RETURN).first<{ value: string }>();
    if (row === null) return null;
    const { returnId, copySha256, permitSha256 } = JSON.parse(row.value);
    if (validDigest(returnId) && validDigest(copySha256) && validDigest(permitSha256))
      return { returnId, copySha256, permitSha256, raw: row.value };
  } catch {
    // An unavailable primary or unreadable marker is never an empty result.
  }
  throw new CommunityError("community_return_unread", 503);
}
